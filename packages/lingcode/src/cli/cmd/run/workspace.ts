import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"

const run = promisify(execFile)
const maxFile = 8 * 1024 * 1024
const maxTree = 256 * 1024 * 1024
type Entry = { data: Buffer; mode: number }
type Snapshot = { files: Map<string, Entry>; excluded: Set<string>; skipped: number }
export type Patch = { file: string; before?: Entry; after?: Entry }[]
export type Worker = Awaited<ReturnType<typeof workerCopy>>

async function git(root: string, args: string[], privateRepo = false) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  // Git for Windows cannot open the Win32 null device as a config file.
  // The new private repo has no global config. An absent regular path works
  // on both platforms and keeps the user's filters and hooks out of git add.
  if (privateRepo)
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: path.join(root, ".git", "no-global-config"),
    })
  const { stdout } = await run("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd: root,
    env,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
    encoding: "buffer",
  })
  const names = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout)
  return names.split("\0").filter(Boolean)
}

function safe(file: string) {
  return file
    .split("/")
    .every(
      (p) =>
        p &&
        p !== "." &&
        p !== ".." &&
        !/[\\:\0]/.test(p) &&
        !/^(?:\.git|git~1)$/i.test(p) &&
        (process.platform !== "win32" || !/(?:[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)|[<>"|?*])/i.test(p)),
    )
}
function stat(file: string) {
  return fs.lstat(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e
    return undefined
  })
}
class Conflict extends Error {}
function conflict(file: string): never {
  throw new Conflict("Conflict or unsafe path: " + file + ". Review your edits before retrying.")
}
async function inspect(root: string, file: string, create = false) {
  if (!safe(file)) conflict(file)
  const parts = file.split("/")
  let dir = root
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part)
    if (create)
      await fs.mkdir(dir).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "EEXIST") throw e
      })
    const info = await stat(dir)
    if (!info) return
    if (!info.isDirectory() || info.isSymbolicLink()) conflict(file)
  }
  const target = path.join(root, file)
  const info = await stat(target)
  if (!info) return
  if (!info.isFile() || info.size > maxFile) conflict(file)
  const fd = await fs.open(target, "r")
  try {
    const opened = await fd.stat()
    if (opened.dev !== info.dev || opened.ino !== info.ino || !opened.isFile() || opened.size > maxFile) conflict(file)
    const data = await fd.readFile()
    if (data.length !== opened.size) conflict(file)
    return { data, mode: opened.mode & 0o777 }
  } finally {
    await fd.close()
  }
}
export async function capture(root: string): Promise<Snapshot> {
  const list = await git(root, ["ls-files", "-co", "--exclude-standard", "-z", "--", "."]).catch(() => {
    throw new Error("File checkpoints and /bg require a readable Git project and Git on PATH.")
  })
  const ignored = await git(root, ["ls-files", "-oi", "--directory", "--exclude-standard", "-z", "--", "."])
  const excluded = new Set(ignored.map((name) => name.replace(/\/$/, "")))
  const files = new Map<string, Entry>()
  let size = 0
  // Limit open descriptors and the memory used by in-flight reads.
  const names = Array.from(new Set(list))
  for (let start = 0; start < names.length; start += 8) {
    const batch = names.slice(start, start + 8)
    const contents = await Promise.all(
      batch.map(async (file) => {
        try {
          return await inspect(root, file)
        } catch (error) {
          if (!(error instanceof Conflict)) throw error
          excluded.add(file.replace(/\/$/, ""))
          return undefined
        }
      }),
    )
    for (const [index, entry] of contents.entries()) {
      if (!entry) continue
      size += entry.data.length
      if (size > maxTree) throw new Error("File checkpoint exceeds 256 MiB.")
      files.set(batch[index], entry)
    }
  }
  return { files, excluded, skipped: excluded.size }
}
function same(a?: Entry, b?: Entry) {
  return a === b || (!!a && !!b && a.mode === b.mode && a.data.equals(b.data))
}
function excluded(tree: Snapshot, file: string) {
  const parts = file.split("/")
  return parts.some((_, i) => tree.excluded.has(parts.slice(0, i + 1).join("/")))
}
export function changes(a: Snapshot, b: Snapshot): Patch {
  const patch: Patch = []
  for (const file of new Set([...a.files.keys(), ...b.files.keys()])) {
    const before = a.files.get(file)
    const after = b.files.get(file)
    if (same(before, after) || excluded(a, file) || excluded(b, file)) continue
    patch.push({ file, before, after })
  }
  return patch
}
export function preview(patch: Patch) {
  if (!patch.length) return "No file changes."
  const lines = [patch.length + " file(s) changed"]
  for (const change of patch.slice(0, 40)) {
    const { file, before, after } = change
    lines.push((!before ? "A " : !after ? "D " : "M ") + file)
    if (before && after && before.mode !== after.mode)
      lines.push(before.mode.toString(8) + " → " + after.mode.toString(8))
    if (before?.data.equals(after?.data ?? Buffer.alloc(0)) && after) continue
    if ([before, after].some((e) => e && (e.data.includes(0) || e.data.length > 512 * 1024))) {
      lines.push(
        "  binary or large file · " + (before?.data.length ?? 0) + " → " + (after?.data.length ?? 0) + " bytes",
      )
      continue
    }
    const left = before?.data.toString().split("\n") ?? []
    const right = after?.data.toString().split("\n") ?? []
    let i = 0
    while (i < left.length && left[i] === right[i]) i++
    while (left.length > i && right.length > i && left.at(-1) === right.at(-1)) {
      left.pop()
      right.pop()
    }
    for (const [sign, source] of [
      ["-", left],
      ["+", right],
    ] as const) {
      for (const line of source.slice(i, i + 12)) lines.push(sign + line.slice(0, 220))
      if (source.length > i + 12) lines.push("…")
    }
  }
  if (patch.length > 40) lines.push("…")
  return lines.join("\n")
}

