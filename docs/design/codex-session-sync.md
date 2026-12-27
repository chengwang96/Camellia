# Sync between Camellia and local Codex threads

Implemented desktop record · 2026-12-27

Users can continue a conversation in either application and preview the changes.
[Local import and export](../codex-session-import.md) establish a persistent
relationship. All subsequent transfers use the same planner.

## User experience

**Manage Codex data** opens **Session sync**. The first section shows a single
row per relationship. Each row pairs the two titles and reports the most recent
sync time and account visibility. Pending push ↑ and pull ↓ counts describe the
verified suffixes after excluding messages already present on both sides.
Conflict rows display both counts. Syncing, paused, invalid link and account
visibility problems have distinct labels. Only unlinked candidates say **Not synced**.

- Expand a relationship in place with a click, Enter or Space. The latest
  result, shared baseline, bounded previews from both sides and recent activity
  stay with the row. Open either end, sync pending changes or pause and resume
  automatic sync for that relationship. A failed transfer uses a fresh plan for
  retry. A blocked link can be rechecked without bypassing verification.
- A five-minute scan backs up the filesystem watchers. Automatic sync skips
  paused and archived conversations. Manual sync still requires a verified plan.
  A single progress bar stays above the list, with percentages only when
  available. Each active row names its operation. During setup the row shows
  the destination and keeps the action disabled through the final check.
- **Unlinked conversations** groups the remaining candidates by a source
  selector and search field. **Set up sync** creates the other end. CLI and
  other optional sources require an explicit filter. Orphaned exports support
  evidence-checked reconnection or restoration as a separate copy.
- A conflict offers a separate Camellia branch copied from Codex. Both
  originals stay intact and the branch has no active link.
- **More actions** opens a keyboard-accessible dropdown. On a conflict it offers
  **Use Camellia and overwrite Codex** and **Use Codex and overwrite Camellia**.
  Each direction has a confirmation naming the source, target and divergent
  message count. The fresh plan token binds the chosen direction; either side
  changing after confirmation rejects the write. Camellia keeps a pre-sync
  transcript backup. Codex overwrites back up the rollout and databases before
  atomically replacing its text history and rebuilding the native projection.
  If Windows denies replacement of an open rollout, write a new canonical file,
  verify that the original did not change and switch the index without deleting
  or truncating the occupied file. A late source write removes the unused
  replacement and leaves the original index untouched. A successful Codex
  overwrite displays bilingual guidance to restart an open ChatGPT and reopen
  the conversation. A Camellia overwrite reloads the open transcript through
  the normal completion event and needs no restart.
- **Unlink conversation** preserves both histories. **Delete session** opens a
  separate confirmation. A linked pair defaults to Camellia only, with Codex
  only and both available for verified threads. Codex deletion uses
  `thread/delete` after a fresh visibility check. A two-sided delete runs Codex
  first. Text sync never propagates deletion.

The release transfers completed user and assistant text. Leave tool rows,
reasoning, attachments, engine cursors, credentials and native runtime state in
place. Do not start a model turn. ChatGPT cloud history and cross-device sync
are outside this release. Local automatic sync uses the same verified planner
and stops on conflicts or unavailable writers; it never merges divergent tails.

## Discovery and identity

1. In the main process, resolve the desktop profile separately from Camellia's
   managed API and subscription homes. Read snapshots of the database and
   committed WAL. Intersect eligible `state_5.sqlite` threads with non-missing
   `local` host entries in `sqlite/codex.db` when available. Exclude archived,
   child and automation rows from the default view. Never treat a `chatgpt`
   host catalog entry as a local transcript.
2. If a compatible desktop app-server connection is available, check account
   visibility with paginated `thread/list` using `currentAccountOnly: true`,
   `useStateDbOnly: true` and appropriate interactive sources. A local catalog
   can be stale. Label fallback results as unverified when visibility cannot
   be established. Hide known account mismatches. Apply filters before the
   display cap and resolve linked IDs independently of that cap.
