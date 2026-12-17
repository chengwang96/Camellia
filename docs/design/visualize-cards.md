# Interactive visualization cards

Status: implemented application-side; live model acceptance confirmed 2026-11-14

Date: 2026-11-14

## Scope

`camellia_visualize` lets a parent conversation render a compact, interactive
HTML card inside the chat. It is intended for parameter explorers, result
comparisons, small simulators and UI mockups. It is not a replacement for
publication figures, PPT generation, large dashboards or ordinary prose.

The tool is available to ordinary parent conversations. Reviewers, managed
children and scheduled checks do not receive it. The card is a conversation
artifact, not a workspace file.

## Data flow

1. The model calls `camellia_visualize` with `action:create` and a title,
   optional summary, mode, style and self-contained HTML fragment.
2. `SharedConversations` validates the fragment and stores an HTML file plus
   metadata under the conversation's `visualize/` directory.
3. The tool result contains the `cardId`, `revision` and display metadata for
   the version being delivered.
4. The desktop renderer detects the result, requests the fragment through
   `conversation-command` action `visualize-get`, and mounts it in a sandboxed
   iframe.
5. The card remains available after reload. Deleting the conversation removes
   its visualization directory.

During a live reply, card results are queued until the run reaches its `result`
event. Each reply displays the final revision it delivered for each card. A later
reply can display a newer revision of the same card without replacing the earlier
reply's snapshot. When restoring a conversation, the desktop requests each
reply's recorded revision. Older snapshots open with empty interaction state and
cannot write back to the live card.

Camellia stores each delivered version immediately, including the first one.
Versions with identical HTML share a single archived document. If the working
file changes outside Camellia, **Restore recorded version** verifies the saved
content hash and repairs the working file in place. The reply keeps its version
number and interaction state. Older installations may lack a matching copy for
an externally edited card. In that case the warning appears without a restore
button.

New cards report the size of their normal-flow content. The desktop renderer
caps the width at the chat column, shrinks the shell around compact content,
and measures height at the resulting width. Existing saved fragments retain
their original layout behavior across reloads and revisions.

A height report can arrive while the reader is inspecting an older message.
Bottom pinning is preserved only when the transcript was already at the bottom
before that resize; a card control click must never yank an inline reader to
the end of the conversation.

## Responsive authoring contract

The tool description, fragment parameter and shared agent instructions require
cards to support inline chat, desktop fullscreen and mobile portrait/landscape.
Camellia supplies the viewport. The fragment owns content fitting and reflow.

- Use fluid grids, `min-width:0` and readable, bounded font sizes. At narrow
  widths, stack controls and panels vertically. Keep touch targets at least
  44 CSS px and allow vertical scrolling for dense content instead of shrinking
  everything to fit or clipping controls.
- Keep inline height content-driven. Give any fixed-ratio artwork an in-flow
  wrapper with CSS `aspect-ratio`. Put absolute or transformed children inside
  that wrapper. Set `--viz-padding: 0` on `:root` for a full-bleed layout.
  In presentation, use `html[data-viz-presenting="1"]` or the `camellia:presentation` event
  (`detail.active`). Fit drawings to both available width and height after
  reserving space for controls, labels and padding. A small fixed drawing-size
  cap can leave most of a fullscreen viewport empty even if its canvas is wide.
- For Canvas, observe a stable drawing container with `ResizeObserver`,
  recompute drawing geometry and update the backing store for `devicePixelRatio`.
  Stretching only the CSS box is insufficient. Give SVG a `viewBox` and preserve
  its aspect ratio. Respond to viewport/orientation changes without resetting
  the interaction state.
- Base portrait/landscape reflow on actual container or viewport dimensions.
  The presentation flag is available in both desktop and mobile viewers.
- Reflow slide content for portrait unless the user requires a fixed aspect
  ratio. Fixed-aspect stages must fit both dimensions with letterboxing;
  stretching or shrinking a text-heavy landscape deck is not a portrait layout.
- When browser tools are available, check inline chat, desktop fullscreen,
  narrow portrait (for example, 390 x 844 CSS px) and short landscape
  (844 x 390 CSS px) before delivery. Check readable labels, reachable controls,
  preserved geometry and useful drawing-area occupancy.

## Mobile access

