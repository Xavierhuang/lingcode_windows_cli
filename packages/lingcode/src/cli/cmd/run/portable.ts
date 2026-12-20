import type { OpencodeClient, PermissionRequest, QuestionRequest } from "@lingcode-ai/sdk/v2"
import { realpath } from "node:fs/promises"
import { createInterface, type Key } from "node:readline"
import { stripVTControlCharacters } from "node:util"
import { signIn } from "@/cli/lingmodel-login"
import { MessageID } from "@/session/schema"
import { conversationOnly } from "@/session/revert"
import { capture, changes, preview, restore, workerCopy, type Patch, type Worker } from "./workspace"

type Model = Parameters<OpencodeClient["session"]["prompt"]>[0]["model"]
type Turn = { messageID?: string; patch?: Patch; lines: string[] }
type Tab = {
  number: number
  id: string
  client: OpencodeClient
  root: string
  worker?: Worker
  pending: boolean
  model: Model
  draft: string
  scroll: number
  log: string[]
  history: Turn[]
  future: Turn[]
  job?: Promise<void>
  steer?: (text: string) => void
  cancelled: boolean
  queue: string[]
  requests: (PermissionRequest | QuestionRequest)[]
  tokens: { input: number; output: number }
}
const help = "/bg TASK · /sessions · /switch N · Tab · /diff · /apply N · /undo · /redo · /help · /quit"
const commands = [
  help,
  "/new starts a project chat · /fork branches a chat · /path shows the directory",
  "Enter steers active work · /queue TASK starts a separate turn · /cancel stops and clears it",
  "/allow or /deny a tool · /answer TEXT for a question · /login · /models · /model provider/model",
  "PgUp/PgDn scroll · /quit ! discards busy or unapplied work",
  "In a trusted Git project, /bg works in a temporary copy. Tools are not sandboxed.",
  "Inspect with /switch 2 and /diff. Return with /switch 1 and merge using /apply 2.",
].join("\n")
const strict = { throwOnError: true } as const
const clean = (value: string) => stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
const name = (model: Model) => (model ? model.providerID + "/" + model.modelID : "default model")
const reason = (e: unknown) => (e instanceof Error ? e.message : "Command failed. Check /help or retry.")
const status = (tab: Tab) =>
  tab.requests.length ? "Needs input" : tab.job ? (tab.cancelled ? "Stopping" : "Working") : "Ready"
const locked = (tabs: Tab[], tab: Tab) => tabs.some((t) => t !== tab && t.root === tab.root && t.job)

