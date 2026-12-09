# Camellia for HarmonyOS

**Status:** development plan. No HarmonyOS project exists in this checkout yet, and no Pura X View build or physical-device result is claimed.

Date: 2026-12-08.

This revision supersedes the earlier remote-only and reduced-scope drafts. The target is **Android parity**, not merely a usable subset: the HarmonyOS app should match the Android client's pages, flows, visual roles, local-chat behavior and remote-control capabilities, except where a HarmonyOS platform limitation is explicitly documented and accepted.

Parity includes Android's newer behavior, not only the historical 13-page inventory: workbench, queue, goals, scheduled tasks, approvals, question forms, subagents, discussions, visualizations, account usage, downloads and notifications.

[Back to Camellia](../README.md) · [Documentation index](README.md)

This guide defines the HarmonyOS mobile app for the Pura X View on HarmonyOS 7.0.0.115. Android is the reference implementation, not a source tree to copy: ArkTS, ArkUI and the HarmonyOS lifecycle must still be implemented natively. The phone has two first-class modes:

- **Local chat** talks directly to configured provider APIs and stores its conversations on the phone.
- **Remote control** pairs with a Camellia desktop and reads or controls conversations there.

The desktop remains the only place that runs desktop harnesses, tools or workspaces. The phone must not pretend to run a desktop engine.

## Parity target

Android is the product baseline. A feature is not "HarmonyOS parity" merely because a similar screen exists. Match:

1. **Information and actions**: every meaningful row, state, status, empty state and available command.
2. **Behavior**: navigation order, back behavior, drafts, scroll retention, retries, partial replies and error recovery.
3. **Visual roles**: spacing, typography scale, radii, surfaces, accent use, sheets, popovers and light/dark treatment.
4. **Capability**: local providers, remote sessions, attachments, media, tools, queues, goals, tasks, approvals, downloads and account surfaces.
5. **Platform acceptance**: physical-device behavior, not just an emulator screenshot.

Do not use the phrase "same as Android" for a subset. If a capability is deferred, name it as a gap and keep it on the parity list. If HarmonyOS cannot support it, record the limitation and the user-visible fallback.

## Product boundary

The HarmonyOS app should include:

- Home with the Android workbench structure: local chat, remote control/workbench, computers and settings entries, connection state and Android-equivalent actions. If Android's current layout uses destination tabs rather than cards, match that destination structure rather than inventing a new Home menu.
- Local conversation list, provider and key settings, model and thinking selection, streaming replies, drafts and local persistence.
- Remote workbench, paired-computer management, conversation search, live snapshots, history paging and command controls.
- Shared Markdown, math, attachment, image and video presentation across local, remote and future discussion messages.
- Settings for language, appearance, notifications, downloads, connection lifecycle and data management.
- A layout that uses the Pura X View's wider 16:9.5 canvas without becoming a stretched phone interface.

The app should not include:

- Local execution of Claude Code, Codex, DSH, Kimi, Antigravity, Grok or desktop workspace tools.
- Desktop Web surfaces or arbitrary desktop filesystem browsing.
- A WebView or ArkWeb wrapper around the desktop interface. The existing renderer depends on Electron IPC, a desktop window model and unrestricted desktop layout; wrapping it would carry the wrong security boundary and fail on a phone.
- A promise that an Android platform feature works unchanged without validating its HarmonyOS equivalent. Match the behavior where the platform allows it, and document the fallback where it does not.

Tailscale is part of Android parity, not an optional product definition. The implementation can reach LAN control first, but Android-level parity is incomplete until the HarmonyOS Tailnet path and the equivalent fallback states are working. Do not mark the app "same as Android" while this path is missing.

## Relationship to the existing clients

Android and iOS are native clients with their own renderers and shared protocol behavior. HarmonyOS should follow the same pattern: ArkTS and ArkUI for the interface, Network Kit for HTTP and SSE, HUKS for token encryption, and the desktop gateway as the remote server contract. Local chat has a separate provider protocol and must not be routed through the desktop gateway.

