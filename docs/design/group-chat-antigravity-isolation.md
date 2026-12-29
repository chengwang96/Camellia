# Google subscription sessions in Agent discussions

**Implemented on 2026-12-29** · Windows x64 · Based on Camellia `45b0c56b`

Keep Google sign-in and refresh authority in the selected account. Give each member generation its own Antigravity CLI directory. At startup, lend the CLI a short-lived access token and remove the temporary file before sending any input. Retain the member's private native history across process restarts.

The launch path, member profile, credential handoff, refresh coordination and targeted ownership recheck are implemented. The [measurements](group-chat-antigravity-isolation.results.json) contain the executable digests and test outcomes. No account identifiers, credentials, prompts, replies or CLI logs are included.

## What the official CLI did

Both Windows executables had valid Google LLC signatures. The repository binary reported 1.6.1 and matched the [pinned SHA-512](../../runtimes/antigravity/runtime.json). The installed binary reported 1.6.5 despite an older installation marker. Compatibility must follow the executable actually launched.

The experiment used one signed-in managed Google account. Each disposable profile had a private home, working directory, settings and CLI log under a user-restricted Windows directory. The CLI ran with `--gemini_dir`, `--no-server`, file-token mode and automatic updates disabled. API credentials were excluded. Only the account-level refresh ran against the original profile.

| Check | Result |
| --- | --- |
| Two empty private profiles | Both versions requested sign-in. Neither inherited an existing login. |
| Access token with its original expiry, without a refresh token | Both versions returned 23 model rows. The login identity matched the account. |
| Shorten only the private expiry to 340 s, then 280 s | Both succeeded at 340 s and required a refresh at 280 s. An expired synthetic credential also failed. |
| Query quota with about 307 s left at launch | 1.6.1 succeeded and 1.6.5 failed. Treat the transition as timing-sensitive. |
| Run the official 1.6.5 `models` command on the original profile at 189 s remaining | The CLI replaced its credential file. Access changed, remaining lifetime rose to 3,593 s, identity matched, a refresh credential remained present and the settings file was unchanged. |
| Start two new private profiles with the renewed access token | Both versions returned valid `/quota` data. The account credential file stayed unchanged during these checks. |
| Run the text and interactive transports concurrently on each version, then restart both | All eight preparations verified their native databases. Each pair had distinct native IDs. Each restart resumed its own ID. All eight Windows Jobs stopped with zero active processes. |

The expiry experiment changed only a disposable file's timestamp field. It never extended a token's life. It establishes a range for early refresh. It does not establish an official cutoff, refresh-token rotation semantics or support for renewing a running member process.

### A separate cause of failed second turns

The live text test used 1.6.5 with a low reasoning setting, subscription billing and extra AI credits disabled. A first prompt asked for a random label. A second prompt requested that label after a process restart without including it again. Each launch removed its private credential file immediately after native preparation.

The first two pairs stopped on the second turn. The [print bridge](../../src/engines/antigravity/cli-bridge.cjs) converted every step except user input and agent output into a tool update. The [text-only guard](../../src/engines/discussions/native-adapter.js) correctly stopped the run when it received that update. The diagnostic run identified a `system_message` with no tool data. Six synthetic prompts were submitted across the three pairs.

The implemented classifier recognizes only the observed completed notification with fields `conversation_id`, `step_index`, `state`, `step_type` and `duration_seconds`. It requires a matching conversation and `state === 'DONE'`. Error, permission, tool and unknown events keep their existing paths.

The interactive transport was verified through native initialization and resume. Real tool execution with an isolated discussion member, a long response crossing expiry, legacy keyring reuse and non-Windows behavior remain unverified. A post-stop check found no literal access token in the scanned member files. This check cannot establish secure erasure or protect against other processes running as the same OS user.

## Why the current design scales poorly

[Launch preparation](../../src/engines/discussions/production.js) passes the account profile to both [text](../../src/engines/discussions/text-runtimes.js) and [tool](../../src/engines/discussions/tool-runtimes.js) launches. Each writes the selected profile's settings. Active verification scans that profile's CLI directory, while the inactive inventory reconstructs a path under the member's private home. A single native conversation can therefore appear to change storage when its process exits.

The [inventory reader](../../src/engines/discussions/antigravity-history-inventory.js) copies SQLite files and available WAL data before checking integrity and identity. The following measurements cover one call to that reader on synthetic data. Each case used one target database plus the indicated unrelated databases, one warm-up and five timed runs. Each database was 48 KiB, with a valid identity and a synthetic payload. The private directory contained just the target. The figures exclude model latency and the rest of message dispatch.

| Unrelated databases | Shared median | Private median |
| ---: | ---: | ---: |
| 0 | 27.5 ms | 28.5 ms |
| 20 | 429.7 ms | 27.7 ms |
| 80 | 2,581.6 ms | 21.3 ms |

Adding one corrupt unrelated database blocked the shared scan. The private scan still verified its target. No ordinary chat database was needed for this benchmark.

## Proposed implementation

### 1. Give one account service responsibility for refresh

Extend [the Google account service](../../src/engines/antigravity/subscription.js) with an internal operation that prepares a launch for a specific account, sign-in generation and runtime fingerprint. Keep secrets inside the main process and the official CLI. Bind the requested account explicitly even when another account becomes active.

