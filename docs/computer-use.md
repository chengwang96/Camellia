# Background computer use

Camellia can operate a website or a native application for a task without
turning over the user's foreground keyboard, pointer or clipboard. This is an
opt-in, task-scoped capability, not a remote-desktop mode.

## Enable and install

Settings → Third-party integrations → **Background computer use** contains:

- **Allow background computer use** enables the four
  `camellia_computer_use_*` tools for new turns.
- **Background computer use requires no confirmation** is on by default.
  Background web and desktop tasks start directly. Foreground takeover remains
  an explicit user action through **Take over**; navigating to a new website
  and uploading files also still require confirmation. Turning
  this setting off pauses the model's first `start` call at
  `awaiting_approval`; nothing is launched until the user chooses
  **Allow once**, **Allow for this session**, or **Deny**. Session approval skips
  prompts for later tasks in the same conversation until Camellia restarts.
  Stop and Take over remain available.
- Camellia discovers both runtimes automatically. It checks the managed
  `computer-use/` folder, versioned install folders, common per-user and
  system install locations, `PATH`, and (on macOS) `CuaDriver.app`. The
  settings page shows either **ready** or **not installed**; it never asks the
  user to type a path just to get started.
- **Web runtime** can be installed from the settings panel as the pinned
  `chrome-devtools-mcp@1.16.0`. **Install Cua Driver** downloads the exact
  pinned Windows x64 zip (`cua-driver-rs-0.73.7-windows-x86_64.zip`) from the
  official `trycua/cua` release, verifies its SHA-256, and installs the
  complete binary folder under `<data folder>/computer-use/cua-driver/<version>/`.
  On macOS it downloads the pinned universal archive
  (`cua-driver-rs-0.73.7-darwin-universal.tar.gz`), verifies its SHA-256,
  extracts `CuaDriver.app`, verifies the bundle's code signature and
  `com.trycua.driver` identifier, installs the signed bundle under the same
  versioned data folder, and registers it with LaunchServices so macOS
  attributes Accessibility and Screen Recording to Cua Driver's app identity.
  Neither path runs the vendor's `install.ps1`/`install.sh`, edits `PATH`,
  writes `/Applications`, requests elevation or connects Codex/Cursor.
  **Scan again** re-detects the private copy. Other platforms keep the
  official installer path. Nothing is downloaded until the user chooses an
  install action.
- **Website login window** opens a visible browser window on Camellia's
  persistent web profile for a supplied `http(s)` URL. It reports whether the
  login window is open, whether login state is saved, and offers **Clear login
  state** when no web task or login window owns the profile.
- Web tasks and the login window launch any installed Chromium-based browser:
  Camellia looks for Google Chrome first, then Chromium, then Microsoft Edge,
  so a machine with only Edge installed works without installing Chrome. The
  browser only needs to expose a CDP endpoint with the headless flags Camellia
  passes; `CHROME_PATH` can point at a custom Chromium binary.
- Two path fields remain under **Advanced executable overrides** for a signed
  or managed build. An override must be an absolute path that exists; leaving
  it empty restores automatic detection. On macOS, grant Accessibility and
  Screen Recording to the installed `CuaDriver.app` identity before starting
  a desktop task.

The pinned web runtime installs with the Node.js binary bundled with Camellia.
The install runs `npm` with `--ignore-scripts` into a staging prefix and accepts
the result only when the installed version and package-lock integrity match the
pinned `npmIntegrity`. It is stored under `computer-use/node_modules/` and does
not change the user's global npm installation.

Exact upstream revisions and hashes are recorded in
`integrations/computer-use/pins.json`.

## Model contract

The turn receives four tools:

| Tool | Purpose |
| --- | --- |
| `camellia_computer_use_start` | Bind one web or desktop target to the current turn and return the first observation. |
| `camellia_computer_use_observe` | Take a fresh bounded accessibility snapshot and optional preview. |
| `camellia_computer_use_act` | Navigate, click, fill, type, press, upload or capture one bounded action. |
| `camellia_computer_use_finish` | Release the task and record its outcome: `completed`, `failed`, `cancelled` or `needs_login`. |

