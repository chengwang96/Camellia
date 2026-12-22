# Project preview browser

The right-hand preview workspace is a docked tab strip for files, ordinary web
pages and localhost projects. Each native browser or project tab is a separate
`WebContentsView`; the original file previewer supplies file tabs in the same
workspace. Background computer use keeps its existing isolated headless Chrome
profile and lifecycle.

## Ownership and views

`src/main/project-browser.js` owns native tabs, view bounds, persistence and
agent leases. Tabs belong to a conversation and restore their type and URL
after restart. A workspace-keyed persistent Chromium partition keeps project
storage separate from official Web providers and the background computer-use
profile. Ordinary browser tabs use a separate persistent browser partition.
Restoring a tab does not recreate a live renderer until the preview is opened.

Views use `sandbox:true`, `nodeIntegration:false` and `contextIsolation:true`.
The isolated preload has no general Camellia bridge. Project tabs accept only
loopback HTTP(S) URLs and expose annotations and the scoped project-agent
contract. Ordinary browser tabs accept public HTTP(S) URLs, but do not expose
project annotations, viewport emulation or Agent control. **Open externally**
is an explicit user action.

## Local project discovery

The header button opens a project chooser with the same width as the other
side panels. It contains a local URL field, a return-to-current-preview action
when available, and the discovered project list. The full browser opens only
after the user selects a candidate or submits a URL. The workspace **+** action
opens an in-workspace new tab with file, browser and project choices; choosing
a project folds back into this small chooser while keeping the workspace open;
cancelling returns to the unchanged new tab. Opening any of the three top side
panels preserves the full-height workspace; the small panels remain mutually
exclusive and appear above it on narrow screens. Agent opened previews continue
directly into the shared project tab.

The preview panel also discovers running local projects instead of requiring a
URL. Discovery has two relevance levels: services linked from the current
conversation or matching its project path appear first, followed by other
plausible development servers on this computer. A candidate opens only after
the user or agent selects it.

The main process reads listening sockets and their owning processes, then
probes a bounded set of loopback HTTP endpoints. Windows uses PowerShell and
CIM; other platforms use `lsof` and `ps`. This is not a subnet or port-range
scan. Candidates require a conversation link, a current-workspace match or a
recognised development-server command. A runtime name such as `node.exe` or a
common port alone is insufficient. Camellia's own executables and process are
excluded, and the root URL must return HTML; JSON-only and other non-HTML
services are omitted. The bounded HTML response is used for the page title.
Candidates that respond are labelled **Running**, with the HTTP status available
in the status tooltip. Discovery never launches a project. Workspace manifests
with a `dev` or `start` script are listed as **Stopped** when no matching server
is running; **Start** is an explicit user action that runs the allowlisted npm
script with the bundled Node.js runtime, without a shell, and records logs.

`conversationContext` supplies the current workspace path and local URLs from
up to 80 recent messages, capped at 300 KB of text. Results are cached for ten
seconds and refreshed every fifteen seconds while the panel is visible. Only
candidate title, URL, process name and relevance reason are shown; full command
lines stay off the UI.

`camellia_computer_use_start` with `surface: "project"` and no URL or `page_id`
selects the highest-ranked candidate. Explicit URLs and existing tab IDs retain
their previous behavior.

## Preview workspace tabs

The expanded workspace mixes file, browser, project and new-tab entries in
creation order. A person can keep several entries open, switch between them
and close them individually. Closing the active tab selects another available
preview; closing the final file, browser, project or new-tab entry always hides
the workspace. On narrow screens the active tab is
scrolled into the visible part of the tab strip.

Each browser or project retains its own `WebContentsView`, including form
values, storage and JavaScript state while another tab is active. File tabs
reuse the existing file previewer and remain for the lifetime of the renderer;
unlike native URLs, file tabs are not restored after an application restart.
Opening another file or closing a file tab uses the existing edit-saving and
close handling. Both the file-header close action and the tab close action
remove the file tab. Git changes also use this shared file surface and wait
for that close handling before replacing a file preview.

A preview-generation token, cancellation of pending file reads and cancellation
of Markdown rendering prevent a slow response from an old file from replacing
the newly selected project or file. Project activation hides the file surface
without destroying its native view. File activation hides the native view and
closes the Git surface before loading the selected file.

The workspace is an in-flow right-hand column on desktop, with its own top tab
strip and window controls. Navigation and project tools share one single-row
toolbar; narrow widths scroll it horizontally instead of wrapping. File tabs
show only file actions, browser tabs show
the address bar, and project tabs additionally show annotation and viewport
tools. Small screens use an overlay while preserving access to the conversation
drawer. Resize controls size the whole workspace, retain saved widths and
respect narrow viewport bounds. The viewport selector uses the shared action
menu; the native page is temporarily hidden while that menu is open and restored
when it closes.