Remote snapshots expose completed card metadata in `message.visualizations`,
including the row's pinned `revision`. Android and iOS render native summary
rows and open a card in one full-screen WebView/WKWebView instead of embedding
browsers in transcript rows. The document is fetched from the authenticated,
conversation-scoped endpoint
`GET /v1/conversations/:id/visualizations/:cardId?theme=light|dark[&revision=N]`.
A revision equal to the current card serves the live document; an older
revision serves the recorded snapshot. Both native endpoint allowlists admit
this exact conversation/card path, the two supported theme values and an
optional bounded revision number; summary metadata alone does not exercise
the document request path.

The server wraps the fragment with a restrictive CSP that denies network,
frames, forms and navigation while allowing inline styles, scripts and data
images. Android additionally disables file/content access, DOM storage,
JavaScript windows, network loads and all external URL navigation. iOS uses a
nonpersistent WebKit data store, requires a gesture for media playback and blocks
navigation away from the in-memory document. Authenticated requests use the native
client; credentials never enter either browser. Responses are bounded to 24 MiB,
including embedded media and the JSON/document wrapper.

Closing an Android card stops loading, pauses its browser, disables JavaScript,
removes callbacks, detaches the browser and explicitly calls `WebView.destroy()`.
Cleanup is idempotent and also covers Back, page replacement, request failure and
Activity destruction. A disposed dialog ignores late loads and cannot be reopened.
iOS teardown stops loading, suspends media, removes delegates and scripts, replaces
the document with an empty page and releases the WKWebView through SwiftUI's
dismantle hook; WebKit has no equivalent of `destroy()`. Both clients close the
viewer and cancel its document request when the app becomes fully backgrounded.
Reopening a row fetches the revision it recorded — the live card for the
current turn, otherwise the pinned snapshot — and its state snapshot. An older
snapshot is opened without a state sink, so mobile control changes cannot
write back to the live card.

For a change to a card delivered in an earlier reply, the model calls
`action:publish` with the same `card_id` and either a unique
`old_str`/`new_str` patch or a replacement fragment. This appends a revision
and delivers it in the current reply. For an unchanged card, `action:show`
delivers the latest version or a specific saved `revision` in the current reply.
The service allows `action:update` only on a version created or published in
the active reply. A show call leaves edit ownership unchanged.

## Persistent interaction state

Each card has a conversation-scoped JSON state document beside its HTML and
metadata. Cards read it synchronously through
`window.camelliaVisualize.state.get()` and save with `.set(object)`,
`.patch(object)` or `.reset()`. The host validates the object and persists the
latest snapshot through a debounced, authenticated IPC path.

State survives page reloads, theme changes, presentation mode and card
revisions. A card can store up to 64 KB. The header menu exposes "Reset state",
which deletes the state document and reloads the card with an empty object.
Historical snapshots start empty, skip the shared state document and hide
the reset-state control. Both mobile viewers receive the current snapshot
when opening a live card. iOS keeps subsequent changes local to that visit.
Android saves changes when a desktop grants control permission and advertises
`stateWritable` for the loaded version. Opening the viewer alone sends no write.
The native client coalesces changes and posts the version and serialized JSON
to `/v1/conversations/:id/visualizations/:cardId/state`. A delayed write from a
superseded version leaves the live state intact. Saves are best effort. Closing
the viewer before its next poll or losing connectivity can drop a change.

## Desktop presentation and actions

The desktop card header now provides:

- **Present** — enters the browser's native element fullscreen mode. `Escape`
  exits; the iframe is preserved, so interactive state is not reset. While
  presenting, the card content uses the available viewport and the entire
  header is hidden. `Escape` exits; right-click opens a localized presentation
  menu with End slide show. Compact chat width is restored on exit.
- **Copy snapshot** — copies the standalone HTML document to the clipboard.
- **Export HTML** — writes a standalone document containing the current card
  HTML, theme, bound data and persisted state.
- **View latest version** opens the current revision and its saved state in
  a separate preview. Changes there stay local to the preview.
- **Reset state** — clears the saved interaction state after confirmation.

The existing Expand/Collapse control remains available outside presentation
mode. Card chrome labels follow Camellia's language setting and update without
reloading the card.

Expand preserves the surrounding conversation and increases the iframe height.
For new cards, exiting fullscreen restores the previous inline or expanded
view along with the current interaction state.
Inside the frame, `html[data-viz-expanded="1"]` and the `camellia:expand` event
(`detail.active`) let scrollable tables use that extra height. Collapse restores
the original inline height instead of retaining the expanded measurement.

