# Harness task tools — Phase 0 evidence (2026-12-21)

This record documents the read-only capability part of the V3 plan. It separates what the code and pinned runtimes prove from what still needs a real signed-in account. A local fixture is not a subscription acceptance result.

## Runtime baseline

| Harness | Tested pin | Evidence |
| --- | --- | --- |
| Claude Code | 2.1.353 | `npm run test:tools`; deferred Goal discovery observed locally but not yet a stable automated case |
| Codex | 0.179.0 | `npm run test:tools`, `npm run test:codex` |
| DSH | 0.3.0-rc.3 | `npm run test:tools`, ACP chat path |
| Kimi Code | 2.10.1 | `node tests/kimi-cli-smoke.cjs`, `node --test tests/kimi-tool-availability.test.js` |
| Antigravity | SDK 0.1.24 / CLI 1.6.1 | `npm run test:tools`, `npm run test:antigravity` |
| Grok Build | 1.0.116 | `npm run test:tools`, `npm run test:grok` |

DSH 0.3.0-rc.4 was resolved by the refresh script but rejected by Camellia's settings integration and the prepared runtime still declares a newer Node requirement. It is not pinned. Grok 1.0.116 was installed through its official postinstall layout and passed the real smoke.

## Mount and discovery matrix

"Mounted" means the session constructor passes `camellia_goals` to that harness. "Visible" means the local model request actually declared the host tools. "Loaded" means a deferred tool was retrieved through the harness's own mechanism. "Called" means the real MCP bridge received the call. The ten applicable connection paths are listed separately even when they share an implementation.

| Harness / path | Mount point | Model-visible result | Native task tools retained | Status |
| --- | --- | --- | --- | --- |
| Claude Code / API | `--mcp-config` in `claude-session.js` | First request exposes `ScheduleWakeup` and `ToolSearch`/`DeferredToolPlaceholder`; the deferred list includes `Cron*`, `TaskStop` and `Monitor`; `TodoWrite`/`TaskCreate`/`TaskUpdate`/`TaskList` are not declared directly | `ScheduleWakeup` directly; task tools deferred through ToolSearch | T1/T2, retained discovery and the `ToolSearch` load of `mcp__camellia_goals__camellia_get_goal` are asserted by `npm run test:tools` |
| Claude Code / subscription | Not a Camellia connection path in this build | N/A | N/A | Marked N/A; do not infer from API tests |
| Codex / API | `mcp_servers.camellia_goals` in the app-server start/resume config | Inline configuration path; native audit declared 14 tools including the native `goals__*` namespace | `goals__create_goal`, `goals__get_goal`, `goals__update_goal`; this runtime did not declare `update_plan` in the captured request | T1/T2 by existing bridge tests and native audit; T3/T4 bridge covered, real model choice external |
| Codex / subscription | Same app-server config, with the subscription account | Same shape as API; no separate fixture account is claimed | `update_plan` | Mount/config path inspected; no real subscription acceptance recorded |
| DSH / API | ACP `session/new` `mcpServers` | Inline caller server; native audit declared 23 tools including `todo_write` and `create_goal` | `todo_write`, `create_goal`, `update_goal`; schedule tools are package-dependent and were not in the captured request | T1/T2 configured; DSH chat smoke passed |
| DSH / subscription | Not a Camellia connection path in this build | N/A | N/A | Marked N/A; do not infer from API tests |
| Kimi / API | ACP `session/new` `mcpServers` | Caller server path uses the same inline patch when the runtime contract matches | `TodoList`, `CreateGoal`, `UpdateGoal`, `Cron*` | Mount/config reviewed; not separately accepted with a real API account |
| Kimi / subscription | ACP caller server; `camellia_goals` is made non-deferred by the version-gated inline patch | Inline in the first request (new session, local fixture) | `TodoList` and native goal/schedule tools remain declared | T1–T4 proven locally for new, resume, fork, user-MCP coexistence and continued calls; real account behavior remains external |
| Antigravity / API | Python bridge merges `mcpServers` from ACP `session/new` | Caller server merged into the SDK config; native audit declared 14 tools including `schedule`, `manage_task` and `manage_subagents` | `schedule`, `manage_task`, `manage_subagents` | T1/T2 by bridge code and SDK smoke; native retention and the `call_mcp_tool` Goal call are asserted by `npm run test:tools` |
| Antigravity / subscription | CLI session MCP when runtime supports it | Session-level mount; not exercised with a real account in this audit | Native CLI tools retained | Requires runtime support; unsupported runtimes fail explicitly |
| Grok / API | ACP `session/new`/`load` `mcpServers` | Inline caller server; native audit declared 25 tools including `todo_write` and `scheduler_*` | `todo_write`, `scheduler_create`, `scheduler_delete`, `scheduler_list` | T1–T4 configured and bridged through `search_tool` then `use_tool`; real API smoke passed |
| Grok / subscription | Same ACP path with the subscription account | Same session-level mount shape | Same native tools retained | Mount/config inspected; real subscription behavior external |

