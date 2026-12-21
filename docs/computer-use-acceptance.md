# Computer use acceptance record

Date: 2026-12-14 (Asia/Hong_Kong)

2026-12-16 review-fix update: approval target display, per-origin and upload
confirmations, file-based high-resolution previews, login-window shutdown,
runtime integrity verification and automated regressions below.

Machine: HP, Windows 11 Home 10.0.26200, x64

Camellia Dev: pid 288608, started 2026-12-15 01:50:53 (latest restart;
earlier validation instances at 21:30:10 and 23:50:27)

Runtimes: Chrome DevTools MCP 1.16.0 (`8c6159e`), Cua Driver 0.73.7
(`fb3fb6b`), Node 24.16.0, Python 3.13.9

Status vocabulary:

- **PASS**: automated or live evidence is complete.
- **FIXED**: a defect was found, changed and regression-tested.
- **BLOCKED**: needs an environment or cooperative fixture that is not
  available here; the required acceptance step is listed.
- **PENDING USER**: requires a person at the screen; the checklist is below.

## Category matrix

| Area | Status | Evidence | Residual |
| --- | --- | --- | --- |
| Long idle and multi-tab screenshot | PASS | Two real tabs, 20 s idle, second tab selected by `page_id`, 75,293 / 80,188 B JPEG previews in 134 ms, distinct hashes; a 2.8 MB noise-page preview is retained through the temporary-file channel | None |
| Windows native desktop | PASS | WinForms background set-value and typing; WPF background set-value; minimized refusal; foreground/pointer/clipboard unchanged | More native classes are listed as blocked below |
| Approval and restart state | FIXED | Approval events expose the real URL or desktop app/PID/window; origin changes and uploads pause for explicit confirmation; uploads are staged and only staged paths reach MCP; real MCP cross-conversation prompt; real audit migration | Take over live click, user-load and screen-reader checks pending |
| Lifecycle and concurrency | PASS | 51 computer-use engine tests plus transport/pin/i18n/goal-bridge suites, including login-window close, confirmation cancellation, real MCP stop, startup cancel and initialization failures | None on Windows |
| Web actions | PASS | Click, fill, type, second-tab selection, snapshot and screenshot against Chrome DevTools MCP 1.16.0 | None on Windows |
| Fault recovery | PASS | Stop/finish failure, retryable finish, approval timeout, startup failure and no late input | None on Windows |
| Audit privacy | FIXED | Status-token writer, startup migration, read-time sanitization; 76 legacy rows migrated, current 111-row file (including timeout and acceptance tasks) has 0 unsafe results and 0 error fields; real Chrome/Cua/WPF values absent | Legacy copy is clean; no residual |
| UI and accessibility | PASS (automated) | Keyboard-only approval, focus trap, focus restoration, visible focus, accessible names, dialog labels, live status region, preview keyboard path, completed-card preview retention, panel-open re-sync, web tasks show Stop only while desktop tasks show Stop + Take over, narrow layout | Desktop Take over live click, actual screen-reader run and user-load pass are pending |
| Performance and runtime upgrade | PASS | Defined thresholds below; real 1.15.0 -> 1.16.0 upgrade, upgraded server starts | None on Windows |
| macOS | BLOCKED | No macOS hardware or signed/TCC session on this machine | See macOS matrix |

## Automated evidence

### Engine and UI

- `node --test tests/computer-use.test.js tests/computer-use-transport-race.test.js tests/computer-use-pins.test.js tests/i18n.test.js tests/goal-tool-bridge.test.js` -> **72 pass, 1 skipped** (the skipped check is a Unix-only socket path test on Windows).
- `python tests/computer-use-panel-ui.py` -> **PASS**: approval targets across conversations, origin and upload confirmation dialogs, profile event sync, preview, keyboard/focus audit, background state, stop, takeover, narrow layout.
- `python tests/work-panel-ui.py` -> **PASS**.
- `python tests/api-settings-ui.py` -> **PASS**.
- `node tests/computer-use-live.cjs` -> **PASS**: two-tab live preview, distinct hashes, real cross-conversation approval after stopping A, audit privacy.
- `node tests/computer-use-runtime-upgrade.cjs` -> **PASS**: 1.15.0 -> 1.16.0 staging upgrade, pinned lock integrity verified, upgraded server starts.
- Real MCP upload check -> **PASS**: confirmed file upload used a temporary staged path and the page observed `resume.txt`.