Slide decks opt into host navigation with `data-viz-presentation="slides"` on
their root. The marker controls navigation. A fixed 16:9 deck can fit its
artwork with `width:min(100vw,calc(100vh * 16 / 9))` during presentation. The
fragment sets its own padding, backdrop, and responsive layout.
For slide decks, the presentation menu also offers Previous
slide and Next slide. Decks handle the `camellia:presentation-command` event
(`detail.command` is `previous` or `next`) to change pages without replacing
their document. Clicking outside the menu dismisses it; keyboard arrows move
through its items. The menu appears only during native fullscreen.

In fullscreen slide decks, an ordinary left click anywhere in the document,
including letterboxing, emits the `next` presentation command. Native controls,
links, media (including their playback controls), editable content and elements
with interactive ARIA roles retain their own behavior. Mark custom interactive
regions `data-viz-interactive` to exclude them from click-to-advance. Prevented
events, modifier clicks, text selection and the second click of a double-click
do not advance. Clicking outside an open presentation menu dismisses it without
advancing. `window.camelliaVisualize.presentation.clickToAdvance` identifies
host-provided click navigation so decks can avoid registering duplicate handlers.

## Workspace data binding

A card may declare one or more data sources:

```html
<script type="application/json"
        data-viz-data="relative/data.csv"
        data-viz-name="rows"></script>
```

At create/update time Camellia resolves the path inside the conversation
workspace, parses JSON, CSV or TSV, and replaces the declaration with an inert
JSON script block. Cards read a defensive copy with
`window.camelliaVisualize.data.get("rows")`, `.has("rows")` or `.list()`.

Bindings are snapshots: editing the source file does not mutate an existing
card until the card is updated with a new fragment or patch. Limits are 2 MB per
source, 8 MB total and 8 sources per card. Paths outside the workspace, URLs and
unsupported extensions are rejected. Place data declarations before the card
script that reads them.

## Structured actions

After a pointer or keyboard gesture inside the card, a card can emit:

```js
window.camelliaVisualize.action({
  type: "choose-destination",
  label: "海边放空",
  payload: { destination: "coast", score: 4.4 }
});
```

The host validates the action, immediately inserts a concise card choice into
the composer, and keeps the structured JSON envelope for the prompt. It shows a
removable "card action" row above the input and never sends the message
automatically. The envelope carries the `cardId`, so the next turn can update the
same card. It refuses to overwrite an existing draft. Action payloads are bounded
to 1.4 KB so the resulting envelope fits the composer.

## Closed loop

The supported workflow is:

1. The model creates a card with controls and state.
2. The user changes the card; its state is saved.
3. A card action immediately places the choice and its structured prompt in the composer.
4. The user reviews the composer and sends the message.
5. The model treats the envelope as the confirmed choice and can publish a new
   revision of the same `cardId` in its reply. The card retains its saved state.

The model instructions explicitly connect steps 4 and 5. The host does not send
the message or start a follow-up turn on its own.

## Workspace images

The fragment may contain `<img data-viz-src="relative/path.png" alt="...">`.
Before the card is stored, Camellia resolves the path against the conversation
workspace, checks that its real path remains inside that workspace, validates
the image signature and extension, and replaces it with an inline data URL.
External URLs are rejected. PNG, JPEG, GIF, WebP, SVG, BMP and AVIF are
supported; each image is limited to 5 MB and all images to 12 MB across at most
16 images. SVG files containing scripts, foreignObject or inline event handlers
are rejected.

The original workspace file is not copied into the project. The card remains
readable after the source file changes because the image is embedded in the
card when it is created or updated.

A saved fragment may also construct a relative image URL in JavaScript (for
example `img.src = ROOT + file`), which the static `data-viz-src` pass cannot
rewrite. The sandboxed card sends that path over the card message channel; the
host resolves it against the same conversation workspace and returns a bounded
data URL. Only image extensions are accepted, path traversal is rejected, and
remote image URLs still require the card's approved HTTPS origins. The same
bridge serves card revision previews, with the revision dialog passing the
card's session and id to the host.

## Short workspace videos

Cards may embed short local videos with:

```html
<video data-viz-src="relative/clip.mp4" controls playsinline></video>
```

