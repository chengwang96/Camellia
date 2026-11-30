# Feishu channel plan

Status: implementation complete through phase 3 reliability; automated
acceptance passing, live tenant acceptance pending. The local channel,
credential store, binding flow, text routing, native CardKit streaming,
approvals, question cards, queue controls, bidirectional media transfer,
bounded inbound downloads, rich posts, direct-chat-only access, durable
outbox/action stores, restart recovery and connection diagnostics exist and
are covered by tests.

Last reviewed: 2026-11-27.

## Goal

Let one person bind Camellia to their own Feishu enterprise self-built app, then
use its direct chat as a remote control surface for
selected Camellia conversations. The connection is outbound WebSocket traffic;
Camellia does not open a public callback port and does not need a separate
server.

This is a chat channel, not a VPN, remote desktop, or arbitrary network tunnel.
Feishu carries messages, cards, files, and approval actions. The Camellia
desktop still runs the engine and tools.

## Product shape

The first release is deliberately single-tenant:

- One Feishu app belongs to one Camellia installation.
- The app is created by the user in the user's own Feishu organization.
- Camellia stores the App ID and App Secret locally. Camellia never ships a
  shared app secret and never proxies another user's credentials.
- Only the explicitly bound Feishu user and direct chat can control Camellia.
- The direct chat is the only supported surface. Group messages are ignored.
- The feature is disabled until the user finishes setup and binding.

The expected user flow is:

1. Create an enterprise self-built app in the Feishu developer console.
2. Enable the bot capability and add the required scopes.
3. Subscribe to `im.message.receive_v1` over the long connection.
4. Subscribe to the new card callback `card.action.trigger` over the long
   connection.
5. Publish the app and make it available to the user.
6. Paste App ID and App Secret into Camellia.
7. Generate a short-lived bind code and send `/bind CODE` to the bot.
8. Use `/new`, ordinary text, `/status`, `/stop`, and approval cards from
   Feishu.

The setup is more involved than Tailscale pairing because Feishu requires an
application configuration. Camellia should guide the user with copyable
permission lists and exact console steps rather than hiding the process behind
an opaque "connect" button.

### Required scopes

Add these under **Permissions & Scopes** in the Feishu developer console, then
create and publish a new app version. A self-built app's admin must approve the
release before the scopes take effect.

| Scope | Needed for | Without it |
| --- | --- | --- |
| `im:message:send_as_bot` | Sending every reply, card, image and file as the bot. | Nothing can be delivered. |
| `im:message` or `im:message:readonly` | Downloading images, files and video the user sends to the bot. | Inbound attachments fail with `99991672`. |
| `cardkit:card:write` | Native CardKit streaming cards (`cardkit.v1.card.create`). | Camellia degrades to ordinary interactive cards; replies still work, only the token-by-token card effect is lost. |
| `application:bot.menu:write` | Writing the per-user bot menu. | The menu action fails; slash commands and the control card keep working. |

A `99991672` response means the app is missing one of the scopes above. The
error message names the missing scope and includes an apply link of the form
`https://open.feishu.cn/app/<app_id>/auth?q=<scope>&op_from=openapi&token_type=tenant`.
Camellia classifies this case explicitly instead of logging a raw 400: CardKit
degradation is recorded in diagnostics, shown in Settings, and re-probed on the
next reconnect so a newly granted scope takes effect without an app restart.

## Non-goals

- No personal WeChat support. Personal WeChat has no supported bot API.
- No multi-tenant SaaS service and no Camellia-hosted Feishu app.
- No arbitrary desktop file browser, shell, settings editor, or remote desktop.
- No custom JavaScript inside a Feishu card.
- No claim of full fidelity for every Camellia surface. Unsupported content
  falls back to text, code blocks, images, files, or links.
- No guarantee that a fully quit or sleeping computer receives messages. The
  host must be running.

## Verified constraints

These points were checked against the official Feishu documentation on
2026-11-27. They should be rechecked when implementation starts.

- Feishu long connection mode supports enterprise self-built apps. The client
  opens an outbound WebSocket connection, so no public callback URL or public IP
  is required.
- Events must be handled within 3 seconds or Feishu can retry. Work must be
  acknowledged quickly and processed asynchronously.
- Long connection delivery is cluster mode. If more than one client uses the
  same app, only one client receives an event. Using the same App ID and Secret
  on two Camellia installations can therefore steal events from one another.
- The new `card.action.trigger` callback supports long connection delivery.
  The old `card.action.trigger_v1` callback does not support long connection.
- Card callbacks must respond within 3 seconds. Card interactions have a
  limited update window; the documentation currently describes 14 days for
  updates and 30 days for callback interaction.
- Card streaming requires `streaming_mode: true`, `update_multi: true`, a
  monotonically increasing sequence, and an element that supports streaming.
  The card size limit is about 30 KB.
