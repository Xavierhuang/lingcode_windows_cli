import { afterEach, beforeEach, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import * as fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { capture, changes, preview, restore, workerCopy } from "../../src/cli/cmd/run/workspace"

let root: string
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" })
const write = (file: string, value: string, dir = root) => fs.writeFile(path.join(dir, file), value)
const read = (file: string, dir = root) => fs.readFile(path.join(dir, file), "utf8")
const workers: Awaited<ReturnType<typeof workerCopy>>[] = []
async function copy() {
  const worker = await workerCopy(root)
  workers.push(worker)
  return worker
}
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lingcode test ")))
  git("init", "-q")
  await write(".gitignore", "cache/\nsecret\n")
  await write("a", "staged")
  git("add", "a", ".gitignore")
  await write("a", "dirty")
  await write("z", "untracked")
  await write("secret", "private")
})
afterEach(async () => {
  for (const w of workers.splice(0)) await w.close()
  await fs.rm(root, { recursive: true, force: true })
})
test("independent copies include dirty and untracked files, exclude ignored files, and leave the index alone", async () => {
  const w = await copy()
  const other = await copy()
  expect(await read("a", w.root)).toBe("dirty")
  expect(await read("z", w.root)).toBe("untracked")
  expect(await fs.readdir(w.root)).not.toContain("secret")
  await write("a", "worker", w.root)
  expect(await read("a", other.root)).toBe("dirty")
  await fs.unlink(path.join(w.root, "z"))
  await write("new", "added", w.root)
  const delta = await w.apply(root)
  expect(preview(delta)).toContain("+worker")
  expect(await read("a")).toBe("worker")
  expect(await read("new")).toBe("added")
  expect(await fs.readdir(root)).not.toContain("z")
  expect((await w.apply(root)).length).toBe(0)
  await restore(root, delta, true)
  expect(await read("a")).toBe("dirty")
  expect(await read("z")).toBe("untracked")
  expect(await fs.readdir(root)).not.toContain("new")
  await restore(root, delta, false)
  await write("a", "second", w.root)
  expect((await w.apply(root)).length).toBe(1)
  expect(await read("a")).toBe("second")
  expect(git("show", ":a")).toBe("staged")
  await w.close()
  expect(await fs.readdir(w.root).catch(() => null)).toBeNull()
})
test("conflicts block the entire patch, preserve the baseline and protect undo", async () => {
  const w = await copy()
  await write("a", "first", w.root)
  await write("z", "last", w.root)
  await write("z", "newer")
  await expect(w.apply(root)).rejects.toThrow("z")
  expect(await read("a")).toBe("dirty")
  await write("z", "untracked")
  const delta = await w.apply(root)
  await write("z", "local")
  await expect(restore(root, delta, true)).rejects.toThrow("z")
  expect(await read("a")).toBe("first")
  expect(await read("z")).toBe("local")
})
test("never overwrites files omitted from a copy and treats ignored paths as exclusions, not deletions", async () => {
  const w = await copy()
  await write(".gitignore", "", w.root)
  await write("secret", "generated", w.root)
  await w.apply(root)
  expect(await read("secret")).toBe("private")
  const before = await capture(root)
  await write(".gitignore", "z\n")
  const delta = changes(before, await capture(root))
  expect(delta.map((d) => d.file)).toEqual([".gitignore"])
})
test("rejects symlink or junction ancestors and an invalid worker repository", async () => {
  const w = await copy()
  await fs.mkdir(path.join(w.root, "sub"))
  await write("sub/file", "worker", w.root)
  await fs.mkdir(path.join(root, "cache"))
  await fs.symlink(path.join(root, "cache"), path.join(root, "sub"), "junction")
  await expect(w.apply(root)).rejects.toThrow("sub")
  expect(await fs.readdir(path.join(root, "cache"))).toEqual([])
  await fs.rename(path.join(w.root, ".git"), path.join(w.root, "broken"))
  await expect(w.apply(root)).rejects.toThrow()
  expect(await read("a")).toBe("dirty")
})
test("skips oversized, binary preview and executable mode changes remain reversible", async () => {
  const before = await capture(root)
  await write("z", "binary\0text")
  if (process.platform !== "win32") await fs.chmod(path.join(root, "a"), 0o755)
  await write("large", "x")
  await fs.truncate(path.join(root, "large"), 8 * 1024 * 1024 + 1)
  const after = await capture(root)
  expect(after.skipped).toBeGreaterThan(0)
  const delta = changes(before, after)
  expect(preview(delta)).toContain("binary")
  await restore(root, delta, true)
  expect(await read("z")).toBe("untracked")
  if (process.platform !== "win32") expect((await fs.stat(path.join(root, "a"))).mode & 0o111).toBe(0)
})
test("requires Git even when the parent process has repository overrides", async () => {
  await fs.rename(path.join(root, ".git"), path.join(root, "broken"))
  await expect(workerCopy(root)).rejects.toThrow("Git")
})

test("a concurrent new file is never replaced and a conflicting delete is never performed", async () => {
  const w = await copy()
  await write("added", "worker", w.root)
  await fs.unlink(path.join(w.root, "a"))
  await write("added", "external")
  await expect(w.apply(root)).rejects.toThrow("added")
  expect(await read("added")).toBe("external")
  expect(await read("a")).toBe("dirty")
  await fs.unlink(path.join(root, "added"))
  await write("a", "local")
  await expect(w.apply(root)).rejects.toThrow("a")
  expect(await read("a")).toBe("local")
  expect(await fs.readdir(root)).not.toContain("added")
})

test("file changes cannot escape through relative or Git metadata paths", async () => {
  for (const file of [
    "../outside",
    ".GiT/config",
    "inside/../../outside",
    "C:/temp/bad",
    "dir\\file",
    "git~1/config",
  ]) {
    await expect(restore(root, [{ file, after: { data: Buffer.from("bad"), mode: 0o644 } }], false)).rejects.toThrow(
      "unsafe path",
    )
  }
})

test("a symlink or large file replacing a regular file never counts as a deletion", async () => {
  const w = await copy()
  await fs.unlink(path.join(w.root, "a"))
  await fs.symlink(root, path.join(w.root, "a"), "junction")
  await fs.truncate(path.join(w.root, "z"), 8 * 1024 * 1024 + 1)
  expect(await w.apply(root)).toEqual([])
  expect(await read("a")).toBe("dirty")
  expect(await read("z")).toBe("untracked")
})

test("a mid-restore failure rolls earlier writes back", async () => {
  const data = { data: Buffer.from("one"), mode: 0o644 }
  await expect(
    restore(
      root,
      [
        { file: "b", after: data },
        { file: "b", after: data },
      ],
      false,
    ),
  ).rejects.toThrow("b")
  expect(await fs.readdir(root)).not.toContain("b")
})
