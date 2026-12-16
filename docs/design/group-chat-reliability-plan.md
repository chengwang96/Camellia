# Agent discussions V2 development plan

Proposed on 2026-12-16 · Implementation started · Desktop host and Android remote control · [Current design](group-chat-discussion.md) · [Acceptance history](group-chat-implementation-plan.md)

## Implementation snapshot (2026-12-16)

The local implementation now includes:

- D1 prelaunch classification: implemented.
- D2 detached shared-verification subscriptions: implemented.
- D3 pending send/retry fencing before commit: implemented.
- D4 serial controls outside the visible remote page: implemented.
- Shared blocker and allowed-action policy: implemented across desktop, Android and remote.
- Native recovery entry point with exact stop/release proof: implemented; managed temporary credentials are removed and rechecked before release, and a saved plan without a launched job stays isolated.
- Stop scope: delivery, member and group fencing now follow the planned boundaries; a new send is not blocked by an earlier delivery stop.
- Android CI runs the gateway/UI discussion smoke in the first shard and the recovery class in whichever balanced shard the allocator selects. Both are release fixtures, not substitutes for host crash injection.
- Audit follow-up: the 14 review items now have implementation plus assertion-based coverage. New regressions cover mismatched recovery identity with refused cleanup, Stop from a real renderer button during catalog admission, and same-revision event ordering that ignores terminal late deltas.

The native crash-injection, macOS host and physical-device checks remain R3/R6 release gates. Android builds and emulator behavior are verified below, but they are not substitutes for those gates.

The Windows Node discussion set passes 399 of 407 tests, with 0 failures and 8 Unix-only skips. The real Electron admission-stop and event-order regressions use the Electron preload, IPC and event channel; the Retry, verification, scroll and rich UI suites also pass. The separate cross-surface layout script is not counted as passing: its normal-chat selector is unavailable after the script navigates that page to the discussion surface. The production smoke passes real Windows Job cancellation, drain, managed-credential cleanup and native-pool release. Runtime pin verification passes for Claude 2.1.348, Codex 0.178.0, DSH 0.3.0-rc.3, Kimi 2.10.1, Grok 1.0.112 and Antigravity CLI 1.5.32. Native crash injection, macOS host execution and physical Android interaction still need the R3/R6 matrix below.

The Android debug and instrumentation APKs build successfully. After the emulator returned from cold boot, the complete `RemoteDiscussionRecoveryTest` run passed all 25 executed tests (`OK (25 tests)`). That class contributes 7 recovery receipt tests and inherits 18 `RemoteDiscussionsTest` cases; the recovery-history and paging assertion lives in `RemoteDiscussionsTest`. These results are local emulator fixtures on Windows; they do not establish a physical-device release.

### Audit item coverage

Each row maps one audit finding to its focused regression. The full Windows discussion suite also exercises the surrounding lifecycle.

| Item | Fix | Focused evidence |
| --- | --- | --- |
| 01 Workspace fence | A group-wide retired-session fence blocks every native writer until exact recovery | `tests/discussion-service.test.js` restart workspace-fence tests |
| 02 Released proof | Exact identity, termination, cleanup verification and refusal paths | `production recovery rejects mismatched identities and failed temporary-resource cleanup`; Windows recovery journal tests |
| 03 Stop settlement | In-memory and durable Stop state settle together; repeat recovery finishes cleanup | `restart recovery, stop lock and same-group reuse settle in one service`; it re-enters `recover-activity` with no remaining recovery and asserts both the view and manager stop fence are clear |
| 04 Prelaunch crash | A crash before any job reservation is derived as prelaunch; a saved input with no job reservation stays isolated | `restart during prelaunch preparation can finish Stop all and retry without native recovery`; `a saved input with no job reservation stays isolated and exposes a specific recovery blocker` |
| 05 v1 compatibility | Recovery classification is derived from existing fields | `interrupted recovery records remain readable by the released v1 validator` |
| 06 Lost acknowledgement | Send/retry/skip intents reconcile by request identity and preserve drafts; a reused ID with different input is rejected | `a committed send with a lost IPC acknowledgement is not submitted twice` and `reusing a send request ID with different text is rejected before execution`; Retry Electron suite |
| 07 Serial verification | Failed successors become retryable instead of permanent waits | `a serial successor that fails verification becomes a retryable failure instead of a permanent wait` |
| 08 Shared verification | Cancellation is per waiter and no replacement starts after drain | `verification cancellation during a shared check starts no replacement after the last waiter leaves`; cross-group test |
| 09 Revoked admission | Authorization is rechecked before verification and durable actions | `a revoked retry does not start a verification before the final authorization check`; idempotent retry/skip tests |
| 10 Recovery action guard | Transactional skip guard keeps the exact recovery entry visible | `an older client cannot skip a serial member that still needs native recovery`; Android recovery controls test |
| 11 Event ordering | Text and snapshot refreshes use separate clocks; terminal deltas and older snapshots are rejected | `tests/discussion-event-order-ui.py`, real Electron event delivery |
| 12 Android recovery page | Recovery controls survive history paging and local caching | `a restarted native interruption stays in the remote control page after history paging`; Android recovery-history test |
| 13 Stop during admission | Pending admission is visible and cancellable from the real Stop button | `tests/discussion-admission-stop-ui.py`, real Electron preload/IPC; catalog-admission service test |
| 14 Long serial view | Indexed, linear snapshot classification | `tests/remote-discussions.test.js` compact-history controls tests |

