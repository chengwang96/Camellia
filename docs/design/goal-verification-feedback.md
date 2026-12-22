# Goal verification feedback without interrupting chat

**Implemented · 23 December 2026.** Scope covers the desktop shared conversation and the Android and iOS remote clients. Product copy below includes Chinese examples for localization. No migration of the user's saved goals is needed; older records without a typed verification result remain readable.

## What the person should experience

An independent check belongs to the answer that claimed completion. When automatic work stops, the user can immediately ask why, change topics, attach a file, switch conversations or start a new one. They can leave the goal saved indefinitely. No dismissal, removal, manual completion or restart is required.

In the reported case the verifier returned a negative verdict with several findings, including a possible shared-file deletion. The final diagnostic had 1,003 characters. The user removed the blocked goal to get the composer back. Reading a missing goal after removal is expected. This incident gives no evidence that the verdict was cut off or the saved goal was lost spontaneously. The findings are the verifier's claims and have not been re-adjudicated here.

### One status in the transcript

- Put a compact, localized status with **View details** under the answer that made the claim. Reserve the existing process summary for the turn itself. For a reported claim use “本轮已结束 · 等待独立核查” in place of an unqualified “已完成”. Update the same status through retries. Announce a meaningful change once with polite live-region semantics. A replay or reconnect is silent.
- For the reported case show **“独立核查未通过”**, followed by “核查发现共享文件可能被误删。已停止自动执行，可继续聊天。” Keep text short and allow wrapping. Use a neutral status icon with an amber accent. Show a localized generic summary if no reliable short finding is available. Do not generate another model call for this label.
- Keep the status in scrollable history. Never push a diagnostic into the composer, its placeholder or a hover title. Leave the existing Goal button in its inactive style with a subtle unread indicator. The button opens details. Reading details clears the indicator only. Subsequent messages do not repeat the warning. For a legacy goal with no trustworthy answer anchor, offer details through this button alone.
- Details are a non-modal view in the work panel on desktop, or an expandable section attached to the answer on narrow screens. Put the next action, check time, actual attempt count, and affected criterion first. Group findings by **observed issue**, **missing evidence**, and **check could not finish** when the data supports it. Keep the full available original text, error code, and copy action behind a disclosure. Identify partial text explicitly. Keep the composer accessible, preserve the draft and reading anchor, and return focus to the opener on Escape.
- Keep **Mark complete** and **Remove goal** in the secondary menu. Mark a manual completion “手动标记完成 · 未经独立核查”. For “为什么受阻？” read the current goal, identify whether the check reached a verdict, name the first actionable finding or temporary failure, and say whether the user needs to act. A question does not resume the goal. Only an explicit action or current instruction starts work again. If the record is gone, report that fact without guessing who removed it or why.

## State and copy

| Outcome | User-visible Chinese example | Next step |
| --- | --- | --- |
| Claim accepted, no verdict yet | 已提交完成说明，等待独立核查。 | Wait for the independent result. A pending acknowledgment never counts as success. |
| Check running | 正在独立核查 | Show elapsed time in details. Do not display a new goal round. |
| Complete, supported negative verdict with attempts left | 独立核查未通过，正在修复共享文件保护问题。 | Send concrete gaps to the next automatic work round. |
| Rejection budget exhausted | 独立核查未通过。已停止自动执行，可继续聊天。 | **根据意见继续修复** carries the latest findings into the next round. |
| Confirmed output limit, recovery exhausted | 核查输出被截断，暂时无法判断是否达标。可继续聊天。 | **仅重试核查** uses the same claim, with no new work round. |
| Deadline or transport failure | 核查超时，尚无结论。可继续聊天。 | Use the observed cause. Offer **仅重试核查**. |
| Missing, empty, ambiguous or malformed verdict | 未收到有效核查结论。可继续聊天。 | Offer **仅重试核查**. Never infer truncation from a missing marker alone. |
| Check passed with evidence | 独立核查已通过 | Keep the evidence available on demand. |
| User cancelled or revised the goal | 已暂停核查 or 目标已更新 | Discard late results. Do not charge either failure counter. |

During a transient checker retry, use “核查暂未完成，正在重试（第 2 次尝试）” with the actual attempt number. Only show “已停止自动执行” once the driver has actually disarmed. For deterministic authorization or configuration errors, explain what needs attention and avoid retrying unchanged requests. Keep model-reported blockers, execution errors, storage failures and unavailable workspaces distinct from verifier results. A genuine failure to save or send a chat message still needs its own actionable message and retained draft.