### User-provided Work Panel evidence

The user's 2026-12-15 screenshot, captured before the compact-card pass, shows
the post-restart Work Panel with the correct **Final Stop/Take over acceptance**
card, **已完成** status, the web-computer-use label, the retained browser
preview and **查看完整预览** button, the observation URL/snapshot and the final
summary. The footer says the task no longer controls the computer. This
verifies the panel-open re-sync and completed-card preview/observation
retention in the running app; the current card keeps the snapshot under
**Diagnostics** and persistent history under the top-level **Computer use
audit** disclosure.

Stop and Take over are intentionally absent from this screenshot because the
task is completed.

After that screenshot, the user clicked **Stop** in the live Work Panel while
task `30ceca34` was Running. The audit recorded `stop/stopping` followed by
`stop/cancelled`, the next tool call reported the task no longer running, and
no Chrome or MCP child process remained.

### Live web

- `node tests/computer-use-live.cjs` -> two tabs, 20 s idle, second-tab
  preview 75,293 B in 134 ms, distinct SHA-256 hashes.
- Session A is stopped before real session B starts because the web profile is
  exclusive; session A approval does not carry into B, so B prompts again.
- Real typed and filled values do not appear in `audit.jsonl`; rows 13,
  only status tokens.

### Live desktop

- `node tests/computer-use-desktop-live.cjs` -> WinForms background
  `set_value` and `type`; fresh readback; action 35-40 ms.
- Foreground HWND/PID, physical cursor and clipboard unchanged immediately
  and after 350 ms.
- `node tests/computer-use-wpf-live.cjs` -> WPF TextBox `set_value` in the
  background, readback, unchanged foreground/cursor/clipboard, no audit leak.
- Minimized WinForms target: Cua reports `minimized:true`; observe and act are
  both refused; no value lands; restore resumes.

### Audit privacy

- The live audit file at
  `%APPDATA%\camellia\computer-use\audit.jsonl` was migrated at
  `21:30:10`: 76 rows, 0 unsafe result values, 0 `error` fields, no URL,
  click-result text, page title or image payload. The 21:52 approval timeout
  added two safe rows. The post-21:30 acceptance tasks added 22 more safe
  rows; the current file has 100 rows and the same zero-leak result.
- Regressions force echoed typed/fill values, failed selector text,
  structured secrets, screenshot payloads and stop/finish errors; neither the
  raw file nor reopened history contains them.

### Performance

Command: `node --expose-gc tests/computer-use-performance.cjs`

| Measure | Threshold | Result |
| --- | ---: | ---: |
| Web task start (max of 3) | 15,000 ms | 866 ms |
| Web observe (max of 3) | 5,000 ms | 5 ms |
| Web fill/act (max of 3) | 3,000 ms | 331 ms |
| Web screenshot after 20 s idle | 5,000 ms | 157 ms |
| Web finish (max of 3) | 5,000 ms | 167 ms |
| Desktop start (max of 3) | 5,000 ms | 199 ms |
| Desktop observe (max of 3) | 3,000 ms | 81 ms |
| Desktop act (max of 3) | 3,000 ms | 35 ms |
| RSS growth after 3 web cycles | 250 MB | 1 MB |
| Leftover upstream processes | 0 | 0 |

### Runtime upgrade

- `node tests/computer-use-runtime-upgrade.cjs` -> install 1.15.0, production
  upgrade to 1.16.0, upgraded server starts and lists tools, repeat install
  is idempotent. Upgrade 2.4 s; repeat 1.1 s in the recorded run.

## Accessibility matrix