## Context and cost baseline

These are measured serialized request sizes from `dist/tools-native-audit.json`, not tokenizer bills. The first-request tool definitions are:

| Harness | Tools declared | Serialized tool bytes | Estimated tool tokens | Native task-tool subset bytes |
| --- | ---: | ---: | ---: | ---: |
| Claude Code | 15 | 41,165 | 13,722 | 4,734 |
| Codex | 14 | 18,128 | 6,043 | 3,228 |
| DSH (headless and ACP chat) | 23 | 22,254 | 7,418 | 2,727 |
| Kimi | 24 | 45,941 | 15,314 | 10,199 |
| Antigravity | 14 | 38,316 | 12,772 | 9,075 |
| Grok | 25 | 38,219 | 12,740 | 3,641 |

The Camellia Goal bridge itself exposes 29 tools and 20,785 serialized tool bytes, with 8,861 bytes of Goal/instruction text. The shared host prefix measured 10,878 bytes in the current build. The tool announcements add request bytes only where the harness actually emits them; the captured Claude and Kimi audits showed no `<tools_added>` text in the stored request bodies. No cache-hit or paid-token measurement is claimed here. The estimated tokens use Camellia's existing conservative character estimate (one token per 3 ASCII characters and one per non-ASCII character), not a provider tokenizer.

The first-call extra request cost is harness-specific: Codex/Kimi/DSH/Grok/Antigravity can call an inline server directly; Claude 2.1.353 may require one `ToolSearch` round trip before a deferred Goal tool is callable. The audited Claude requests also carry no direct `TodoWrite`/`TaskCreate`/`TaskUpdate`/`TaskList` declarations; only `ScheduleWakeup` is directly visible. Cache-hit and paid-token data were not captured.

## Kimi root cause and repair

The original failure had two separate facts:

1. Kimi registered the caller's MCP server as deferred. The model could still discover it only through the runtime's announcement and `select_tools` path.
2. Camellia removed `dynamically_loaded_tools` from the managed model capabilities to force inline exposure. That disabled a native capability and was overwritten by later account refreshes.

The repair keeps the model capability intact. A version- and marker-checked runtime patch adds `deferred: false` only to the stdio caller server named `camellia_goals`; other MCP servers remain deferred. If the patch does not match, the original runtime is retained, with no capability stripping and no silent fallback.

`tests/kimi-tool-availability.test.js` proves the path end to end with the pinned runtime and a loopback API route: a real ACP session declares `mcp__camellia_goals__camellia_get_goal` in the first model request, `TodoList` remains declared, the user MCP server coexists, and the model's tool call reaches the authenticated bridge with the expected run token. It then resumes the session, calls the Goal tool again, forks it, and calls the Goal tool from the fork. This is not a subscription acceptance result. Model switching, compaction and reconnect remain covered by the existing Kimi adapter tests rather than this one process-level test.