## Release decision

Ship a reliability update to the existing parallel and serial modes first. Keep the Electron main process in charge of the group, the six native adapters, the managed workspace and the current on-disk records. The first release should let a user tell **who is waiting, why, which work is safe to continue and what a click will run again**.

Use one serial discussion as the release test. A finishes, B writes a file and asks for approval, C is waiting. The user switches groups, adds a note and loses the desktop host. After reconnecting, the desktop and a freshly connected phone must agree on these facts.

1. A's answer and the note are present exactly once. B's unfinished output stays separate from public answers. The file may already have changed.
2. B's old approval is invalid. C has not run. Opening the group, refreshing the phone and checking recovery make zero model calls.
3. The host checks the old activity. A verified release enables an explicit decision on B. Inconclusive evidence leaves an explanation and a way to recheck. No client can clear a lock by assertion.
4. The user can retry B or skip B. If C was interrupted by the restart, starting C requires explicit user intent. A live C that remained queued behind an ordinary failure follows the existing serial rule.
5. A reply lost in transit, a second tap or another reconnect cannot repeat a committed answer or reuse an approval. Retrying an external operation may repeat its effects. Surface that risk before the retry.

### Delivery budget

Estimates are engineering days for one developer familiar with Camellia. They include implementation, fixtures and review. Calendar time depends on access to Windows, macOS, Android and representative accounts. Re-estimate after R0 and the first native recovery experiment. Each row is a reviewable work package and may span several changes.

| Order | Deliverable | Depends on | Days | Exit evidence |
| --- | --- | --- | ---: | --- |
| R0 | Capture the four failures below and add deterministic test controls | Existing suites | 1–2 | Reproducers distinguish old and fixed behavior |
| R1 | Stop pending sends and isolate shared verification cancellation | R0 | 2–3 | No late enqueue and no cross-group cancellation |
| R2 | Share scheduling decisions and expose the current blocker | R0 | 2–3 | Scheduler, manager and client actions agree on the same input |
| R3 | Recover interrupted native work and finish pending stops | R1, R2 | 5–8 | Native process and resource evidence on both hosts, including crash tests |
| R4 | Return serial blockers outside the visible Android page | R2 | 2–3 | Fresh and reconnecting clients can resolve the correct predecessor |
| R5 | Reconcile uncertain commands and render actionable states | R1–R4 | 3–5 | Lost acknowledgements, late events and navigation pass UI tests |
| R6 | Run cross-platform acceptance and stage release | R5 | 2–4 | Evidence ledger, compatibility and rollback rehearsal |
| | **Reliability release** | | **17–28** | No new orchestration mode or paid background work |

Start R1 and R2 from the same fixtures. R4 can proceed while R3 is under native testing. A focused patch for R1 can ship independently after its own integration checks. Keep optional features at the end of this document off the release path.

## Evidence and first regression cases

