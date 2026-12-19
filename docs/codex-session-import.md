# Local Codex session transfer

Open **Manage Codex data** in the desktop conversation sidebar and choose
**From Codex**. The
dialog scans the local Codex `state_5.sqlite` index only when opened. It shows
active parent sessions with a name, title, first user message or preview,
grouped by workspace and ordered by their latest activity. The display title
uses those fields in that order, so older sessions without a `name` remain
available. At most 1,000 eligible sessions are shown. Missing or unreadable
history files remain visible with disabled checkboxes.

Choose **Import / update selected** to copy new sessions or update existing
imports. A changed source is labelled **(update imported session)** and updates
the same Camellia conversation. You can also open an imported conversation's
action menu and choose **Sync from Codex desktop**.

Incremental updates preserve existing Camellia messages and native engine
cursors, append only later source messages, and do not create another
conversation. Repeating an update adds no duplicates. Older imports without a
checkpoint establish one from their matching leading messages; their Camellia
continuation stays in place. The checkpoint and source indexes survive restart
and allow a partially written update to resume without duplicating saved rows.

If the previously imported source prefix has been rewritten or truncated, the
update stops and preserves Camellia history. Busy conversations must finish or
stop before syncing. Batch results show import/update/failure counts and the
first failure reason. A selection that has disappeared or moved outside the
scan window is resolved by ID; unavailable selections report a failure.

The source database and rollout files are read-only inputs. A temporary
database/WAL copy is used while Codex is running; SQLite rebuilds shared memory
in that temporary directory. No credentials or source files are changed.

Both plain `.jsonl` and Zstandard-compressed `.jsonl.zst` histories are streamed.
If the indexed `.jsonl` file is missing, its `.zst` sibling is used when present.
Decompression happens in memory without rewriting or unpacking source files.
Invalid or truncated compressed data rejects the import or update.

Only user and assistant text from canonical `response_item` messages is copied.
Tool calls, reasoning and attachments are excluded. Each conversation is
limited to 64 MiB of extracted UTF-8 text or 100,000 messages, rather than the
size of its tool-heavy rollout file. Malformed complete JSONL records reject
the import or update. An incomplete final record from a live writer is deferred
until a later update sees it complete.

Verification: `tests/codex-desktop-import.test.js` covers live WAL snapshots,
activity ordering and scan limits, selected IDs, incremental updates, legacy
imports, restart recovery, concurrent writes, changed/corrupt source history,
incomplete tails and large rollouts. `tests/shared-chat-ui.py` checks the dialog,
workspace selection, incremental update refresh, English/Chinese failure
messages, scrolling and the manual sync entry.

## Export Camellia conversations to Codex

Open **Manage Codex data** and choose **To Codex**. Camellia lists conversations
that contain user or assistant text and writes only the selected ones. Each
conversation becomes a standard rollout under the local Codex `sessions`
directory, and the desktop index receives a matching `threads` row. Workspace
paths become Codex projects when the folder still exists. Names entered through
Camellia's rename action, the current workspace assignment and its folder take
priority over any title or working directory saved in the conversation at an
earlier time. Conversations archived in Camellia, not only those archived in
Codex, are omitted. Existing Codex projects with the same folder are reused;
otherwise the export creates a project and records the thread assignment in
Codex desktop's global state so the conversation appears under the right
workspace. Codex desktop's current app-server project ID is written to the
thread row; the legacy global-state project ID and the
`app-server-project-id-by-legacy-project-id-by-host` translation are updated
too, so the sidebar does not show the project as empty after a migration.
Exported rows use the desktop's interactive source kind (`vscode`), because
Codex's default `thread/list` filters out `exec` automation history. Refreshing
an older Camellia export upgrades its row in place.

Codex thread IDs are UUIDs and rollout filenames must follow
`rollout-YYYY-MM-DDTHH-MM-SS-<uuid>.jsonl` with no milliseconds or trailing
`Z`; otherwise the desktop can list the chat but refuses to resume it with a
"canonical rollout filename" error. Exports also populate the paginated history
projection tables (`thread_turns`, `thread_items`) in `thread_history_1.sqlite`.
Older Camellia exports that used a 32-hex digest ID are migrated to a UUID and
their old rollout is retained as a recovery copy while the index and desktop
global state switch to the UUID. The legacy last-route and pending project
assignment IDs are migrated too, so the desktop does not reopen the dead
digest and show "chat unavailable" after restart. Codex Desktop's separate
local thread catalog (`sqlite/codex.db`) is also cleaned of the digest entry;
otherwise the sidebar keeps a duplicate that cannot be opened or deleted
because its rollout no longer exists.

Export refreshes an existing imported or exported conversation in place. The
same Camellia conversation therefore keeps one Codex ID, and a later export
after a new Camellia reply replaces that rollout with the updated transcript.
Codex may have appended messages after the last import; if its rollout has more
user/assistant messages than Camellia, export stops instead of discarding them.
Archived Codex threads are left untouched.

Before changing `state_5.sqlite`, Camellia copies the database and its WAL into
`.codex/session-exports/<timestamp>/`. The index update runs in one SQLite
transaction. Rollout files are written first and removed if the transaction or
index validation fails. Existing rows with an unexpected schema required
column stop the export rather than guessing a value.

Verification: `tests/codex-desktop-import.test.js` covers rollout creation,
index insertion, refresh with the stable ID, re-export after a local reply,
rollback handling and the import round trip. `tests/codex-export-smoke.cjs`
exports into an isolated home and asks the pinned Codex CLI to resume the
generated thread; the expected result is a login prompt, which proves the
thread was found without contacting an account.