Do not infer parity from a successful build. The Android client's local chat, Tailscale bridge and discussion controls have separate acceptance records. Port behavior in layers, and keep local-provider behavior independent from remote-gateway behavior.

## Toolchain and device facts

- HarmonyOS 7.0.0.115 is a device release. The matching developer API level is 26 (HarmonyOS 7 / API 26). Use DevEco Studio 26.0.0 Release or a later compatible Release; do not use a Beta IDE for a build you intend to distribute.
- Pura X View is a straight 16:9.5 handset with a 6.39-inch, 11427mm² display, not a folding device. Secondary reports list 2232 x 1320; verify the actual pixel size in the phone's **About** page or with an HDC display query before using a fixed test profile. Treat its wider window as a responsive breakpoint case, not as a fold-state problem.
- Enable Developer options and USB debugging on the phone, then connect it long enough for DevEco Studio to install a debugging profile.
- A HarmonyOS phone rejects an unsigned HAP. For local development, use DevEco's automatically generated debug signature with the phone connected. For sharing outside the development machine, use a release or specified-device profile; a normal release profile cannot simply be side-loaded without the proper distribution path.

Keep signing material outside the repository. Never commit `.p12`, `.cer`, `.p7b`, passwords or a device-bound profile.

## Project shape

Create `harmony/` as an ArkTS Stage-model application. Keep the first version small enough to test end to end:

```text
harmony/
  AppScope/
  entry/
    src/main/ets/
      entryability/
      pages/           Home, local chat, workbench, computers, settings
      components/      transcript rows, composer, sheets, media
      local/           provider routes, conversation store, local stream
      remote/          pairing, HTTP, SSE, snapshots, command receipts
      secure/          HUKS envelope and encrypted preferences
      theme/           shared colors, type and spacing
    src/main/resources/
```

| Module | Responsibility |
| --- | --- |
| `local/providers` | Parse a `camellia-api-routes` v2 bundle, validate HTTPS endpoints, models, protocols and multiple keys. |
| `local/store` | Keep local conversation metadata, messages, drafts, archives and attachment references in encrypted storage. |
| `local/stream` | Send OpenAI-compatible or Anthropic-compatible requests, parse provider streams, stop a request and preserve partial replies. |
| `remote/pairing` | Parse the exact desktop address and six-digit PIN; join over LAN TLS; persist computer identity, fingerprint and token. |
| `remote/http` | Build a small allow-listed request client, attach the bearer token, enforce response limits and map 401/403/409 states to actionable UI. |
| `remote/events` | Parse `text/event-stream` incrementally with `requestInStream`; handle heartbeats, split UTF-8 chunks and reconnection. |
| `remote/snapshots` | Merge complete snapshots and optional `live-v1` text deltas; never concatenate a delta without its matching base. |
| `remote/commands` | Persist an idempotent `requestId` before sending; query the receipt on timeout; never automatically resend send, stop or approval. |
| `shared/markdown` | Render one transcript format for local, remote and later discussion messages, including explicit inline media. |
| `shared/attachments` | Validate, resize, persist and display user-selected images and supported documents without exposing arbitrary files. |
| `secure/vault` | Generate an AES-256-GCM key in HUKS, store a versioned `nonce | ciphertext | AE_TAG` envelope in Preferences, and keep the key out of application storage. Use the same encrypted record boundary for provider keys, local conversations, drafts and remote credentials. |
| `theme` | One semantic palette and spacing scale shared by every page and sheet. |

## Mobile capability matrix

