# Local Codex session sync

Open **Manage Codex data** in the desktop conversation sidebar. **Sync relationships**
shows one row for each Camellia ⇄ Codex pair. The row identifies the two titles,
the last sync time when available and the current account check. ↑ counts messages
waiting to go to Codex and ↓ counts messages waiting to come into Camellia.
**Conflict** shows both counts. Counts exclude an already delivered common prefix
and include messages beyond the six-message preview on each side.

Select a row with a click, Enter or Space to expand its details in place.
Use **View changes** to inspect new messages and **Recent activity** for the
last five recorded actions. The overview also shows the latest transfer result
and a short excerpt from the last shared message. You can open either conversation
from the details. Opening the Codex desktop app requires a visible thread and
a fresh account check. Refreshing the overview only reads the two histories.

**Unlinked conversations** opens automatically when no relationships exist.
Choose Camellia or Codex, search the selected source and use **Set up sync** to
create a counterpart and a durable link. A busy Camellia conversation shows
its status and enables **Set up sync** when it becomes idle. Other conversations
remain available. A failed attempt requires an explicit retry. The alert stays
above the scrolling list. Old exports needing review appear under
Codex. Linked conversations do not appear again among these candidates.

The transfer is limited to completed user and assistant text. Tool calls,
reasoning, attachments, credentials, native engine cursors and runtime state
stay in their original application. Text sync does not start a model turn or
propagate deletion, archive state, renames or workspace moves. ChatGPT cloud
history and cross-device synchronization are not part of this feature.

## Discovery and import

The scanner reads the local Codex `state_5.sqlite` through a temporary database
and committed-WAL snapshot. It shows active parent sessions with a name, title,
first user message or preview, ordered by latest activity. At most 1,000 eligible
sessions are shown. Missing or unreadable histories remain visible without a
link action. A selected ID is resolved
directly even when it falls outside the display cap.

The index is shared by Codex desktop, Codex CLI and Camellia exports. Native
desktop conversations appear by default. **Include CLI and other sources**
reveals execution and unrecognized sources.
When the desktop catalog in `sqlite/codex.db` is available, a native desktop row
must also have a non-missing `local` catalog entry. A `chatgpt` catalog entry is
never treated as a local transcript.

The current ChatGPT account is a hard visibility boundary. Camellia asks the
official app-server for `account/read` with `refreshToken: false`, then paginates
`thread/list` with `currentAccountOnly: true`, `useStateDbOnly: true` and explicit
local source kinds, including archived threads. It does not read or copy the
user's authentication file. Only IDs visible to that account enter the ordinary
import list. Other accounts' rows are excluded. If account detection is
unavailable, candidates are unselected and labelled **Account unverified**;
automatic writes remain paused. Account-file changes invalidate the short-lived
scope cache.

Camellia exports are recognized from `camellia_export` in the rollout header,
legacy `originator: "camellia"`, or `cli_version: "0.0.0"`. Plain and compressed
headers are both inspected. Existing links are resolved before provenance is
used. Orphaned exports stay in the Codex section with **Link needs review**
rather than appearing as ordinary current-account sessions.

Choose **Set up sync** on a Codex row to create a linked Camellia conversation.
The same action on a Camellia row creates a linked Codex thread.
Only canonical `response_item` user and assistant text is copied. Each import is
limited to 64 MiB of extracted UTF-8 text or 100,000 messages. Plain `.jsonl` and
Zstandard-compressed `.jsonl.zst` histories are streamed. Invalid complete
records and invalid compressed frames reject the transfer. An incomplete final
record from a live writer waits for a later preview.

## Bidirectional sync

Every linked conversation has a versioned `codexSyncLink` containing its stable
link ID, local profile key, current Codex thread ID, previous IDs, account key,
creation evidence and last verification. A reverse index is rebuilt when conversations
load and change. Two conversations cannot actively own the same link. Forks do
not inherit the binding. A link whose profile or account changes must be reviewed
before reading or writing its history, including through automatic sync, direct
export, reconnect and restore-copy paths.