MP4, M4V, MOV, WebM and OGV are accepted. Camellia validates the file signature,
requires the file to stay inside the conversation workspace and replaces the
source with a local `data:` URL. Limits are 6 MB per video, 12 MB total and
three clips per card. Codec playback still depends on Chromium/Electron.

Videos are embedded, so they remain available offline and in an exported HTML
snapshot. They are not streamed and should be short. Exiting presentation mode
pauses all media in the card; presentation decks should also pause hidden
videos when changing slides.

## Network access

Real network access is opt-in per card. The model declares up to four HTTPS
origins with `network_origins`; they are normalized to scheme + host + port and
stored with the card. Nothing loads from those origins until the user approves
the card in its header. Revoking access reloads the sandbox without the origin.
Changing the declared origins clears prior approval. The desktop checks the
version on approval and proxy requests. All copies of the same live version
in the conversation window refresh their network policy together.

After approval:

- `img-src` and `media-src` include only the approved origins.
- A card can play an allowlisted remote `<video src="https://...">`.
- `window.camelliaVisualize.network.fetch(url)` uses a host proxy rather than
  iframe network access. It supports HTTPS `GET`/`HEAD` only, omits credentials,
  rejects redirects, times out after 10 seconds and caps text responses at 2 MB.
- Remote scripts, remote styles, forms and arbitrary iframe connections remain
  blocked.

The network permission is card metadata rather than interaction state, so
resetting controls does not silently grant it again. Mobile card documents do
not currently receive approved network origins.

## Styles

The card supports `whale`, `paper`, `editorial`, `sketch` and `terminal` styles.
`whale` follows Camellia's current light/dark theme; `paper`, `editorial` and
`sketch` keep a light document surface, while `terminal` keeps a dark terminal
surface. The style sets the card's default colors, typography, borders and
table/button surfaces. Fragments can use the exposed CSS variables such as
`--viz-bg`, `--viz-fg`, `--viz-muted`, `--viz-border`, `--viz-accent`,
`--viz-good` and `--viz-warn`. The style is metadata and can be changed through
an update without replacing the card.

## Security boundary

- The fragment must be an HTML body fragment without `html`, `head`, `body` or
  doctype tags.
- Maximum fragment size is 200,000 UTF-8 bytes.
- The iframe uses `sandbox="allow-scripts"` only. It cannot access the host
  origin, cookies, local storage, forms, popups or top navigation.
- CSP denies frames, objects and form submission. Network images, media and
  proxied fetches are limited to user-approved HTTPS origins; fonts remain
  inline data only.
- Card code may request a message be placed in the composer only after a user
  pointer or keyboard event inside the card. It cannot send the message.
- Card state writes and structured actions use the same card-frame message
  channel and are size bounded by the host.
- Card IDs are UUIDs and fragments stay inside the owning conversation
  directory.

## Limits

- Self-contained HTML, inline CSS and inline JavaScript only.
- External network access requires explicit per-card origin approval; remote
  scripts and styles remain unavailable.
- Workspace images are embedded as data URLs and are not hotlinked.
- Workspace videos are short, local snapshots rather than streaming sources.
- No direct host API access.
- No automatic message sending.
- A card is conversation-scoped and is not copied into forks.
- No freehand annotations or cross-conversation card library yet.
- Workspace data is embedded as a snapshot rather than hot-linked.

## Verification

- `tests/visualize.test.js` covers storage, traversal rejection, size limits and
  result detection, state persistence, JSON/CSV binding, short-video embedding
  and the interaction bridge.
- `tests/visualize-scroll-ui.py` covers a card whose height changes while the
  user reads earlier history; the transcript must keep its reading position.
- `tests/shared-conversations.test.js` covers parent-only exposure, persistence,
  retrieval and deletion cleanup.
- A real Chromium iframe smoke checks rendering, automatic height, persistent
  state, data access and structured actions.
- Android `VisualizationDialogTest` covers native-only summary rows, actual card
  interaction, Close/Back, page/background cleanup, late delivery and collection
  after repeated open/close cycles. It requires a disposable emulator.
- iOS protocol checks cover metadata parsing, revision deduplication, tool-result
  inheritance, scoped endpoint paths and history weight. External HTTP checks
  cover per-request response limits. WebKit rendering and teardown require Xcode
  and an iOS simulator/device; Windows source checks do not establish runtime parity.
