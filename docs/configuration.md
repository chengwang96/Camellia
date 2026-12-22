# Configuration

## Instructions during a response

While a response is running, Enter or the send button submits an immediate instruction to the current turn, without stopping it or starting another turn. The shared Codex connection uses native `turn/steer` with the expected turn ID. Kimi uses a version-checked ACP bridge with native turn confirmation and the same image conversion as a normal prompt. Acceptance means the engine received the instruction, not that an already-running command was interrupted or undone. Accepted instructions are retained in native and portable history.

Other current engine connections do not yet expose this capability; they report it as unsupported and retain the composer text and attachments. Rejected instructions also stay in the composer and are not automatically retried against another turn. Use Alt+Enter to explicitly queue a message for after the current work ends. An empty composer retains the Stop action.

On Windows, an opt-in paid integration check is available with `$env:CAMELLIA_LIVE_STEER='1'; node tests/codex-steer-live.cjs`. It uses the configured Codex API model and an already-running local API router, with isolated temporary conversation/history files. It verifies a correction after real streaming begins, same-turn identity, rejected stale instructions, and persisted history. This is not part of `npm test` and incurs provider usage; its JSON report is saved under the printed temporary directory. It tests the shared manager and native transport, not Electron UI automation. Steering may be consumed after the current model response finishes rather than interrupting its token stream.

[Back to Camellia](../README.md) · [Documentation index](README.md)

Camellia separates the engine that executes a task from the provider that supplies inference. Connections and routing are managed centrally; each engine retains its own history and native options.

## Display language

Open **Settings → General → Language**, choose **English** or **Simplified Chinese**, and click **Save preferences**. English is the default. The choice is saved on this device and updates open workbench pages and the embedded DSH settings panel without restarting conversations. It changes interface labels, not conversation content, model IDs, native configuration values, or an engine's response language.

## Keyboard shortcuts

Open **Settings → Keyboard shortcuts** to change the combinations for opening Settings, going Home, toggling Goal mode, opening Review, and zooming. Click a combination, then press the new one. Press **Esc** to cancel the recording, or **Backspace** to clear it. A cleared shortcut is saved as empty, removes any menu accelerator, and stays off; it does not return to the default. Clearing a shortcut never removes the menu command itself. A combination can belong to only one action, and reserved system bindings such as Reload and full screen cannot be assigned.

## Providers and API keys

Open **Settings → API Keys**.

**Settings → Subscription accounts** owns all subscription controls: ChatGPT (Codex), Kimi (Kimi Code), and Google (Antigravity) sign-ins, preferred accounts, login region/proxy, and Google's optional AI-credit billing. These preferences save as soon as you change them; login and account actions remain explicit. There is no global connection selector: the composer lists account and API models together, picking one selects the connection it belongs to, and a new session starts from the connection the last one used. An existing Antigravity conversation stays on the runtime that created it (Google CLI or API SDK), so its menu lists only that connection; a new Antigravity conversation lists both. **Settings → API Keys** manages API providers, keys, models, and routes. **Engine Settings** contains execution defaults such as reasoning effort, permissions, instructions, and MCP, with no subscription-management or connection selector. Switching pages preserves drafts; saving engine defaults does not revert the subscription connection. Switching Antigravity between API and subscription changes the native configuration being edited, so an old unsaved engine draft must be reloaded before saving. Signing in alone never changes the default connection. Kimi and Gemini presets in **Add API provider** also offer shortcuts to the subscription page.

1. Choose a preset or enter a custom API endpoint.
2. Add keys individually or paste a batch. Give keys recognizable labels.
3. Fetch the provider's model catalog and select the models to expose. Enter models manually when no catalog is available.
4. Validate each key against the models you intend to use. Pending changes are saved before validation.

API provider fields, keys, model mappings, priorities and router options save automatically. Text edits save after a short pause or when you leave the field; toggles, selection changes, imports, removals and reordering save immediately. Switching pages, fetching models, querying balances and exporting configuration flush pending edits. Closing the settings window or quitting Camellia waits for the save to finish. Empty new key/model rows do not block other changes; incomplete model edits keep the previous saved mapping until both IDs are filled in. Invalid input and persistence failures remain visible, and unfinished fields or failed saves keep the settings window open rather than discarding changes.

Presets cover Google Gemini API, Ollama Cloud, DeepSeek, Kimi / Moonshot, Kimi Code (API key), MiMo (pay-as-you-go), MiMo Token Plan (China, Singapore, Europe), Command Code GOAT, OpenCode Go, and OpenCode Zen. These presets require API keys; they do not initiate OAuth. They provide connection defaults; access and quotas depend on the account.

The **OpenCode Go** preset uses the Console's `/inference/go/openai/v1` and `/inference/go/anthropic/v1` addresses for Go subscription usage. Camellia supplies the required conversation session ID. To use Go for a model that also has a pay-as-you-go route in the pool, give the Go route its own model alias or disable the pay-as-you-go route. [OpenCode billing and session requirements](https://opencode.ai/docs/console/harnesses/#base-urls)

### QClaw local gateway

Start QClaw, then add the **QClaw (local)** preset. No API key or endpoint needs to be entered: Camellia reads the gateway port and token from QClaw's `openclaw.json` in `.qclaw-oversea`, `.qclaw`, or `.openclaw` under your home directory (`QCLAW_STATE_DIR` can override the location). The provider saves automatically and includes `openclaw/main`. Select that model and validate the connection. Model discovery and validation use the automatic credential, including after QClaw rotates its token or port. If no usable gateway configuration is found, start QClaw and retry rather than adding a placeholder key.

### MiMo pay-as-you-go API

Select **MiMo (pay-as-you-go)** and add a regular MiMo API key, not a Token Plan `tp-…` key. The preset includes `mimo-v2.6-pro` and `mimo-v2.6-flash`, with OpenAI base URL `https://api.xiaomimimo.com/v1` and Anthropic base URL `https://api.xiaomimimo.com/anthropic/v1`. The provider saves automatically; then choose a model in your engine's **API** connection settings. Requests consume your API account balance, not subscription Credits. If you also configure Token Plan for the same model, the router can fall back to this paid route when the subscription route is unavailable. UltraSpeed is not enabled by default; add it manually only if your account has access and you accept its separate pricing.

