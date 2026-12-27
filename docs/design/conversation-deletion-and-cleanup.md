# Conversation deletion, legacy cleanup and responsive navigation

**Proposed implementation.** The user-facing contract is one visit to **Settings → Data & backups → Storage cleanup**, one scan and one confirmation. Owners of upgraded profiles can reclaim old data without a separate utility, per-engine steps or repeated scans. Updating, opening Settings and scanning all leave the user's files intact.

## What a person sees

Reuse the current `storageSection`, the scan button, the file inspector and the confirmation dialog. Keep existing categories. The new rows sit in the same preview and can be selected independently.

| Row | Default | Meaning |
| --- | --- | --- |
| Deleted conversation data | Selected when verified | A committed deletion or equivalent trusted record identifies the former conversation. All proposed copies are Camellia-owned and unused. |
| Unlinked legacy copies | Off, selectable together or by group | Camellia created these local copies. All current reference checks passed, but an old version left no reliable deletion record. They can contain the only remaining copy of a conversation. |
| Protected | Read-only | Still referenced, recently changed, outside Camellia's control, unsafe or impossible to verify. Show the reason and whether a later retry can help. |

Show a logical conversation count only for known groups. Label unmapped histories as copies. A row expands to show engine, date, relative paths, file count, size and the number of settings entries. Do not show message text or account names. Allow excluding a category or a group. Offer an explicit group-level choice for unlinked copies even on a profile with thousands of files. Leave unknown and potentially independent legacy sessions protected. Never require the user to decide whether a SQLite file, index or account directory is safe.

Recalculate totals for each selection. Count physical files once and count metadata changes separately. A metadata-only plan must still enable **Clean reviewed items**. The single confirmation lists the selected categories, warns when chat text is included and identifies any optional recovery copy that will be lost. Keep the existing 30-minute expiry. Disable conflicting operations during execution and display progress. Report verified removals, bytes actually unlinked, metadata entries removed, retained items with reasons and failed groups with retry. Do not count a rewritten settings file as reclaimed space.

A final automatic verification checks the entire approved set. Report “No selected remnants remain” only after a successful verification. Report any unselected, externally stored, protected or pending items separately. Treat missing evidence as an incomplete scan. This is application-level deletion on this installation. Provider-side retention, independently exported packages, device copies and forensic disk erasure are outside its scope.

## Establish ownership before removing anything

Use a shared inventory for direct deletion and manual cleanup. The identity of a native session includes its engine, storage scope and native ID. Track the runtime/conversation ID separately. Resolve scope from the trusted driver and the selected data directory. Case-fold identifiers where the filesystem requires it. A collision or missing scope protects every ambiguous copy.

1. Read the complete store, including archived and internal conversations. Compare disk with unsaved in-memory state. Expand `segments`, `modelSessions` and `retiredSegments` via `collectNativeOwners`. Include pending forks, edit checkpoints, parent dependencies and unmaterialized snapshots. A retired thread of a retained conversation remains protected.
2. Include native standalone sessions, old client archives, discussion members and retired generations, pending launches, active and idle processes, native claims, tasks, goals, uploads, drafts, local and remote queues, failed sends, portable summaries and retained backups. Retain files behind every still-readable fork. Treat incomplete inventories as unsafe for the affected scope.
3. Match positive ownership evidence. A durable completed deletion with an exact resource manifest is sufficient evidence of intent. For older installations, a previous trusted mapping or a verified dedicated Camellia home can tie multiple mirrors to a missing conversation. Missing from the current list alone cannot establish a deletion. A backup can prove a historical association but can also protect resources needed for restore. Check those dependencies independently.
4. Without a deletion receipt, offer a copy only in **Unlinked legacy copies**, after proving the copy came from Camellia's managed storage, excluding independent sessions, and checking every remaining owner. An absent mapping, a matching workspace, age, an ID in a log or a filename pattern alone never authorizes removal. Do not rely on a backup being present. When ownership cannot be proved, give a concrete protection reason.
5. For legacy discovery keep the current 24-hour grace period. An explicit permanent deletion of a known owner can remove its exclusive data immediately after stopping all work. The existing background attachment and backup sweeps must never opt a user into deleting historical message copies.

### Resource rules

| Resource | Eligible scope | Preserve |
| --- | --- | --- |
| Shared conversation | Verified metadata, JSONL, history indexes and projections, owned fork snapshots, saved goal/task artifacts, cards, shared tool output and recognized edit/recovery files of a deleted owner | A live source, surviving fork, open recovery or unrelated draft |
| Engine copies | Approved records under the managed `sessions` and `tool-output` directories in `codex-history`, `kimi-history`, `antigravity-history`, `dsh-chat-history` and `grok-history` | Independent sessions, raw account stores, original imports and external CLI files. Claude's standard projects root is external. |
| Dedicated runtime data | Verified per-conversation resources in private engine homes, including Camellia-owned Claude overlays. Apply driver-specific checks, validate all children and unlink only recognized managed mounts. | Shared homes, linked targets, unknown children, keys, sign-ins, shared SQLite databases and WAL files. Use a supported per-thread deletion API only with explicit ownership and isolation. Report unsupported native copies. |
| Bindings and display records | Exact removed IDs in per-engine connection, account-binding, fast-mode, workspace, title, pin, order, archive and working-directory maps. Include verified leftover keys with no files. | Global preferences, subscriptions, account profiles, usage totals, unrelated IDs, other engines with the same ID |
| Shared attachments and handoffs | Managed paste, remote or discussion copies, summaries, Markdown handoffs and full transcripts after the last reference disappears | Original workspace files, attachments selected by path, user exports, global memory and files referenced by other owners |
| Recovery copies | Existing eligible backup categories, shown separately. Add a version-specific reader only where the creation record and restore semantics are known. | Newest protected backup, pending import, quarantine and unknown formats. Never silently edit a backup to remove one conversation. |

