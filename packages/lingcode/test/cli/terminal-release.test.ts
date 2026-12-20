import { expect, test } from "bun:test"
import * as terminal from "../../src/cli/terminal"
import * as login from "../../src/cli/lingmodel-login"
import * as installation from "../../src/installation"

test("Linux updater recognizes the resolved official executable and the symlink", () => {
  expect(installation.isScriptInstall("/home/u/.lingcode/cli/bin/lingcode", "linux")).toBe(true)
  expect(installation.isScriptInstall("/home/u/.local/bin/lingcode", "linux")).toBe(true)
  expect(installation.isScriptInstall("/opt/unrelated/.lingcode/cli/bin/other", "linux")).toBe(false)
  expect(
    installation.isScriptInstall("C:\\Users\\A B\\AppData\\Local\\Programs\\LingCode\\lingcode.exe", "win32"),
  ).toBe(true)
})

test("model selection is shared by tui and run and never silently changes providers", () => {
  expect(terminal.resolveModel("lingmodel")).toBe("lingmodel/lingmodel-standard")
  expect(terminal.resolveModel("lingmodel", "lingmodel-standard")).toBe("lingmodel/lingmodel-standard")
  expect(terminal.resolveModel("other", "other/org/chat")).toBe("other/org/chat")
  expect(terminal.resolveModel(undefined, "vendor/model")).toBe("vendor/model")
  expect(terminal.resolveModel()).toBeUndefined()
  expect(() => terminal.resolveModel("other", "lingmodel/lingmodel-standard")).toThrow()
  expect(() => terminal.resolveModel("other")).toThrow()
})

test("undo and redo move by one user turn, redo the latest with unrevert", () => {
  const turns = [
    { id: "01", role: "user" },
    { id: "02", role: "assistant" },
    { id: "03", role: "user" },
    { id: "04", role: "assistant" },
  ]
  expect(terminal.revertTarget(turns, undefined, "/undo")).toBe("03")
  expect(terminal.revertTarget(turns, "03", "/undo")).toBe("01")
  expect(terminal.revertTarget(turns, "01", "/undo")).toBeUndefined()
  expect(terminal.revertTarget(turns, "01", "/redo")).toBe("03")
  expect(terminal.revertTarget(turns, "03", "/redo")).toBeNull()
  expect(terminal.revertTarget(turns, undefined, "/redo")).toBeUndefined()
})

test("loopback sign-in rejects unrelated requests, returns one token and closes", async () => {
  const flow = login.beginLogin(2500)
  const page = new URL(flow.url)
  expect(page.origin + page.pathname).toBe("https://lingcode.dev/cli-token.html")
  const url = new URL(page.searchParams.get("redirect")!)
  expect(url.hostname).toBe("127.0.0.1")
  url.searchParams.set("session", "wrong")
  url.searchParams.set("token", "lcat_example_123")
  expect((await fetch(url)).status).toBe(400)
  url.searchParams.set("session", page.searchParams.get("session")!)
  url.searchParams.set("token", "bad")
  expect((await fetch(url)).status).toBe(400)
  url.searchParams.set("token", "lcat_example_123")
  const result = await fetch(url)
  expect(result.ok).toBe(true)
  expect(await result.text()).not.toContain("lcat_")
  expect(await flow.token).toBe("lcat_example_123")
  await expect(fetch(url)).rejects.toThrow()
})

test("sign-in times out without a callback", async () => {
  const flow = login.beginLogin(25)
  await expect(flow.token).rejects.toThrow("timed out")
})
