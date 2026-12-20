import type { OpencodeClient } from "@lingcode-ai/sdk/v2"
import { createInterface } from "node:readline"
import { stripVTControlCharacters } from "node:util"
import { signIn } from "@/cli/lingmodel-login"
import { revertTarget } from "@/cli/terminal"

type Model = Parameters<OpencodeClient["session"]["prompt"]>[0]["model"]

// The Windows entry point uses readline and VT sequences, without loading an OpenTUI renderer.
export async function portable(input: {
  client: OpencodeClient
  sessionID: string
  cwd: string
  agent?: string
  model?: Model
  variant?: string
  initial?: string
  create: (model: Model) => Promise<{ id: string }>
}) {
  const { client, agent, variant } = input
  const out = process.stdout
  const rl = createInterface({ input: process.stdin, output: out, terminal: true })
  const clean = (value: string) => stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
  const print = (value: string) => out.write(clean(value) + "\n")
  const help = "/sessions · /switch N · /new · /fork · /undo · /redo · /model · /models · /login · /quit"
  let sessionID = input.sessionID
  let model = input.model
  let choices: string[] = []
  let busy = false
  let permission: string | undefined
  const queue: string[] = []
  const abort = new AbortController()
  const events = await client.event.subscribe({}, { signal: abort.signal })
  const show = () => {
    out.write("\x1b[2J\x1b[H\x1b[1;37;44m LingCode  ")
    out.write(clean(model ? model.providerID + "/" + model.modelID : "default model"))
    out.write("  " + clean(sessionID.slice(-8)) + " \x1b[0m\n")
    print(input.cwd + "\n" + help)
  }
  const prompt = () => {
    rl.setPrompt(permission ? "Allow once? /allow or /deny > " : busy ? "Working · /cancel or queue > " : "> ")
    rl.prompt(true)
  }
  function notice(text: string) {
    out.write("\r\x1b[2K")
    print(text)
    prompt()
  }
  async function stream() {
    for await (const event of events.stream) {
      if (!busy) continue
      if (event.type === "permission.asked" && event.properties.sessionID === sessionID) {
        const p = event.properties
        if (permission) {
          await client.permission.reply({ requestID: p.id, reply: "reject" })
          continue
        }
        permission = p.id
        notice(p.permission + "   " + p.patterns.join(", "))
      }
      if (event.type !== "message.part.updated") continue
      const part = event.properties.part
      if (part.sessionID !== sessionID) continue
      if (part.type === "tool" && ["completed", "error"].includes(part.state.status)) {
        notice(part.tool + " · " + part.state.status + ("title" in part.state ? "   " + part.state.title : ""))
      }
      if (part.type === "step-finish") {
        notice("Tokens   ↑ " + part.tokens.input + "   ↓ " + part.tokens.output)
      }
    }
  }
  async function send(text: string) {
    busy = true
    prompt()
    try {
      const result = await client.session.prompt(
        {
          sessionID,
          agent,
          model,
          variant,
          parts: [{ type: "text", text }],
        },
        { throwOnError: true },
      )
      const error = result.data.info.error
      if (error) {
        queue.length = 0
        notice("Turn failed · " + error.name + " · check /model or use /login for LingModel")
        return
      }
      for (const part of result.data.parts) {
        if (part.type === "text" && part.text.trim()) notice(part.text.trim())
      }
    } catch {
      queue.length = 0
      notice("Could not complete the request. Check your connection and model.")
    } finally {
      busy = false
      permission = undefined
      const next = queue.shift()
      if (next && !abort.signal.aborted) void send(next)
      else if (!abort.signal.aborted) prompt()
    }
  }

  async function handle(line: string) {
    const [cmd, ...args] = line.split(/\s+/)
    if (line === "/allow" || line === "/deny") {
      if (!permission) return print("No pending permission.")
      await client.permission.reply(
        { requestID: permission, reply: cmd === "/allow" ? "once" : "reject" },
        { throwOnError: true },
      )
      permission = undefined
      return
    }
    if (cmd === "/help")
      return print(help + "\nEnter a follow-up to queue it. /cancel clears the queue and stops the running turn.")
    if (cmd === "/cancel") {
      queue.length = 0
      if (busy) await client.session.abort({ sessionID }, { throwOnError: true })
      return
    }
    if (busy && cmd.startsWith("/") && cmd !== "/queue") return print("Wait for this turn or use /cancel.")
    if (cmd === "/login") {
      await signIn((url) => print("Open this link on this computer:\n" + url))
      await client.instance.dispose({}, { throwOnError: true })
      model = { providerID: "lingmodel", modelID: "lingmodel-standard" }
      return print("Signed in to LingModel.")
    }
    if (cmd === "/sessions") {
      const data = await client.session.list({ directory: input.cwd, limit: 50 }, { throwOnError: true })
      const list = data.data.filter((s) => !s.parentID && s.directory === input.cwd)
      choices = list.map((s) => s.id)
      list.forEach((s, i) => print((s.id === sessionID ? "* " : "  ") + (i + 1) + "  " + s.title))
      if (!list.length) print("No sessions in this directory.")
      return
    }
    if (cmd === "/switch" || cmd === "/new" || cmd === "/fork") {
      const id =
        cmd === "/switch"
          ? choices[Number(args[0]) - 1]
          : cmd === "/fork"
            ? (await client.session.fork({ sessionID }, { throwOnError: true })).data.id
            : (await input.create(model)).id
      if (!id) return print("Use /sessions first, then /switch N.")
      const history = (await client.session.messages({ sessionID: id, limit: 10 }, { throwOnError: true })).data
      const session = (await client.session.get({ sessionID: id }, { throwOnError: true })).data
      sessionID = id
      show()
      for (const m of history) {
        if (session.revert && m.info.id >= session.revert.messageID) break
        for (const p of m.parts) if (p.type === "text" && !p.synthetic) print(m.info.role + " · " + p.text)
      }
      return
    }
    if (cmd === "/undo" || cmd === "/redo") {
      const session = (await client.session.get({ sessionID }, { throwOnError: true })).data
      const history = (await client.session.messages({ sessionID }, { throwOnError: true })).data
      const messageID = revertTarget(
        history.map((m) => m.info),
        session.revert?.messageID,
        cmd,
      )
      if (messageID === undefined) return print("Nothing to " + cmd.slice(1) + ".")
      if (messageID === null) await client.session.unrevert({ sessionID }, { throwOnError: true })
      else await client.session.revert({ sessionID, messageID }, { throwOnError: true })
      return print(cmd.slice(1) + " complete. Review your working tree for file changes.")
    }
    if (cmd === "/model" && !args.length) return print(model ? model.providerID + "/" + model.modelID : "default model")
    if (cmd === "/models" || cmd === "/model") {
      const providers = (await client.config.providers({}, { throwOnError: true })).data.providers
      const ids = providers.flatMap((p) => Object.keys(p.models).map((m) => p.id + "/" + m))
      if (cmd === "/models") return print(ids.filter((id) => id.includes(args[0] ?? "")).join("\n"))
      if (!ids.includes(args[0])) return print("Use /models to find a provider/model.")
      const [providerID, ...rest] = args[0].split("/")
      model = { providerID, modelID: rest.join("/") }
      return print("Using " + args[0])
    }
    if (cmd.startsWith("/") && cmd !== "/queue") return print("Unknown command. Type /help.")
    const text = cmd === "/queue" ? line.slice(6).trim() : line
    if (!text) return
    if (busy) {
      queue.push(text)
      return print("Queued · " + queue.length)
    }
    void send(text)
  }

  out.write("\x1b[?1049h")
  const restore = () => out.write("\x1b[0m\x1b[?1049l")
  process.once("exit", restore)
  rl.on("SIGINT", () => {
    queue.length = 0
    if (busy) void client.session.abort({ sessionID }).catch(() => undefined)
    else rl.close()
  })
  try {
    show()
    void stream().catch(() => {
      if (!abort.signal.aborted) notice("Live updates disconnected. Use /cancel if a task stalls.")
    })
    if (input.initial) void send(input.initial)
    else prompt()
    for await (const line of rl) {
      const text = line.trim()
      if (["/quit", "/exit", "/q"].includes(text)) break
      if (text) await handle(text).catch(() => print("Command failed. Check /help or retry."))
      if (!busy || !text || text.startsWith("/") || queue.length) prompt()
    }
  } finally {
    abort.abort()
    rl.close()
    process.off("exit", restore)
    restore()
    if (busy) await client.session.abort({ sessionID }).catch(() => undefined)
  }
}