- Feishu message resources can be downloaded through the message resource API.
  The documented limit is 100 MB for a complete resource download, with range
  downloads for files above the single-request limit. Camellia should enforce a
  smaller channel limit and validate content before storing it.
- Feishu supports text, rich text, images, files, audio, video, cards, and
  interactive card buttons. Support differs by message type, client version,
  and app permissions.
- Free Feishu Basic currently permits a limited number of users and a monthly
  API quota. The exact current quota is a commercial detail, not a protocol
  guarantee. The implementation must show quota and rate-limit errors as
  actionable diagnostics instead of assuming unlimited use.

Official references:

- [Long connection events](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/event-subscription-guide/long-connection-mode)
- [Long connection callbacks](https://open.feishu.cn/document/event-subscription-guide/callback-subscription/step-1-choose-a-subscription-mode/configure-callback-request-address)
- [Card callbacks](https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/handle-card-callbacks)
- [Message content types](https://open.feishu.cn/document/server-docs/im-v1/message-content-description/create_json)
- [Message resource download](https://open.feishu.cn/document/server-docs/im-v1/message/get-2)
- [Card streaming text](https://open.feishu.cn/document/cardkit-v1/card-element/content)
- [Feishu plans](https://www.feishu.cn/service)

## Architecture

```text
Feishu client
    |
    v
Feishu cloud
    ^
    | outbound WSS long connection
    |
FeishuChannel (Camellia main process)
    |  event ledger, dedup, chat mapping, formatting, media
    |
    +--> ChannelCommandPort --> RemoteCommands --> SharedConversations
    |                              |                    |
    |                              |                    +--> engine, tools, files
    |                              +--> receipts, queue, approvals
    |
    +<-- RemoteReadModel snapshot and manager events
    |
    +--> Feishu cards, text, images, files, media uploads
```

No inbound listener is added. The existing Tailscale/LAN gateway remains
separate and is not exposed to Feishu. Feishu events never carry a Camellia
bearer token.

### Main components

| Component | Responsibility |
| --- | --- |
| `FeishuChannel` | Lifecycle, connect/disconnect, status, retry, logging, event fan-out. |
| `FeishuCredentialStore` | Encrypt App ID and App Secret with Electron `safeStorage`; never return the secret to the renderer. |
| `FeishuTransport` | Thin wrapper around the official SDK WebSocket client and OpenAPI client. Injectable for tests. |
| `FeishuEventRouter` | Normalize `im.message.receive_v1` and `card.action.trigger`; deduplicate; enforce allowlists. |
| `FeishuBindingStore` | Store the bound user, direct chat, and the one-time bind code. |
| `FeishuConversationMap` | Map a Feishu chat or thread to a Camellia conversation. |
| `FeishuCommandPort` | Create a channel principal and call `RemoteCommands` with the same validation, receipts, queue, and approval rules as a paired device. |
| `FeishuRenderer` | Convert Camellia output to text, cards, images, files, and video. Segment long output safely. |
| `FeishuMedia` | Upload outbound media; download inbound images and files; validate size, type, and checksum. |
| `FeishuActionStore` | Store opaque action IDs for approval buttons and short-lived choices. |
| `FeishuOutbox` | Persist pending card updates and message sends across a short restart. |

Suggested files:

```text
src/main/remote/feishu/
  channel.js
  credentials.js
  transport.js
  events.js
  bindings.js
  conversation-map.js
  command-port.js
  renderer.js
  media.js
  action-store.js
  outbox.js
  state.js
  index.js
```

The exact split can change during implementation. Keep pure formatting and
validation functions separate from SDK calls so they can be tested without a
Feishu account.

## Channel principal and command reuse

Do not create a second engine dispatcher. A Feishu message must eventually pass
through the same command semantics as an authorized phone:

- create a conversation;
- send a prompt;
- queue while busy;
- stop the current run;
- approve or deny one request;
- change model or thinking level when allowed;
- inspect queue, Goal, and scheduled-task state;
- fork, compact, find, and archive only where the existing command contract
  supports them.

The existing `RemoteCommands` path already implements these rules, including
receipts and stale-state checks. Add an internal channel principal with the
following logical shape:

```js
{
  id: 'feishu:<appId>:<openId>',
  name: 'Feishu',
  permission: 'control',
  auth: 'feishu',
  allWorkspaces: true,
  includeUnassigned: true
}
```

This principal is not a paired phone. It should not appear in the Mobile access
device list, should not have a bearer token, and should not be usable over the
Tailscale or LAN gateway. The preferred implementation is a small principal
adapter for `RemoteCommands`, not inserting a fake device into
`devices.json`.

Every command uses:

- the current channel `instanceId`;
- a stable request ID derived from the Feishu event or action;
- the current conversation sequence from `RemoteReadModel`;
- `payload.queue: true` when the conversation is busy and the user chose to
  queue.

The channel must never call an engine's private `send` method directly.

## Conversation mapping

Start with one active Camellia conversation per Feishu direct chat.

| Feishu key | Camellia value |
| --- | --- |
| Direct chat `chat_id` or bound `open_id` | One active conversation ID |
Commands:

- `/new` creates a fresh conversation in the configured workspace and engine,
  then makes it active for the chat.
- `/status` shows title, engine, model, running state, queue length, Goal
  state, and pending approvals.
- `/stop` stops the current run.
- `/help` shows the supported commands and the current binding.
- `/list` groups a bounded set of recent Camellia conversations by workspace,
  numbers them, and marks running turns. Numbers are assigned **after**
  grouping, so each workspace block runs 1, 2, 3… in printed order; numbering
  the reader's interleaved order first produced scattered indices (2, 4, 6…).
  Items use `N ·` rather than `N.` because Feishu renumbers Markdown ordered
  lists and drops the explicit index.
- `/open NUMBER` continues the conversation at that list position.
- `/history` shows the last 20 user/assistant messages of the active
  conversation, including a truncated in-flight answer when it has started.
- `/resume <id-prefix>` switches only when the prefix is unambiguous.
- `/models` lists the active harness's selectable models with subscription/API
  source and the current selection; `/model NUMBER` chooses one through the
  same settings validation as the desktop.
- `/harness` lists available harnesses; `/harness <name>` switches after the
  current turn stops.
- `/queue`, `/queue-remove N`, `/queue-edit N TEXT`, `/queue-pause` and
  `/queue-resume` operate on the shared desktop/mobile queue.
- Settings → Third-party integrations can verify the bot identity and send a
  test message to the bound direct chat.
- Streaming uses one card per turn with coalesced updates; image and file
  messages are stored in a channel-owned directory, and only referenced turn
  artifacts are uploaded back.

Ordinary text goes to the active conversation. If there is no active
conversation, create one using the configured defaults. Do not silently attach
a new Feishu message to an unrelated recent conversation.

The mapping file is bounded and versioned. On restart, the channel restores
only mappings that still point to existing, authorized conversations. A
deleted conversation produces a clear "conversation no longer exists" reply
instead of creating a duplicate.

## Inbound pipeline

1. Receive the Feishu event or card callback.
2. Return an acknowledgement immediately, before model work starts.
3. Normalize the event into an internal envelope:

   ```js
   {
     eventId,
     messageId,
     chatId,
     chatType,
     senderOpenId,
     messageType,
     text,
     media,
     receivedAt
   }
   ```

4. Check the durable event ledger for a duplicate. The ledger stores hashed
   message identities for 7 days, so a Feishu retry after a restart returns
   success without another engine turn.
5. Check the bound user and direct chat. An unbound sender receives no model
   response and no conversation details.
6. Reject any non-direct chat immediately. Group messages have no command,
   approval, or conversation path.
7. Download and validate media before calling the engine. Store it in a
   channel-owned directory with a bounded name, extension, and checksum.
8. Resolve or create the Camellia conversation.
9. Submit the command through `FeishuCommandPort`.
10. Place the conversation in the response subscriber set so the final answer
    and approval events are rendered back to the same chat.

The event ledger stores a hash of the event or message identity, not the full
message body. Retain entries for at least 7 days and cap the journal size.

### Input mapping

| Feishu input | Internal handling |
| --- | --- |
| Text | Trim, enforce the remote prompt limit, and send. Long text is split at block boundaries or attached as a text file. |
| Rich text `post` | Flatten paragraphs in order; convert links and code blocks; extract images and files separately. |
| Image | Download, sniff magic bytes, store, and pass an image attachment. JPEG, PNG, WebP, and GIF support is preferred. |
| File | Download within the channel limit and pass a file attachment. |
| Video | Download and pass as a file. Native video understanding depends on the selected engine. |
| Voice | Use Feishu's transcript when available. Do not promise audio transcription if the event has no text. |
| Sticker or emoji | Map to a short text marker or ignore. Do not send an empty prompt. |
| Card or unsupported message | Reply with a short explanation and ask for text or a supported file. |

The first implementation may reuse the existing remote attachment limits:
up to 20 files, 4 MiB per image, 10 MiB per file, and 32 MiB total. Raise the
limits only after the storage, memory, and engine paths have dedicated tests.
The Feishu API's larger download ceiling is not a license to load a 100 MB
buffer in the main process.

## Outbound pipeline

There are three output modes:

1. **Live card**: one card per active turn, updated while the engine streams.
2. **Final card or rich text**: the completed answer, with a stable message ID.
3. **Media messages**: images, files, and video sent after the text card, or
   embedded in a card where the client supports it.

### Live streaming card

- Create the card before or immediately after the turn starts.
- Use JSON 2.0 card structure, `streaming_mode: true`, and
  `update_multi: true`.
- Keep a fixed markdown element ID for the answer body.
- Send full text, not an append-only delta. The renderer decides what changed.
- Coalesce updates to at most one or two per second. Never send one request per
  model token.
- Increment a monotonic sequence for every card operation.
- When the card is being interacted with, card updates can be rejected. Pause
  streaming during an approval or form submission and resume after the
  callback is acknowledged.
- On a terminal card error, fall back to a normal text or rich-text message.
  Do not send the entire answer again if a partial card is already visible.

### Final output

Prefer a card for structured output and a rich-text `post` message for long
content that does not need buttons. Segment output on Markdown block
boundaries:

- headings and paragraphs;
- fenced code blocks;
- tables;
- lists;
- images and file references.

Each segment must stay below the Feishu content limit with room for JSON
escaping. Add a continuation marker such as `Part 2 of 3` only when more than
one message is necessary.

### Rich content matrix

| Camellia content | First implementation | Later fallback or enhancement |
| --- | --- | --- |
| Headings, lists, quotes, links | Native Markdown | None |
| Code blocks | Native fenced code block | Split long code into a file |
| Tables | Markdown table when it fits | Render as an image for wide or merged tables |
| Task lists, footnotes | Native where supported | Plain text fallback |
| Local images | Upload and use an image key or image message | Preserve alt text as a caption |
| Local video | MP4 upload and video message | Transcode non-MP4 only if a tested local tool is added |
| Files | Upload and send a file message | Link to the artifact when over the channel cap |
| Approval and choice | Interactive card buttons | Text form for free-form answers |
| KaTeX | Code/plain-text fallback in v1 | Server-rendered PNG in a later phase |
| Mermaid or arbitrary SVG | Code block or file | PNG rendering in a later phase |
| Interactive Camellia HTML | Static summary plus artifact link | No embedded JavaScript |
| Very large tables or dashboards | CSV or file attachment | Preview image |

Do not send arbitrary files that merely exist on the desktop. Only send
explicitly referenced artifacts or media from the active conversation, after
resolving them through the existing artifact rules. Sensitive paths must not
appear in logs or cards.

### Media upload

- Validate the file is inside the conversation's allowed artifact set or an
  explicitly embedded workspace path.
- Validate size, extension, and content type before upload.
- Images: upload and send `image_key`; do not put a raw local path in a card.
- Video: MP4 is the only guaranteed format in the first release. Other
  extensions are sent as files with a clear label.
- Files: upload with the correct file type and keep the original display name.
- Cache upload keys per turn so retries do not upload the same bytes again.
- If an upload fails, keep the text answer and report the failed attachment
  separately. Do not drop the whole reply.

## Approvals and interactive controls

Approval cards must be native Feishu cards with opaque action IDs. The card
must not carry a trusted `conversationId`, `runId`, or approval fingerprint in
plain text that the client could edit.

The flow is:

1. Camellia emits a pending approval event.
2. `FeishuActionStore` creates a random action ID with a bounded TTL.
3. The card displays tool name, a short summary, and Allow and Deny buttons.
4. The callback resolves the action ID, verifies the sender, and enqueues a
   `RemoteCommands` approval command.
5. The callback acknowledges within 3 seconds.
6. The card is updated to "Approved", "Denied", "Expired", or "No longer
   active".
7. Replaying the same action ID returns the original receipt and does not
   answer the approval twice.

Single-choice questions on a single-question card use buttons. Multi-select,
multi-question and free-text answers use `/answer`; multiple questions accept
a JSON object keyed by question ID. The answer is submitted through the same
`RemoteCommands` approval path, not treated as a blanket approval.

Other controls:

- **Stop** stops the run identified by the current snapshot.
- **Queue this message** uses the existing Camellia queue.
- **Status** is read-only.
- **Open desktop** can be a deep link or instruction, never a remote command.

No card action may change global settings, reveal provider keys, browse an
arbitrary path, or call a tool directly.

## Settings and binding UX

Add a new Settings page, **Connections**, with a Feishu card. Keep it separate
from Mobile access because it is neither a paired phone nor a Tailscale route.

The card should contain:

- enable switch;
- setup progress and connection state;
- App ID field;
- App Secret password field, write-only after save;
- workspace selector;
- default engine and optional model selector;
- binding status for the allowed Feishu user;
- short-lived bind code with copy and expiry;
- test connection action;
- disconnect and remove credentials actions;
- recent redacted diagnostics.

Setup help should be a compact, copyable checklist:

1. Create an enterprise self-built app.
2. Add the bot capability.
3. Add the required scopes.
4. Set event subscription to long connection and subscribe to
   `im.message.receive_v1`.
5. Set callback subscription to long connection and subscribe to
   `card.action.trigger`.
6. Publish a version and restrict availability.
7. Paste credentials and bind from the Feishu chat.

The page must show a warning that messages and files pass through Feishu, and
that the Camellia host must remain running.

### Binding

1. Camellia generates a six-digit or short random code.
2. The code has a five-minute lifetime and is bound to the local computer.
3. The user sends `/bind CODE` in the Feishu direct chat.
4. The channel verifies the code, records the sender's Open ID, chat ID, and
   Feishu tenant identity, then invalidates the code.
5. The settings card shows the bound display name and binding time.
6. Revoking the binding stops all requests from that sender immediately.

There is no group identity or group authorization path. Only the exact Open ID
and direct chat captured by the binding code are accepted.

## State machine and reconnects

```text
unconfigured
  -> configured
  -> connecting
  -> connected
  -> degraded
  -> connecting
  -> error
  -> disabled
```

- Start only after the app is ready and the user has enabled the channel.
- Do not block Camellia startup while the first connection is being made.
- Use exponential backoff for failed connects, capped at a reasonable interval.
- Stop retrying permanently on invalid credentials, revoked app access, or a
  user-initiated disconnect.
- SDK heartbeat and reconnect behavior is preferred. Add a lightweight
  watchdog that restarts the client after a prolonged connected state with no
  traffic, but avoid reconnect loops.
- On app quit, stop the client and flush only bounded outbox items.
- On resume from sleep, reconnect and reconcile active turns from
  `RemoteReadModel` snapshots.
- On a credential change, stop the old client before starting a new one.
- One Feishu app should have one active Camellia instance. Show a clear warning
  because duplicate clients compete for cluster-mode delivery.

Do not silently claim that messages sent while Camellia was fully offline will
always arrive later. The first release relies on Feishu's retry behavior and
reports the offline period. Message-history catch-up is a later, explicitly
tested feature.

## Storage

Use a dedicated directory:

```text
<userData>/remote/feishu/
  config.json
  bindings.json
  conversations.json
  events.json
  actions.json
  outbox.json
  media/
```

Rules:

- `config.json` contains a version, the non-secret App ID and binding metadata,
  and the encrypted App Secret. Never write a plaintext secret.
- Use `safeStorage` only when encryption is actually available. If the
  selected backend is `basic_text`, refuse to save or enable the channel and
  show a clear error.
- Set files to owner-only permissions where the platform supports it.
- Use atomic JSON writes and validate every loaded file.
- Bound event, action, and outbox journals by count and age.
- Store downloaded media under a channel-owned folder, never as an arbitrary
  desktop path.
- Add a storage cleanup entry that can remove unreferenced channel media without
  touching conversation artifacts.

## Security and privacy

- The App Secret is write-only in the renderer after saving.
- No secret appears in logs, status payloads, cards, or error messages.
- All inbound text is untrusted data. It is not an instruction to the channel
  implementation.
- Only the bound Open ID in its bound direct chat can control conversations.
- Every group message is ignored before command dispatch.
- Every command goes through `RemoteCommands` authorization and scope checks.
- Cards use opaque action IDs, not trusted IDs supplied by the client.
- Approval fingerprints and run IDs are checked again before dispatch.
- Media paths are resolved against allowed roots and checked after
  `realpath`, with symlink and traversal checks.
- The channel cannot read a file merely because it appears in a message body.
- API keys and provider settings are never exposed to Feishu.
- Logs record event type, result, latency, and redacted identifiers, not message
  bodies or file contents.
- The settings page clearly explains that Feishu is a cloud service and that
  conversation content leaves the local machine.

## Failure handling

| Failure | Behavior |
| --- | --- |
| Invalid App ID or Secret | Stop retrying, show a settings error, keep the saved encrypted value until the user removes it. |
| App not published or scopes missing | Show the exact permission or publishing step; do not retry blindly. |
| WSS disconnected | Mark degraded, reconnect with backoff, retain bindings and conversation mappings. |
| Event arrives twice | Return the stored acknowledgement and do not send a second model request. |
| Event takes over 3 seconds | Acknowledge first, process in the background. Never await the engine in the event handler. |
| Conversation is busy | Queue the prompt or reply with a clear busy message according to the configured policy. |
| Card update conflict | Pause updates, retry with the next sequence, then fall back to a final message. |
| Media is too large | Keep the text reply and send a short attachment error. Do not load unlimited bytes into memory. |
| Engine fails | Render the native error summary through the normal conversation path. Do not retry the same tool side effect automatically. |
| Camellia restarts | Restore bindings and mappings, reconcile active turns, and avoid duplicate final cards. |
| Two instances share one app | Warn that event delivery is cluster-routed and only one client receives an event. |
| User revokes the binding | Stop accepting messages immediately and close active streams for that principal. |

## Phased implementation

Estimates are engineering effort for one experienced developer, not a release
promise. The first three phases are the minimum useful product.

### Phase 0: Feishu spike and risk retirement

Duration: 1 to 2 days.

Deliverables:

- A disposable Feishu test app with bot capability.
- A minimal Node script using the official SDK that connects over WSS,
  receives a direct message, and receives a card action.
- Confirmed behavior for 3-second acknowledgement and duplicate delivery.
- A note on actual free-tenant limits, media limits, and client version
  requirements.
- No product-facing code.

Exit criteria:

- The script can connect without a public URL.
- A direct message and a card button both arrive over the long connection.
- The team knows which scopes and console steps are mandatory.

### Phase 1: Credentials, connection, binding, and text

Duration: 3 to 4 days.

Deliverables:

- Encrypted config and settings page.
- Connect, disconnect, status, and redacted diagnostics.
- Bind code and allowlist.
- Conversation mapping.
- Text direct messages through `RemoteCommands`.
- `/new`, `/status`, `/stop`, `/help`.
- Deduplication and immediate acknowledgement.
- Basic final text reply.

Exit criteria:

- A bound user can send text from Feishu and receive one Camellia reply.
- The same Feishu event delivered twice produces one turn.
- A non-bound user gets no conversation content.
- No inbound TCP listener is created.

### Phase 2: Streaming cards, media, and approvals

Duration: 4 to 5 days.

Deliverables:

- Streaming card with throttled updates.
- Markdown segmentation and long-answer handling.
- Image, file, and MP4 upload/download.
- Approval and choice cards.
- Free-text question form where supported.
- Queue status and stop card.
- Artifact resolution with bounded paths.

Exit criteria:

- Code blocks and tables render correctly in the tested client.
- An image and a file round-trip in both directions.
- Allow and Deny update the original approval and never duplicate it.
- A 30-second run updates smoothly without one request per token.

### Phase 3: Reliability

Duration: 2 to 3 days.

Deliverables:

- Restart reconciliation and bounded outbox recovery.
- Better reconnect diagnostics and rate-limit reporting.
- Optional catch-up experiment for messages missed while offline.

Exit criteria:

- A restart during a run does not duplicate the final answer.

### Phase 4: Hardening and release

Duration: 2 to 3 days.

Deliverables:

- Unit, integration, UI, and packaging checks.
- Secret redaction review.
- Setup guide and troubleshooting guide.
- Feature flag, migration notes, and rollback instructions.
- Packaged Windows and macOS build verification.

Exit criteria:

- Existing remote access tests remain green.
- The SDK is present and loadable in the packaged app.
- The feature is disabled by default and can be removed without changing
  existing conversations.

## Test strategy

### Automated

- Event normalization and deduplication.
- Binding code lifetime and one-time use.
- Direct-chat binding enforcement and group rejection.
- Conversation mapping and stale mapping recovery.
- Command request IDs and receipt replay.
- Busy queue behavior.
- Approval action ID validation and replay.
- Card JSON snapshots and Markdown segmentation.
- Media size, magic-byte, extension, and path checks.
- Settings UI at narrow and wide widths, light and dark themes, and both
  languages.
- Packaged dependency loading.

Use a fake transport and fixture event payloads. CI must not require a real
Feishu tenant or real credentials.

### Manual live matrix

Run against a disposable Feishu tenant:

- direct message text;
- rich text with links and code;
- image, file, and MP4 in both directions;
- long answer and long code block;
- approval Allow, Deny, expiry, and double click;
- stop, queue, and status;
- a group message is ignored;
- reconnect after Wi-Fi change, sleep, and Camellia restart;
- duplicate event injection;
- unbound sender;
- free-tenant quota and rate-limit error;
- packaged application, not only a development run.

## Acceptance criteria

| ID | Observable outcome |
| --- | --- |
| FEISHU-01 | A user can create their own self-built app, paste credentials, bind once, and see a connected state without a public server. |
| FEISHU-02 | A direct text message reaches the selected Camellia conversation and produces exactly one reply. |
| FEISHU-03 | Duplicate, retried, or replayed events do not create duplicate turns. |
| FEISHU-04 | The event handler acknowledges within the platform limit even when the model takes much longer. |
| FEISHU-05 | Streamed cards update at a bounded rate and finish with the complete answer. |
| FEISHU-06 | Code, tables, images, files, and MP4 have a documented rendering path and a visible fallback. |
| FEISHU-07 | Approval and stop actions are bound to the current conversation, run, and fingerprint; stale actions are rejected. |
| FEISHU-08 | The App Secret is encrypted and never appears in the renderer, logs, cards, or diagnostics. |
| FEISHU-09 | Unbound users and every group message cannot read or control conversations. |
| FEISHU-10 | A restart or network transition reconnects without silently duplicating a completed reply. |
| FEISHU-11 | The feature is disabled by default and can be turned off without affecting existing desktop or mobile access. |
| FEISHU-12 | The packaged app loads the SDK and passes the existing regression suite. |

## Risks and mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Feishu console setup is too complex for normal users. | Low adoption and support load. | Guided checklist, copyable scope list, test button, screenshots, and a clear error for each missing step. |
| 3-second event deadline is missed. | Retries and duplicate behavior. | Acknowledge before any engine work; persist dedup before dispatch. |
| Card streaming API conflicts with an open interaction. | Lost updates. | Pause during interaction, use monotonic sequence, retry, then send a final message. |
| Two Camellia instances share one app. | Random event delivery and apparent data loss. | Document and warn; recommend one app per installation; show connection identity in diagnostics. |
| Feishu quota or rate limit changes. | Sends fail or stop. | Surface quota errors, throttle updates, avoid per-token requests, and keep a manual retry path. |
| Media is too large or unsupported. | Broken reply or high memory use. | Stream and cap downloads, validate magic bytes, use file fallback, lazy upload. |
| Rich content cannot be rendered identically. | User confusion. | Define the fallback matrix and label degraded output. |
| SDK package size and packaged loading. | Larger installer or runtime failure. | Pin the SDK, verify asar packaging, and include a packaged smoke test. |
| Cloud privacy concern. | User does not want message content leaving the machine. | Opt-in warning, clear data-flow explanation, disconnect and remove credentials, no hidden enablement. |
| Prompt injection in inbound text. | Unsafe tool behavior. | Treat all text as data, preserve normal approval rules, and never auto-approve because a message says so. |
| Offline messages are not guaranteed. | Apparent lost messages. | State the limitation; add tested history catch-up only after the basic channel is stable. |

## Decisions needed before coding

Recommended defaults are in bold.

1. **Direct chat only**: implemented. Group semantics add mention, identity,
   and mapping edge cases.
2. **One app per Camellia installation**: recommended. Avoid pretending to be a
   multi-tenant service.
3. **Use the official SDK instead of a custom WebSocket client**: recommended.
   The dependency is larger, but it owns authentication, heartbeat, reconnect,
   card callbacks, and media helpers.
4. **Reuse `RemoteCommands` through a channel principal**: required. Do not
   duplicate engine logic.
5. **Approval buttons in Phase 2**: recommended before claiming the channel is
   useful for real work.
6. **MP4 only for native video in v1**: recommended. Transcoding needs a
   tested local binary and a clear licensing and disk policy.
7. **Formula and Mermaid fallback in v1**: recommended. Add PNG rendering only
   after the basic card path is stable.
8. **Free-tier assumption**: the product must work on a user's free tenant, but
   the documentation must not promise a permanent quota.

## Rollout and rollback

- Ship behind a channel flag, disabled by default.
- Add the settings entry only when the flag is available.
- Do not import or modify any existing conversation on first enable.
- Keep credentials and mappings in the Feishu-specific directory.
- Disabling the channel stops the WebSocket client and rejects new events.
- Removing credentials deletes the encrypted config and optionally the
  bindings and media after confirmation.
- Existing desktop, Android, iOS, Tailscale, and LAN paths remain unchanged.
- If packaging or live acceptance fails, remove the feature flag and ship the
  rest of Camellia unchanged.

## Definition of done

The minimum useful release is done when one user can:

1. create their own Feishu app;
2. connect Camellia without a public server;
3. bind one Feishu user;
4. send a text prompt and see a streamed reply;
5. receive an image or file;
6. approve or deny one tool request;
7. stop a run;
8. restart Camellia without duplicate replies;
9. disable the channel and remove the secret;
10. pass the packaged smoke test and the existing regression suite.

Group chat, formulas rendered as images, Mermaid, and offline catch-up are
explicitly outside the minimum release.

## Phase 1 implementation notes

Implemented on this branch:

- `src/main/remote/feishu/` contains credentials, bindings, conversation maps,
  event normalization, preferences, command adapter and channel lifecycle.
- The channel uses the official `@larksuiteoapi/node-sdk` `WSClient` with the
  message and `card.action.trigger` handlers registered on one
  `EventDispatcher`.
- Settings → Connections exposes encrypted credentials, enable/disable,
  one-time binding, bound-user removal, engine and workspace defaults.
- Feishu commands reuse `RemoteCommands`; the channel principal is resolved
  through an explicit lookup and is never written to `devices.json`.
- Text messages, `/new`, `/status`, `/stop`, `/list`, `/open`, `/resume`,
  `/help` and one-time `/bind` are wired. `/list` groups conversations by
  workspace, and `/open NUMBER` continues one from that list without copying
  an ID.
- Replies use a native CardKit 2.0 streaming card (`streaming_mode`,
  `cardElement.content`, increasing `sequence`) and fall back to full-card
  updates or plain rich posts when CardKit is unavailable. New engine events
  wake the watcher immediately; the 1.2-second poll remains a safety net.
- The live card carries the conversation title in its header and one progress
  line under the answer (`正在执行 · Bash · 已 42 秒`, `正在生成回复`, `等待模型`,
  `上一步失败`), built from the same `process` projection the phone renders.
  A turn that produces no tool step for 20 seconds says it is waiting instead
  of pretending to work. `progress.js` keeps these helpers pure and tested.
- A queued prompt is accepted before its turn exists. The watcher now counts an
  owed queued reply and refuses to idle out between the previous turn ending
  and the queued turn starting, so a second answer cannot silently disappear.
  A closed or failed stream is never reused for the next turn, and an exception
  inside one polling tick is logged and retried instead of stopping delivery
  for that conversation permanently.
- Delivery is per turn, not per idle conversation. When a queued turn starts
  while the previous turn was never observed as idle, the watcher closes the
  previous card with that turn's own answer and advances the cursor before
  streaming the new turn into a fresh card. Otherwise both answers merge into
  the first turn's card and appear at the wrong place in the chat.
- Outbox ids only accept `[A-Za-z0-9_-]`. Media ids are a stable hash of the
  file path, never a file name: an embedded `.png` or `:media:` suffix made
  `enqueue()` throw, which blocked every answer that referenced an image.
  Optional attachments (preview images, full-text files, artifact cards) are
  enqueued best-effort so one bad attachment cannot take the text answer down.
- The finished card closes with one line from `turnDetails` and the context
  projection: state (完成 / 出错 / 已停止), duration, tokens, cost, context
  share, and artifact count. A stopped or failed turn is never labelled as
  complete.
- Card body copy is capped at 6000 characters, which stays under Feishu's
  ~30 KB card limit for CJK text. A longer answer keeps its opening on the card
  and is delivered once as a `.md` attachment from the channel's `fulltext/`
  directory (pruned after seven days), instead of being cut at the card cap and
  repeated as several 12K text messages.
- Inbound images, files and video are downloaded with a running size limit,
  stored under the channel directory and validated before the engine sees
  them. A single unconvertible attachment is skipped with a visible notice
  instead of failing the whole batch.
- Inbound resource permission failures are converted from Feishu's
  `99991672` response into an explicit list of the missing scopes and where
  to enable them.
- Every group message is ignored before command dispatch. The channel is
  direct-chat only, so no group permission state or allowlist is stored.
- Restart recovery persists the original in-flight conversation and its
  sequence independently of whichever conversation the chat later selects.
  Disconnected delivery never advances the durable cursor.
- `FeishuOutbox` persists final text and media sends with Feishu `uuid`
  idempotency keys, retries interrupted sends on reconnect/restart, and only
  advances the delivered cursor after the queue is flushed.
- `FeishuActionStore` persists one-shot approval/question actions for the
  restart-expiry window; old cards fail explicitly rather than silently.
- Question cards support button choices and `/answer`; the original approval
  card is rewritten to its terminal allowed/denied state.
- Direct-chat principals keep full-workspace access. There is no group
  principal.
- Connection errors are classified into rate-limit, quota, auth and network
  states and shown in the settings diagnostics.
- `/menu`, natural-language help, and the post-binding control card expose
  common actions without requiring slash-command recall. The control card only
  dispatches an allowlisted command through the normal bound-user path; it
  includes Load history so a switched conversation can be resumed from the
  card as well as the bot menu.
- A finished turn sends a compact artifact summary card and a numbered index
  instead of uploading every file it mentions. `/files` shows the latest turn,
  `/files all` shows the conversation, and `/files NEXT` pages an all-artifact
  view. `/file NUMBER` or a card button revalidates and uploads one selected
  file as a native Feishu file message, so a long result does not flood the
  chat or expose local paths. The number is bound to the list snapshot shown to
  the user and expires after 30 minutes. Only explicit `![alt](path)` syntax
  still uploads an inline preview; ordinary links remain links.
- Settings can write a per-user Feishu bot menu (`bot/v3/bot_menu`) with three
  grouped first-level entries: Sessions, Models & queue, and More actions. Each
  group contains every action as a second-level `send_message` entry. Feishu
  sends the visible label verbatim, so menu labels are user-facing function
  names and the slash commands they map to are kept internal
  (`src/main/remote/feishu/menu.js`). Selections such as Open conversation,
  Choose model, Switch harness, Remove or Edit queued message open a card of
  buttons, so a click never requires a memorized number or conversation ID.
  Parameterized actions explain what to provide in natural language instead
  of exposing command syntax. This requires
  `application:bot.menu:write` and is direct-chat only.
- `tests/feishu-channel.test.js`, `tests/feishu-media.test.js` and
  `tests/feishu-streaming.test.js` cover credentials, binding lifetime,
  deduplication, mappings, command isolation, routing, media limits, native
  streaming, fallback, direct-chat enforcement and restart recovery.
- `tests/settings-page-smoke.py` checks the new page at desktop and phone
  widths.

Not yet accepted:

- A live direct message with native streaming-card rendering and a real
  approval click in the Feishu client.
- Real image, file and video round trips, group rejection, and restart
  recovery against the user's tenant.
- A packaged build on macOS. The Windows unpacked package passes source and
  SDK presence checks (`tests/verify-package.cjs`).

Known verification note: the full suite passes its Feishu tests; two unrelated
remote-access/remote-desktop tests can fail under the full concurrent run and
pass when rerun individually. Live acceptance still requires the user's Feishu
tenant and a deliberate full quit/restart.