The local working tree at base `1398cb5` passed 163 tests in eight focused files on Windows, Node 24.16.0. The workspace had other edits. This is a diagnostic baseline. Repeat on the [repository Node version](../../.node-version) for release evidence. Four additional probes used temporary storage, simulated dependencies and no live provider. They establish behavior at the named boundary only.

| ID | Reproduce in R0 | Observed locally | Required outcome |
| --- | --- | --- | --- |
| D1 | Enqueue A then B in serial mode. Call `manager.prepare` for A, close the store before saving input, construct a new service, retry A, stop all, retry A again. | Both records become interrupted. A first requires native recovery. Stop all reports a recovery error and leaves `stopPending` set. Retry then reports that the discussion is stopping. | Recognize a provably pre-launch interruption, or explain the specific missing proof. After a valid recovery, finish the stop and allow an explicit retry. |
| D2 | Create two groups with different member IDs and the same binding. Hold a single shared `DiscussionProduction.verify` check with a fake abortable transport. Cancel only group A's verification. | Two waiters share one check. Cancelling A aborts the check and group B receives the fixture's abort error. | A detaches immediately. B can finish on the same check. Cancelling the final waiter drains it once. |
| D3 | Keep a delivery queued. Start a second send, hold its catalog lookup, complete Stop all, then resolve the catalog. | The first delivery is cancelled. The second is queued and starts a background check after Stop all returned. | No pre-stop send creates a new delivery, probe or model call after the stop. A deliberately new send still works. |
| D4 | Reject A's queued serial delivery, leave B queued, append six 100,000-character ASCII notes, then request the newest remote snapshot without cached history. | The host has A failed and B queued. The page contains five notes and B, omitting A and the initiating request. | Include the blocking failure and enough request metadata for retry or skip. Prove interaction separately on Android. |

Use promises controlled by the test, explicit barriers and launch counters. Include the reversed event order for every race. D1 simulates reopening records. D4 checks the host response. Actual process crashes and Android interaction need separate tests. Add these fixtures next to the relevant service, scheduler and remote tests. Land regression assertions with their fixes so CI stays usable.

### What to reuse

| Camellia constraint | Design consequence |
| --- | --- |
| A group has up to four active members, including identical model bindings. A note can have zero respondents. | Keep stable member IDs, individual sessions and ordered selections. Never infer a respondent from reply text. Notes have no deliveries or verification. |
| [Catalog](../../src/engines/discussions/catalog.js) and [capabilities](../../src/engines/discussions/capabilities.js) cover Claude Code, Codex, DSH, Kimi, Antigravity and Grok through API routes. Codex, Kimi, Antigravity and Grok also have subscription paths. | Keep the same provider and route while keys rotate within a pool. Preserve the exact subscription account, model, reasoning and context settings. Recheck runtime and policy evidence. Two members may share verification but never a private history. |
| [Production](../../src/engines/discussions/production.js) selects `native-tools`. The [scheduler](../../src/engines/discussions/scheduler.js) gives one such run exclusive access to the group directory until its process tree drains. | Parallel mode shares the question's public history boundary. Tool work still queues and later members can see earlier writes. Show the workspace owner. Do not promise simultaneous execution or relax the lock. |
| [Store](../../src/engines/discussions/store.js), [schema](../../src/engines/discussions/schema.js), [payloads](../../src/engines/discussions/payloads.js) and [drafts](../../src/engines/discussions/drafts.js) already provide atomic updates, bounded records, reply digests and partial checkpoints. | Preserve the existing single writer. Commit the public answer, final delivery and member cursor together. Use existing requests as rounds and deliveries as attempts. Keep drafts and diagnostic events out of public history. |
| [Service](../../src/engines/discussions/service.js) verifies on first selected use, caches successful checks and supports manual verification. [Remote discussions](../../src/main/remote/discussions.js) already keep durable command receipts. | Adding a member stays local. Valid evidence survives restart. No silent provider switch. Keep Android as a controller of the host. No discussion-specific iOS Swift implementation was located in this tree. |