Every call carries the current turn token. A task is also bound to its
conversation and native run generation, so a later turn or another
conversation cannot drive it. Only one live computer-use task is allowed per
conversation. Web tasks share one dedicated persistent Chrome profile under
the Camellia data directory, so only one web task or login window can use that
profile at a time.

A web target can instead select `surface: "project"` and optionally `page_id`.
This attaches the same four tools to the visible shared localhost project
browser described in [Project preview browser](design/project-browser.md).
Project mode preserves the visible tab on finish and supports element/region
annotations plus per-annotation `resolved` or `blocked` results. Background
web remains the default and keeps the behavior below.

When approval is required, `camellia_computer_use_start` returns
`awaiting_approval` and the model must wait instead of retrying. A compact
modal dialog over Camellia shows the real target separately from the
model-authored title and goal: the exact `http(s)` URL for web tasks, or the
app name, PID and window id for desktop tasks. It offers **Allow once**,
**Allow for this session** and **Deny**. Session approval applies to this task
and later tasks in the same conversation. The dialog is the only approval entry
point; the work panel does not duplicate the decision buttons. Approval expires
after five minutes, and denial, `Esc` or timeout cancels the task before any
upstream process, page or app is opened. If Camellia is not focused, a system
notification and taskbar flash announce the pending decision without stealing
foreground focus.

## Web tasks

Web tasks run a headless Chrome on Camellia's dedicated persistent profile
(`<data folder>/computer-use/chrome/profile`), and Chrome DevTools MCP attaches
to that Chrome through `--browserUrl`. Camellia never attaches to the user's
own browsing profile and never brings a web task tab to the front. The model
acts through the accessibility snapshot and Chrome DevTools MCP, with
screenshots used only for explicit previews.