Track Chromium draft keys and queued messages by owner. Clear only the deleted owner's entries and invalidate caches in all windows, including on restart after an offline deletion. Preserve independent user-created drafts. Audit exports, search, import deduplication and remote history so that stale mirrors cannot repopulate a deleted conversation. Keep the existing transfer exclusions for subscriptions and never export local pending-delete jobs.

## One scan, one confirmation, one verified result

The current scanner treats every native mirror as a reference source. Today a leftover mirror can indefinitely protect its own tools and attachments. A single pass that first deletes mirrors and then blindly deletes their attachments would risk data loss.

- **Plan in the worker.** Build owner-to-resource and resource-to-resource edges while scanning, using bounded reads for JSONL, full tool records and decoded references. Reuse the existing safety checks for raw and decoded paths, live owners, drafts and backup verification. Label the source of each reference. A candidate's own binding in a removable map is a dependency of that candidate. Other occurrences still count.
- **Compute what will survive.** Start with all retained owners, all protected resources and every unselected group. Mark everything reachable from them. Reclaim only approved, positively owned resources outside that set. This handles shared files and cycles. For example, two selected mirrors may be the last owners of one attachment. Deselecting either one puts the attachment back in the retained set. Show dependent files in the preview before asking for consent.
- **Bind consent to the preview.** Keep the full plan in the main process or its worker. The renderer supplies the short-lived token and opaque selection IDs. Reject paths, unknown IDs, token reuse and stale revisions. A choice changes the reviewed plan and its totals. Rebuild references and compare the exact selected file identities and metadata values on confirmation. Rechecking can shrink the deletion set. It cannot silently expand it.
- **Commit safely.** Acquire a per-profile writer lock shared by desktop, CLI and remote mutations. Recheck live activity, generation, volume, parent directories, file identity, hard links and reparse points. Stay within validated roots. If a record changed or a file is busy, retain its dependencies, continue independent groups when possible and report the unresolved group. Avoid blocking the Electron main thread on traversal or bulk unlink.
- **Verify automatically.** Remove disposable indexes, references and owned copies according to the approved dependency order. Remove shared assets only after every approved referring owner has actually been retired. Recheck for surviving references, verify file absence and query the committed metadata. A final pass may retry the same approved identities. Never add a newly discovered resource to an approved job.

### Worked example and planning checks

Let A be a confirmed deleted conversation and B an unlinked local copy selected only on request. Both refer to a summary and an attachment. A also owns a settings entry and a tool file. A draft references a different file mentioned in that tool output.

| Change | Preview or recheck |
| --- | --- |
| Select A | Include A, its settings entry and tool file. B keeps the common summary and attachment alive. The draft keeps its file. |
| Also select B | Include B and count the common summary and attachment once. Keep the draft file. |
| A fork acquires the summary after the preview | Remove the summary and everything reachable from it from the deletion plan. Show the changed result. |
| Removing A fails | Protect the remaining parts of A and its descendants. B can proceed only if independent. |
| B's file is replaced under the same name | Retain the replacement. The earlier confirmation only covered the original file identity. |

An in-memory planning exercise covered this selection rule, cyclic references, different engines using the same ID, an incomplete inventory, new files and a repeat scan. In a second fixture with 100,000 copies and 50,000 pairwise-shared assets, one newly retained owner protected its copy and its shared asset. These checks exercise reachability only. They do not certify the filesystem scanner, transaction recovery, production timings or the eligibility of any user's data.

## Permanent deletion for new activity

Route the desktop, archived single/batch, remote and internal cleanup paths through one service. Archive only changes visibility. Deleting a message has a separate boundary and must never trigger whole-thread cleanup.

The shipped implementation uses a deliberately narrow commit boundary. A
permanent delete atomically writes a `conversations/cleanup-tombstones/<id>.json`
record with the conversation and engine-scoped native IDs before removing the
logical record and its bindings. A failed receipt write aborts before the
logical record is touched. The next manually confirmed Space cleanup groups those exact mirrors,
complete tool records and a dedicated runtime home. The tombstone contains no
message text and is never itself authority to touch an unrelated path. This
avoids performing a second full-history scan inside the delete click while still
making the former identities discoverable after the logical record is gone.

A surviving segment for the same native ID protects its file. Tombstone
identities are matched within their engine scope, so an identical ID in another
engine is independent. Unlinked legacy copies remain opt-in; a backup index can
classify a missing logical conversation but does not turn arbitrary native files
into confirmed deletions.