| Area | Android baseline to match | Evidence required |
| --- | --- | --- |
| Home | Local chat, remote control, settings, connection state and entry actions | Screenshot, navigation trace and real-device check |
| Local chat | Local list, detail, providers/keys, model/thinking, streaming, stop, edit/resend, archives, attachments, tools and web tools | Per-flow acceptance and persistence recovery |
| Remote control | Computers, pairing, workbench, sessions, search, transcript, queue, goals, tasks, approvals, questions, subagents, discussions, artifacts and account usage | Per-flow acceptance against a paired desktop |
| Persistence | Encrypted local history, drafts, command receipts, list cache, prefetch and downloaded-file records | Kill/reopen, network-loss and cache-recovery tests |
| Media | Markdown, math, inline images/video, file cards, sharing and downloads | Light/dark and real-file checks |
| Notifications | Android categories and settings where HarmonyOS supports them; otherwise a documented platform fallback | Physical-device notification and background checks |

Do not label an empty box as parity. If a capability is missing, hide the control or name the limitation.

## Local chat contract

Local chat is the mobile product's independent provider path, not a hidden remote session.

```text
Phone provider settings
        ↓ HTTPS
OpenAI-compatible / Anthropic-compatible API
        ↓ streamed response
Encrypted local conversation store
```

- Accept the same `camellia-api-routes` v2 bundle that Android and iOS import. Validate the format marker, version, provider IDs, models, protocol and enabled keys before replacing the current configuration.
- Keep manual provider and model editing available as a recovery path. Import is convenient, not the only way to make local chat usable.
- Require HTTPS for a remote provider. Allow plain HTTP only for a loopback development endpoint; do not allow a public `http://` address.
- Use `/chat/completions` for OpenAI-compatible routes and `/messages` for Anthropic-compatible routes. Send `max_tokens` for Anthropic requests and preserve the provider's thinking field where the existing clients expose it.
- Support at least one enabled key per provider and bounded rotation on provider authentication failures. Never write a key into a URL, error message, transcript or analytics field.
- Refuse redirects for provider requests, or revalidate the destination and credentials before following one. A redirect must not carry an API key to a different host.
- Store provider configuration, conversation metadata, drafts and messages as encrypted records. Attachments live in a separate private store and are referenced from encrypted records, so deleting a conversation does not leave orphaned files.
- Commit the user message, the empty assistant message, the cleared draft and the expected history length before starting the network request. If the request is interrupted, keep the partial reply and restore an editable state; do not silently resend it.
- Preserve partial output on stop, backgrounding or a broken stream. The same text must not be committed twice when a provider repeats a completion frame.
- Keep conversation history, model and thinking choice local to the conversation. A stream replacement must not overwrite a newer completed reply.
- Run the API request and stream parser outside the UI thread, but serialize database writes. Provider output can arrive in arbitrary chunks, so buffer text explicitly rather than assuming one network read equals one transcript update.

Local chat must eventually match Android's local client: provider settings, conversation list and detail, model/thinking, streaming, stop, edit/resend, attachments, tool loop, web tools, location context, archives and encrypted persistence. Local chat is a direct provider client, not the desktop's harness runtime copied into ArkTS.

## Remote protocol contract

Use the desktop addresses and endpoints in [Desktop remote access](remote-access.md). The minimum client contract is:

| Purpose | Request |
| --- | --- |
| Join LAN | `POST /v1/lan/join` with `{ pin, name }` |
| Capabilities | `GET /v1/status` with `Authorization: Bearer <token>` |
| Conversation list | `GET /v1/conversations?offset=0` |
| Conversation snapshot | `GET /v1/conversations/{id}` and `GET /v1/conversations/{id}/events` |
| Send or control | `POST /v1/conversations/{id}/commands` |
| Command receipt | `GET /v1/commands/{requestId}` |

The gateway rejects requests that carry an `Origin` header or a non-matching `Host`. Send ordinary application requests without browser-origin headers. The LAN listener uses a self-signed certificate; the phone must learn the certificate fingerprint from the authenticated computer record and pin it, not disable verification globally. API 26 provides `remoteValidationCallback` with the presented certificate chain, host and IP. Keep the callback scoped to the verified LAN record: compare the leaf certificate's SHA-256 fingerprint with the stored value, and reject a mismatch. Do not use `remoteValidation = 'skip'` outside a deliberately isolated test fixture. Do not use only `caData`: the LAN certificate has no matching host name, so it would not validate a private IP address.