`codexSyncState` stores the ordered message-prefix hashes on both sides. Older
`codexDesktopSync`, `codexExportSync`, `codexPush` and per-row source markers are
converted into an in-memory baseline. The shared planner in
`src/main/codex-session-sync.js` handles imports, exports, manual sync and batch
sync:

- Only Codex advanced: pull the verified suffix into the existing conversation.
- Only Camellia advanced: push the verified suffix to the linked Codex thread.
- Both have different remaining tails: report a conflict and preserve both.
- Neither has remaining messages: report **Up to date** without writing.
- A saved prefix was shortened, edited or reordered: stop and preserve both.
- A writer is active or a record is incomplete: wait and retry later.

A legacy Codex A → Camellia A+B → Codex A+B+C round trip verifies that B is the
same ordered range on both sides and pulls only C. Identical text in a later
turn remains a new message; matching text elsewhere is never global
deduplication evidence.

Selecting a sync row shows the last shared message and both remaining tails.
**Create Camellia branch from Codex** copies the verified Codex history into a
separate unlinked conversation when the two sides diverge. **Unlink
conversation** removes only the association. For a Codex row marked **Link needs
review**, reconnect requires an export marker or historical ID plus a verified common prefix.
**Restore copy** creates a separate unlinked conversation without taking over
the original link.

Expand a linked pair and open the **More actions** dropdown to unlink or delete.
On a conflict, the same menu offers **Use Camellia and overwrite Codex** and
**Use Codex and overwrite Camellia**. A separate confirmation shows the source,
target and divergent message count. The operation revalidates its direction-bound
preview token and both snapshots before writing. Local replacement is atomic and
keeps a `.pre-sync` transcript; Codex replacement backs up the original rollout
and databases, then verifies the rewritten history and native projection. When
Windows denies replacement of an open rollout, Camellia writes a new canonical
rollout, rechecks that the original is unchanged and switches the thread index.
The occupied file remains intact as an additional backup. After a Codex
overwrite, the success notice asks the user to restart ChatGPT when it is open
and reopen the conversation to refresh its cached page. Overwriting Camellia
needs no restart: the completion event reloads the open transcript in place
while preserving the draft and reading position.

The delete confirmation defaults to **Camellia only**. A verified link also
offers **Codex only** and **Both sides**. Unlinked rows only allow deletion
of the selected conversation. Background sync never propagates deletion.
Codex deletion uses the
official `thread/delete` request only after a fresh current-account visibility
check. Deleting Codex alone preserves and unlinks the Camellia conversation;
deleting Camellia alone leaves the Codex conversation available. For a two-sided
delete, Codex runs first so a remote failure preserves the local conversation.
A local deletion uses the existing busy checks and neighbor-navigation flow.

Rows distinguish account visibility issues, invalid links, conflicts and paused
writers. Expand a row for the reason. **Retry** rechecks an unavailable target
or submits the current verified plan after a failed transfer.

## Live updates and automatic sync

Automatic synchronization is enabled for linked conversations. Camellia watches
the local Codex state database, WAL, desktop catalog and the recursive rollout
folder. It also observes completed Camellia turns and transcript edits. A
five-minute rescan catches missed events. **Pause automatic sync** persists per
relationship across restarts and skips both paths. Previews and explicit manual
sync remain available. **Resume automatic sync** queues a check. Changes are
debounced and serialized through the same planner and per-link locks used by
manual sync. A repeated file event or a completed sync produces no duplicate messages.

Only a verified one-sided suffix is transferred automatically. A conflict,
active writer, incomplete record, archived conversation, missing link,
compressed target or incompatible native history database leaves both histories
untouched and shows the corresponding state. Recovery intents can finish an
already-delivered or partially delivered operation without replaying it.

The Sync list refreshes when the main process reports a change. **Refresh now**
also triggers an immediate scan. When an automatic pull adds messages to the
currently open conversation, Camellia reloads its history without discarding the
composer draft and preserves the reader's scroll position; a reader already at
the latest message remains at the latest message. Other linked-session rows and
their activity timestamps refresh in place.