1. Record the association between an owner, its storage scope and each engine ID as soon as the engine opens, including replacements, forks and abandoned starts. Include derived files created later. Add a reverse index to avoid synchronous scans of other histories in `purge()`.
2. Stop pending writes and release the target's transports. Persist a minimal deletion job containing the scoped IDs, revision, resource identities and step status **before** removing the logical record. Store no transcript, prompt, raw secret or chat title in the job.
3. Commit the logical removal and the pending job together. Update the sidebar and other clients after commit, showing a pending state if physical cleanup is unfinished. Clean exclusive resources through the same planner as Space cleanup. When other conversations own a resource, drop only this owner's reference. Batch operations commit metadata once per batch and report results per conversation.
4. On crash, a prepared job without a committed deletion leaves the conversation intact. Resume a committed job against fresh references and the original approved identities. A reused file path cannot authorize deletion. Keep retryable records for unresolved work, remove completed job details and expose failures through Space cleanup. Prevent pending saves, imports and stale renderer events from resurrecting deleted data.

## Navigation and storage changes

Ship the ownership fix and manual cleanup independently of the larger storage migration.

| Area | Change | Correctness requirement |
| --- | --- | --- |
| Desktop configuration | Reuse one parsed read-only snapshot per synchronous operation. Cache by validated file identity and revision across requests. Patch a private copy, write atomically, then invalidate all readers. | External edits, profile changes and imports invalidate the cache. A failed write cannot publish a partial change. Never share mutable nested maps across requests. |
| New and opened conversations | Fetch session settings once, return the initial selection with the page, refresh account and route catalogs independently. Use navigation generations to discard stale replies. | Preserve drafts, unsent messages, read position and engine selection. Disallow sending with unverified settings. |
| History | Add a sparse visible-row index per page and a reverse file-reference index. Maintain them on append, edit, fork, import and compaction. Rebuild in a worker when stale. | Keep authoritative JSONL, exact message order and complete tool payloads. An unavailable index defers cleanup. Opening the last page should not traverse unrelated tool rows. |
| Metadata | Move growing session maps into indexed SQLite tables in a worker. Keep a small settings JSON. Store conversation state, scoped bindings, owners, resource references and deletion jobs separately. | Enforce one writer per profile. Migrate into a staging database, compare IDs and counts, switch only after verification and retain a bounded rollback path. A fallback must honor committed deletions. |

Keep local-only bindings out of portable exports. Update the desktop and CLI readers, import, export and directory migration together. A derived index may be rebuilt from retained data. Authoritative metadata and pending jobs require tested migration and recovery. Do not leave an indefinite second copy of pre-migration history in the settings file.

## Delivery and release gates

1. **Ownership and deletion.** Extend [native ownership](../../src/engines/discussions/native-ownership.js) and [shared conversations](../../src/engines/shared-conversations.js). Cover stop failures, pool release, duplicate ownership, cross-engine switches, deletion during a save, batch partial failure and restart.
2. **Upgrade cleanup.** Extend the [scanner](../../src/main/storage-cleanup.js), [worker](../../src/main/storage-cleanup-worker.js), [main process](../../src/main/main.js) and [settings flow](../../src/renderer/settings/api-settings.js). Add localized help and confirmation copy. Keep the [existing maintenance protections](../storage-maintenance.md). Validate old installations with and without backup evidence.
3. **Responsiveness.** Update [configuration reads](../../src/shared/json-store.js), [history paging](../../src/engines/conversation-history.js) and [chat navigation](../../src/renderer/chat/chat.js). Benchmark with the original profile size and with a synthetic large profile before and after cleanup. Report renderer and backend timings separately. Only then migrate growing metadata with export and rollback tests.

| Isolated fixture or fault | Required result |
| --- | --- |
| One deleted conversation with several native IDs, a separate tool file, sole-owner attachment and a config-only stale binding | One scan and one confirmation remove all approved items. Automatic verification and a second independent scan find zero eligible items in that set. |
| One file shared with a surviving fork, archive, group, backup or draft | Preserve the file byte-for-byte. The surviving conversation can still load, resume and read the attachment. |
| Missing deletion history, independent CLI thread, raw imported original, legacy standalone session or unknown backup | Only positively identified Camellia copies can enter the optional group. Keep all uncertain and external resources unchanged. |
| New owner, active model, profile switch, hard link, altered junction, modified file, changed config, interrupted job or expired token | No unapproved deletion. Resume only verified pending work and report every blocked group. |
| Same native ID under different engines or storage scopes | The other owner retains all mappings and files. |
| Large unrelated history and thousands of obsolete bindings | With warm indexes, zero unrelated transcript reads during ordinary deletion and zero config reparses while its revision is unchanged. Target p95 under 100 ms for a new input to become usable and 150 ms for a short cached conversation to appear. Measure at least 50 runs on a defined reference device. Report cold-start and long-history timings separately. |

Ship only after the cleanup run is idempotent, recovery survives failure at each commit boundary, and the protected fixture inventory has zero unexpected changes. The timing thresholds above are proposed engineering targets.