Two patterns guide the work. [LangGraph checkpointers](https://docs.langchain.com/oss/javascript/langgraph/checkpointers) preserve successful work when a peer fails. Apply this at each existing delivery boundary. [Microsoft GroupChatBuilder](https://learn.microsoft.com/en-us/python/api/agent-framework-core/agent_framework.groupchatbuilder?view=agent-framework-python-latest) separates speaker selection from execution and supports a round limit. Use that separation for optional modes after the release. Neither pattern supplies Camellia's process supervision, native ownership checks or mobile authorization. No new runtime, database, framework dependency or replay log is needed for R0–R6.

## Host implementation

### R1. Make Stop cover the entire command

**R1a. Pending commands.** In `DiscussionService.call`, register the group, selected member IDs and command identity synchronously before the first asynchronous lookup. Do this for send, retry and verification. Track cancellation through `resolveMembers`, binding repair and `prepareMembers`. Recheck cancellation, caller authorization and current member configuration after each wait that precedes a mutation or a model call. Keep `DiscussionManager.enqueue` as the point at which a user message becomes durable.

| Stop scope | Pending work affected | Work left alone |
| --- | --- | --- |
| Delivery | The named attempt and its unused verification subscription | Other attempts for that member |
| Member or removal | That member's pending preparations and deliveries | Other members and groups |
| Group | All earlier preparations, subscriptions and active runs for that group | Other groups using the same binding |
| Account, runtime or shutdown | Matching activity under the existing lifecycle suspension, including checks | Unrelated bindings unless the app is shutting down |

Invalidate pending operations before waiting for I/O. A stop that has already finished must still invalidate callbacks from before the stop. If a member is removed or stopped before a multi-member send commits, reject that pending send intact and retain the draft. The user can explicitly revise the selection. After commit, preserve the message and stop only the targeted work. Treat a note with no responders as a local write. Include pending work in the appropriate busy, shutdown, data move and cleanup decisions.

**R1b. Shared checks.** Move ownership of active probes to a small helper used by `production.js` and `service.js`. A single underlying check may serve a picker, multiple groups, first sends and retries. Give each caller a detachable subscription. Resolve cancellation for that caller promptly. Abort the underlying check only when the last subscriber leaves or its runtime/account is revoked. Handle a new subscriber arriving while an old check drains. The old promise's cleanup must never remove the replacement. Keep persistent evidence validation and the two-turn probe unchanged.

Test D2 and D3 with cancellation in each order. Include two members in one group, two groups, manual picker closure, retry during a check, a runtime update, sign-out, remote revocation and exit. Count probe sessions separately from actual answers. A warm unchanged binding must issue zero additional probes, including after restart.

### R2. Decide what can run and what the user can do

Extract shared pure functions into a proposed `src/engines/discussions/delivery-policy.js`. Use them from [manager.js](../../src/engines/discussions/manager.js) and `scheduler.js` for member ordering, serial predecessors, stop/removal holds and unresolved retries. Keep final checks inside synchronous store updates. The scheduler must additionally check live runs, pending verification, runtime availability and workspace ownership immediately before launch. A durable terminal state may still have a live handle.

Preserve the on-disk states `queued`, `preparing`, `running`, `stopping`, `completed`, `failed`, `cancelled` and `interrupted`. Derive the following public fields in `service.view` and explicitly allow them in the remote adapter. Field names are proposals. Explanations are localized by clients. Every action is revalidated by the host.

| Example reason | Client presentation | Allowed next step when checks pass |
| --- | --- | --- |
| `verifying`, `member-busy` | Checking connection or waiting for the member's earlier answer | Stop this attempt |
| `serial-predecessor` | Waiting for B, with a link to B's affected attempt | Retry or skip on B, stop on C |
| `workspace-busy` | A is using group files | Inspect A or stop the waiting attempt |
| `approval` | A specific request needs a decision | Answer the matching live permission or stop |
| `draining`, `recovery-required` | Finishing shutdown or checking an interrupted activity | Recheck release, with retry disabled |
| `context-full`, `binding-changed` | Capacity or connection needs attention | Show the relevant repair path and keep history |

Return a reason code, optional blocking member/delivery IDs and `allowedActions`. Exclude native identifiers and local paths from new fields. Return no actions for a superseded attempt. Stop and resource uncertainty take priority over ordinary queue reasons. Evaluate blockers once per snapshot using request and delivery indexes. A failed member may be skipped without checking the availability of unrelated engines.

Preserve existing input semantics. Parallel retries use the original user message sequence even after later messages. Serial preparation records the then-current public sequence after predecessors finish or are resolved. New notes are quoted history and the original question remains the current request. A new mention creates a separate request. Respect same-member ordering and rebuild a native generation that has already seen future input. Verify this contract against actual saved prompts, including a new question during a serial reply.

### R3. Close the gap between a restart and safe reuse

Currently `manager.recover()` interrupts open deliveries and retires active generations. `confirmRetiredStop` requires a matching identity and proof of both termination and release. At this baseline its direct callers are tests. [Process jobs](../../src/engines/discussions/process-jobs.js) can establish process termination. [Native adapter drain](../../src/engines/discussions/native-adapter.js) handles additional in-process ownership. These checks cover different resources.

**R3a. Classify and contain.** Introduce a host-only recovery coordinator after the service reads the store, before it permits conflicting dispatch. Group work by discussion, member, delivery, runtime and generation. Block writers to a shared directory while a previous writer may still exist. Continue to serve history and unaffected groups. Keep current-process settlement retries on the live handle. Share one recovery operation across duplicate requests and put a bound on checks. A timeout leaves a visible unresolved state.

| Interruption point | Host action | Safe result |
| --- | --- | --- |
| Queued, generation absent | Preserve the terminal record | No child existed for that attempt. Explicit retry remains possible. |
| Preparing, before any launch was possible | Prove a supported pre-launch state using the saved plan ordering, the validated record and consistent inventory. Test the exact D1 path. | Release only the demonstrably unused attempt. Unknown versions, inconsistent evidence or other activities remain blocked. |
| Adapter preparation, live tool, approval or drain | Resolve the original job by exact identity. Use Windows Job Object or macOS supervisor recovery under the launch lock. Recheck the native inventory. | Require independent proof of termination and resource release. A missing journal, a stale PID, a sealed file or elapsed time alone cannot grant release. |
| Outcome frozen, public commit uncertain | Reread the manifest and compare the result and digest. In process, retry settlement using the held proof. After restart, keep uncommitted output visibly interrupted. | No duplicate reply, implicit promotion of a draft or new model call. Identify a saved result that can be inspected before retry. |
| Stop all or removal interrupted | Once relevant activity is proven released, re-read pending work, finalize the original stop or removal and publish the resulting view. | No permanent stop banner after successful recovery. Prior authors and retired ownership remain intact. |

**R3b. Prove release.** Reconcile adapter activity, pool claims, scoped API routes, temporary discussion credentials, pending approvals and workspace ownership. Never release a replacement session or erase a historical native owner. Keep verification jobs in their own journal. Reconcile orphan checks before trusting a new check for the same resources. Preserve ordinary chat's reverse ownership guards and Antigravity's underlying storage identity. Restrict cleanup to known, app-owned temporary material. A proof for a previous successful turn on the same runtime must fail.

**R3c. Expose recovery.** A local “Check interrupted activity” command takes public IDs only. The host derives all evidence, calls `confirmRetiredStop` for the exact interrupted delivery, then re-evaluates `finishStopAll` and any pending removal. A retry checks the current binding again and gets a fresh native generation where required. Keep rechecking process state separate from online connection verification. If evidence is unavailable, offer diagnostics and read-only history. Never provide a force-unlock action.

Implemented locally as `recover-activity` with a public `participantId`. The client never supplies a runtime ID, delivery proof or stop flag. Desktop and Android show the recovery action only from the host-derived `allowedActions`; when recovery is not safe, Retry remains hidden behind the same state.

Test host termination before and after saving input, job reservation, process launch, tool execution, permission display, settlement persistence and final manifest replacement. Inject disk write failures and stale callbacks. Verify that a completed proof can be processed twice, another interruption during recovery is safe and no application restart sends a prompt.

## Desktop and mobile implementation

### R4. Keep decisions reachable when history is paged

1. In [RemoteDiscussions.snapshot](../../src/main/remote/discussions.js), build the latest control set from open work, pending approvals, unresolved serial predecessors and recovery holds. For each, include its public delivery, blocking link and compact request metadata including mode. Merge with page records by ID. Exclude superseded attempts. A pending successor must always have a route to its first unresolved predecessor.
2. Reserve room for controls before adding tool previews. Preserve the 80-message and 512 KiB page policy and the separate 512 KiB detail budget. Keep retry chains out of compact control records. Stress many unresolved historical failures. If an overflow path is needed, page inactive failures separately and surface their count. Never evict the blocker of current work.
3. Apply the same projection to reads and event snapshots in [gateway.js](../../src/main/remote/gateway.js). Preserve full-device control authorization, the existing command allowlist, receipt polling and host instance checks. Keep the recovery check local for this release. Android explains when the desktop must act.
4. In [DiscussionHistory](../../android/app/src/main/java/app/camellia/mobile/DiscussionHistory.java) and [RemoteDiscussionsActivity](../../android/app/src/main/java/app/camellia/mobile/RemoteDiscussionsActivity.java), let the latest live snapshot own controls. Older pages may add history only. Preserve the [600-message and 4 MiB completed-history window](../android-discussion-history.md), single in-flight page, scroll anchor and eviction of stale work.

Use additive fields. Older phones still need the existing `deliveries` and `requests` arrays. New phones must fall back to existing actions on older hosts. Negotiate any new action through a host capability. Test D4 with an empty cache, after eviction, on rotation, after a host instance change, and with a stale page arriving after B has completed. Check old phone/new host and new phone/old host.

### R5. Make commands and the rendered state agree

**Command identity.** In [the desktop renderer](../../src/renderer/discussions/discussions.js), allocate one `requestId` per deliberate send and one `actionId` per retry or skip. Keep them through an uncertain IPC result. Save a bounded reference to the outstanding intent with its source group and draft revision. Use existing managed attachment IDs. Reconcile against committed requests and resolution IDs before attempting any repeat. A deliberately repeated identical question gets a new ID.

| Outcome | Desktop and Android behavior |
| --- | --- |
| Rejected before commit | Keep text, responder selection, mode and attachments. Show the affected member and corrective action. |
| Committed but response lost | Read back the original request or resolution. Clear only the matching submitted draft. Preserve subsequent edits and newly added files. |
| Remote receipt pending or interrupted | Poll the same device/request receipt and compare with host state. On host restart refresh the instance and reconcile. If still ambiguous, show “Check status” and avoid automatic resend. |
| Same ID with different input | Reject the conflict. Never match by text alone, change providers or issue a fresh ID to hide the conflict. |

On the host, check an already applied action **before** another paid preparation. Keep the request fingerprint and retry links authoritative. Use a read-only lookup for an exact command if needed. A successful command receipt means the host accepted the action. Completion of an answer is a separate state. Scope this guarantee to Camellia's commits. A remote service or file tool may already have acted before a crash.

**Rendering and events.** Have the service expose R2's decisions in snapshots. Add a monotonic per-host event counter scoped to a group for transient changes such as verification, which may leave the stored revision unchanged. Track the host instance separately. Ignore stale results after switching groups. On a gap or reconnect request one fresh snapshot. Coalesce partial text renders separately from authoritative refreshes so a fast text stream cannot cancel a pending approval or completion refresh. Tie text to the current attempt and drop late terminal updates. Reuse the existing host stream and partial checkpoints.

**Interaction.** Show one short status beside the affected response. For example, “Waiting for Lin to release the group folder” or “Mei stopped before replying. Retry or skip Mei.” Keep tool records folded by default and preserve manual expansion. Opening a group starts at the latest message. Scrolling up or expanding a process preserves the reading position across streaming, verification, approvals and completion. Keep draft, cursor, attachments, selection and input focus scoped to the originating group across switches and Android rotation. Exercise English and Simplified Chinese, desktop wide/narrow and phone/tablet portrait/landscape.

## R6. Release gates and rollback

### Test matrix

| Layer | Starting points | Evidence required |
| --- | --- | --- |
| Domain and service | [Manager](../../tests/discussions.test.js), [scheduler](../../tests/discussion-scheduler.test.js), [service](../../tests/discussion-service.test.js), [context](../../tests/discussion-context.test.js) | D1–D3, zero respondents, duplicate binding, fifth member rejected, retry/skip races, late events and exact parallel/serial input boundaries |
| Persistence | [Store](../../tests/discussion-store.test.js), [migration](../../tests/discussion-migration.test.js), [storage](../../tests/discussion-storage.test.js) | Read existing groups with pending drafts, repaired budgets, attachments and retired sessions. Crash at each write step. No duplicate public rows, broken references or cursor advance on failure |
| Native | [Adapter](../../tests/discussion-native-adapter.test.js), [Windows Job](../../tests/discussion-windows-job.test.js), [Unix job](../../tests/discussion-unix-job.test.js), [production smoke](../../tests/discussion-production-smoke.cjs) | Real supervised child plus descendant, approval pending, stale proof, no conflicting writer, no ordinary-chat history takeover. Check source and packaged hosts |
| Desktop | [Retry](../../tests/discussion-retry-ui.py), [verification](../../tests/discussion-verification-ui.py), [scroll](../../tests/discussion-scroll-ui.py), [files and approvals](../../tests/discussion-rich-ui.py) | Extend the existing failed-member fixture to interrupt a genuinely active attempt. Switch groups mid-send, change a draft, lose acknowledgement and restart |
| Remote | [Gateway tests](../../tests/remote-discussions.test.js), [Android smoke](../../tests/android-discussions-smoke.cjs), [history](../../android/app/src/test/java/app/camellia/mobile/DiscussionHistoryTest.java), [recovery](../../android/app/src/androidTest/java/app/camellia/mobile/RemoteDiscussionRecoveryTest.java) | D4, duplicate receipts, scope revoked mid-command, expired approval, host restart, page eviction and stale snapshots. Verify a physical network handoff separately |

To reproduce the eight-file diagnostic baseline, supply these arguments to the repository's Node test runner from the project root.

```text
--test tests/discussions.test.js tests/discussion-service.test.js tests/discussion-scheduler.test.js tests/discussion-store.test.js tests/discussion-context.test.js tests/discussion-native-adapter.test.js tests/discussion-migration.test.js tests/remote-discussions.test.js
```

Use [desktop CI](../../.github/workflows/desktop.yml) and [Android CI](../../.github/workflows/android.yml) for their respective native and UI gates. Exercise all six API and four subscription paths with fixtures. Run a Codex loopback workflow on Windows and macOS, then a mixed three-member scenario using authorized test bindings. Include two identical bindings, a different engine and an API/subscription mix across cases. Record exact versions, OS, route type, fixture versus live transport and any untested combination. Track [existing acceptance items](group-chat-implementation-plan.md) V1-03 and V1-06 through V1-08. Keep V1-04 open until long-context acceptance.

### Proposed release criteria

- Repeat each deterministic race 100 times with varied ordering in a stress job. Require zero launches after a matching stop, duplicate public results, stale approvals accepted, cross-group cancellations, orphaned writers or automatic retry calls. Normal CI runs the fixed interleavings.
- A warm verified member incurs no new verification. Opening or reconciling history incurs no model call. Record accepted sends, checks, dispatches, tool effects, releases and commits as separate counters. One native turn may involve multiple provider requests.
- Measure send-to-public-commit, queue wait by reason, stop-to-proof, recovery duration and reconnect-to-consistent-view on matched small and long fixtures. Investigate a p95 regression above 10% against R0 before rollout. Keep timing summaries local and bounded. Record opaque IDs and reason codes only. Exclude prompts, file contents and paths, credentials, private reasoning and raw provider errors.
- Use disposable copies to test upgrade and rollback. Keep the v1 state schema for this release. Its validator rejects unknown fields. Store transient decisions in memory and send additive view fields only. Any unavoidable schema change needs a separate reader-first migration, capacity checks, backup and downgrade test before enabling writes.
- Roll out in order to developer profiles, desktop beta with Android compatibility, then general availability. Stop rollout on a duplicate effect, invalid release or lost history. Disable new controls or recovery attempts while preserving locks and readable history. Never restore an older profile over new messages. Reconcile outstanding IDs before allowing a resend.

Before a future Camellia commit, follow [runtime pin verification](../development.md#runtime-pins-before-committing) and include the exact verified manifests and locks. Keep the release ledger separate from this proposal.

## Follow-up features after R6

The estimates below are separate options. Keep manual parallel and serial selection as the default. Validate each feature independently before extending it to another host or client.

### F1. Continue selected members of a round · 3–5 days

Add a host-generated preview of the original request. Label members as already answered, eligible for retry, never started, blocked or skipped. Show the exact model, account label, attachment availability, context boundary and any known tool effects. Leave attempts with possible side effects unselected until the user deliberately includes them.

For A complete, B interrupted and C never started, offer “Retry B only”, “Skip B and start C” and “Retry B, then start C” when eligible. The last option must leave C waiting if B fails again. Handle a second stop during this sequence with the existing stop semantics. Never include A. A partial reply cannot become a completed contribution through this action.

Bind the preview to a request, current attempt IDs, configuration versions and the chosen actions. Recheck all of them on submission. Reject a stale preview before committing anything. Extract the inner retry/skip mutation from `resolveDelivery` so the chosen changes fit in one validated store update. Use stable per-delivery action IDs derived from one batch ID and look them up before a replay. Recheck authorization and readiness at dispatch. Require an explicit compatible remote capability before offering the batch on Android.

**Gate.** Test a repeated click, loss of acknowledgement, another device resolving B, a changed identity or account, an already modified file and a second restart between B and C. Require one public question, no repeated successful member, and a visible outcome for each choice.

### F2. Recover long discussions in place · 5–9 days

[Context preparation](../../src/engines/discussions/context.js) currently rejects excess input. A `summaryRef` field alone does not provide an operational summary lifecycle.

1. Show the member's limiting factor. Count prior native input and replies, instructions, quoted history, current request, image overhead, reserved output and provider byte limits. Check the Antigravity subscription UTF-8 cap independently of the token budget. A single oversized current request needs editing.
2. First offer a user-reviewed handoff with source ranges, named speakers, conclusions, disagreement, open questions and attachment references. Preserve the full public transcript and verifiable recent originals. Reuse relevant ideas from [portable context](context-management-roadmap.md) while keeping discussion records private to their group.
3. Rebuild only the affected member. Respect its frozen input boundary and selected binding. Preserve the complete current request. Exclude private thoughts, unrelated native history and other members' role prompts. Validate managed attachment ownership, current image capability and reference budgets before sending. Recalculate size after rebuilding.
4. Enable model-generated summaries only on paths with a verified isolated activity lifecycle, cancellable preparation, bounded cost and independent release evidence. Make the extra call explicit. Store summary coverage and source digest with validated references. Keep coverage, cleanup, migration, export and restore tests together. Advance the member cursor only with a committed answer.

**Gate.** Cover long Chinese text, two same-model members with different roles, late join, smaller windows, changed files, subscription-only accounts, cancellation during summary, corrupt summary references and restart. A failed summary leaves readable history, drafts and the original cursor intact.

### F3. Structured discussion and moderation · 5–8 days for the deterministic pilot

Pilot one explicit template with up to four existing members. Two selected members independently assess the same question, a third identifies contradictions, and a fourth summarizes agreement, disagreements, evidence and open decisions with links to public messages. Show the proposed speakers and maximum number of replies before launch. Do not spend a verification or moderator call to preview the plan.

Separate a pure speaker-selection function from the scheduler. Its input is the allowed roster, committed contributions, remaining turns and user stop state. Its output is an eligible selection, a pause with a reason or a finish decision. Execute through the same R1–R5 checks. Record the public source IDs and stage for each contribution. Introduce durable stage metadata only after the reader-first migration gate. A restart may reconstruct a preview and must never infer consent to start a new stage.

Pause on missing required input, unresolved approvals, budget exhaustion, a changed roster or new user direction. The user can inspect partial results, explicitly continue with available answers or stop. Test duplicate and invalid speaker IDs, a repeated cycle, a mid-round correction and a missing critic. Require zero extra turns after the limit or stop.

A model-selected moderator and free discussion are later experiments. Require a separate budget for selection calls, validate every output against the allowed roster and fall back to manual selection on invalid output. Keep permissions, file access, Goal mode, scheduled tasks and conversation control outside the selector. Track unproductive repeat turns and actual cost before expanding beyond the pilot.