Every remote event stream begins with a complete snapshot. Use the `instanceId` from the stream to invalidate stale commands after a desktop restart. A reconnect replaces the current snapshot rather than appending. The server sends `event: snapshot`, `data:` lines and `: heartbeat` comments. One `dataReceive` callback is not necessarily one event: decode UTF-8 in stream mode, buffer incomplete lines, split at blank lines and support multiple `data:` lines.

Do not implement either streaming path with an ArkTS `EventSource` package copied from a browser or Node project. HarmonyOS does not provide a browser `EventSource` object as the native contract. A small parser over `http.requestInStream()` is easier to test and keeps both local-provider and remote-gateway lifecycles explicit.

## Pairing and transport

Start with the same private Wi-Fi as the desktop:

1. On the desktop, open **Settings → Mobile access**, enable local network access, set a six-digit PIN and allow new devices.
2. On the phone, discover `_camellia._tcp` with Network Kit's mDNS API and, only if the Pura X View permits the UDP broadcast in a physical test, send the documented UDP probe. Show only computers whose identity and certificate fingerprint match the reply. The discovered fingerprint is an unverified hint until the authenticated join and a subsequent pinned `/v1/status` request both succeed.
3. If discovery is unavailable, let the user enter the exact `https://<private-ip>:<port>` address and PIN. Do not accept a public hostname or an arbitrary URL.
4. Call `POST /v1/lan/join` with `{ pin, name }`. The response carries the device token, computer ID, name and scope; it does not carry a new certificate. Save the token, computer ID and the already-verified fingerprint only after this request and a follow-up `/v1/status` both succeed.
5. For every later request, prefer the verified LAN route. If the LAN route disappears, show an offline state; do not silently switch to an unpaired address. When discovery refreshes a LAN address, keep the existing fingerprint and computer identity; a changed certificate requires explicit re-pairing.

The six-digit PIN enrolls a device; it is not the per-request token. The token is a 43-character bearer credential. Keep it out of logs, crash reports and the clipboard.

## Security rules

- Require `https` and a private IPv4 LAN address for the first client. Plain HTTP is only appropriate for a future trusted Tailscale transport, not for a LAN shortcut.
- Validate the TLS certificate fingerprint before trusting the join response, then repeat the check against the authenticated `/v1/status` route before saving the record. A changed fingerprint is a hard error that tells the user to pair again.
- Store provider keys, the remote device token and the computer record in the HUKS-backed encrypted envelope. Keep only non-sensitive display state in ordinary Preferences.
- Use a fresh 12-byte random nonce for every HUKS GCM encryption. Treat `HUKS_TAG_AE_TAG` as a separate 16-byte authentication tag when decrypting; a versioned envelope must survive an interrupted write or a missing key by failing closed and asking the user to pair again.
- Restrict requests to the known gateway paths. Do not add a general URL opener, a browser proxy or an arbitrary file endpoint.
- Cap response and event sizes, reject oversized JSON, and redact bearer credentials from error text.
- Do not log prompts, transcript bodies, attachment bytes or authorization headers.
- Treat the desktop as the authority for approvals, workspace scope and revocation. A local UI state cannot turn a read-only device into a control device.

## Streaming lifecycle

For local chat, one owned request belongs to the visible conversation. For remote control, implement one owned stream per visible conversation and one workbench/list stream. The gateway allows at most four event streams per device and sixteen total, so do not create a stream per row.

The stream state should be explicit:

1. `connecting`: no token or no current snapshot yet.
2. `live`: the last snapshot is valid and the heartbeat is recent.
3. `stale`: a network loss or timeout occurred; keep the last transcript visible with a clear offline note.
4. `closed`: the user left the page or the computer was forgotten; release the request, listeners and socket.