| Check | Result | Evidence |
| --- | --- | --- |
| Keyboard-only approval | PASS | Tab reaches Deny/Session/Allow once; Enter approves |
| Approval focus trap | FIXED | Document-level trap; 6 Tabs stay within the three buttons |
| Escape denies approval | PASS | Escape records `deny` and closes the dialog |
| Approval focus return | PASS | Focus leaves the closed dialog |
| Dialog roles and labels | PASS | Native modal dialog, `aria-labelledby` plus three `aria-describedby` targets |
| Approval status announcements | PASS | `role="alert"` status element |
| Work-panel keyboard controls | PASS | Stop and Take over activated with Enter |
| Work-panel close/reopen | PASS | Enter closes; focus returns to the toggle; Enter reopens |
| Disclosure keyboard operation | PASS | Timeline and audit summaries toggle with Enter |
| Preview keyboard open | FIXED | Image is a keyboard button; Enter opens the modal |
| Preview focus trap | FIXED | Tab stays on the preview close button |
| Preview Escape and focus return | FIXED | Escape closes; focus returns to the image or View full preview trigger |
| Accessible names | PASS | No visible unlabeled button or `role="button"` in panel/dialogs |
| Visible focus | PASS | Key controls have a non-none outline or shadow on Tab |
| Headings and status semantics | PASS | Task heading, status live region, native details/summary disclosures |
| Image alternative text | PASS | Thumbnail and full preview have alt text |
| ARIA tree names and roles | PASS | Playwright ARIA snapshots expose the approval dialog and buttons, preview dialog and close button, task heading and Stop/Take over |
| Actual screen reader | BLOCKED | Needs NVDA/ChromeVox or macOS VoiceOver; see pending steps |

## Post-restart acceptance checklist

Already verified after the 21:30:10 restart:

- [x] Main process started after the source change.
- [x] Live audit file migrated in place; 76 rows are status-only.
- [x] 45/45 tests, panel UI, work-panel UI and API-settings UI pass.
- [x] Real Chrome/Cua/WPF live checks and performance budgets pass.
- [x] The approval timeout path was exercised at 21:52: the card appeared,
  timed out after five minutes, and no Chrome or MCP process was launched.
- [x] After the restart, a task was approved for the session and returned
  Running; its preview was captured.
- [x] A second task in the same conversation started in about one second with
  no approval card.
- [x] The completed-card preview/observation retention fix has a regression
  test and is loaded in the 23:50 restart.
- [x] A stale work-panel card was reproduced while a new task was Running.
  Panel-open now re-syncs the current task; the regression test passes.
- [x] The user-provided screenshot confirms the correct completed task card,
  retained preview, observation, summary and audit disclosures in the running
  app.
- [x] The latest 01:50:53 restart loaded the final web Stop-only / desktop
  Take-over semantics; 45/45 tests, the panel accessibility test and the
  audit check (111 rows, 0 unsafe, 0 error fields) pass.

Pending user confirmation:

- [x] Start a web task after 21:30; the approval card appeared; **Allow for
  this session** was recorded; the task reported **Running**.
- [x] The work panel path received the title, goal, status and screenshot
  preview.
- [x] User clicked **Stop** in the live Work Panel while the task was Running;
  the task went `stopping -> cancelled` and its upstream process exited.
- [ ] Live **Take over** click on a desktop task and the keyboard-only
  Tab/Enter path in the actual app remain pending.
- [ ] Open the preview with Enter; Escape closes it and focus returns in the
  actual app.
- [ ] Close the panel with Escape or Enter; focus returns to the Work panel
  toggle.
- [x] A second task in the same conversation starts without another approval
  card (verified twice, about one second each).
- [ ] While a task runs, type or move the pointer in another application;
  confirm Camellia does not take focus, move the pointer or rewrite the
  clipboard.
- [ ] Run the same approval and preview path once with a screen reader
  (NVDA/ChromeVox) and record any announcements that are missing.

User confirmation:

- Name/initials:
- Time:
- Result (pass or list the failed step):

The panel sync and completed-preview fixes are now loaded and verified in the
running app. Only a literal Stop/Take over click while a task is Running, plus
the user-load and screen-reader checks, remain.

## Blocked and pending items

### macOS

Required environment for every row: signed Camellia.app, signed
CuaDriver.app, TCC Accessibility and Screen Recording grants, a real
interactive user session, and a second desktop/Space.