## Preview, apply and recovery

The main process issues a five-minute preview token bound to the conversation,
thread, local sequence, direction, target path, file identity and both content
digests. The renderer sends back only the conversation ID and token. Apply locks
the pair across every entry point, serializes writes through the same export
path, and rebuilds the plan. A changed or expired preview is rejected.

A per-operation intent is persisted under Camellia's conversation data before
an external write. It contains hashes and coordinates, not message bodies. The
writer backs up the affected index and native history database, rechecks the
target immediately before append, preserves all previous rollout rows, updates
the index and paginated projection, and reads the complete text projection back.
Only after verification does it commit both checkpoints and clear the intent.
A confirmed conflict overwrite follows the same locking and verification path,
but backs up and atomically replaces the selected target instead of appending.

Existing rollouts are never rewritten or truncated during ordinary append recovery. If an
operation was interrupted, the next preview reconciles an already-delivered
range or resumes only a proven missing suffix. Unexpected bytes stop the
operation. New rollout files are removed if their initial index transaction
fails. Projection and desktop-state failures are returned in the export result
and logged without message bodies.

A push to an existing thread requires a compatible `thread_history_1.sqlite`
initialized by Codex itself. Camellia does not pre-create native migration
tables. If that database is absent or incompatible, open the thread in Codex and
preview again. Compressed targets likewise need to be opened in Codex first so
the current plain rollout path can be resolved.

## Export and native compatibility

Each new Camellia-origin conversation becomes a standard rollout under the local
Codex `sessions` directory with a UUID thread ID and a canonical
`rollout-YYYY-MM-DDTHH-MM-SS-<uuid>.jsonl` filename. The index receives a matching
interactive `vscode` thread so the desktop lists and resumes it. The rollout
header includes `camellia_export: { version: 1, conversationId }`.

Workspace paths become Codex projects when the folder exists. Current Camellia
names and workspace assignments are used at initial export. Existing projects,
app-server project IDs, legacy global-state IDs and pending assignments are
reused or migrated together. Conversations archived in Camellia are omitted.
Archived Codex threads are left untouched.

Refreshing an existing linked export preserves its Codex ID and all foreign
rows, including tool calls and reasoning. Earlier 32-hex export IDs are migrated
to UUIDs while the old rollout is retained as a recovery copy. The old ID remains
in the link's alias list. Desktop route, project and catalog references are
updated so they do not reopen the dead ID.

Before changing `state_5.sqlite`, Camellia copies the database and WAL into
`.codex/session-exports/<timestamp>/`; the native history database and WAL are
included when present. Index updates run in one SQLite transaction. Unexpected
required columns stop the export rather than guessing values.

## Verification

`tests/codex-desktop-import.test.js` covers live WAL snapshots, catalog and cloud
separation, compressed metadata, stable links, legacy A+B+C, repeated text,
conflicts, stale tokens, interrupted writes, restart recovery, native-history
gating and large rollouts. `tests/shared-chat-ui.py` covers the two sections,
all status badges, direct link creation, source filters, preview details, guarded
manual actions, divergence and link recovery, English/Chinese text, live events,
scrolling and desktop/mobile layouts. Live-event fixtures verify
that the list refreshes without reopening and that an automatic pull preserves
the open draft and reading position. Account fixtures cover pagination, archive
visibility, cache invalidation, account switching, signed-out and unavailable
states. The automatic-sync integration test drives
real rollout changes, completed local turns, repeated events and conflicts.

`tests/codex-export-smoke.cjs` uses the pinned Codex app-server in an isolated
home. It initializes native storage, resumes the first exported turn, appends a
second turn, restarts and checks full, paginated and resumed history. A repeated
export adds nothing. It also holds the original rollout open on Windows,
resolves a conflict through a replacement file and verifies that the same
app-server resumes the switched history. The final CLI probe stops at the expected login boundary,
which proves thread discovery without contacting an account.