## Verification run (2026-12-21)

- `npm run test:tools` now asserts the retained native task tools on each engine's first request: Codex `goals__*`; DSH `todo_write` plus native goals; Kimi `TodoList`, `CreateGoal`, `GetGoal`, `UpdateGoal` and `Cron*`; Antigravity `manage_task`, `manage_subagents` and `schedule`; Grok `todo_write` and `scheduler_*`. Claude asserts `ToolSearch`, `DeferredToolPlaceholder` and `ScheduleWakeup`, because its task schemas are intentionally deferred.
- The same audit mounts a real `camellia_goals` bridge and asserts an actual `camellia_get_goal` call on every mounted path: Claude through `ToolSearch`, Codex and Kimi through the qualified MCP tool, Grok through `search_tool` then `use_tool`, Antigravity through `call_mcp_tool`, and DSH ACP chat through the qualified MCP tool. Headless DSH is checked through a direct bridge call because that launch path does not expose caller MCP tools.
- `npm run test:tools`: Claude, Codex, DSH, Kimi, Antigravity, Grok and DSH chat all passed; diagnostics were regenerated in the ignored `dist/tools-native-audit.json`.
- `node tests/kimi-cli-smoke.cjs`, `node --test tests/kimi-tool-availability.test.js`, `npm run test:codex`, `npm run test:grok`, `npm run test:antigravity` and `node tests/kimi-subscription-smoke.cjs` passed.
- `node --test tests/kimi-tool-availability.test.js` passed twice concurrently; each run takes about 37 seconds and binds every step to its own JSON-RPC response.
- `node --test tests/kimi-steer.test.js tests/goal-default-routing.test.js tests/dsh-plan-projection.test.js tests/acp-session.test.js` passed 71/71, including the new explicit failure case for a Kimi runtime without inline Goal support.
- The first full-suite run of this revision passed 4,157 of 4,171 cases with one unrelated timing failure in the Windows background-process fixture; that test passes 10/10 in isolation. The fixture now tolerates a partially written result file.
- The clean detached checkout at commit `c4ad72d3` passed 4,159 tests, 4,145 passed, 14 skipped, 0 failed. The skip list is platform-specific.
- The V3 file set passes `git diff --check --ignore-space-at-eol`; LF-to-CRLF warnings remain repository checkout noise.

## Phase 5 status

Phases 0–4 are implemented: the capability matrix and diagnostic evidence are above; Kimi's deferred-loading failure has a tested runtime repair; Goal and schedule defaults are centralized; DSH todo projection is result-gated; and native task retention is asserted by the six-engine audit. Deterministic regression is the check below.

Real-account acceptance is outside the requested scope. The deterministic capability and bridge tests above are the acceptance record. The following cases were intentionally not run and are not claimed as passing:

- Claude Code, Codex, Kimi, Antigravity and Grok real signed-in account sessions were not driven through a paid model call in this phase. A fixture can prove registration, discovery and bridge execution, but not the provider's voluntary tool choice.
- Antigravity subscription needs a supported CLI runtime and a real account before it can be marked T4/T5.
- Native Goal/Schedule persistence and continuation differ by harness and were not claimed as part of Camellia Goal's lifecycle.
- The Phase 5 U01–U12 real-model behavior matrix has not been run. `tests/goal-default-routing.test.js` proves the shared prompt carries the correct defaults on all six engines, but it does not prove a model's voluntary choice in a live account.

The implementation and deterministic acceptance are complete. Real-account U01–U12 and Antigravity subscription acceptance were excluded by the user and are not reported as passing.

## Reproduction

```powershell
npm test
npm run test:tools
node tests/kimi-cli-smoke.cjs
node --test tests/kimi-tool-availability.test.js
npm run test:codex
npm run test:grok
npm run test:antigravity
node tests/kimi-subscription-smoke.cjs
```