async function write(root: string, file: string, expected?: Entry, next?: Entry) {
  const target = path.join(root, file)
  if (!same(await inspect(root, file, !!next), expected)) conflict(file)
  if (!next) return fs.unlink(target)
  const tmp = path.join(path.dirname(target), ".lingcode-" + randomUUID())
  const fd = await fs.open(tmp, "wx", 0o600)
  try {
    try {
      await fd.writeFile(next.data)
      if (process.platform !== "win32") await fd.chmod(next.mode)
    } finally {
      await fd.close()
    }
    if (!same(await inspect(root, file), expected)) conflict(file)
    if (expected) return await fs.rename(tmp, target)
    // Never replace a file created after the preflight.
    await fs.link(tmp, target)
  } finally {
    await fs.unlink(tmp).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e
    })
  }
}
export async function restore(root: string, patch: Patch, undo: boolean) {
  if ((await fs.realpath(root)) !== root) conflict(root)
  for (const change of patch) {
    if (!same(await inspect(root, change.file), undo ? change.after : change.before)) conflict(change.file)
  }
  const done: Patch = []
  try {
    for (const change of patch) {
      await write(root, change.file, undo ? change.after : change.before, undo ? change.before : change.after)
      done.push(change)
    }
  } catch (error) {
    const failed: string[] = []
    for (const change of done.reverse()) {
      await write(root, change.file, undo ? change.before : change.after, undo ? change.after : change.before).catch(
        () => failed.push(change.file),
      )
    }
    if (failed.length) throw new Error("Rollback could not restore: " + failed.join(", "))
    throw error
  }
}
export async function workerCopy(project: string) {
  const main = await fs.realpath(project)
  const original = await fs.stat(main)
  const source = await capture(main)
  const temp = await fs.realpath(os.tmpdir())
  const relative = path.relative(main, temp)
  if (!relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep)))
    throw new Error("Set the temporary directory outside your project before using /bg.")
  const root = await fs.realpath(await fs.mkdtemp(path.join(temp, "lingcode-bg-")))
  const owner = await fs.lstat(root)
  async function check(dir: string, identity: typeof owner) {
    const now = await fs.lstat(dir)
    if (
      now.isSymbolicLink() ||
      !now.isDirectory() ||
      identity.ino !== now.ino ||
      identity.dev !== now.dev ||
      (await fs.realpath(dir)) !== dir
    )
      conflict(dir)
  }
  let closed = false
  async function close() {
    if (closed) return
    await check(root, owner)
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
    closed = true
  }
  try {
    for (const [file, entry] of source.files) {
      const target = path.join(root, file)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, entry.data, { flag: "wx", mode: entry.mode })
      if (process.platform !== "win32") await fs.chmod(target, entry.mode)
    }
    await git(root, ["init", "--template=", "-q"], true)
    await git(root, ["add", "-f", "--", "."], true)
    const repo = path.join(root, ".git")
    const identity = await fs.lstat(repo)
    let base = source
    return {
      root,
      skipped: source.skipped,
      close,
      async apply(destination: string) {
        if (destination !== main || closed) conflict(destination)
        await check(main, original)
        await check(root, owner)
        await check(repo, identity)
        const current = await capture(root)
        const patch = changes(base, current)
        if (patch.length) await restore(main, patch, false)
        base = current
        return patch
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}
