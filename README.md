<p align="center">
  <a href="https://lingcode.dev">
    <strong>LingCode CLI v2</strong>
  </a>
</p>
<p align="center">Cross-platform AI coding agent for Linux + Windows.</p>

---

## What this is

LingCode v0.9.x is the **Linux and Windows** build of the `lingcode` CLI.
On macOS, `lingcode` is a separate Swift binary that integrates with the
LingCode.app IDE over Unix-socket IPC — that's a different codebase, in
`../LingCodeCLI/`. This codebase (LingCodeCLIv2) is forked from
[opencode](https://github.com/sst/opencode) (MIT) and stripped down to
the CLI feature set we need: multi-provider chat, tools, MCP, HTTP serve,
ACP, and the lingcode-specific provider profiles (LingModel, GLM/z.ai,
Moonshot, plus the 13 OpenAI-compat providers opencode already ships).

Forked at opencode commit `<see UPSTREAM.md>`, fork date 2026-05-17.
License: MIT (LICENSE preserved upstream attribution).

## Install (end-user)

### Linux

```sh
curl -fsSL https://lingcode.dev/install-cli.sh | sh
```

Detects glibc vs musl, downloads the right Bun-compiled binary, drops the
symlink at `~/.local/bin/lingcode`. Reopen your shell or `source ~/.bashrc`
to pick up the PATH change if it wasn't already configured.

### Windows

```powershell
$file = Join-Path $env:TEMP "install-cli.ps1"
Invoke-WebRequest -UseBasicParsing https://lingcode.dev/install-cli.ps1 -OutFile $file
$sig = Get-AuthenticodeSignature -LiteralPath $file
if ($sig.Status -ne "Valid" -or !$sig.TimeStamperCertificate -or
    $sig.SignerCertificate.GetNameInfo("SimpleName", $false) -ne "lingcode") {
    throw "Invalid LingCode installer signature"
}
& $file
```

Installs to `%LOCALAPPDATA%\Programs\lingcode\`, adds it to the User PATH,
broadcasts a settings-change event so new terminals see the change without
reboot. Starting with v0.9.0-rc23, the PowerShell installer and the three
Windows executables carry timestamped Authenticode signatures from `lingcode`.
The installer verifies the extracted executable before replacing your existing
CLI. It refuses unsigned releases, including rc22. Use `SHA256SUMS` on the
release page to check the ZIP files.

### macOS

Don't use this codebase. The Mac CLI ships separately from `LingCodeCLI/`
in this repo, with full LingCode.app integration. Run the Mac installer:

```sh
curl -fsSL https://lingcode.dev/install-cli.sh | sh    # same script, branches on OS
```

## Quickstart

```sh
# Sign in to one or more providers (browser-based for OAuth, paste-token for API keys)
lingcode providers login

# Headless one-shot
lingcode run "explain this directory"

# Interactive TUI
lingcode

# HTTP server (bearer-token gated)
lingcode serve

# Agent Client Protocol server (for IDE integrations)
lingcode acp
```

For **LingModel** (the managed lingcode.dev provider, free + Pro tiers):

```sh
lingcode login
lingcode tui --provider lingmodel
lingcode run --provider lingmodel "ping"
```

Sign in with your browser on the same computer. If you work over SSH, use
`lingcode providers login` for manual token entry. In a local session,
`/login` renews your LingModel credentials.

In a trusted Git project, start `lingcode tui` on either platform. Try this in
a fresh session, waiting for the worker to finish before applying its changes.

```text
/bg Add a regression test for the parser
/switch 2
/diff
/switch 1
/apply 2
```

Up to three background sessions can work in separate temporary copies. Use
`/sessions` to find their numbers, Tab to cycle, and `/path` to check the
current directory. `/diff` previews the last turn. `/apply N` brings in all
changes since the last successful apply. If any affected file has changed in
your project, the entire apply stops. `/undo` and `/redo` include applied edits.

Copies include dirty and untracked files. Ignored files, links and files over
8 MiB are excluded, with a 256 MiB checkpoint limit. Commands retain your
system permissions. Apply changes before quitting to keep them.

Use `/new` or `/fork` for project chats. Enter steers active work, `/queue TASK`
requests a follow-up turn and `/cancel` stops the task and clears its queue.
Bare `lingcode` keeps the Linux session picker and the Windows classic prompt.

Run `lingcode upgrade` to update. If an older Linux build cannot detect your
installation, rerun the official Linux installer above.

LingModel exposes a single model: `lingmodel-standard`. (All requests resolve
to the managed upstream server-side — the former pro/advanced/fast tiers were
identical and have been consolidated.)

## Build (developer)

Requires Bun 1.3+. From a fresh clone:

```sh
bun install                                     # postinstall fetches opentui native variants
bun run --cwd packages/lingcode dev --help      # boots in dev mode (no compile)

# Cross-platform binaries (12 targets — darwin/linux/windows, x64/arm64, glibc/musl)
cd packages/lingcode
bun run script/build.ts --skip-embed-web-ui --skip-install
```

Output lands in `packages/lingcode/dist/lingcode-<os>-<arch>{,-musl}/bin/lingcode{,.exe}`.

For the ship pipeline (zip + rsync to lingcode.dev), see scripts in
[`../../LingCode-main-2/scripts/`](../scripts/) once they're wired for v2.

## What's NOT here (Mac feature gaps)

The Mac Swift CLI has these and the v0.9.x Linux/Windows CLI doesn't yet:

- `lingcode build "..."` — Cosine/Genie-style autonomous bootstrap
- RTK (Rust Token Killer) — transparent bash command rewriting for token savings
- LingCode.app IPC integration — Mac-only by definition; not coming to Linux/Windows
- App icon generator, embedded simulator, Xcode-project generator — Mac-only

Recently brought to parity on Linux/Windows (see `PARITY.md`):

- `lingcode-memory` tools — `memory_save` / `memory_remove` / `skill_propose` / `session_search`, file-backed (no IPC)
- Tier-aware 402 UX — the LingModel proxy's quota 402 now surfaces actionable, vendor-neutral copy
- Auth parity — multi-account labels (`providers login --account`, `providers use`) + encrypted `providers export`/`import`
- Serve hardening — `Bearer` token auth, `serve --workspace-root` sandboxing, inline `serve --password`

These are tracked in `STATUS.md` (`## What's still NOT wired`).

## Architecture

This is a Bun monorepo. The packages that survive after the anti-feature
strip (12 deletions during the fork):

| Package | What it does |
|---|---|
| `packages/lingcode/` | The CLI itself. Subcommands, REPL, TUI |
| `packages/core/` | Agent runtime, filesystem, model catalog injection |
| `packages/llm/` | Provider abstraction (Anthropic, OpenAI, OpenAI-compat, etc.) |
| `packages/ui/` | TUI components (uses opentui-solid) |
| `packages/app/` | Embedded web UI (Bun-compiled into the binary as static assets) |
| `packages/plugin/` | Plugin loader and hooks |
| `packages/sdk/` | TypeScript SDK (consumed by external integrations) |
| `packages/script/` | Build pipeline (@lingcode-ai/script) |
| `packages/http-recorder/` | Test utility for recording HTTP interactions |

The 12 packages we deleted from upstream opencode are listed in STATUS.md.

## Contributing

Open PRs, bugs, feature requests at [github.com/Xavierhuang/LingCode](https://github.com/Xavierhuang/LingCode).

The `lingcode-cli-release` workflow builds and tests unsigned candidates.
Keep the draft private until all three Windows executables and the PowerShell
installer have valid, timestamped Authenticode signatures from `lingcode`.
Repack the Windows ZIPs with the verified executables, replace both sets of
download names, and regenerate `SHA256SUMS`. Publish after the signed executables
pass native tests. Deploy the exact signed `install-cli.ps1` bytes and the
new `cliv2-latest.json`, then run `verify-windows-installer.yml` to check both
fresh installs and upgrades. Any change to the script requires a new signature.

## Attribution

This codebase is a fork of [opencode](https://github.com/sst/opencode) by SST.
Upstream is MIT-licensed; we preserved the LICENSE file unchanged. Many of
the patterns here — the provider abstraction, the Effect framework usage,
the build pipeline — are theirs. We added the lingcode-specific provider
profiles, branding pass, telemetry heartbeat, and Windows/Linux distribution
packaging. See `UPSTREAM.md` for the exact commit we forked from and the
upstream-merge protocol.