### MiMo Token Plan

Select the MiMo Token Plan preset matching the region displayed in your MiMo console and add the subscription's dedicated `tp-…` key, not a regular pay-as-you-go key. The presets include `mimo-v2.6-pro` and `mimo-v2.6-flash`; fetching a model catalog is optional. They support OpenAI Chat Completions and Anthropic Messages through the shared API router. Select **API** in your engine settings and choose one of these models.

The OpenAI base URL is `https://token-plan-{region}.xiaomimimo.com/v1`, where `{region}` is `cn`, `sgp`, or `ams`. Camellia's Anthropic base URL is `https://token-plan-{region}.xiaomimimo.com/anthropic/v1`: unlike an Anthropic SDK base URL, it includes `/v1` because the router appends `/messages` itself. Use the endpoints assigned to your subscription; changing a region does not grant access to it.

Token Plan is restricted to permitted coding-tool use, not general automation scripts or custom application backends. Check remaining Credits in the MiMo console; Camellia does not query subscription Credits or infer them from token counts. MiMo stops service when the subscription quota is exhausted, but Camellia can fail over to another configured route for the same model. Do not configure a pay-as-you-go route for these model IDs unless you explicitly want that paid fallback. The presets do not add speech models or the v2.5 language models scheduled for retirement on October 21, 2026, according to the supplied Token Plan documentation.

Model discovery and validation are separate operations. Validation sends a short inference request, may incur a charge, and is excluded from business usage statistics.

Context limits come from the provider's model catalog when it reports them; discovery does not scrape model documentation. Fetching the catalog updates and automatically saves limits for previously added models. A manually configured context window takes precedence over the catalog limit for engine configuration. When several enabled routes expose the same model, Camellia uses the smallest known configured/catalog window. Codex API sessions receive this window, including for built-in model IDs, without changing subscription settings.

The chat context tooltip distinguishes the engine-reported window, a configured window, and the model maximum reported by the provider or an exact local Codex profile. Otherwise, missing limits appear as unknown, not a guessed model maximum. An engine may still impose its own fallback window; that is not evidence of the model's actual maximum. If the provider does not publish a limit, set the context window manually using that endpoint's documented limit. Restart an existing native conversation after changing its engine window. Camellia stores context evidence separately for each provider endpoint, upstream model, and API protocol. A successful request is a lower bound on usable input, never a measured maximum. An explicit provider limit or configured/catalog window can narrow the budget. Subscription sessions use the harness-reported window and usage; learned overflow limits stay with the account that reported them. API route evidence does not change subscription limits.

Camellia's automatic compaction uses the latest native input-token usage (including cached input) and engine-reported window for the current session when available, with an 85% threshold for context Camellia manages. Eligible native sessions keep ownership of automatic compaction. Confirmed native compaction clears the old input count but retains its reported window across restart. Raising the configured budget can reuse a smaller native window; incompatible model, connection/account or window changes invalidate native reuse. Missing or invalidated usage falls back to a character-based estimate, which alone does not force an eligible native thread through a full-history summary. Replayed history is estimated against the token window rather than a fixed 220,000-character cutoff. Individual new messages still have a separate 200,000-character size guard. Camellia reserves space for its added instructions and image attachments before sending to a shorter model or a different harness. Camellia uses a portable summary when history must move between bindings or native compaction is unavailable. Completed summary fragments can be reused after new turns arrive when their exact requests and execution scope still match. If automatic portable summarization fails, it can use a bounded local handoff that omits older context while retaining the full saved transcript. Native connection failures retry once before progress; exhausted retries preserve the native context. Automatic compaction records its reason, usage source, window, and available estimates in the application log and saved compaction notice.

DSH exposes the pool as the **API route pool** provider. Claude and the API modes of Codex, Kimi, and Antigravity read their model menus from the shared pool.

### Google Gemini API