On reconnect, take the snapshot from the new stream. Do not merge a stale history page or a late command receipt into a different `instanceId`. Back off on failures and keep the composer draft independent of the stream lifecycle.

## Android screen parity

Use the Android page inventory in [android/PAGES.md](../android/PAGES.md) as the first checklist, then extend it with every capability described in [the Android guide](../android/README.md). The 13 base screens include:

1. Home.
2. Settings index.
3. Providers and keys.
4. General settings.
5. Archived conversations.
6. Computers.
7. Pairing.
8. Mobile network/Tailscale access.
9. QR scanning.
10. Remote conversation list.
11. Local conversation list.
12. Local conversation detail.
13. Remote conversation detail.

The shared sheets and popovers are part of parity too: dialogs, attachment sheet, artifact sheet, settings choices, computer picker, conversation menu, model picker, remote settings, choice rows and empty states. Add the newer work-status sheet, queue sheet, approval sheet, question form, subagent page, discussion screens and visualization viewer from the current Android behavior rather than limiting the inventory to the historical 13-page list.

The two product lines share transcript, attachment and sheet components but keep separate data owners. A local provider request must never be sent through the desktop gateway, and a remote snapshot must never be written into the local-chat conversation database.

Both composers must preserve their draft and reading position when a stream reconnects, a sheet opens or the window width changes. The last message should be visible on first open, but a user who has scrolled up must not be dragged back by a new snapshot.

For every row, record the Android source screen or component, the HarmonyOS equivalent, the current state and the proof. A screenshot proves presentation only; command handling, persistence, reconnection and physical-device behavior need separate evidence.

## Pura X View layout

Android is the visual reference, but use the actual Pura X View window width and height rather than copying a tall Android phone profile. The Pura X View is 16:9.5 with approximately 440 x 744 vp and an sm x lg breakpoint. Its short vertical height makes fixed dialog heights and bottom-anchored buttons a likely failure.

- Base the page on responsive breakpoints: a single column below 600vp, and a wider conversation/reading column above it. Do not scale every font and control up on the wider phone.
- At the wider breakpoint, keep the workbench list and conversation pane separate when there is enough width. On the Pura X View itself, do not force a tablet sidebar if it would compress the transcript.
- Put page content in a scroll container. A dialog uses a constrained scrollable body and keeps its confirm/cancel actions reachable above the keyboard and system gesture area.
- Preserve the same semantic colors, radii and touch feel as the Android and iOS clients. Use one token owner; do not copy literal colors into each page.
- Inline media should fit the available width, preserve aspect ratio and use a player rather than an external browser. A normal file link remains a file card, not an inline preview. Match Android's explicit-media rule rather than auto-previewing every attachment.
- Test portrait and landscape, light and dark, Chinese and English, and enlarged system text. The wider canvas is an opportunity for more readable lines, not smaller text.

## Milestones

### M1: Android visual foundation and local chat parity

- Create the DevEco project targeting API 26; declare `ohos.permission.INTERNET` and `ohos.permission.GET_NETWORK_INFO`, and use a debug signing configuration.
- Build Home, Settings index, Local chat list, Local conversation, Providers and Keys, General, Archived and the shared dialogs/sheets.
- Import the v2 API-route bundle, validate it and store it in the HUKS-backed vault.
- Add manual provider editing as the recovery path when the user has no imported bundle.
- Send an OpenAI-compatible and an Anthropic-compatible streaming request; stop a reply and keep its partial text.
- Persist local conversations, drafts, archives and attachment references.
- Add an explicit unconfigured state that keeps the existing local list and New action visible while offering Provider settings as the recovery path.
- Add local edit/resend, model/thinking, image/document attachments, tool loop, web tools, location and search.
- Acceptance: with no paired computer, complete the Android local-chat flows for provider import, manual editing, streaming, stop, edit/resend, attachments, tools, archive/restore/delete, background/resume and encrypted persistence; a malformed route or key fails without wiping old conversations.