1. Check that the selected profile is managed, signed in and verified. Validate its identity, provider and current sign-in generation. Reject unknown file formats, linked paths, missing credentials or an identity mismatch. Never look up a Google profile for an Antigravity API binding.
2. Read a consistent snapshot of the account file. If it has sufficient lifetime, allow parallel member startup without a model or quota request. Reuse the existing connection verification cache. Recheck lifetime and account state for each launch.
3. Start with a proposed minimum of **360 seconds remaining at dispatch**. Allow additional time for startup when checking before launch. Below the margin, all callers for the same account and sign-in generation join one cancellable refresh. Different accounts proceed independently. Coordinate model checks, quota and ordinary chat startup through the same service. Existing long-running ordinary CLI processes can also replace the file, so reopen by path and revalidate after any wait.
4. Use the official CLI's headless `models` operation on the account profile with the configured subscription network route. Read the resulting file again. Require the same identity and sufficient lifetime. A successful command alone does not prove renewal. If the CLI considers the token too fresh to renew, keep the unsent delivery cancellable and allow one deferred check inside the observed refresh window. Report a recoverable account status if renewal still fails. Never edit the original expiry, spin on refresh or fall back to an API route.
5. Recheck the generation immediately before creating a temporary credential and before dispatch. Sign-out, account removal and replacement invalidate old work first. Cancel outstanding checks, verification jobs and member processes for that account, discard late results and clear credentials offline. Preserve unrelated accounts and API sessions. Confirm cleanup again after any terminating writer exits.

Network failures leave the account signed in. A missing refresh token in a member file is expected. Only an authoritative rejection from the account profile should lead to a sign-in request. Never replay a submitted prompt after an uncertain outcome. If a long turn loses authentication, retain its partial output and tool records and offer explicit recovery after the process is confirmed stopped.

### 2. Separate the account profile from the member profile

Resolve the member's directory once in the main process. Use the same resolver for interactive sends, parallel text, summaries, verification, inventory, reverse access checks and crash recovery. A verification session uses its own disposable runtime ID. Each new member generation gets a new runtime ID. A restart of the same generation keeps its ID.

```text
discussions/native-antigravity/<runtimeId>/
  cli-sessions/<bridgeId>.json
  profile/.gemini/antigravity-cli/
    settings.json
    conversations/<cascadeId>.db
    conversation_summaries.db
    antigravity-oauth-token        temporary during startup only
```

- Pass the private Gemini root to both CLI transports. Set `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` and `--no-server`. Keep HOME, temporary files and caches private. Keep account settings, CLI history and writable configuration links out of the member home. Generate settings from the selected policy. The CLI accepted `--settings` for `toolPermission` but rejected `enableTelemetry` there, so validate each override and keep a private settings file.
- Construct the temporary file from an explicit allowlist of `auth_method`, `id_token_email`, `token.access_token`, `token.token_type` and `token.expiry`. Use the real expiry. Never copy the whole account file, put credentials in arguments or environment variables, write them into a backup, or link the two files. The observed account refresh replaced the file identity.
- Reserve the launch journal first. Verify every path component, forbid links and hard links, and use exclusive creation under a current-user-only ACL on Windows or a private directory and mode 0600 on Unix. Exclude credentials from history, exports, diagnostics, crash reports and synchronization. Treat even the short-lived token as a bearer secret.
- Disable untrusted startup hooks, extensions and project configuration during credential handoff. Use a clean bootstrap workspace or defer tool-enabled rollout if the CLI cannot guarantee this ordering. A Windows Job tracks process lifetime and does not restrict file access by same-user tools.
- After native preparation, delete the temporary file and verify its absence before dispatch. Reject the launch if removal fails. Repeat cleanup on error, cancellation, confirmed stop and restart recovery. Extend the existing temporary-file checks to cover the nested Google path. Keep unresolved jobs blocked under the existing recovery rules.

### 3. Reduce inventory work without weakening ownership

First make active and inactive storage resolution agree. Then change [the broader inventory](../../src/engines/discussions/native-inventory.js), which can still enumerate every inactive member home and ordinary conversation record. Maintain a main-process index of owners, live claims, retired identities and unresolved launch journals. Reconcile it at startup and on relevant changes. Rebuild dirty entries before admission.

For each send, validate the specific private root, alias, prepared cascade ID and database metadata. Preserve the storage key of connection, canonical directory and native conversation ID. Verify all relevant aliases and child histories in that root. Keep [single-writer claims](../../src/engines/discussions/native-ownership.js) and [ordinary chat guards](../../src/engines/discussions/native-access.js). Refuse ambiguous or changed mappings. Never treat a file name or cached success alone as authority.

The implemented recheck scans only the implicated member root when the full inventory cannot supply its current mapping. It never reads unrelated member databases for that decision, and a corrupt target still blocks its own send.

For a legacy shared mapping, reserve the old identity. Existing affected members must be rebuilt explicitly from the public group transcript into a new generation; explain that private model context may change. Never delete or move ordinary databases or automatically replay earlier turns.

## Rollout and acceptance

1. Land the independent notification regression test and the managed-profile launch changes. Bump the discussion policy version once. Reuse successful two-turn verification for unchanged bindings and runtimes. Keep unsupported CLI builds, legacy keyring and enterprise login on an explicit compatibility path with no silent credential export.
2. Exercise four concurrent members, two accounts, an ordinary chat, quota refresh, offline sign-out during refresh, interruption at each credential boundary and a restart with an unresolved journal. Require at most one account refresh per concurrent burst, no stale login resurrection and no credential files after release. Test actual long-turn behavior before widening rollout.
3. Targeted storage rechecks are covered for aliases, replacement files, retired generations and crashes. A healthy private send must open zero ordinary Antigravity history databases and zero unrelated member databases. A corrupt target must still block its own send.
4. Roll back by disabling new private launches while preserving their histories and ownership records. Never redirect a private alias to the ordinary account directory.

The focused implementation suites now cover member paths, credential handoff, pre-dispatch cleanup, a shared refresh, the completed-notification classifier and targeted storage rechecks. The full application suite was not run.