### What the current implementation does

- [Goal driver](../../src/engines/claude-goal.js) disarms on block. [Shared conversations](../../src/engines/shared-conversations.js) counts an armed goal as busy. [Chat](../../src/renderer/chat/chat.js) normally returns to a plain send when activity goes idle. The five desktop simulations below reproduced the obstruction while Enter still dispatched an ordinary message.
- [Goal UI](../../src/renderer/chat/workbench-goal-ui.js) renders the full blocked reason in the chip title, an always-visible alert in the input card, and the menu. [Styles](../../src/renderer/chat/workbench.css) let the alert grow with its contents. [Current UI coverage](../../tests/goal-blocked-ui.py) requires that expanded alert and checks horizontal overflow, without checking the remaining transcript height or the send button's position.
- The verifier runs in a separate disposable conversation. An explicit failure feeds the next work round. Three rejected claims block with `verification-failed`. A check that cannot run already retries the checker alone, but shares `errorStreak` with work failures and ultimately becomes `repeated-errors`. Two work errors followed by one failed check reproduced the erroneous “Verification could not run 3 times” diagnostic in a driver fixture.
- The driver clears `verifying` on settlement and `lastVerify` on resume. The in-flight report preview is capped at 4,000 characters, while the tool accepts a reason up to 12,000 characters. The initial verifier receives the supplied report. The preview cap by itself is no evidence of a truncated verdict. A fixture confirmed that the third finding is missing from the resumed goal prompt.
- [Remote snapshots](../../src/main/remote/read-model.js) currently supply phase, objective and progress without the blocked reason. Both [Android](../../android/app/src/main/java/app/camellia/mobile/RemoteGoalVisibility.java) and [iOS](../../ios/CamelliaCore/Remote/RemoteGoalVisibility.swift) keep all non-complete goals visible. Mobile therefore needs a small status payload and an on-demand details path.

## Implementation order

### 1. Restore the composer first

Remove the blocked branch's permanent alert from `#goalChipRow` and its raw tooltip. Bind a single presentation record to the claim's conversation, goal ID, goal revision, and assistant sequence. Reuse the existing Goal control and process summary. Keep status metadata out of user/assistant text, exports of answers, model instructions and the regular message queue. No extra synthetic user turn is needed. For a block before an answer exists use the Goal control and one quiet localized status.

On transition to blocked, cancel timers and outstanding verification, detach goal ownership, stop its clock, settle the goal's own run, and publish the resulting activity. Preserve other active work. Derive the send button, Enter handler, and queue admission from the same current activity snapshot. Ignore stale events by conversation and generation, including a late “running” from an earlier verification. Keep normal messages queued during active work in order, drain exactly once when idle, and keep explicitly paused queues paused. Never reinterpret an instruction bound to a stopped goal as an ordinary send without the user choosing that action. A plain send while blocked carries no goal ID and leaves the goal disarmed. An unrelated active reply, switch or compaction still owns its real busy state.

### 2. Return typed results and recover the correct operation