### M2: Android remote control parity

- Implement LAN discovery/manual address entry, `/v1/lan/join`, pinned TLS and token storage.
- Add Home, Computers, Pairing, QR scan, network access and the workbench/session navigation.
- Add the workbench and conversation SSE streams with incremental parsing, heartbeats and reconnect backoff.
- Send a message with an idempotent request ID, stop the current run and reconcile the receipt after a timeout.
- Add queue controls, Goals, scheduled tasks, approvals, questions, subagents, discussions, artifacts, usage and account surfaces.
- Add the shared work-status, queue, approval and question sheets with stale-state errors when `instanceId`, run or fingerprint changes.
- Register one network-change listener and invalidate discovery plus live sockets when the default network or Wi-Fi identity changes; unsubscribe it when the ability leaves the foreground.
- Add Android-equivalent Tailscale paths and keep-alive behavior. If a HarmonyOS API cannot reproduce them, document the exact limitation and fallback, but keep the feature on the gap list rather than calling the result full parity.
- Acceptance: join with a wrong PIN, join with the correct PIN, disconnect the desktop, reconnect and confirm the token survives; stream append, stream replacement, desktop restart, approval denial, duplicate request replay, interrupted command, queue, Goals, tasks, subagents and discussions all produce a truthful state.

### M3: Android media, settings parity and distribution

- Add explicit inline image/video rendering, file cards, sharing, authorized downloads, download history and attachment limits.
- Add shared Markdown and math behavior, conversation search, archives and model/thinking parity.
- Add Settings parity: notifications, downloads, appearance, language, device name, connection lifecycle, data management and diagnostics.
- Finish the Pura X View short-height and wide-window layouts, keyboard handling and dark/light visual checks.
- Build a release HAP with a Release toolchain and the proper signing profile; test the install path on the physical phone.
- Acceptance: no control appears without its capability, no key or token appears in logs, no paired computer is required for local chat, a release build starts from a clean install on the target phone, and the parity inventory has no unclassified Android item.

## Verification

Keep protocol parsing and state reduction as pure ArkTS functions with unit tests. At minimum cover:

- every Android screen and shared sheet in the parity inventory, with a named owner and acceptance state;
- pairing payload validation and rejection of malformed or public addresses;
- v2 provider import, protocol selection, endpoint validation and key redaction;
- local stream assembly, stop, interrupted partial reply and provider error mapping;
- 43-character token handling and redaction;
- SSE chunks split inside UTF-8 characters, inside a `data:` line and between events;
- heartbeat-only frames, complete snapshots and delta base mismatches;
- `instanceId` changes, repeated `requestId` receipts and 401/403/409 mapping;
- HUKS envelope round trip, tamper failure and key-not-found recovery;
- local conversation and remote snapshot isolation;
- conversation draft and scroll retention across reconnect;
- 16:9.5 portrait/landscape at normal and enlarged text.

Run a real Pura X View acceptance pass. An emulator or preview-only result is not evidence that local-provider networking, LAN discovery, pinned TLS, the keyboard, background recovery or release signing work on the phone.

The parity release is not complete while any Android page, command, persistence path or media behavior is unclassified. "Deferred", "platform limitation" and "not implemented" are different outcomes and must be recorded separately.

## Source references

- [Desktop remote access](remote-access.md): endpoints, security model, SSE and command receipts.
- [Android guide](../android/README.md): a working native mobile client with local chat, remote control and acceptance history.
- [Android page inventory](../android/PAGES.md): the initial screen and shared-sheet checklist.
- [Android design tokens](../android/DESIGN.md): palette, radii, typography, touch targets and shared visual roles.
- [Mobile surfaces](design/mobile-surfaces.md): shared visual vocabulary.
- [Mobile screen coverage](design/mobile-screen-coverage.md): the existing device-matrix approach.