Choose **Google Gemini API**, add an API key from [Google AI Studio](https://aistudio.google.com/apikey), fetch models, and validate the model you plan to use. The preset uses `https://generativelanguage.googleapis.com/v1beta/openai` with bearer-key authentication, as documented in Google's [OpenAI compatibility guide](https://ai.google.dev/gemini-api/docs/openai).

The Gemini API uses separately billed API keys. To use Google account subscription access with Antigravity, select the Google connection described below. Other engines can use the Gemini API provider when the model supports their tool and protocol requirements.

For Gemini tools, the router retains Google's opaque thought signatures alongside tool IDs so harnesses can resume even when they discard provider-specific extension fields. The signature cache lives next to the route configuration as `ollama-proxy.json.gemini-tools.jsonl`. Preserve it with conversation data when migrating a profile.

### Several accounts of one provider

Kimi, ChatGPT, Grok and Google/Antigravity support **several signed-in accounts at the same time**. In **Settings → Subscription accounts**, each account appears in its provider's card. **Add another account** creates and selects an account slot; **Sign in** authorizes that slot. The other accounts keep their credentials, models, and quota. The account selector means **preferred for the next message**, including existing conversations. Running responses finish on their current account; the next message starts a session for the selected account with the saved conversation history. Labels identify accounts, and **×** removes an added account together with its directory. Work on another account or an API route does not block removal; stop work that uses the account being removed. The first account is only signed out, never deleted.

Quota steers the choice the same way it does for API keys. A Kimi window or Codex rate-limit window that is fully used marks that account as exhausted, and a **new conversation** then starts on another signed-in account that still has quota. In shared conversations, a terminal quota or authentication error automatically retries on another signed-in account with quota. Each account is tried at most once per turn. Saved history and completed tool results carry forward; unfinished tools or pending approvals stop automatic retry. Other errors remain visible. Invalid login errors direct the user to sign in again in Subscription accounts. Account switching keeps the selected model; the receiving account must support it. The **Balances & Quotas** page lists one card per signed-in Kimi account.

Google/Antigravity accounts use isolated official-CLI profiles on CLI 1.5.20 and newer. An existing system-keyring account must be migrated once from the Google account card. Migration signs in again, keeps Camellia's saved conversation history, and then clears the system Google credential; the Antigravity app and IDE are signed out by that cleanup. New profile accounts store their own CLI token, settings, models, quota and native conversations without sharing the system keyring. Native CLI conversation IDs from the legacy account are not copied, so their next message starts a new native session from Camellia's saved history.

Account cards show each account's reported quota windows and reset times. The bottom actions switch the preferred account, edit its note, refresh that account's quota, and remove the account (the default slot signs out instead). ChatGPT cards also offer **Wake account**: one explicit greeting request on that account, followed by a quota refresh. This uses subscription allowance, never rotates to another account, and does not reset an already-active quota window. The next reset time is displayed only as reported by the provider. Wake requests use a temporary native thread and do not appear as shared conversations.

### ChatGPT subscription and API routes (Codex)

1. Download **Codex CLI** from Home or **Settings → Engine Settings**.
2. Open **Settings → Subscription accounts → ChatGPT account · Codex** and sign in with ChatGPT. The connection is chosen in the composer: account and API models are listed together, and a new session starts from the connection the last one used. API mode is the initial default when API models are configured.
3. For API mode, add a supported endpoint, key and model in **Settings → API Keys**. ChatGPT sign-in is unnecessary. Camellia adapts its supported API routes to Codex's Responses interface.
4. In **Subscription accounts → ChatGPT account · Codex**, click **Sign in with ChatGPT** and complete the official browser login. Account models and quota load after login; **Refresh account** checks them again. **Cancel sign-in** cancels a pending login, and **Sign out** removes this application's login. **Add another account** creates another slot; sign in to authorize it. Account management is available even while API remains the default connection.
5. Start a new Codex session and select a model. API and account models are remembered separately. Joining a shared conversation in API mode uses that conversation's saved API model.

Existing sessions keep their connection. Subscription requests go through the official CLI and use the account's eligible Codex access. They do not enter the shared Key pool or fall back to API billing. The settings page shows account quota windows and reset times when the official account API returns them; these are separate from API provider balance and quota cards. Subscription requests are not included in shared provider/key usage statistics.

**Automatically send a test message when the weekly quota refreshes** is optional. Once a weekly window's known reset time has passed, Camellia normally has no next reset time until the account sends its first message in the new cycle. With this option on, Camellia sends one 你好 through the same isolated greeting used by **Wake account**, then refreshes the quota so the new reset time appears. It checks shortly after a known reset time and on the normal account refresh cadence, uses a small amount of subscription allowance, and retries a failed greeting after 30 minutes.

Every ChatGPT account keeps its own application-owned `CODEX_HOME` under `<app-data>/subscription-accounts/codex/<account>`, so several sign-ins and their native threads stay separate. The first account keeps using the original single-account directory.

Camellia uses the official [app-server interface](https://developers.openai.com/codex/app-server) for authentication, models, approvals, streaming, native history, resume, fork, and cancellation. No personal Codex login or configuration is copied. The child process gets an application-owned `CODEX_HOME`; the parent environment and personal `~/.codex` remain unchanged.

Common settings include command approval policy, sandbox, reasoning effort, and subscription web search. The advanced TOML editor supports native options such as `[mcp_servers]`, and the instructions editor manages Camellia's Codex `AGENTS.md`. In the composer, **Default permissions** follows the saved approval/sandbox combination; **Auto-accept edits**, **Plan only**, and **Allow all** select explicit presets. New conversations use the saved defaults; existing shared conversations retain their selected permission and reasoning settings for each engine.

The shared composer levels **Ask before acting**, **Act, ask when risky**, and **Allow all tools** select explicit native approval policies. Task questions still open an answer dialog at every level; **Answer later** keeps the question pending, and submitting an answer continues the same task. In particular, **Ask before acting** cannot be overridden by a saved `approval_policy = "never"`; only the legacy **Default permissions** mode inherits that configuration. A native hard deny or sandbox restriction is distinct from an approval request and may remain blocked without offering an Allow button.

Shared API mode converts Codex's Responses requests to the router's Chat Completions or Messages endpoints, preserving text, images in user messages and tool results, streamed reasoning, and function/custom tool calls. OpenAI-hosted web search is disabled for this connection; configure a search MCP server for providers that do not expose that service. Stateful `previous_response_id` and other hosted Responses tools are not supported by the bridge. Tool and image support also depend on the selected model.

### Google subscription (Antigravity)

1. Open **Settings → Subscription accounts → Google account · Antigravity**. You can sign in while the engine's default connection remains API.
2. If needed, set **Google connection proxy**. It saves when you leave the field. An empty value inherits the CLI's environment/system proxy. Engine downloads retain their separate connection prompt.
3. Click **Sign in with Google**. Camellia downloads the official CLI if missing and opens its sign-in window and browser; the official CLI owns browser authentication. For a new account, click **Add another account** and complete the same browser flow.
4. Camellia polls the selected profile after login and loads its models and quota automatically. **Verify sign-in** checks model access again; **Cancel sign-in** is not required for normal browser completion. To sign out one profile, use that account card; the default profile slot remains available for a later login.
5. Choose an account model in the composer to use the subscription; account and API models are listed together, and a new session starts from the connection the last one used. An existing Antigravity conversation stays on the runtime and account profile that created it, so its menu lists that account's models; a new Antigravity conversation lists both connections. Switching the preferred account applies to the next message. Optional **Use AI credits after the plan quota is exhausted** is configured on this card, not in Engine Settings.
6. Existing system-keyring users should click **Migrate to isolated profiles** before adding another account. The migration copies safe CLI settings and customizations, opens one new browser sign-in, then clears the system Google credential. The old global CLI directory is left in place as a recovery copy and is not used for the new profile.

Each added Antigravity account owns `<app-data>/subscription-accounts/antigravity/<account>/gemini/antigravity-cli/`. Camellia sets the CLI's file-token mode and passes `--gemini_dir` for interactive, ACP and quota/model processes. Accounts can refresh and run independently. Profile tokens, settings and native conversations are excluded from data export and migration. CLI 1.5.20 is the minimum verified version; older CLIs keep the legacy single-account path and disable **Add another account**.

Application Default Credentials and enterprise Google sign-in are not migrated to isolated profiles in this release. They remain on the legacy system-account path so a business login cannot be mixed with a personal file-token profile.

This uses the account's eligible Antigravity models and quota, including supported Google AI plans. Eligibility is determined by Google; see [Antigravity plans](https://antigravity.google/docs/plans/). OAuth credentials are never added to the shared Key pool. Authentication, quota, or model errors do not trigger fallback to API billing or another model.

Google sessions stream inside Camellia and support native continuation, cancellation, image input for capable models, and interactive tool approvals. Chat and Agent discussions use the CLI's interactive transport: Camellia displays native review requests and returns your approval or denial to the running CLI. The tool-free connection check uses a separate restricted transport. **CLI defaults** follows native permissions, **Accept edits** selects the CLI's edit mode, **Planning** uses its planning mode, and **Allow all** explicitly enables the CLI's permission bypass. Planning is not a filesystem sandbox. Session forks remain unavailable in this connection.

**Engine Settings → Antigravity → Check for updates** queries the official Google CLI release manifest for your operating system and architecture. Google subscription CLI updates are separate from API SDK updates. **Update** downloads the official binary through your saved network connection, verifies SHA-512 and the CLI version/transport, and replaces it only after Camellia's idle Antigravity sessions stop. Active responses must finish first. A failed download or replacement keeps the previous CLI; a successful update retains `agy.previous.exe` (or `agy.previous` on Unix) beside the executable for recovery. Network failures display **Update check failed**, not **Up to date**. Externally installed CLIs remain managed by their original installer. Native discussion compatibility remains tied to explicitly verified CLI versions; a newly released version may require a Camellia compatibility update before discussions can use it.

An explicit `/skill-name` in ordinary Google chat loads that skill's resolved content through the CLI's native catalog, including its workspace/global precedence. Skills that disable slash invocation and unknown commands stay unchanged. Discussion/context input remains literal and cannot trigger this expansion. Windows integration is verified with CLI 1.5.27; native macOS and Linux validation remains separate.

Unified settings edit `~/.gemini/antigravity-cli/settings.json` and MCP/skills/plugin files under `~/.gemini/config`. They also affect external Antigravity CLI sessions. Connecting Google resets the CLI's API-provider override after retaining a backup; other native preferences are preserved. Camellia does not automatically enable extra AI credits. The **Use AI credits after the plan quota is exhausted** checkbox is an explicit choice.

Per-turn token counts appear in conversation results. **Settings → Usage → Subscription accounts** also records these tokens by account, model and day, with a standard API cost estimate where pricing is available. These requests bypass the shared API router and remain separate from API-key counters. The official CLI's `/usage` shows account quota information. Existing API and Google sessions retain their original authentication source when the default connection changes.

### Kimi Code subscription

Kimi Code supports both **Kimi subscription** account sign-in and **Shared API routes**. The composer lists both, so no global connection selector is needed.

1. Open **Settings → Subscription accounts → Kimi account · Kimi Code**. Login does not change the current connection.
2. Select **China · kimi.com** or **Global · kimi.ai**. The choice is saved as soon as you make it.
3. Click **Sign in with Kimi**. The official CLI opens its device authorization page in your browser. If needed, use **Open sign-in page** and the displayed authorization code. **Cancel sign-in** stops a pending attempt.
4. Finish authorization. Camellia verifies the account and loads its models automatically. Choose an account model in the composer to use them; use **Refresh account** to check access, **Add another account** then **Sign in** for another account, or **Sign out** to remove this app's native login.

No API key is needed for account sign-in. The official Kimi CLI manages tokens and token refresh under `<app-data>/kimi-subscription` for the first account and `<app-data>/subscription-accounts/kimi/<account>` for additional ones; Camellia stores public model metadata and quota observations separately. It does not import credentials from your personal `~/.kimi-code`. Existing native sessions keep their original connection, and API and subscription models are remembered separately, including when switching harnesses in a shared conversation. Account changes require idle Kimi work. Authentication, model, or quota failures do not fall back to API billing.

After signing in, a Kimi subscription card appears in **Providers & Keys** and **Usage**. Select it, or choose **View usage and quotas** in the engine settings, to see **Balances & Quotas**. Camellia queries the official CLI for available quota windows, remaining percentages, reset times, and any reported extra-usage wallet. Missing balances and limits are not shown as zero. Queries do not call a model or interrupt an active conversation. Automatic refresh follows **General → Refresh balances automatically** (every 15 minutes); manual refresh is also available. Observations are retained for 30 days, and failed queries keep the last successful result. Signing out removes the subscription card and its observations.

Subscription eligibility and available models are determined by Kimi. The account panel shows connection status and available models; it does not currently show OAuth quota usage. See the official [membership guide](https://www.kimi.com/help/kimi-code/membership-guide) and [CLI login reference](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-command#kimi-login). Device-flow UI and state transitions are tested with simulated authorization, and authentication rejection/logout are checked against the pinned CLI. A live subscriber authorization has not been performed.

To use a subscription **API key** instead:

1. Open **Settings → Providers & Keys** and add the **Kimi Code subscription** preset.
2. Enter a key from the Kimi Code console. The preset uses `https://api.kimi.com/coding/v1`.
3. Select or enter `kimi-for-coding`, save, and validate the key before starting a session.

Choose **Shared API routes** for the Kimi engine when using this key. This endpoint uses eligible Kimi Code subscription quota. The separate **Kimi / Moonshot** preset connects to the pay-as-you-go platform.

## Key balancing and same-model failover

A canonical model ID groups routes serving the same model and version. Each route maps that ID to the provider's upstream model name.

- Keep different versions and variants, such as Pro and Flash, in separate groups. Treat moving aliases such as `latest` separately.
- Provider priority and the last successful provider determine preference. Within that provider, concurrent requests automatically use the eligible key with the fewest in-flight requests. Ties keep the existing key order, so idle sequential requests retain their last successful key. A busy provider alone does not trigger a switch to another provider.
- Key load includes requests across models and protocols in the same router instance. A stream occupies its key until it completes, fails, or is cancelled. Disabled, blocked, cooling-down, and quota-exhausted keys are excluded; explicitly key-pinned requests keep their selected key. Requests made outside this router are not included in its load counts.
- Quota exhaustion, rate limits, invalid credentials, and eligible transient errors can trigger another route in the group.
- Two network or 5xx failures for the same provider and model open a short provider circuit. A request tries at most two routes from that provider for these transient failures. While the circuit is open, its keys are skipped, another provider remains eligible, and the error includes `retry-after`; any success clears the circuit. Repeated openings back off from 60 seconds up to five minutes. Single-key providers keep their existing per-key exponential backoff and one-at-a-time recovery probe. The live turn shows the attempt number and elapsed wait.
- Rate-limit cooldowns apply to the affected model. Invalid credentials block the key until it is replaced or reset.
- For providers with an account API, the router also reads reported quota windows and balances. A fully used window removes the key from rotation. For balance-only accounts, all returned available balances must be known and non-positive to skip the key; a missing amount is not zero, and an empty add-on wallet does not override an available subscription window. A successful recovery reading returns the key to eligibility and clears quota-specific cooldowns, not authentication or network blocks. The cadence follows **General → Balance and quota refresh interval**. Failed checks preserve the last successful timestamp; its routing verdict expires after three refresh intervals (at least 10 minutes). Replacing credentials or changing endpoints invalidates their readings. **Reset cooldown** overrides the verdict until the next refresh.
- Retry timing respects applicable upstream retry hints.
- Exhausting a group returns an error; it does not select another model.
- Once content has started, the request is not replayed automatically. Interrupted streams are reported as errors.
- A stream that ends with only hidden reasoning and no visible text or tool call fails explicitly instead of being recorded as a successful empty turn. This failure does not cool down the route, so lowering the thinking level can be retried immediately.

No balancing setting is required. Keep the accounts you want to use enabled under the same provider. With two idle keys, eight overlapping requests are initially assigned four to each; later requests favor whichever key has fewer requests still running. This does not assume a fixed provider concurrency limit. The local `/__router/state` response exposes each key's current count as `keyActiveRequests`, indexed by key ID without exposing credentials.

The router bridges OpenAI Chat Completions and Anthropic Messages for text, images, streaming, and common tool calls. Images returned in tool results are preserved in protocol-valid positions: native image blocks inside Anthropic `tool_result` content, or a following user message for Chat Completions. Provider-specific content blocks and tools are not guaranteed to work across protocols.

## Settings pages

| Page | Purpose |
| --- | --- |
| Subscription accounts | Sign-ins, preferred accounts, default API/subscription connection, login preferences, and optional Google AI-credit billing |
| API Keys | API endpoints, keys, model catalogs, validation, and route order; the **Balances & Quotas** account section sits below the provider list and both it and the overview heading step aside while one provider is open |
| Usage | Request and token filters, trends, detailed records, and CSV export |
| Engine Settings | Each of the six engine tabs combines installation, updates, local paths, and native or common configuration |
| Model Settings | Quick-switch models and reasoning levels, and model-session retention |
| General | Interface language, theme, conversation-column width, shared Python interpreter, automatic balance refresh, application data, and logs |
| Network | Connection mode, system-proxy detection, hot reapply, and the one-click connectivity test |

In desktop **Settings → Engine Settings**, use **Browse…** or paste an absolute path, then **Save path** to select your own Claude, Codex, DSH, Kimi, or Antigravity installation. DSH and Kimi require their JavaScript entry files; Claude, Codex and Antigravity CLI require native executables. Standard npm wrappers are resolved to their package entry when possible. Saving runs the selected program to validate its version. Stop active responses before changing paths; the next message uses the new runtime. **Use automatic detection** clears the override without deleting or changing the local installation. Custom paths take priority over bundled/downloaded runtimes and are saved in the desktop configuration; update those installations with their original installer.

For a Camellia-managed engine, the installed version row has a single **Check for updates** action; it is not shown before the engine is downloaded. If a newer version is found, that action temporarily becomes **Update** beside the available version. Leaving the update waiting for about 30 seconds returns the action to **Check for updates**, so the stale offer does not stay indefinitely. Stop active responses in that engine before selecting **Update**. Camellia stops its idle processes, installs the new version, and starts its settings service again if that panel was open. That engine is unavailable until the update and service restoration finish; other engines remain available. Idle conversation processes start with the new runtime on their next message. Camellia itself does not restart.

**Application → Check for updates** checks the public release feed from the native application menu. It reports when Camellia is current, offers the packaged download when an in-place update is available, and keeps conversations, settings and downloaded engines when installing. Platforms without an in-place package receive the release result without an install action.

**Python is a single shared interpreter**, configured in **Settings → General → Python interpreter** and used by every harness that calls Python, not by Antigravity alone. When nothing is saved, Camellia detects the first usable Python 3 on `PATH` (`python3`, `python`, and the Windows `py -3` launcher) and shows the detected version; the text field only ever holds a path you saved yourself. Installing Antigravity reuses that interpreter instead of downloading its own CPython, and installs the pinned SDK packages against it. A shared interpreter older than Python 3.10 cannot run the SDK, so the bundled CPython is used instead. Save any Python 3 executable; Camellia reports separately whether it can also import `google.antigravity`, which only Antigravity API mode requires, and it neither modifies the environment nor installs packages into it. Antigravity still has its own **Antigravity CLI** path for Google subscription mode. If a saved or recorded executable is removed, the engine reports an error instead of silently downloading or choosing a different installation.

Common engine options have dedicated controls. Other native options are available through advanced configuration editors.

### Global CLI configuration

Saving DSH, Claude, or Kimi settings updates global CLI files and can affect other CLI sessions. The settings page displays the actual paths. Codex and Antigravity SDK settings stay inside the application data directory. Antigravity Google settings affect its global CLI configuration as described above.

| Engine | Managed global files by default |
| --- | --- |
| DSH | `~/.dsh/settings.yaml` |
| Claude | `~/.claude/settings.json`, the `mcpServers` section of `~/.claude.json`, and `~/.claude/CLAUDE.md` |
| Kimi | `~/.kimi-code/config.toml`, `mcp.json`, and `tui.toml` |

Before the first managed overwrite of an existing file, Camellia keeps a sibling `.workbench.bak` backup. Later saves preserve it. Claude MCP edits preserve account fields outside `mcpServers`.

DSH native controls save immediately. Claude and Kimi use **Save engine settings**. Project-level configuration continues to follow each engine's precedence rules.

### Optional engine downloads

The base installation contains the workbench and shared Node.js/npm installer tools. Claude, Codex, DSH, Kimi, Antigravity, and Grok Build are separate optional downloads. Use **Download & open** on the home screen or **Download** for the chosen engine under **Settings → Engine Settings**. The other engines remain uninstalled. Download failures can be retried from the same page.

Opening settings does not download an engine. DSH's native panel shows a download link until DSH is installed; the other engines' settings can be edited before installation. Engine downloads go to `<app-data>/runtimes` and are reused across launches. Antigravity downloads its CLI for Google mode, or dedicated Python and SDK for API mode. Initial downloads require a network connection; later launches reuse local files.

**Download connection.** **Settings → Network** stores the connection preference for this device. Downloads follow the selected direct, system-proxy, or automatic mode without a separate prompt for each installation. **Automatic** tests every enabled provider and added subscription separately, bypasses the system proxy only for hosts that pass their direct test, and keeps the proxy for the rest. **Reapply network** re-detects the current transport and rebuilds Camellia's live connection. Idle engine processes are replaced immediately; an engine in an active response is replaced when that response finishes. A full application restart is requested only when the live environment still does not match the resolved connection or an idle engine cannot be stopped. Before a harness update, Camellia briefly measures the direct route and the saved proxy against the actual package archive, then uses the clearly faster route for that download. The saved connection remains the fallback if the comparison cannot establish a working route, and the application log records both rates and the chosen route. The preference covers npm packages and Antigravity's Python installer, Python distribution, and SDK wheels, as well as model connections. It does not rewrite system proxy settings or global npm configuration. Direct downloads bypass proxy environment variables inherited by the app. Command-line setup continues to use the calling shell's `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` configuration.

### Antigravity SDK settings

**Engine Settings → Antigravity** provides permission and instruction controls plus a JSON editor for `mcpServers` and `skillsPaths`. The SDK uses `<app-data>/antigravity/settings.json`. Changes apply to the next message.

This SDK connection forwards PNG, JPEG and WebP images through the SDK's native image input. GIF is not accepted by the current SDK; convert it to a supported format before sending. Image understanding still depends on the selected model.

- **Default permissions:** file inspection is allowed; modifications and other tools request approval.
- **Auto-accept edits:** file creation and editing are allowed; command execution still requests approval.
- **Plan only:** exposes inspection tools, disables commands, modifications, MCP servers, and subagents.
- **Allow everything:** allows the SDK's tools without individual confirmations.

For example, advanced settings can contain `"skillsPaths": ["/absolute/path/to/skills"]` and `"mcpServers": {"example": {"command": "node", "args": ["/absolute/path/to/server.js"]}}`. Remote MCP servers use `url` and optional `headers` instead of `command` and `args`.

Engine configurations receive a loopback router URL and placeholder credentials. Real provider keys stay in the central pool. CLI sessions using the managed route require Camellia to remain running. Codex uses a generated configuration inside its application-owned API profile; its personal CLI configuration is not changed.

## Usage statistics

**Settings → Usage** shows local API and subscription consumption, with source, provider, account/key, model and date filters. Codex, Kimi Code and Google/Antigravity subscriptions have their own ledger, separate from API-key counters. Usage belongs to the account slot that actually handled the request, including after an account switch. Subscription recording starts with this feature; earlier native histories and other clients' activity are not imported.

**Subscription estimate (USD)** values reported tokens using standard text API prices from [LiteLLM's catalog](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json), supplemented by [Kimi's official K3.1 Pro prices](https://platform.kimi.ai/docs/pricing/chat) and [Claude's official Opus 5.5 prices](https://platform.claude.com/docs/en/models/opus-5-5/overview). This is an API equivalent estimate, not the subscription fee, an extra charge or the provider's quota calculation. Cached input uses its separate rate and reasoning is included in output. Current Gemini text families and current Claude text families are imported, including Gemini 4 Argon, Carbon, Hydrogen and Neon. Unknown prices, missing cache prices and context tiers that cannot be resolved from per-request usage remain unpriced. Tool charges and speed premiums without a distinct published model rate are excluded. Known costs remain visible with a partial-data notice when some usage is unavailable.

The desktop checks the catalog in the background at startup when it is stale and every 24 hours while open. **Refresh prices** in Usage checks immediately; the card shows the source, catalog date, last successful check, and any refresh error. A validated cache in `<app-data>/subscription-prices-cache.json` and the bundled snapshot keep pricing available offline. Failed or invalid downloads do not replace the last good catalog. `node scripts/update-subscription-prices.cjs` refreshes the bundled snapshot for a build while preserving the official Kimi and Claude supplements.

Already priced records keep their original estimates. Up to 10,000 recent unpriced samples retain per-request pricing inputs and can be valued once a later catalog contains the model; each record is applied only once. Legacy aggregates without those inputs remain explicitly unpriced, since context thresholds cannot be reconstructed accurately from a turn total. The bundled snapshot includes `gpt-6.1-sol`, Gemini 4 and Claude Opus 5.5.

- Daily records cover the most recent 90 days; cumulative model totals are retained. CSV export uses the selected filters.
- The Usage page focuses on token volume, source composition, destinations, and subscription estimate. Source, model and date stay visible; provider and account filters are grouped under **More filters**. The selected date range is remembered. A destination row filters the page to that model when selected, and **Clear filters** restores all sources, providers, accounts and models without changing the selected date range. The Calls chart counts recorded API requests and subscription turns, including attempts that failed or were cancelled; those outcomes remain in storage but are not promoted as page metrics. A turn's tool-driven model calls contribute all reported tokens without multiplying the turn count. Explicit Codex account wake requests and native manual compaction also contribute reported usage.
- Tokens reported by failed attempts remain attributed to the key that incurred them.
- Input tokens include cache reads/writes. Cache-read counts are a subset, not an additional total.
- Missing token counts remain unavailable rather than becoming zero.
- Kimi collects new native journal entries after the turn ends, including reported internal agent usage. Codex uses thread token events; native Codex collaboration tool activity is marked incomplete because internal child-thread consumption is not independently reconciled. Antigravity uses step usage when available and the native result otherwise. Camellia child conversations have their own meters.
- Legacy aggregates are retained without inventing historical model attribution.

Account queries, connection validation, and token-counting requests are not business usage. Subscription quota (such as Kimi's account-wide windows) remains in **Subscription accounts**; API balances remain in **API Keys**. Provider-reported quota may include other clients and is not added to local token totals.

## Balances and subscription quotas

Account APIs may include spending from other clients. Their values should not be equated with local request statistics.

| Provider | Information exposed by the account adapter |
| --- | --- |
| DeepSeek | Available balance and returned balance components |
| Kimi / Moonshot | Available balance, cash, and voucher components |
| Kimi Code | Subscription usage windows and reset times |
| OpenCode Go | Subscription usage windows and reset times |
| Command Code / GOAT | Credits and returned subscription, organization, or model limits |
| Ollama Cloud | Returned usage windows and model activity, through an undocumented endpoint |
| Google Gemini API | Local usage; account billing and quotas remain in [Google AI Studio](https://aistudio.google.com/usage) |
| OpenCode Zen and custom endpoints | Local usage only; no account-balance adapter currently implemented |

DeepSeek and Moonshot adapters use documented balance APIs. Kimi Code, OpenCode Go, and Command Code adapters are based on official client or service implementations. Account adapters are covered by response fixtures. Live checks also verified the Ollama account endpoint and the OpenCode Go usage windows. Endpoint evidence is recorded in the [provider adapter reference](design/provider-balances.md) (Simplified Chinese).

Balances refresh automatically every 15 minutes by default; **General → Refresh balances automatically** turns the periodic queries off, and **Balance and quota refresh interval** changes the cadence (5, 15, 30 or 60 minutes) for every provider with an account API. One setting covers all of them, because balances and quota windows are read the same way regardless of provider. Manual refresh is also available. The route pool reads the same reported quota on the same cadence to keep exhausted keys out of rotation; turning the periodic queries off also stops that, leaving only failure-driven cooldowns.

**General → Keep refreshing Google quota in the background** is a per-engine exception. The official Antigravity CLI runs its own Google sign-in when a background quota probe cannot read the stored credential in time, which can open a browser page while the login is still valid. Turning this off leaves every other provider refreshing on the normal cadence while the Google quota updates only from **Subscription accounts → Refresh quota** or an explicit account check.

Balance observations are retained locally for 30 days, starting when observations are collected. They do not reconstruct earlier history. The provider list sums cash balances by currency across keys; quotas remain per account. If several keys use the same account, its balance may be counted more than once. Cash, credits, and percentages retain their own units. Failed refreshes preserve the last successful value and its timestamp.

## Workspaces and sessions

Page zoom is shared across the application and saved between launches. Use Ctrl/Cmd + `+` or `−`, Ctrl/Cmd + mouse wheel, or the View menu to adjust it; Ctrl/Cmd + `0` resets it. Home, conversations, settings and native DSH use the same saved scale; the embedded DSH settings panel renders one zoom step finer so its density matches the surrounding settings. The first upgrade adopts the last selected page's existing zoom when available.

All six engines share a sidebar with pinned sessions, folder workspaces, and standalone conversations. Adding a workspace registers a local folder. Its `+` action creates a conversation in that folder; the top-level action starts a standalone conversation. Shared conversations retain their execution directory across engine switches.

Archiving the open conversation continues at its neighbor in the same workspace, preferring the row below and then the row above. Once a workspace has no conversation left, its new-session page opens in that workspace; standalone conversations follow the same rule and fall back to a standalone draft. Archiving another conversation keeps the current one open. Restore or permanently delete archived conversations from Settings → Archived. Manual space cleanup is under Settings → Data & backups.

| Operation | Shared conversations |
| --- | --- |
| Workspace and standalone sessions | Supported across six engines |
| Concurrent conversations and goals | Supported, including multiple conversations on the same harness |
| Change harness while working | Stop the response or pause the goal first; other conversations keep working |
| Pin, rename, archive, fork, and resume | Supported; shared forks copy context into a new logical conversation |
| Change execution directory | Start a new conversation in the target folder |
| Remove a workspace | Conversations become standalone and retain their execution directory; files remain |

**General → Shared conversations** defaults to direct continuation, with switch reminders and origin labels disabled. Markdown mode exports the saved conversation locally and automatically creates a native session in the target engine with the exported overview and linked full transcript. **Switch options** overrides this per switch. Both modes keep the same shared conversation. Starting the target session uses model quota and can add latency and input tokens. Native caches, internal reasoning and running tool processes cannot transfer. Permission and reasoning controls remain engine-specific.

The sidebar indicates background work and pending approvals. Opening another conversation restores its stream, draft, model and goal; stop and approval actions remain scoped to that conversation. Conversations in the same workspace still share its files, and concurrent API requests share provider limits.

New conversations are named automatically from their first message. A readable provisional title appears immediately. Kimi replaces it from the visible request while the first turn is still running; the other subscription engines below generate their titles after that turn. None of these native naming paths requires an API route:

| Subscription engine | Model-generated title |
| --- | --- |
| Kimi | Calls the official native title service |
| Codex | Sends a separate, text-only request with the conversation's model and account; its temporary thread is not saved in native history |
| Antigravity | Reads the official CLI's generated conversation summary through its authenticated local interface |
| Grok | Waits for the native generated title in that account's session metadata; the summary model follows the selected subscription model |

Title generation can consume subscription quota. Codex's auxiliary request has no tools and does not append messages to the user's conversation. An API-route title remains the fallback when subscription generation is unavailable. API naming tries the conversation's own model first, then the workbench default model, then up to one other model with a configured route. The generated title is at most 20 characters, keeps the message's language, and appears in the header and sidebar as soon as it is ready. Manual renames always win, including while a title request is pending; stale results for revised or deleted messages are discarded. Naming never blocks or fails the first turn, starts a route cooldown, or counts as a failed request in **Usage**. When generation is unavailable the conversation keeps the readable provisional title and the reason is written to the log.

## Data locations

New installations use `%APPDATA%/camellia` on Windows, `~/Library/Application Support/camellia` on macOS, and `$XDG_CONFIG_HOME/camellia` (or `~/.config/camellia`) on Linux. Existing installations keep their `dsh-desktop` directory until you migrate it. In the table below, `<app-data>` refers to the effective directory shown in **Settings → Data & backups → Local data**, and `~` refers to the user's home directory (`%USERPROFILE%` on Windows).

| Default path | Contents |
| --- | --- |
| `<app-data>` | Application preferences, workspace metadata, observation cache, and logs |
| `<app-data>/subscription-usage.json` | Subscription token totals and API equivalent estimates by account slot/model/day; no credentials or message contents |
| `<app-data>/conversations` | Shared metadata, full public conversation records, `goals/<id>.json` and `handoffs/*.{md,jsonl}`; preserve native engine state too when migrating |
| `<app-data>/dsh-chat` | DSH ACP configuration and native shared-chat sessions; `dsh-chat-history` contains the display cache |
| `~/.dsh` | DSH configuration and history; `ollama-proxy.json` contains the shared route pool, keys, and usage records |
| `~/.claude` | Claude configuration and native history; MCP settings also use `~/.claude.json` |
| `~/.kimi-code` | Centrally managed Kimi global configuration |
| `<app-data>/codex` | Editable `config.toml`, `AGENTS.md`, and public account metadata; `api/` and `subscription/` contain separate generated configs and native thread/auth state |
| `<app-data>/codex-history` | Codex display history cache; preserve native thread directories too when migrating |
| `<app-data>/kimi-code` | Kimi API runtime configuration and native history; `kimi-history` is a sibling display-cache directory shared by both connections |
| `<app-data>/kimi-subscription` | Kimi subscription configuration, official CLI credentials and native history, plus public account/model metadata |
| `<app-data>/antigravity` | SDK settings and native conversation state; `antigravity-history` is a sibling display-cache directory |
| `<app-data>/runtimes` | Automatically installed runtimes; source runs prefer the repository's `runtimes/` |

`DSH_HOME`, `CLAUDE_CONFIG_DIR`, and `KIMI_CODE_HOME` can change engine configuration locations. The settings interface shows effective paths.

For an old directory, **Settings → Data & backups → Local data → Move to camellia folder** restarts Camellia and migrates the full directory before engines or browser storage open. Conversations, attachments, settings, native databases, browser drafts/cookies and downloaded runtimes are retained. Metadata paths and internal links are updated; external workspace files are untouched. File contents, directory entries, links and rewritten database records are verified before the old directory is deleted. A successful migration leaves only the new directory, not a duplicate backup. An existing non-empty `camellia` directory is never overwritten; copying or verification failures leave the old directory intact and keep using it. If cleanup fails after verification, Camellia uses the complete new directory and reports that the old directory could not be completely removed. Explicit application-data directories are preserved. The original installer identity remains compatible with upgrades.

Provider keys are stored in local configuration files, not a system credential vault. The UI and status responses mask them. Exclude these files from public repositories and shared diagnostic bundles.

## Moving an installation

**Settings → Data & backups → Move to another installation** exports selected profile data to a ZIP package and imports it into another installation, folder, or computer.

Both export and import support single categories, multiple categories and **Select all**:

- **API configuration.** API providers, keys and selected models. The local router port, enablement, routing policy, counters and active route stay on the destination.
- **Application settings.** Options managed by the settings pages: desktop/network preferences, engine defaults and instructions, permission rules, MCP configuration and skills/plugin references. Installed skills/plugins, examples, binaries, indexes, caches and unrelated profile files are excluded.
- **Conversation history.** Shared conversations with their Goals and scheduled tasks, handoffs, discussions, attachments, titles/workspace membership and portable native API history.

Subscription accounts, login credentials, subscription quota/usage state and native account homes are excluded in every category. Shared preference files also have source account identities and account/session bindings removed on export; import preserves the destination's existing account fields. Native subscription contexts stored inside account homes are excluded, while shared conversation records remain portable.

Export offers the category selection before asking for a destination file. Import asks for the package, then shows each available category's file count and size. Categories with no files are disabled. Availability is checked from the ZIP entries rather than trusted from the manifest. A package containing only subscription data cannot be imported. Settings-only and conversation-only transfers do not require API data.

The importer checks the destination's installed harnesses before preview and again before applying settings. Unavailable harness settings are skipped and reported; Antigravity CLI and SDK availability are checked separately. Imports keep local executable/Python paths, runtime homes, account identities and managed connections. Missing memory/default directories, local MCP executables/scripts, skills folders and enabled Claude plugins are skipped while working destination references are retained. Import never downloads a harness. New packages use format version 2 and require this importer; legacy version 1 packages remain supported.

Older packages containing a complete profile remain readable under the same category selection and account exclusions. The settings allowlist also applies to these packages; old attachments belong to conversation history and installed payloads are omitted. Dedicated subscription entries are skipped before decompression; account fields inside legacy preference files are stripped before installation. API configuration transfer lives here rather than on the API Keys page.

Selected files overwrite matching ones, and the replaced files are written under `<app-data>/migration-backups/<timestamp>/` first. Selected payloads are unpacked and checked before anything is replaced. Absolute paths inside imported metadata are rewritten to the current installation; local account identities are preserved without path changes. An API-only import applies the provider pool to a running router without an application restart. Restart Camellia after importing application settings or conversation history. The package holds API keys in plain text; treat it like the local configuration and do not publish it.

This moves Camellia's own data. Project files in your workspaces are never copied or deleted.

## Troubleshooting

**Runtime installation failed.** Retry in Settings → Engine Settings. From a source checkout, use `npm run setup:runtimes -- kimi` (replace `kimi` with the desired engine). Initial installation needs package-registry access; Antigravity additionally downloads managed Python from GitHub and SDK wheels from PyPI. `npm run setup:antigravity` prepares only that engine. Managed installation does not add global npm or Python packages.

**DSH takes longer to open.** Its web backend initializes plugins and assembles frontend resources before the page is ready. First use can also initialize runtime module links. Later visits in the same application process reuse the backend. Settings → General provides access to startup logs.

**Running the portable build.** Extract the entire ZIP before opening `Camellia.exe`, and keep the extracted files together. Later launches run directly from that folder.

**A catalog model fails to respond.** Validate the key against that model and check its upstream mapping, protocol, account entitlement, and quota. Catalog visibility alone does not guarantee inference access.