3. Resolve an existing link before assigning a source label. Consult
   `importThreadId`, the export receipt, ID aliases and the
   `session_meta.camellia_export` marker, including compressed headers.
   An old export could change a Codex-origin thread to `vscode` with
   `cli_version = 0.0.0`. Neither field alone proves the original owner.
   An export with no surviving link stays in the Codex list as **Link needs review**.
4. For the earliest exports, reproduce the historical ID from the existing
   Camellia ID and export format, using the first 32 hex characters of
   SHA-256 over `camellia-codex-sessions`, a newline and that ID. Keep a
   recorded old-ID-to-UUID mapping after migration. Require unique identity
   evidence and a verified history prefix before reconnecting. Titles,
   dates, folders and similar text can suggest matches only.

Store one versioned link per conversation in Camellia metadata. Rebuild a
unique reverse index on load. Key it by local profile, account scope when
known and Codex thread ID. Reject competing claims and revalidate links
after transfer to another installation. Forking must not copy the binding.

| Link field | Purpose |
| --- | --- |
| `linkId, conversationId, profileKey, threadId, aliases` | Stable pair and previous native IDs |
| `createdBy, evidence, lastVerifiedAt` | Explain how the pair was identified |
| `camelliaBase, codexBase` | Separate message counts, ordered prefix hashes and last local sequence or native turn/item ID |
| `projectionVersion, receipts` | Interpret older hashes and map transferred source ranges to verified destination ranges |

Keep receipts compact. Use stable native item IDs where possible and position
plus role and text digest otherwise. Hash the same ordered text projection on
both sides. Preserve meaningful whitespace and identical repeated questions.
Do not deduplicate by matching text anywhere in the thread. File size and
mtime are scan hints only.

## One planner for both directions

Convert `codexDesktopSync`, `codexExportSync`, `codexPush` and
`codexDesktopSource` into a proposed baseline in memory. Retain legacy metadata
until verification. Validate each side's saved prefix with its original hash
version, then align verified transferred ranges and compare the remaining tails.

| Observation | Plan |
| --- | --- |
| Missing, ambiguous, archived or mismatched identity | Review link, no data changes |
| Active writer, partial turn, incomplete record or stale preview | Wait or refresh |
| Saved prefix shortened, edited or reordered | Report conflict and preserve both histories |
| No remaining messages | Up to date, append zero |
| Only Codex advanced | Pull the verified suffix into the existing conversation |
| Only Camellia advanced | Push the verified suffix if the writer is supported and exclusive |
| Both advanced independently | Show divergent tails, never interleave by time |

**Required migration case.** Codex starts with turn A. Camellia imports A,
adds B and exports A+B with the older writer. Codex adds C. The old import
checkpoint still ends at A. Verify the same thread, old export evidence and
the exact ordered B range immediately after A on both sides. Count B as
already delivered and preview only C. If evidence is inconclusive, present
the matching range for confirmation. After applying, both sides must contain
A+B+C exactly once, including after restart. A new identical B later in the
conversation must survive.

## Execution and recovery

Expose `preview` and `apply` over desktop IPC. The main process owns a
short-lived plan token bound to the pair, direction, local sequence, file
identity, source and destination digests. The renderer supplies IDs, the
token and an explicitly selected overwrite direction when resolving a conflict.
On apply, lock the pair across all entry points, serialize
Codex writes per profile, check busy state and revalidate both snapshots.
Invalidate a changed plan instead of silently changing the proposed action.

1. Persist a per-operation intent with an operation ID, original boundaries,
   expected suffix digests and destination IDs. Back up affected index and
   projection data before an external write. Do not put message bodies in logs.
2. For pulls, stream plain or Zstandard history, append with source
   coordinates and preserve the native engine's cursor. For pushes, require
   exclusive access to the target and a supported native schema. An internal
   Camellia mutex alone cannot exclude an external writer. If exclusivity
   cannot be established, leave the push pending. For compressed targets,
   ask Codex to reopen the thread, then resolve the current path and replan.