## Agent contract

`camellia_computer_use_start` accepts these additional web-target fields:

- `surface: "project"` selects the visible project tab. Omitting it preserves
  the existing `background` behavior.
- `page_id` attaches to an existing project tab. When URL is also present, the
  tab navigates after the usual site checks.

The other three tools retain their existing shape. Project mode supports
observation, click, fill, type, press, upload and screenshot. The Electron
`webContents.debugger` is scoped to the project view; Camellia does not start a
global remote-debugging port or expose arbitrary JavaScript execution to the
model. Element activation uses the latest observed selector with a unique DOM
match, rather than blind coordinates. Screenshots use Electron `capturePage`.

A project agent holds a control lease for its conversation. Stop and Take over
release that lease and preserve the tab and its state. Later actions through
the released task fail. The original background web task remains Stop-only and
continues to close its headless browser.

`camellia_computer_use_finish` accepts `annotation_results` only for project
tasks. Each row names an annotation from the same conversation, `resolved` or
`blocked`, and a short note. The host validates ownership and persists the
status. This is the agent's verification report, not an automatic host claim
that a visual issue was fixed.

## Annotation flow

`src/main/project-browser-preload.js` supplies element and region selection.
The main renderer owns the comment form, so page content never supplies a
privileged editing surface. Short landscape layouts use a scrollable overlay;
the native page is hidden while an annotation overlay is active. Escape cancels
the active selection or annotation editor without closing the workspace.

An annotation stores:

- conversation, workspace and tab ownership;
- type, URL, comment and geometry;
- role/name/test ID/CSS-path locators and viewport/DPR;
- before/after style declarations for supported properties;
- a JPEG screenshot and draft/sent/in-progress/resolved/blocked/reopened state.

The current UI records requested style changes in the annotation. It does not
apply a temporary style override to the live page.

**Add annotations to composer** uses the normal text and image attachment
path. It never sends automatically. The prompt distinguishes trusted user
comments and requested styles from untrusted URL, DOM, text, geometry and
computed-style evidence. Annotation files live under the Camellia data folder
in `project-browser/`; they are separate from the metadata-only Computer Use
audit log.

Origin changes and uploads reuse the existing Computer Use confirmations.
Uploads still use approved temporary staging paths. Password input values are
omitted from project observations.

## Main modules

- `src/main/project-browser.js`: tabs, views, leases and IPC.
- `src/main/project-discovery.js`: listener inventory, relevance ranking and
  bounded loopback HTTP probes.
- `src/main/project-browser-debugger.js`: observation, bounded actions and
  screenshots for one project view.
- `src/main/project-browser-annotations.js`: validated annotation persistence,
  prompt construction and resolution.
- `src/main/project-browser-preload.js`: isolated element/region selection.
- `src/renderer/chat/project-browser.js`: unified file/browser/project tabs,
  new-tab actions, toolbar modes, viewport controls, annotation editor and
  composer handoff.
- `src/renderer/shared/file-preview-panel.js`: shared file preview, edit-saving
  close handling and stale-read/Markdown cancellation.
- `src/engines/computer-use.js`: background/project routing and task lifecycle.

## Verification

- `node --test tests/project-browser.test.js tests/project-browser-lifecycle.test.js`
  covers annotation persistence, ownership, the production Computer Use project
  route, startup cancellation and takeover. It also checks public-browser
  storage isolation, blocked project-agent capabilities and type-aware restore.
- `node --test tests/project-discovery.test.js` checks URL extraction, relevance
  ordering and probe filtering; `node tests/project-discovery-live.cjs` verifies
  a real listener, process and page title.
- `node tests/project-browser-live.cjs` exercises real Electron views against
  a local application: shared form state, click, password masking, approved
  upload, element and region screenshots, viewport emulation, origin approval
  and takeover.
- `node tests/project-browser-app-live.cjs` starts the production Camellia main
  process and verifies discovery, project navigation, real element selection,
  screenshot persistence, composer handoff, file tabs, conversation-image click
  opening a real full-height image preview, a real browser tab from the new-tab
  page and shared project state at 390px.
- `python tests/project-browser-ui.py` checks the real workbench at
  1440×900, 844×390 and 390×844, including the chooser, new-tab actions,
  file/browser/project toolbar modes, tab switching and closing, active-tab
  scrolling and the annotation composer.
- `python tests/file-preview-resize-ui.py` and `python tests/git-panel-ui.py`
  cover whole-workspace resizing, file-preview compatibility and Git handoff.

Remote interactive mobile browsing, live style overrides and a full
console/network/performance Developer Mode remain separate phases.