Because the profile is reused, a website login survives between tasks and
across Camellia restarts. To sign in, the user opens a visible Chrome window
on that same profile from **Settings → Third-party integrations → Background
computer use → Website login window** (or with **Open login window** on a web task card that returned
`needs_login`). The user signs in there — including multi-factor, passkey, QR
or SSO flows — closes the window, and later web tasks reuse the cookies.
Chrome discards session-only cookies when it exits, so Camellia snapshots them
into `.camellia_session_cookies.json` inside its own profile (mirroring
Skyvern's profile sidecar) and re-injects them through Chrome DevTools before
the next page loads; the site can still expire or replace them at any time.
Anonymous cookies written by an ordinary web task do not turn on the saved-login
indicator; only cookies captured from the website login window mark login state
as saved (and a later task preserves that marker while updating cookies).
Passwords and one-time codes never pass through the model: when a task meets
a sign-in wall, the model calls `camellia_computer_use_finish` with
`outcome: "needs_login"`, names the site and asks the user to sign in through
the login window. The login window and web tasks hold the profile exclusively;
a task refuses to start while the window is open, and the window refuses to
open while a web task is running. **Clear login state** removes Camellia's
Chrome profile directory when neither is active.

A task starts with only its approved target site allowed. Navigating or
redirecting to another site pauses before the new page is read or acted on
and asks the user to confirm that site; denial blocks the action without
calling the upstream. An automatic `http` to `https` upgrade for the same
host is the same site and does not prompt; a different host, subdomain or
port still does. Approval is scoped to the current task. Uploads also
require a per-action confirmation showing the absolute source files and the
destination page. Only after approval does Camellia copy those files into a
temporary staging folder and pass the staged paths to Chrome DevTools MCP;
the staging folder is removed after the upload. The MCP server is started
without `--allow-unrestricted-paths`.

The flow is: open the target URL, take a snapshot, act on a snapshot `uid`,
observe again, and finish. A failed selector or stale snapshot is returned to
the model; Camellia does not silently click coordinates. Before each
screenshot, Camellia reselects the isolated headless page so an idle tab still
produces compositor frames; the reselection never brings a user-visible browser
or native window forward. Web observations list the available pages, and
`page_id` can select a specific tab before observing, acting or capturing.
Web screenshots are written to a per-capture temporary file in the OS temp
directory and read back by Camellia before the file is removed, so a complex
page larger than the MCP's 2 MB inline-attachment threshold still gets a
high-resolution work-panel preview. A screenshot action whose decoded image
would exceed the 5 MiB inline limit keeps the work-panel preview but omits the
inline image from the tool response.

## Desktop tasks

Desktop tasks start `cua-driver mcp` in standard permission mode and use only
background delivery. A task must name either an exact `pid` and
`window_id` or an app with exactly one window; Camellia refuses an ambiguous
app target rather than guessing. Actions use `element_token` values from that
observation when possible. Set-value and native menu paths are supported.
If the target window is minimized, Camellia returns an explicit error instead
of exposing a title-bar-only UIA tree; restore the window before retrying.

Modifier key combinations are refused in desktop mode. Cua Driver's Windows
legacy-Win32 hotkey route briefly takes the foreground to make accelerators
land, so it is incompatible with Camellia's non-interference contract.
Single-key presses, element actions, set-value, menus, typing and pixel input
remain available on routes the driver reports as background-safe.

Camellia does not send `delivery_mode: "foreground"`. If Cua Driver returns
`background_unavailable`, the refusal is reported to the model. The task can
continue with a different accessibility route, or the user can stop or take
over. Visible takeover is an explicit user action, not an automatic retry.

Desktop limitations are the driver's limitations: Chromium DOM content, GTK
controls, VCL/LibreOffice accelerators, terminals and canvas surfaces may
refuse background input. A minimized or occluded window may also lack a
visible screenshot. These are reported as structured refusals rather than
being treated as success.

## Work panel

After a task starts, the work panel shows a compact card with:

- task kind, status and goal;
- the latest page title and site;
- for web tasks, a login-state strip showing whether the login window is open,
  whether website login state is saved, and **Clear login state**;
- the latest screenshot preview, when available; select the image or
  **View full preview** to open the whole screenshot in an in-app viewer.
  `Esc` or the close button returns to the work panel;
- one **Current step** line while the task is starting, running or stopping;
- a compact **Diagnostics** disclosure containing the bounded accessibility
  snapshot. It is closed by default so internal `uid` data and page text do not
  dominate the normal card;
- **Stop** (all tasks), which aborts the task, closes the upstream session and
  records "Stopped by the user";
- **Take over** (desktop and project-preview tasks), which closes the automated session,
  records "Taken over by the user" plus a distinct `take-over` audit action,
  and hands the manual continuation to the user. Project tabs stay open.
- **Open login window** (web tasks), which opens a visible Chrome window on
  Camellia's web profile at the last observed site so the user can sign in.
  It appears as the primary action on a `needs_login` task, and as an optional
  secondary action on a stopped (`cancelled`) web task that observed a URL.
  Completed tasks do not show it.

The live computer-use card is collapsible; its summary row shows the task kind
and current state. The persistent **Computer use audit** sits immediately below
that card, before Changes, Subtasks and Artifacts. It is closed by default and
remains the single long-lived record per task; the live card no longer repeats a
separate Recent-actions list.

Stop and Take over use the same safe termination path: no late input can land
after either one. The difference is intent and reporting. Take over is
meaningful for desktop and project-preview tasks because the real application
window or project tab remains for the user to continue. A background web task
runs in a headless Chrome on Camellia's own profile, so Take over cannot hand
over that browser state; it only releases the automated session, and manual
continuation happens through the visible login window. The work panel
therefore shows **Stop** for background web tasks and keeps both Stop and Take
over for desktop and project-preview tasks.

The work panel's `view` sync keeps the latest screenshot preview and last
observation while the app session owns the task, including after Finish. A
full application restart clears live task state but keeps the audit history.
Opening the panel always re-syncs the current conversation's task, so a card
cannot remain stuck on an older task when a new one is already Running.

Approval is requested separately in the modal decision dialog. While a task is
still `awaiting_approval`, the work-panel card is read-only and says that the
confirmation dialog is waiting for a decision.

The same dialog handles mid-task confirmations. A **Website access** dialog
shows the requested URL and warns that it can use logins saved in Camellia's
web profile; a **File upload** dialog lists the exact source paths and the
destination page together in its target block. A phone connected with control
permission shows the same destination first, followed by all projected source
paths without a line-count cutoff, so the complete bounded list remains
readable in the work sheet. File upload confirmations are always one-time. Website
access offers **Always allow this site in this conversation**, which remembers
that host for the conversation so later tasks do not prompt for the same
site. A website redirect can request a
confirmation during the start call itself; that dialog shares the five-minute
approval budget, so an unanswered prompt ends the task and releases its
browser instead of leaving `start` pending beyond the tool timeout. Finishing
or stopping the task cancels a pending website confirmation without recording
an approval or a denial.

While a task is starting, running or stopping, the card shows one **Current
step** line instead of a replay of internal tool calls. The latest bounded
accessibility snapshot sits in a compact closed **Diagnostics** disclosure.
The persistent **Computer use audit** is a top-level work-panel disclosure
alongside Changes, Subtasks and Artifacts, and is the single long-lived record
for the conversation.

Audit rows are metadata only: task id, session, engine, task kind,
action/tool name, a fixed status token, success flag and timestamp. Upstream
result and error text are never persisted, so an echoed typed value, field
value, page title, selector or screenshot payload cannot reach the audit.
Typed text, element values, clicked coordinates, full page snapshots,
screenshots and action arguments are never written. The log lives at
`<data folder>/computer-use/audit.jsonl`, is retained across restarts, and is
rotated once at 2 MiB so total storage stays bounded.

Stop first enters `stopping`, cancels the pending MCP request, and terminates
the upstream process tree. It reports `cancelled` only after the in-flight
action has settled and the process has exited, so an action cannot be
acknowledged as successful after the task was stopped. If the upstream cannot
be terminated, the task is reported as failed instead of claiming a safe stop.
Finish follows the same rule: it closes the upstream before writing the final
outcome. A close failure leaves the task failed and addressable, with Stop and
Take over still available so the user can retry termination.

Stopping the conversation, finishing the turn, closing the application or
using either control closes the task's MCP connection. Late actions from a
closed task are refused.

Closing Camellia also captures the current login-window cookies, closes the
visible Chrome login window and clears its watcher. If Chrome has not exposed
its DevTools endpoint yet, the window is terminated directly so it cannot keep
the persistent profile locked on the next launch.

## Verification boundary

The per-category status, performance thresholds, accessibility matrix,
macOS environment matrix and post-restart user checklist are kept in
`docs/computer-use-acceptance.md`.

The web path is verified on Windows against `chrome-devtools-mcp@1.16.0`:
an isolated headless Chrome opened `https://example.com`, returned an
accessibility snapshot and a high-resolution JPEG preview, and released the
session. The renderer check covers the approval dialog, card, preview, stop,
takeover, target and mid-task confirmation dialogs, top-level audit disclosure
and a narrow layout. The real-runtime file channel also preserves a 2.8 MB
noise-page preview; inline tool delivery now allows screenshots up to 5 MiB
decoded per image.

`node tests/computer-use-live.cjs` drives the pinned runtime through the
production engine with a local two-tab fixture. It opens a second tab, waits
20 seconds while that tab is idle, selects it by `page_id`, and captures a
~75-80 KB high-resolution preview in 134 ms. Screenshots of the two tabs have
different SHA-256 hashes, so the result is the requested tab rather than a stale
compositor frame. The same run approves session A, stops it so the shared web
profile is free, starts a separate real browser session for conversation B
and requires a new approval, proving the session scope with real MCP processes
rather than a fixture. After filling and typing a unique value, it reads the
persistent audit and asserts that the value, page title, action arguments,
structured results and screenshot payload are absent; the rows contain only
the fixed status vocabulary.

`node tests/computer-use-desktop-live.cjs` builds a WinForms fixture and runs
the real Cua Driver 0.73.7 path. The fixture stayed in the background while
another application held the foreground; Camellia set its Edit value through
UIA, read the new value back from a fresh tree, and sampled the foreground
HWND/PID, physical cursor and clipboard immediately and 350 ms after the
action. All were unchanged:
`foreground=True, cursor=True, clipboard=True`. Minimizing the fixture made
Cua report `minimized:true`; both observe and act were refused, no value
landed, and the window worked again after restore. This check deliberately
does not require Camellia to steal foreground: a background target is the
stronger non-interference case.

`node tests/computer-use-wpf-live.cjs` repeats the desktop contract with a WPF
TextBox, a different UIA provider from WinForms. The background value was set
and read back, foreground/pointer/clipboard were unchanged, and the value did
not enter the audit.

`node tests/computer-use-runtime-upgrade.cjs` installs
`chrome-devtools-mcp@1.15.0` into a fresh data folder, runs the production
installer to upgrade it to the pinned 1.16.0, starts the upgraded MCP server,
lists its tools, and repeats the install. The upgrade and repeat are
idempotent; the upgraded server reports version 1.16.0.

`node --expose-gc tests/computer-use-performance.cjs` defines the performance
acceptance budgets. The recorded maxima were 866 ms for web start, 5 ms for
observe, 331 ms for fill, 157 ms for a screenshot after a 20-second idle,
167 ms for finish, 199 ms for desktop start, 81 ms for desktop observe and
35 ms for desktop act. RSS growth was 1 MB across three web cycles; no
upstream process remained.

The persistent-audit regression forces an upstream to echo a typed value, a
filled value, a failed selector and a structured secret, then captures a
screenshot. It verifies that the raw audit and a reopened history contain none
of those values and that every row uses only `ok`, `refused`, `observed`,
`captured`, `recorded`, or a lifecycle/approval status token. The real web and
desktop live checks repeat the typed/set-value portion against Chrome DevTools
MCP 1.16.0 and Cua Driver 0.73.7.

A restarted Camellia instance was also exercised end to end: the modal
approval card appeared, **Allow for this session** was recorded, the task
returned `running`, `page_id:3` selected the second tab after a 20-second
idle, a preview was captured, and Finish closed the session with no
leftover Chrome or MCP process. A second task in the same conversation
started in 0.99 seconds without another prompt.

The audit sanitization fix is exercised with both real runtimes and is loaded
in the current 21:30:10 instance. On startup Camellia migrates `audit.jsonl`
and its rotated file in place, dropping legacy result/error text and keeping
only status tokens. The real typed/fill/set-value checks in the live web,
desktop and WPF scripts exercise the same production recorder.

After the 2026-12-14 restart, the live audit file was migrated in place: all
76 rows used status tokens only, with zero `error` fields and no URL, click
result text, page title or image payload. The later approval-timeout attempt
added two safe rows, and the post-restart acceptance tasks added 33 more; the
current 111-row file remains status-only.

The panel UI check now audits keyboard-only approval, the approval focus trap,
Escape denial, focus restoration, the preview keyboard path, work-panel
stop/takeover/disclosure controls, visible focus, accessible names, dialog
roles and the live status region. The actual post-21:30 approval and work
panel pass is the user checklist in `docs/computer-use-acceptance.md`.

The Android work sheet is verified with the same snapshot projection. A control
device sees task progress, a preview, start approval, origin and upload
confirmation, stop and desktop takeover; read-only and archived snapshots do
not build actionable approval controls. The upload card regression uses the
protocol maximum of 32 source files and checks the rendered target block for
the destination plus all 32 paths, with no Android line cap.
`RemoteComputerUseTest` passes 5/5 on an
API 35 emulator, and the Android JVM suite passes 373/373. The emulator needed
`ANDROID_EMULATOR_NETSIM_DISABLED=1` because the host HTTP proxy string crashes
its bundled `netsimd`; this is a local test-environment workaround, not an app
setting. A real phone and a real end-to-end computer-use runtime from Android
remain unverified.

The no-late-input contract is also exercised with a real MCP child process:
the test starts a deliberately slow click, waits until the click has reached
the upstream, then stops the task. Camellia reports `cancelled`, the click
promise rejects, and the delayed input file is never written. A unit test
covers an upstream that cannot be terminated; that path reports failure and
keeps the session addressable instead of claiming a safe stop. Another checks
that a failed `finish` is retryable through Stop.

Startup is serialized with cancellation. The client is attached before MCP
initialization, and stop or application shutdown waits for the startup path to
settle. Real child-process tests cover:

- stop while `new_page` is still pending: the start call reports stopped, panel
  lookup is cleared, and no later action can reach the upstream;
- application shutdown during startup: the same task is cancelled, its MCP
  child has exited before `close()` returns, and a new start is refused;
- initialization failure: the start call reports failed only after the real
  child process has exited;
- post-initialization failure (missing required tools): the same close-before-
  return rule is verified against a real child process.

Approval behaviour is covered separately: approval starts the upstream only
after **Allow once** or the current task's session approval, denial and timeout
are reported as `denied` and open nothing, stopping during approval launches
nothing, and the audit log contains action metadata but no action arguments or
screenshots. A stdio-bridge
regression also keeps `camellia_computer_use_start` on the long-tool timeout,
so a person who takes up to five minutes to approve does not race the bridge's
ordinary request limit.

The native path is live-verified on this Windows machine with the pinned Cua
Driver 0.73.7 release:

- A background WinForms Edit element accepted a UIA `set_value` while another
  application stayed foreground. A fresh observation contained the new value.
- Foreground HWND/PID, physical cursor coordinates and clipboard text were
  unchanged immediately after the action and after a 350 ms settling delay.
- A minimized target is reported by Cua as `minimized:true`; Camellia refuses
  observe and act, so no input is delivered to a title-bar-only tree. Restoring
  the window resumes normal observation and actions.
- Cua Driver's Windows `hotkey` route is deliberately excluded: even its
  background mode briefly fronts legacy Win32 targets to make modifiers land.

Cross-conversation approval is live-verified at the engine boundary with two
real browser processes. The renderer test switches to a second conversation,
receives its approval event, and asserts that **Allow once** is sent for that
session. The actual approval card and same-conversation skip are verified in
the restarted application.

The managed installer is covered by unit tests for both platforms (checksum,
pinned asset names, macOS code-signature and bundle-id rejection, cleanup of
partial installs, version pruning and detection). The macOS path was also run
once against the pinned universal archive in a temporary data folder: the
download checksum, `CuaDriver.app` signature, LaunchServices registration and
installed `cua-driver --version` all succeeded. Real TCC grants for
Accessibility and Screen Recording and the macOS desktop task itself still
need the signed application checks listed below.

macOS still requires a real signed application, a real TCC grant and a second
interactive desktop. Do not describe the macOS path as live-verified until
these checks are complete:

1. macOS: signed Camellia app and CuaDriver.app permissions.
2. A background app action while the user types.
3. A window that tries to raise itself during the task.

The acceptance goal remains zero foreground focus changes, zero physical
pointer movement and zero clipboard rewrites while a task runs; stop and
takeover must leave no late input.
