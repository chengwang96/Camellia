# Kimi Code runtime

Official runtime: [MoonshotAI/kimi-code](https://github.com/MoonshotAI/kimi-code), MIT.
This workbench pins `@moonshot-ai/kimi-code` to **2.10.1** and talks to its ACP stdio server.
The shared conversation adapter adds version-checked bridges to native undo and mid-turn steering;
see [native conversation history](../design/native-conversation-history.md). Steering uses the same image conversion as a normal ACP prompt, confirms the native turn before acknowledging the instruction, and records accepted instructions in both native and portable history.

Kimi is an optional download. Choose it on the home screen or in Settings → Engine Settings,
or run `npm run setup:kimi` from source. Root dependency installation does not download it.
Use Node.js 24.15+ with Git Bash on Windows or
the native shell on macOS. Apple Silicon builds use ARM64 Node.js. Optional TUI clipboard/PTY
packages are omitted; ACP uses the runtime's own filesystem and shell tools.
No global npm install is needed. Desktop packages include only the download manifest;
the selected runtime is installed under application data and reused across launches.
An update is installed only after the candidate passes the ACP compatibility check in a
separate staging directory. If the check fails, Camellia keeps the current runtime and
shows the rejected version, the still-active version and the failure reason in Engine
Settings. A known-incompatible release is marked as blocked and does not offer a retry;
transient failures keep the retry action. The failure state follows the installation, so
changing the runtime or completing a later update clears it. Registry, download and
Windows directory-lock errors are retried without weakening the compatibility gate.

For API mode, `KIMI_CODE_HOME` points to `<Electron userData>/kimi-code`. Its generated
`config.toml` retains native preferences from the globally managed Kimi config, plus only the selected model and the local router address with
a placeholder token. MCP servers are synchronized too; transcripts stay isolated. Configure real API credentials in the workbench. A runtime
restart reapplies the workbench model, permission and thinking selection.

Subscription mode uses a separate `<Electron userData>/kimi-subscription` home.
Camellia invokes the official `kimi login --region mainland-cn|global` device
flow when the user clicks Sign in. The CLI owns token persistence, refresh and
ACP logout. Native OAuth model metadata and search services remain in this
home; API provider overrides and API secondary models are excluded. Account
verification uses ACP authenticate and a temporary empty session, which is
deleted afterward. No model prompt is sent during verification. The account
panel exposes only public models and the pending authorization code/link.
Existing sessions retain their API or subscription home when the new-session
connection setting changes. An external CLI login is not imported.

Native Kimi transcripts remain in this isolated home. `<userData>/kimi-history`
contains a display cache, used to browse history even when the router is offline.
Existing sessions retain their execution directory. Create a new
session to use another workspace. Removing a sidebar workspace retains all
sessions, their original execution directories and files.

For subscription sessions, the ACP bridge also exposes Kimi's native title
service. Camellia keeps an immediate provisional title, then adopts a
model-generated native title from the visible request while the first turn is
running. If early generation is unavailable, Camellia retries from the completed
first turn. This path uses the signed-in Kimi account and does not require an API
route; if native generation is unavailable, the shared API-route naming fallback
still applies.

Runtime permission IDs follow the engine toggles: `default` = manual, `plan` =
planning, `yolo` = ask when needed, `auto` = never ask. The workbench follows
the engine and CLI flag behavior. Thinking controls appear only when ACP advertises
them for the selected model. In API mode the configurable context window
defaults to 131072 tokens; set it to the actual limit of the selected model.
Subscription context limits come from the account's official model metadata.

Composer generation speed uses Kimi's native per-step `usage.output` token count
and first-token-to-settled-stream duration (`llmStreamDurationMs`), the same
decode window the CLI reports as TPS. The runtime forwards each completed step
over ACP and seeds the session total from `agents/main/wire.jsonl` when resuming,
so prompt latency, tool execution and inter-step idle time stay out of the
average. The standard ACP `usage_update` remains the separate context-occupancy
sample.