export async function portable(input: {
  client: OpencodeClient
  sessionID: string
  cwd: string
  agent?: string
  model?: Model
  variant?: string
  initial?: string
  connect: (directory: string) => OpencodeClient
  create: (client: OpencodeClient, model: Model) => Promise<{ id: string }>
}) {
  const main = await realpath(input.cwd)
  const tabs: Tab[] = []
  const streams = new Map<OpencodeClient, AbortController>()
  const saved = new Map<number, string>()
  const out = process.stdout
  const rl = createInterface({ input: process.stdin, output: out, terminal: true, completer: () => [[], ""] })
  let closing = false
  let current: Tab
  function add(client: OpencodeClient, id: string, model: Model, worker?: Worker) {
    const tab: Tab = {
      number: tabs.length + 1,
      client,
      id,
      root: worker?.root ?? main,
      worker,
      model,
      draft: "",
      scroll: 0,
      history: [],
      future: [],
      pending: false,
      cancelled: false,
      queue: [],
      requests: [],
      log: [],
      tokens: { input: 0, output: 0 },
    }
    tabs.push(tab)
    return tab
  }
  function prompt() {
    if (closing) return
    const request = current.requests[0]
    const hint = request
      ? "questions" in request
        ? "/answer TEXT"
        : "/allow or /deny"
      : current.job
        ? "Working · Enter to steer · /cancel"
        : "Ready"
    rl.setPrompt("#" + current.number + " " + hint + " > ")
    rl.prompt(true)
  }
  function print(value: string) {
    if (!closing) out.write("\r\x1b[2K" + clean(value) + "\n")
  }
  function log(tab: Tab, value: string) {
    tab.log.push(value)
    if (tab.log.length > 300) tab.log.shift()
    if (tab === current && !tab.scroll) {
      print(value)
      prompt()
    }
  }
  function notify(tab: Tab, value: string) {
    log(tab, value)
    if (current !== tab) {
      print("#" + tab.number + " " + status(tab) + " · /switch " + tab.number + " to inspect")
      prompt()
    }
  }
  function show() {
    const tab = current
    out.write(
      "\x1b[2J\x1b[H\x1b[1;37;44m LingCode  " +
        clean(name(tab.model)) +
        "  #" +
        tab.number +
        (tab.worker ? "  Background" : "  Project") +
        " \x1b[0m\n",
    )
    print(tab.root + "\n" + help)
    const lines = tab.log.join("\n").split("\n")
    const page = Math.max(5, (out.rows || 24) - 7)
    tab.scroll = Math.min(tab.scroll, Math.max(0, lines.length - page))
    const end = lines.length - tab.scroll
    print(lines.slice(Math.max(0, end - page), end).join("\n"))
    print(
      "↑ " +
        tab.tokens.input +
        "  ↓ " +
        tab.tokens.output +
        " tokens · " +
        tab.history.length +
        " turns · " +
        tabs.length +
        " sessions",
    )
    prompt()
  }
  function select(tab: Tab) {
    current.draft = rl.line
    current = tab
    rl.write(null, { name: "e", ctrl: true })
    rl.write(null, { name: "u", ctrl: true })
    if (current.draft) rl.write(current.draft)
    show()
  }
  async function load(tab: Tab) {
    const sessionID = tab.id
    const session = (await tab.client.session.get({ sessionID }, strict)).data
    const history = (await tab.client.session.messages({ sessionID }, strict)).data
    for (const message of history) {
      if (message.info.role === "user") tab.history.push({ messageID: message.info.id, lines: [] })
      const turn = tab.history.at(-1)
      if (!turn) continue
      for (const p of message.parts)
        if (p.type === "text" && !p.synthetic) turn.lines.push(message.info.role + " · " + p.text)
    }
    const marker = tab.history.findIndex((t) => t.messageID === session.revert?.messageID)
    if (marker >= 0) tab.future = tab.history.splice(marker).reverse()
    tab.log = tab.history.slice(-20).flatMap((t) => t.lines)
  }
  async function subscribe(client: OpencodeClient) {
    const abort = new AbortController()
    streams.set(client, abort)
    const events = await client.event.subscribe({}, { signal: abort.signal })
    const children = new Map<string, string>()
    async function receive() {
      for await (const event of events.stream) {
        if (event.type === "session.created" && event.properties.info.parentID) {
          const s = event.properties.info
          if (s.parentID) children.set(s.id, children.get(s.parentID) ?? s.parentID)
        }
        if (event.type === "permission.asked" || event.type === "question.asked") {
          const req = event.properties
          const tab = tabs.find((t) => t.client === client && t.id === (children.get(req.sessionID) ?? req.sessionID))
          if (!tab?.job || tab.cancelled) continue
          tab.requests.push(req)
          notify(tab, describe(req))
        }
        if (event.type !== "message.part.updated") continue
        const part = event.properties.part
        const tab = tabs.find((t) => t.client === client && t.id === part.sessionID)
        if (!tab?.job) continue
        if (part.type === "tool" && ["completed", "error"].includes(part.state.status)) {
          log(tab, part.tool + " · " + part.state.status + ("title" in part.state ? "   " + part.state.title : ""))
        }
        if (part.type === "step-finish") {
          tab.tokens.input += part.tokens.input
          tab.tokens.output += part.tokens.output
          log(tab, "Tokens   ↑ " + part.tokens.input + "   ↓ " + part.tokens.output)
        }
      }
    }
    void receive().catch(() => {
      if (!abort.signal.aborted)
        for (const tab of tabs)
          if (tab.client === client) log(tab, "Live updates disconnected. Use /cancel if a task stalls.")
    })
  }
  function describe(req: PermissionRequest | QuestionRequest) {
    if ("questions" in req)
      return (
        req.questions.map((q) => q.question + " · " + q.options.map((o) => o.label).join(", ")).join("\n") +
        "\n/answer TEXT (separate multiple questions with |)"
      )
    return req.permission + "   " + req.patterns.join(", ") + " · /allow or /deny"
  }
  async function reply(tab: Tab, cmd: string, arg: string) {
    const req = tab.requests[0]
    if (!req) return print("No pending request.")
    if ("questions" in req) {
      if (cmd === "/deny") await tab.client.question.reject({ requestID: req.id }, strict)
      else {
        const answers = arg.split("|").map((a) => [a.trim()])
        if (cmd !== "/answer" || answers.length !== req.questions.length || answers.some((a) => !a[0]))
          return print(describe(req))
        await tab.client.question.reply({ requestID: req.id, answers }, strict)
      }
    } else {
      if (cmd === "/answer") return print(describe(req))
      await tab.client.permission.reply({ requestID: req.id, reply: cmd === "/allow" ? "once" : "reject" }, strict)
    }
    tab.requests.shift()
    if (tab.requests[0]) print(describe(tab.requests[0]))
  }
  async function checkpoint(tab: Tab) {
    return capture(tab.root).catch((error: unknown) => {
      log(tab, "File checkpoint unavailable · " + reason(error))
      return undefined
    })
  }
  function record(tab: Tab, turn: Turn) {
    tab.history.push(turn)
    tab.future = []
    if (tab.worker) tab.pending = true
  }
  async function perform(tab: Tab, task: string) {
    const before = await checkpoint(tab)
    if (tab.cancelled) return
    const first = MessageID.ascending()
    const lines = ["› " + task]
    const seen = new Set<string>()
    let failed = false
    const submit = async (text: string, messageID: string) => {
      try {
        const result = await tab.client.session.prompt(
          {
            sessionID: tab.id,
            messageID,
            agent: input.agent,
            model: tab.model,
            variant: input.variant,
            parts: [{ type: "text", text }],
          },
          strict,
        )
        const info = result.data.info
        if (seen.has(info.id)) return
        seen.add(info.id)
        if (info.error) {
          failed = true
          if (!tab.cancelled)
            log(tab, "Turn failed · " + info.error.name + " · check /model or use /login for LingModel")
          return
        }
        for (const part of result.data.parts) {
          if (part.type === "text" && part.text.trim()) {
            lines.push(part.text.trim())
            log(tab, part.text.trim())
          }
        }
      } catch {
        failed = true
        if (!tab.cancelled) log(tab, "Could not complete the request. Check your connection and model.")
      }
    }
    // The SDK appends another user message to its live loop. Keep all steering
    // in the original checkpoint, including a reply racing the final step.
    const pending = [submit(task, first)]
    tab.steer = (text) => {
      lines.push("› Steer · " + text)
      pending.push(submit(text, MessageID.ascending()))
    }
    for (let i = 0; i < pending.length; i++) await pending[i]
    tab.steer = undefined
    const after = before && (await checkpoint(tab))
    const patch = before && after ? changes(before, after) : undefined
    record(tab, { messageID: first, patch, lines })
    if (failed) tab.queue = []
    if (patch?.length) log(tab, patch.length + " file(s) changed · /diff to review")
  }
  function start(tab: Tab, task: string) {
    tab.cancelled = false
    tab.scroll = 0
    tab.job = perform(tab, task)
      .catch((error: unknown) => {
        tab.queue = []
        log(tab, reason(error))
      })
      .finally(() => {
        tab.job = undefined
        tab.requests = []
        const next = tab.queue.shift()
        if (next && !closing && !tab.cancelled) return start(tab, next)
        notify(tab, tab.cancelled ? "Cancelled." : "Ready · #" + tab.number)
      })
    log(tab, "› " + task)
  }
  async function cancel(tab: Tab) {
    tab.queue = []
    if (!tab.job) return
    tab.cancelled = true
    if (tab.steer) await tab.client.session.abort({ sessionID: tab.id }, strict)
  }
  async function move(tab: Tab, undo: boolean) {
    const from = undo ? tab.history : tab.future
    const to = undo ? tab.future : tab.history
    const turn = from.at(-1)
    if (!turn) return print("Nothing to " + (undo ? "undo" : "redo") + ".")
    if (turn.patch) await restore(tab.root, turn.patch, undo)
    const sessionID = tab.id
    if (turn.messageID) {
      const marker = undo ? turn.messageID : from.slice(0, -1).findLast((t) => t.messageID)?.messageID
      try {
        await conversationOnly(sessionID, async () => {
          if (marker) {
            const result = await tab.client.session.revert({ sessionID, messageID: marker }, strict)
            if (result.data.revert?.messageID !== marker) throw new Error("Conversation could not be restored.")
          } else await tab.client.session.unrevert({ sessionID }, strict)
        })
      } catch (error) {
        if (turn.patch) await restore(tab.root, turn.patch, !undo)
        throw error
      }
    }
    from.pop()
    to.push(turn)
    if (tab.worker) tab.pending = true
    tab.log = tab.history.slice(-20).flatMap((t) => t.lines)
    tab.scroll = 0
    show()
    log(tab, (undo ? "undo" : "redo") + " complete" + (turn.patch ? "" : " · conversation only"))
  }
  async function background(tab: Tab, task: string) {
    if (!task) return print("Use /bg followed by a task.")
    if (tabs.filter((t) => t.worker).length >= 3) return print("Maximum of three background copies per workspace.")
    if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_INDEX_FILE)
      return print("Unset Git directory and index overrides before starting a background copy.")
    print("Preparing background copy…")
    const worker = await workerCopy(main)
    const client = input.connect(worker.root)
    try {
      const location = (await client.path.get({}, strict)).data.directory
      if ((await realpath(location)) !== worker.root) throw new Error("Could not isolate the background directory.")
      await subscribe(client)
      const session = await input.create(client, tab.model)
      const added = add(client, session.id, tab.model, worker)
      start(added, task)
      print(
        "Background #" + added.number + " · /switch " + added.number + " to inspect · " + worker.skipped + " excluded",
      )
    } catch (error) {
      streams.get(client)?.abort()
      streams.delete(client)
      await worker.close()
      throw error
    }
  }
  async function handle(line: string) {
    const tab = current
    const [cmd, ...args] = line.split(/\s+/)
    const arg = line.slice(cmd.length).trim()
    const index = Number(arg)
    tab.scroll = 0
    if (["/allow", "/deny", "/answer"].includes(cmd)) return reply(tab, cmd, arg)
    if (cmd === "/help") return log(tab, commands)
    if (cmd === "/path") return print(tab.root)
    if (cmd === "/cancel") return cancel(tab)
    if (cmd === "/diff") {
      const turn = tab.history.at(-1)
      if (turn && !turn.patch) return print("File checkpoint unavailable for this turn.")
      return log(tab, preview(turn?.patch ?? []))
    }
    if (cmd === "/bg") return background(tab, arg)
    if (cmd === "/sessions") {
      saved.clear()
      for (const t of tabs)
        print(
          (tab === t ? "* " : "  ") +
            t.number +
            "  " +
            (t.worker ? "Background" : "Project") +
            " · " +
            status(t) +
            (t.pending ? " · unapplied" : "") +
            "  " +
            (t.history[0]?.lines[0] ?? t.log[0] ?? "").slice(0, 60),
        )
      const sessions = (await input.client.session.list({ directory: input.cwd, limit: 50 }, strict)).data
      for (const s of sessions) {
        if (s.parentID || s.directory !== input.cwd || tabs.some((t) => t.id === s.id)) continue
        const n = 100 + saved.size
        saved.set(n, s.id)
        print("  " + n + "  Saved · " + s.title)
      }
      return
    }
    if (cmd === "/switch" || cmd === "/new" || cmd === "/fork") {
      if (cmd === "/switch" && tabs[index - 1]) return select(tabs[index - 1])
      if (cmd === "/fork" && (tab.worker || tab.job)) return print("Fork an idle project session.")
      const id =
        cmd === "/switch"
          ? saved.get(index)
          : cmd === "/fork"
            ? (await tab.client.session.fork({ sessionID: tab.id }, strict)).data.id
            : (await input.create(input.client, tab.model)).id
      if (!id) return print("Use /sessions then /switch N.")
      const existing = tabs.find((t) => t.id === id)
      if (existing) return select(existing)
      const added = add(input.client, id, tab.model)
      if (cmd !== "/new") await load(added)
      return select(added)
    }
    if (cmd === "/apply") {
      const source = tabs[index - 1]
      if (tab.worker || !source?.worker) return print("In a project session, use /apply N with a worker number.")
      if (source.job || tab.job || locked(tabs, tab)) return print("Wait for both sessions to finish.")
      const patch = await source.worker.apply(main)
      source.pending = false
      if (!patch.length) return print("No supported file changes to apply from #" + index)
      record(tab, { patch, lines: ["› " + line] })
      return log(tab, "Applied #" + index + " · " + patch.length + " file(s)")
    }
    if (cmd === "/undo" || cmd === "/redo") {
      if (tab.job || locked(tabs, tab)) return print("Wait for sessions editing this directory to finish.")
      return move(tab, cmd === "/undo")
    }
    if (cmd === "/login") {
      if (arg) return print("Type /login by itself. Keep tokens out of your chat.")
      if (tabs.some((t) => t.job)) return print("Finish or cancel active tasks before signing in.")
      await signIn((url) => print("Open this link on this computer:\n" + url))
      for (const [client, abort] of streams) {
        abort.abort()
        await client.instance.dispose({}, strict)
        await subscribe(client)
      }
      tab.model = { providerID: "lingmodel", modelID: "lingmodel-standard" }
      return print("Signed in to LingModel.")
    }
    if (cmd === "/model" && !args.length) return print(name(tab.model))
    if (cmd === "/models" || cmd === "/model") {
      const providers = (await tab.client.config.providers({}, strict)).data.providers
      const ids = providers.flatMap((p) => Object.keys(p.models).map((m) => p.id + "/" + m))
      if (cmd === "/models") return print(ids.filter((id) => id.includes(args[0] ?? "")).join("\n"))
      if (tab.job) return print("Finish the active task before changing models.")
      if (!ids.includes(args[0])) return print("Use /models to find a provider/model.")
      const [providerID, ...rest] = args[0].split("/")
      tab.model = { providerID, modelID: rest.join("/") }
      return print("Using " + args[0])
    }
    if (cmd.startsWith("/") && cmd !== "/queue") return print("Unknown command. Type /help.")
    if (locked(tabs, tab)) return print("Another session is editing this directory. Use /bg for a copy.")
    const task = cmd === "/queue" ? arg : line
    if (!task) return print("Use /queue followed by a task.")
    if (!tab.job) return start(tab, task)
    if (tab.cancelled) return print("Stopping. Please wait.")
    const steer = tab.steer
    if (cmd !== "/queue" && steer) {
      steer(task)
      return log(tab, "› Steer · " + task)
    }
    tab.queue.push(task)
    print("Queued · " + tab.queue.length)
  }
  function canQuit(force: boolean) {
    if (!force && tabs.some((tab) => tab.job || tab.pending)) {
      print("Active jobs or worker copies will be discarded. Use /apply N first or /quit ! to exit.")
      prompt()
      return false
    }
    return true
  }
  let handling = false
  function keypress(_: string, key: Key) {
    if (handling || closing || !current) return
    if (key.name === "tab" && tabs.length > 1) select(tabs[current.number % tabs.length])
    if (key.name === "pageup" || key.name === "pagedown") {
      current.scroll = Math.max(
        0,
        current.scroll + (key.name === "pageup" ? 1 : -1) * Math.max(3, (out.rows || 24) - 9),
      )
      show()
    }
  }
  out.write("\x1b[?1049h")
  const reset = () => out.write("\x1b[0m\x1b[?1049l")
  process.once("exit", reset)
  try {
    current = add(input.client, input.sessionID, input.model)
    await subscribe(input.client)
    await load(current)
    process.stdin.on("keypress", keypress)
    rl.on("SIGINT", () => {
      if (current.job) void cancel(current).catch((e) => print(reason(e)))
      else if (!handling && canQuit(false)) rl.close()
    })
    show()
    if (input.initial) start(current, input.initial)
    for await (const line of rl) {
      const text = line.trim()
      if (/^\/(quit|exit|q)(\s+!)?$/.test(text)) {
        if (canQuit(text.endsWith("!"))) break
        continue
      }
      handling = true
      if (text) await handle(text).catch((e) => print(reason(e)))
      handling = false
      prompt()
    }
  } finally {
    closing = true
    process.stdin.off("keypress", keypress)
    rl.close()
    for (const abort of streams.values()) abort.abort()
    await Promise.allSettled(tabs.map(cancel))
    await Promise.allSettled(tabs.map((t) => t.job))
    const errors: string[] = []
    for (const tab of tabs) {
      if (!tab.worker) continue
      await tab.client.session.delete({ sessionID: tab.id }).catch(() => undefined)
      await tab.client.instance.dispose({}).catch(() => undefined)
      await tab.worker.close().catch(() => errors.push(tab.root))
    }
    process.off("exit", reset)
    reset()
    if (errors.length) out.write("Could not remove temporary copies: " + clean(errors.join(", ")) + "\n")
  }
}