| Item | Acceptance step | Status |
| --- | --- | --- |
| Web two-tab idle screenshot | Open two tabs, idle 20 s, select tab 2, capture PNG | BLOCKED: no macOS hardware |
| Desktop action while user types | Set a background field while the user types in another app; verify focus, pointer and clipboard | BLOCKED: needs second interactive user |
| Self-raising window | Target raises itself; verify Camellia adds no focus change and reports the refusal/effect | BLOCKED: needs cooperative macOS fixture and TCC |
| Approval and session scope | Approve once/session; deny; timeout; second conversation prompts | BLOCKED: needs signed app |
| Stop and takeover | Stop during an in-flight action; verify no late input | BLOCKED: needs signed app |
| Audit migration/privacy | Migrate a legacy audit file; type a unique value; verify status-only rows | BLOCKED: needs macOS runtime |
| Accessibility | Keyboard approval, preview, work panel, VoiceOver announcements | BLOCKED: needs VoiceOver |
| Performance | Same thresholds as Windows; record macOS timings | BLOCKED: no macOS hardware |

### Other native classes

WinForms and WPF now pass. Chromium DOM, GTK, VCL/LibreOffice accelerators,
terminals and canvas surfaces are driver boundaries: some may accept
background input and some return a structured refusal. A definitive pass for
each class needs a per-app fixture and a driver-version-specific acceptance
run. Until then these are **BLOCKED**, not claimed as supported.

### Foreground-raising target

A target application can call `SetForegroundWindow` itself. Camellia's
contract is that its own delivery never requests foreground. Attributing a
foreground change between Camellia and a self-raising target needs ETW or a
cooperative fixture that logs `SetForegroundWindow` calls; that fixture is not
part of this run. Status: **BLOCKED** with this explicit boundary.

### Real user load

The automated performance run uses controlled background load, not a person
typing during the action. The user checklist includes that scenario. Status:
**PENDING USER**.

## Unified preview workspace acceptance

Date: 2026-12-21 (Asia/Hong_Kong)

- `node --test tests/project-discovery.test.js tests/project-browser.test.js tests/project-browser-lifecycle.test.js tests/markdown-render.test.js tests/markdown-preview.test.js`
  -> **31/31 PASS**: discovery, annotation ownership, same-tab Agent lifecycle,
  public-browser storage and permission isolation, type-aware restart restore,
  project-only navigation and Markdown cancellation.
- `node tests/project-discovery-live.cjs` -> **PASS**: a real Node listener is
  discovered with its PID and page title and ranked as conversation-linked.
- `node tests/project-browser-live.cjs` -> **PASS**: real Electron views share
  the filled value, activate the button, mask password values, approve and
  verify an upload, capture element and region annotations, resolve both,
  emulate 390×844, approve another local origin and preserve the tab on
  takeover.
- `node tests/project-browser-app-live.cjs` -> **PASS twice** against the
  unified workspace: production discovery listed the local fixture before the
  workbench opened it, selected the real button through the project preload,
  persisted its screenshot, added the annotation and image to the composer,
  retained two file tabs, created a real browser tab from the new-tab page,
  switched and closed tabs, and preserved the project form value at 390px.
- `python tests/project-browser-ui.py` -> **PASS** at 1440×900, 844×390 and
  390×844: same-width project chooser, URL/candidate selection, new-tab file,
  browser and project actions, per-type toolbars, tab switching and closing,
  active-tab scrolling, annotation editing, composer handoff and layout.
- `python tests/file-preview-resize-ui.py`, `python tests/html-preview-ui.py`,
  `python tests/work-panel-ui.py`, `python tests/context-browser-ui.py` and
  `python tests/git-panel-ui.py` -> **PASS**: file width persistence and
  bounds, HTML preview isolation, panel coordination, context browsing and
  Git preview compatibility after moving files into the preview workspace.
- Related existing checks: **710/710 PASS** across Computer Use, remote
  Computer Use, shared conversations, i18n and the new project tests. The
  existing Computer Use panel, work-panel and full Electron smoke suites also
  passed.
- `npm test` -> **4172 tests: 4159 PASS, 13 skipped, 0 failed**.
- `python tests/i18n-ui.py` -> **PASS**.
- `npm run pack` followed by `node tests/verify-package.cjs` -> **PASS**:
  459 packaged source files match the final sources.

The project-preview implementation and remaining boundaries are documented in
[Project preview browser](design/project-browser.md).