3. During ordinary sync, append only new records and update the thread index and
   paginated history without rebuilding old turns. A confirmed conflict overwrite
   instead replaces the target from the selected source after creating backups.
   Let Codex initialize its own history schema. If it is absent or incompatible,
   defer the push or overwrite. Surface projection failures.
4. Read back the destination and verify the expected ordered suffix. Check
   Codex turn visibility through a compatible native reader. Only then commit
   both checkpoints and clear the intent. After interruption, reconcile the
   pending range first. If already delivered, finish verification only. If
   partially delivered, resume only a proven missing suffix. Repair a missing
   projection separately. Stop on unexpected bytes. During append and recovery,
   never truncate another writer's data or restore a shared database over newer
   changes. An overwrite proceeds only after explicit direction confirmation and
   a fresh check that neither side changed.

## Delivery and acceptance

| Stage | Code and exit criteria |
| --- | --- |
| 1. Read-only inventory | Extract discovery from `src/main/codex-desktop-import.js`. Test local and cloud host separation, stale catalogs, CLI filtering, legacy ID changes, missing links and compressed metadata. |
| 2. Shared planner | Add `src/main/codex-session-sync.js`. Route import, export and manual sync through it. Reproduce A+B+C using a legacy fixture. Test repeated identical messages, changed prefixes, independent tails, competing links and stale previews. |
| 3. Verified transfer | Add operation recovery and guarded append. Test interruption after each write, retry after restart, busy files, compressed inputs, missing schema and preservation of tool rows. Verify native reopen and next-turn context in isolated profiles. |
| 4. Desktop integration | Wire `main.js`, `preload.js`, `shared-conversations.js`, the workbench sidebar and bilingual messages. Test preview counts, batch partial failures, conflict and recovery states in `tests/shared-chat-ui.py`. |

Extend `tests/codex-desktop-import.test.js` and the isolated native smoke
test. A successful rollout lookup alone is insufficient for release.

Reproduce the observed inventory with invented IDs and messages. Seed 11
eligible index rows, including one verified native desktop thread, four
CLI or execution threads and six legacy exports. Give one export a valid
Camellia binding. The local desktop catalog includes the native thread
and two of the exports. Add two separate cloud catalog entries. Expect
one default import, four optional sources, one linked row and five exports
awaiting review. The cloud entries must produce zero local transfers. The
four groups must be disjoint and remain stable across a restart.

## Feasibility checks

In isolated Windows profiles using the desktop Codex CLI
`0.180.0-alpha.5.1`, a synthetic second turn appended through
`thread/inject_items` appeared in raw response items. After restart,
`thread/read`, `thread/turns/list` and `thread/resume` still showed only
the first turn. With a native-initialized history database, the working-tree
export path appended the second turn and a repeat export added nothing.
All three readers returned exactly two turns after restart. Native resume
also expanded a compressed fixture before a successful append. In a fresh
profile where Camellia created the history tables first, the native migration
failed because `thread_turns` already existed. These checks used synthetic
data and did not exercise a signed-in desktop UI or simultaneous writers.

The delivered path therefore requires Codex to initialize its own compatible
history database before an existing thread can be pushed. Preview tokens bind
the local sequence, target identity and both digests; writes retain an intent,
recheck the source, read back the destination and resume only verified missing
ranges. The final native smoke passed with the pinned Codex 0.179.0 app-server:
initial resume, second-turn append, full and paginated restart reads, idempotent
repeat and CLI discovery. The 60 focused Node tests and the shared-workbench UI
suite passed, including automatic file/turn triggers, live list refresh,
scroll-preserving hot updates, current-account boundaries and all three deletion
scopes. The final complete Node run passed 4,256 tests with 13 skipped and no
failures. The live account
check excluded four rows belonging to other accounts without selecting
unverified sessions. An earlier read-only scan of the desktop profile separated one
native desktop candidate, four optional CLI sources, five orphaned exports and
one linked export with no Camellia exports in the ordinary import list.