- In `verifyCompletion`, keep the adapter's terminal subtype, cancellation, output-limit evidence, and parse result before purging the temporary session. Return **passed**, **rejected**, **inconclusive**, or **cancelled** with a reason code, concise finding, available detail and timestamp. Treat a confirmed limit or interrupted stream as inconclusive even if a partial pass marker survived. Require an intact terminal verdict and nonempty evidence for a pass. Treat conflicting or unsupported output as inconclusive. A check that merely could not run a test may be inconclusive. A demonstrated violation can support rejection even if other checks remain unverified. Tie reported gaps to the actual criterion, with suggestions clearly separated.
- In `ClaudeGoal.verify`, retain the three-rejection limit for the same goal revision. Count execution errors and attempts to verify a particular claim separately. Reset checker attempts for each new claim. Count only conclusive rejections toward the correction budget. Initially allow at most three verification attempts including the first, using existing backoff for transient errors. Respect existing per-engine recovery, including [ACP's native continuation limit](../../src/engines/acp-session.js). Stop on exhausted native output-limit recovery instead of multiplying that loop by three. Apply a cancellable deadline to a stalled checker. Cancellation invalidates the attempt before cleanup. Late callbacks cannot change the origin conversation.
- Keep a single current claim on the goal with its exact report or a protected reference, assistant sequence, revision, workspace, engine, and attempt ID. Keep the latest structured result and bounded attempt metadata. Save the result before releasing the claim. Never silently use a shortened preview as retry evidence. Do not retain the verifier's private session, raw stream or tool transcript. Log outcome codes, timing and counts without report bodies, credentials or private paths. Remove stored details with the goal. A historical summary should not recreate a removed goal.
- **Continue fixing** starts a work round with the final findings quoted as evidence, even after the retry counter resets. **Retry verification only** creates a fresh independent check of the same report against current workspace contents. No implementation round, round increment or repeated side effect. Keep automatic work stopped on a fresh negative result until the user chooses to continue. On pass, record verified completion. Recheck identity, revision, workspace and current activity on dispatch and completion. If the claim is missing, superseded or unsuitable, explain why and offer a new assessment instead. Repeated clicks coalesce. Changing scope invalidates the old claim.
- For a blocked goal loaded from disk, map legacy `verification-failed` to rejection. For `repeated-errors` with `lastErrorSubtype=verification-error`, show an inconclusive check and omit untrustworthy attempt counts. Preserve unknown codes as generic stopped goals with available details. Displaying a saved record must never arm it. Keep existing tool provenance checks for explicit user actions. If a second report in the same turn differs from the first, classify it as a submission conflict and keep the first report pending.

### 3. Keep remote clients consistent

Send a small, localized-by-key summary, attempt metadata, status ID and answer anchor over the remote read model. Fetch available diagnostics only on demand with the conversation's read permission and enforce control permission for recovery. Reuse the same stop and recovery semantics on desktop, Android and iOS. A newer user message or reconnect must not resurrect a composer banner. Older clients can continue reading the saved phase. Render old records conservatively. Coordinate Chinese and English strings in [shared translations](../../src/shared/i18n-messages.js) and the native resource bundles.

## Validation

Headless Chromium with the real desktop workbench, Chinese UI, a mocked conversation bridge and the reported diagnostic. The prototype moved the short status into the transcript and hid the Goal chip row in the test DOM only. Values are the height of `#chatScroll` in CSS pixels. These are desktop window sizes, including stress cases. They do not establish native mobile or end-to-end engine behavior.

| Window | During verification | Current blocked layout | Proposed layout in test DOM |
| --- | ---: | ---: | ---: |
| 1440 × 900 | 640 | 409 | 676 |
| 1200 × 800 | 540 | 291 | 576 |
| 1024 × 650 | 390 | 105 | 426 |
| 390 × 844 | 546 | 117 | 582 |
| 844 × 390 | 130 | 32 | 166 |

In the shortest window the existing Send button was at y=475–509, outside the 390 px viewport. The proposed layout placed it at y=306–340. Enter in the current layout and a click in the proposed layout each dispatched a normal message to the same conversation at all five sizes. The tests used no live model. These measurements cover the proposed layout only.

### Acceptance tests for implementation

1. Replace the always-expanded assertion in the blocked UI test. Use a short reason, the shape of a multi-finding report, a very long unbroken token, multiline errors and a legacy missing reason. With the same draft and toolbar, diagnostic length must change composer height by **0 px**. Verify the caret and Send remain on screen, and pointer and Enter each send exactly once.
2. With a draft, attachments, quotes, IME composition, queued messages and an expanded process, deliver blocked and idle in either order. Verify preserved focus, selection, draft, reading position and paused queue. Send a new question, switch away and back, start a conversation, reload the app and reconnect a phone. No goal prompt, rearming, duplicate warning or navigation leak. Test active work and storage failures separately.
3. Extend [driver tests](../../tests/claude-goal.test.js) and [manager tests](../../tests/shared-conversations.test.js) for genuine rejections, two execution errors then one checker error, timeouts, missing verdicts, truncated pass markers, retries without work, findings on resume and stale results after cancellation, revision, replacement or removal. Count actual attempts. Confirm a 12,000-character report round-trips with its final evidence intact.
4. Verify keyboard access, Escape, copied full details, explicit incomplete-text labeling and one polite announcement in both languages and themes. Check narrow portrait, short landscape, desktop, Android and iOS, including the soft keyboard and large text. Test read-only remote permissions, older payloads and interrupted synchronization.
