# copilot-lsp-tester

Tooling for driving a **live [Roslyn](https://github.com/dotnet/roslyn) language server** (the
`Microsoft.CodeAnalysis.LanguageServer` host that powers the C# Dev Kit / VS Code C# extension)
interactively from a [GitHub Copilot CLI](https://github.com/github/copilot-cli) chat session.

It contains two complementary pieces:

| Item | Kind | What it does |
| ---- | ---- | ------------ |
| [`extensions/roslyn-lsp-tester`](extensions/roslyn-lsp-tester) | Copilot CLI **canvas extension** | Spawns a Roslyn language server built from any local repo/worktree, speaks the LSP wire protocol, buffers **every** frame in both directions, exposes agent-callable actions to send/await messages, and renders a clickable timeline (each request/response inspectable as raw JSON, plus a manual JSON send box). |
| [`skills/roslyn-lsp-control`](skills/roslyn-lsp-control) | Copilot CLI **skill** | Teaches the agent how to use the canvas: the initialize/initialized handshake, how to load projects/solutions, which signals mean "projects finished loading", how to compose feature requests, and how to read async logs/`$/progress`/diagnostics. |

The extension is the runtime; the skill is the know-how. Use them together.

## Layout

```
copilot-lsp-tester/
├── extensions/
│   └── roslyn-lsp-tester/        # canvas extension (entry point: extension.mjs)
│       ├── extension.mjs         #   action wiring + canvas registration
│       ├── instance.mjs          #   per-instance state, message buffer, lifecycle
│       ├── lspClient.mjs         #   low-level LSP client (spawn, framing, auto-respond, stderr capture)
│       ├── renderServer.mjs      #   per-instance HTTP server (state + SSE)
│       └── renderer.mjs          #   self-contained web UI (timeline, JSON detail, raw-send box, filters)
└── skills/
    └── roslyn-lsp-control/
        └── SKILL.md
```

This mirrors the on-disk layout under `~/.copilot/`, so installing is just a copy (see below).

## Requirements

- **GitHub Copilot CLI** with canvas-extension support.
- **.NET SDK** matching the Roslyn repo's `global.json`, with `dotnet` on `PATH`.
- A **built** Roslyn language server. The canvas runs an existing build — it does **not** build for you:
  ```
  dotnet build src/LanguageServer/Microsoft.CodeAnalysis.LanguageServer/Microsoft.CodeAnalysis.LanguageServer.csproj
  ```
  Output lands at
  `<repoRoot>/artifacts/bin/Microsoft.CodeAnalysis.LanguageServer/<Config>/<tfm>/Microsoft.CodeAnalysis.LanguageServer.dll`
  (e.g. `Debug/net10.0`). Use `dotnet build`, **not** publish.

## Install

### Extension

Copy the extension folder into your Copilot CLI extensions directory, then reload:

```powershell
# Windows
Copy-Item -Recurse -Force extensions\roslyn-lsp-tester $env:USERPROFILE\.copilot\extensions\
```

```bash
# macOS / Linux
cp -r extensions/roslyn-lsp-tester ~/.copilot/extensions/
```

Reload extensions (or restart the CLI). Confirm it loaded with
`list_canvas_capabilities(canvasId:"roslyn-lsp-tester")`.

> Alternatively, an agent can install it directly from this repo with the `install_extension` tool,
> pointing at `https://github.com/dibarbet/copilot-lsp-tester/tree/main/extensions/roslyn-lsp-tester`.

### Skill

Copy the skill folder into your Copilot CLI skills directory:

```powershell
# Windows
Copy-Item -Recurse -Force skills\roslyn-lsp-control $env:USERPROFILE\.copilot\skills\
```

```bash
# macOS / Linux
cp -r skills/roslyn-lsp-control ~/.copilot/skills/
```

## Quick start

From a chat session (the skill drives this for you, but the bare flow is):

1. `open_canvas(canvasId:"roslyn-lsp-tester", instanceId:"lsp1")`
2. `start_server { serverPath:"<repo root / worktree, or full dll path>", autoLoadProjects:true }`
3. `lsp_request { method:"initialize", params:{ processId:null, capabilities:{ workspace:{ configuration:true, workspaceFolders:true } }, workspaceFolders:[{uri:"file:///<ws>",name:"ws"}] } }`
4. `lsp_notify { method:"initialized", params:{} }`
5. `wait_for_message { method:"workspace/projectInitializationComplete", timeoutMs:600000 }`
6. Open a document and send feature requests (`textDocument/hover`, `definition`, `workspace/symbol`, …).
7. `get_messages` to read logs, `$/progress`, diagnostics, and `stderr` that arrive asynchronously.

> All file paths must be `file://` URIs. Notifications get no response; requests do (`lsp_request` waits).

## Canvas actions

| Action | Purpose |
| ------ | ------- |
| `start_server` | Resolve & spawn the server. `serverPath`/`repoRoot` may be a repo/worktree (searches `artifacts/bin`), an output dir, or a full `.dll` path. Options: `configuration`, `logLevel`, `autoLoadProjects`, `extensionLogDirectory`, `extraArgs`, `extensions`, `dotnetPath`, `cwd`, `autoRespond`. |
| `stop_server` | Clean `shutdown` + `exit` handshake, then stop the process. |
| `server_status` | Running state, pid, command line, exit info. |
| `lsp_request` | Send a client→server **request** and await the response. |
| `lsp_notify` | Send a client→server **notification** (no response). |
| `send_raw` | Send a verbatim JSON-RPC frame (full control / negative testing). |
| `respond_to_request` | Manually answer a server→client request (when auto-respond is off). |
| `get_messages` | Read the buffered timeline (filter by kind/method/direction/seq). Includes `stderr`. |
| `wait_for_message` | Block until a matching message arrives (e.g. project-load completion). |
| `clear_messages` | Clear the in-memory message buffer. |
| `help` | Print the cheat-sheet. |

By default the client **auto-responds** to server→client infrastructure requests
(`workspace/configuration`, `window/workDoneProgress/create`, `client/registerCapability`, …),
which is required for project load and progress to proceed.

## Notes

- The canvas captures the server's **stderr** (including unhandled exceptions) into the same timeline
  (`get_messages { kinds:["stderr"] }`); it is shown by default in the UI.
- One server per canvas instance; `start_server` replaces a running one. The message buffer persists
  across start/stop within an instance until `clear_messages`.
- See [`skills/roslyn-lsp-control/SKILL.md`](skills/roslyn-lsp-control/SKILL.md) for the full
  message-composition guide and gotchas.
