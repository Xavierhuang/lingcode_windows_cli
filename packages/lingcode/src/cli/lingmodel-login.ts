import open from "open"
import { Effect } from "effect"
import { Auth } from "@/auth"
import { cmd } from "./cmd/cmd"
import { UI } from "./ui"

export function beginLogin(timeout = 120_000) {
  const session = crypto.randomUUID()
  const result = Promise.withResolvers<string>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      const key = url.searchParams.get("token") ?? ""
      if (
        request.method !== "GET" ||
        request.headers.get("host") !== "127.0.0.1:" + server.port ||
        url.pathname !== "/" ||
        url.searchParams.get("session") !== session ||
        !/^lcat_[A-Za-z0-9_-]{8,256}$/.test(key)
      )
        return new Response("Invalid sign-in callback", { status: 400 })
      result.resolve(key)
      return new Response("Return to your terminal to confirm LingCode sign-in. You can close this tab.", {
        headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", Connection: "close" },
      })
    },
  })
  const page = new URL("https://lingcode.dev/cli-token.html")
  page.searchParams.set("session", session)
  page.searchParams.set("redirect", server.url.href)
  const timer = setTimeout(
    () => result.reject(new Error("LingModel sign-in timed out. Run lingcode login to retry.")),
    timeout,
  )
  const token = result.promise.finally(() => {
    clearTimeout(timer)
    void server.stop()
  })
  return { url: page.href, token }
}

export async function signIn(show: (url: string) => void, browser = true) {
  if (process.env.OPENCODE_AUTH_CONTENT || process.env.LINGCODE_CLI_TOKEN?.trim()) {
    throw new Error("Clear LINGCODE_CLI_TOKEN and OPENCODE_AUTH_CONTENT before using browser sign-in.")
  }
  const flow = beginLogin()
  show(flow.url)
  if (browser) void open(flow.url).catch(() => undefined)
  const key = await flow.token
  await Effect.runPromise(
    Effect.gen(function* () {
      const auth = yield* Auth.Service
      yield* auth.set("lingmodel", { type: "api", key })
    }).pipe(Effect.provide(Auth.defaultLayer)),
  )
}

export const LoginCommand = cmd({
  command: "login",
  describe: "sign in to LingModel with your browser",
  builder: (yargs) =>
    yargs.option("browser", {
      type: "boolean",
      default: true,
      describe: "use --no-browser to open the sign-in URL manually",
    }),
  handler: async (args) => {
    await signIn((url) => UI.println("Open this link on this computer to sign in:\n" + url), args.browser)
    UI.println("Signed in to LingModel. Run lingcode tui --provider lingmodel to start.")
  },
})
