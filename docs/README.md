# Documentation

Start with the [English README](../README.md) or [Simplified Chinese README](../README.zh-CN.md). The two READMEs provide the same short product overview; the guides and records below are in English.

## Use Camellia

| Guide | Covers |
| --- | --- |
| [Configuration](configuration.md) | Providers, accounts, same-model routing, settings, usage, and data locations. |
| [SSH workspaces](ssh-workspaces.md) | Linux workspaces reached through OpenSSH, Codex API execution, and current limits. |
| [Android](../android/README.md) | Native app, local chat, remote pairing, attachments, build, and tests. |
| [HarmonyOS](harmonyos.md) | Native ArkTS Android-parity mobile app plan for HarmonyOS 7 and Pura X View. |
| [Desktop remote access](remote-access.md) | Embedded Tailnet, device approval, protocol, security, and discussion controls. |
| [Conversation control](conversation-tools.md) | Child conversations and device-wide read-only history tools. |
| [Conversation work panel](conversation-work-panel.md) | Desktop subtasks/artifacts, mobile child pages, active forks, and engine limits. |
| [Background computer use](computer-use.md) | Opt-in web/native task control, isolated web runtime, background-only delivery, stop and takeover. |
| [Project preview browser](design/project-browser.md) | Shared localhost preview, same-tab Agent actions, page annotations and verification results. |
| [Goals](goals.md) | Natural-language goals, revisions, continuation and independent completion checks. |
| [Scheduled checks](scheduled-tasks.md) | Natural-language scheduling, recovery, and task scope. |
| [File finding](file-find.md) | `/find`, recent files, name/content search, and phone downloads. |
| [Attachments](attachments.md) | `/attach`, current-conversation artifacts, and cross-conversation handoffs. |
| [Attachment references](attachment-references.md) | Optional inline labels, draft renumbering, file previews, and engine prompts. |
| [Artifact previews](artifact-previews.md) | File cards and desktop preview behavior. |
| [Storage maintenance](storage-maintenance.md) | Manual cleanup and protected data. |
| [Runtime troubleshooting](troubleshooting-runtimes.md) | Engines missing or failing to launch. |
| [Development](development.md) | Code layout, runtime preparation, testing, and packaging. |
| Engine runtimes | [DSH](engines/deepseek-harness.md), [Codex](engines/codex.md), [Kimi](engines/kimi.md), and [Antigravity](engines/antigravity.md). |

## Design and implementation records

These explain current structures and past decisions. Check the guide and current code before using a dated record as a product claim.

| Area | Records |
| --- | --- |
| Shared chat and context | [Shared conversations](design/shared-conversations.md), [native model bindings](design/model-switch-segments.md), [native editing and forks](design/native-conversation-history.md), [context capacity](design/context-capacity.md), [context management roadmap](design/context-management-roadmap.md). |
| Official web surfaces | [DeepSeek/Kimi embedding, isolated sign-in, independent history and layout repair](design/web-surface.md). |
| Project preview | [Shared localhost tabs and page annotations](design/project-browser.md). |
| Discussion groups | [Coordinator design](design/group-chat-discussion.md), [implementation and acceptance](design/group-chat-implementation-plan.md), [rich interaction](design/group-chat-rich-interaction-plan.md), [capability and isolation audit](design/group-chat-capabilities.md). |
| Engines and settings | [Unified settings](design/unified-settings.md), [harness integration](design/harness-integration.md), [provider balances](design/provider-balances.md). |
| External chat channels | [Feishu channel plan](design/feishu-channel.md): bot binding, long-connection lifecycle, conversation mapping, rich messages, approvals, security and staged acceptance. |

## Dated investigations

- [Native harness tool calls](harness-tools-audit-2026-09-16.md), [Phase 0 task-tool evidence](harness-task-tools-phase0-2026-12-21.md), and the [WBL API connectivity record](wbl-api.md).
- [v1.0.1 release note](releases/v1.0.1.md) and [v0.1.0 release note](releases/v0.1.0.md).

`images/` contains current README screenshots captured from the renderer with local demonstration data. Run `python scripts/capture-readme-screenshots.py` from the repository root with Playwright and Chromium installed to regenerate them. Ignored `images/local/` reference captures are not part of the public documentation.
