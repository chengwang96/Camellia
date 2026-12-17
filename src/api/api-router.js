'use strict';

const http = require('node:http');
const fs = require('node:fs');
const { readJson, writeJson } = require('../shared/json-store');
const { createHash, randomUUID } = require('node:crypto');
const { modelId, modelRoutes, normalizeConfig, loadConfig, writeConfig, publicState, DEFAULT_PORT, PRESETS } = require('./api-router-config');
const { convertRequest, convertResponse, SSEParser, StreamConverter, frame } = require('./api-protocol');
const { BufferedToolStream } = require('./buffered-tool-stream');
const { recordUsage } = require('./api-usage');
const { GeminiToolState } = require('./gemini-tool-state');
const { RequestScopes } = require('./request-scopes');
const { parseHarnessThinkingPath, validateHarnessThinking, applyHarnessThinking } = require('./harness-thinking');
const { responsesToChat, ResponsesStream, chatToResponse } = require('./responses-protocol');
const { routedModelId } = require('../shared/codex-tool-model');
const { canonicalModelId } = require('../shared/model-names');
const { accountCapability, queryAccount } = require('./provider-accounts');
const { createModelDiscovery } = require('./model-discovery');
const { parseSessionAffinityPath, requestSessionKey } = require('./session-affinity');
const { isOpenCodeGoUrl, openCodeGoHeaders } = require('./opencode-go');
const apiTransport = require('./api-transport');

function retryDelay(headers = {}, now = Date.now(), fallback = 60000) {
  const value = headers['retry-after'];
  if (value !== undefined) {
    const seconds = Number(value);
    const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
    if (Number.isFinite(ms)) return Math.max(1000, ms);
  }
  const resets = ['x-ratelimit-reset', 'x-ratelimit-reset-requests', 'anthropic-ratelimit-requests-reset', 'anthropic-ratelimit-tokens-reset']
    .map(k => headers[k]).filter(Boolean).map(v => {
      if (/^\d+(\.\d+)?$/.test(v)) return Number(v) * 1000 - now;
      if (/^\d+(\.\d+)?s$/.test(v)) return parseFloat(v) * 1000;
      return Date.parse(v) - now;
    }).filter(ms => Number.isFinite(ms) && ms > 0);
  return resets.length ? Math.max(...resets) : fallback;
}
function failureKind(status, body = '') {
  if (status === 401) return 'auth';
  if (status === 402) return 'quota';
  // Ollama Cloud answers an exhausted window with 429 + "you (<account>) have
  // reached your monthly/weekly usage limit". That is a quota verdict, not a
  // transient rate limit, so it must cool down far longer than 60 seconds.
  if (status === 429 && /usage limit|quota|insufficient|credit|额度|余额/i.test(body)) return 'quota';
  if (status === 429) return 'rate_limit';
  if (status === 403 && /quota|limit|plan|entitle|subscription|exceed|credit|balance|upgrade_required|余额|额度/i.test(body)) return 'quota';
  if ([400, 404, 422].includes(status) && /unsupported_model|model_not_found|model.*(not.*(found|available|support)|unavailable)|no.*provider/i.test(body)) return 'model_unavailable';
  if (status >= 500) return 'upstream';
  return null;
}
const transientFailure = kind => kind === 'network' || kind === 'upstream';
const EMPTY_RESPONSE_MESSAGE = 'The provider returned only reasoning and no visible reply. Retry with a lower thinking level or a larger output limit.';
function hasVisibleOutput(obj, source) {
  if (source === 'openai') {
    for (const choice of Array.isArray(obj?.choices) ? obj.choices : []) {
      const delta = choice?.delta;
      if (!delta) continue;
      if (typeof delta.content === 'string' && delta.content.trim()) return true;
      if (Array.isArray(delta.content) && delta.content.some(part => typeof part?.text === 'string' && part.text.trim())) return true;
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) return true;
      if (typeof delta.refusal === 'string' && delta.refusal.trim()) return true;
    }
    return false;
  }
  if (source === 'anthropic') {
    const block = obj?.content_block;
    if (obj?.type === 'content_block_start' && (block?.type === 'tool_use'
      || (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()))) return true;
    if (obj?.type === 'content_block_delta') {
      if (obj.delta?.type === 'text_delta' && typeof obj.delta.text === 'string' && obj.delta.text.trim()) return true;
      if (obj.delta?.type === 'input_json_delta') return true;
    }
  }
  return false;
}
// Routing keeps a stable machine-readable kind; presentation supplies the
// wording. `reason` remains the English fallback for logs, exports and older
// readers that do not know about `kind`.
const { FAILURE_LABELS: reasonText } = require('../shared/failure-labels');
const failure = (kind, extra = {}) => ({ kind, reason: reasonText[kind] || 'Provider request failed', ...extra });
function safeDetail(text, secrets) {
  let value = String(text || '').slice(0, 4000);
  for (const key of secrets) if (key) value = value.split(key).join('[redacted]');
  return value.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').replace(/\bsk-[a-zA-Z0-9_-]+/g, '[redacted]').slice(0, 350);
}
function json(res, status, body, headers = {}) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}
function apiError(res, status, message, protocol, code = 'api_router_error', headers = {}, kind = null) {
  // `failureKind` lets a client localize or branch without parsing prose. The
  // protocol-required shape stays unchanged, so existing SDKs keep working.
  json(res, status, protocol === 'anthropic'
    ? { type: 'error', error: { type: code, message, ...(kind ? { failure_kind: kind } : {}) } }
    : { error: { type: code, code, message, ...(kind ? { failure_kind: kind } : {}) } }, headers);
}
function summarizeAttempts(attempts) {
  const counts = new Map();
  for (const attempt of attempts) counts.set(attempt, (counts.get(attempt) || 0) + 1);
  return [...counts].map(([attempt, count]) => count > 1 ? `${attempt} (${count} routes)` : attempt).join('; ');
}

function startApiRouter({ configPath, log = () => {}, onState = () => {}, onContextEvidence = () => {}, observeRequest = () => {}, timeoutMs = 120000, quotaCheck = {}, modelDiscovery = {} } = {}) {
  let cfg = loadConfig(configPath);
  const geminiTools = new GeminiToolState(configPath + '.gemini-tools.jsonl');
  let running = false, error = null, stopped = false, saveTimer = null, lastRoute = null;
  let diskMtime = fs.existsSync(configPath) ? fs.statSync(configPath).mtimeMs : 0;
  const sockets = new Set(), upstreams = new Set();
  const keyRequests = new Map();
  const recoveryProbes = new Set();
  const providerCircuits = new Map();
  const PROVIDER_CIRCUIT_FAILURES = 2;
  const PROVIDER_CIRCUIT_WINDOW_MS = 5 * 60 * 1000;
  const PROVIDER_CIRCUIT_MAX_MS = 5 * 60 * 1000;
  const affinityFile = configPath + '.session-routes.json';
  const sessionRoutes = new Map();
  let affinityDirty = false;
  const digest = value => createHash('sha256').update(value).digest('hex');
  const bindingId = (model, key) => model + '\0' + digest(key);
  // A replaced credential or endpoint must not inherit the previous account's sessions.
  const routeId = ({ provider, key }) => digest(key.id + '\0' + quotaIdentity(provider, key));
  function pruneBindings() {
    const valid = new Set();
    for (const provider of cfg.providers) if (provider.enabled) {
      for (const key of provider.keys) if (key.enabled) {
        const id = routeId({ provider, key });
        for (const model of provider.models) valid.add(modelId(model.id) + '\0' + id);
      }
    }
    for (const [binding, id] of sessionRoutes) {
      const model = binding.split('\0')[0];
      if (!valid.has(model + '\0' + id)) {
        sessionRoutes.delete(binding);
        affinityDirty = true;
      }
    }
  }
  function saveBindings() {
    if (!affinityDirty) return;
    try {
      writeJson(affinityFile, { version: 1, entries: [...sessionRoutes] });
      affinityDirty = false;
    } catch (e) { log('Could not save session routes: ' + e.message); }
  }
  let sessionCursor = 0;
  const retiredRequests = new Map();
  const scopes = new RequestScopes();
  const getState = () => ({ ...publicState(cfg), running, error, activeRequests: upstreams.size, url: `http://127.0.0.1:${cfg.port}`, lastRoute: lastRoute ? { ...lastRoute } : null,
    keyActiveRequests: Object.fromEntries(cfg.providers.flatMap(provider => provider.keys.map(key => [key.id, keyLoad(provider, key)]))),
    quota: quotaState(), quotaCheck: { enabled: quotaProbeEnabled, intervalMs: quotaIntervalMs } });
  const notify = () => { try { onState(getState()); } catch { /* observers must not interrupt a request */ } };
  const discovery = createModelDiscovery({ ...modelDiscovery, getConfig: () => cfg,
    apply: (provider, models) => {
      // Re-read concurrent settings edits before merging metadata alone.
      refreshDisk();
      const current = cfg.providers.find(p => p.id === provider.id);
      if (!current || JSON.stringify(current) !== JSON.stringify(provider)) return;
      let updated = false;
      for (const model of current.models) {
        const found = models.find(entry => entry.upstream === model.upstream);
        if (found?.thinking && JSON.stringify(found.thinking) !== JSON.stringify(model.thinking)) {
          model.thinking = structuredClone(found.thinking); updated = true;
        }
      }
      if (updated) { flush(); notify(); }
    } });
  let discoveryTimer;
  const refreshModels = () => modelDiscovery.enabled === false || stopped ? Promise.resolve() : discovery.refresh();
  function refreshDisk() {
    const mtime = fs.existsSync(configPath) ? fs.statSync(configPath).mtimeMs : 0;
    if (mtime === diskMtime) return;
    const latest = loadConfig(configPath);
    if (latest.port !== cfg.port) throw new Error("The port changed. Restart the router.");
    // Merge counters only for unchanged credentials; never overwrite a newly edited pool.
    for (const p of latest.providers) for (const k of p.keys) {
      const old = cfg.providers.find(x => x.id === p.id)?.keys.find(x => x.id === k.id && x.key === k.key);
      if (old && cfg.usage[k.id]) latest.usage[k.id] = cfg.usage[k.id];
    }
    cfg = latest; pruneBindings(); diskMtime = mtime; reconcileQuota();
    void refreshModels().catch(() => {});
    // A data transfer can replace the pool without changing the port. Let the
    // host update managed CLI clients and the UI after the router re-reads it.
    try { onState(getState()); } catch { /* observers must not interrupt a request */ }
  }
  function flush() {
    clearTimeout(saveTimer); saveTimer = null;
    refreshDisk();
    writeConfig(configPath, cfg);
    saveBindings();
    diskMtime = fs.statSync(configPath).mtimeMs;
  }
  function changed() {
    if (!stopped) {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => { try { flush(); } catch (e) { error = e.message; notify(); } }, 250);
      saveTimer.unref();
    }
    notify();
  }
  function usageFor(route) {
    if (cfg.providers.some(p => p.id === route.provider.id && p.keys.some(k => k.id === route.key.id
      && (k.key === route.key.key || p.type === 'qclaw' && route.provider.type === 'qclaw' && k.id === 'qclaw-auto')))) return cfg.usage[route.key.id];
    const archivedId = retiredRequests.get(quotaIdentity(route.provider, route.key));
    return cfg.usageArchive.find(entry => entry.id === archivedId)?.usage || null;
  }
  // Provider-reported quota is advisory routing state and is never persisted:
  // the probe below refreshes it, so a key returns to the pool by itself once
  // its window recovers, and a stale snapshot can never sideline a key forever.
  let quotaIntervalMs = quotaCheck.intervalMs >= 1000 ? quotaCheck.intervalMs : 15 * 60 * 1000;
  let quotaTtlMs = Math.max(quotaIntervalMs * 3, 10 * 60 * 1000);
  const quotaQuery = typeof quotaCheck.query === 'function' ? quotaCheck.query
    : (provider, key) => queryAccount(provider, key, { fetchImpl: quotaCheck.fetchImpl });
  // An injected probe is authoritative: it lets a caller (or a test) supply
  // quota data for a host that has no built-in account adapter.
  const quotaQueryInjected = typeof quotaCheck.query === 'function';
  let quotaProbeEnabled = quotaCheck.enabled !== false;
  const quota = new Map();
  let quotaRevision = 0;
  let quotaTimer = null, quotaRunning = null;
  const quotaIdentity = (provider, key) => createHash('sha256').update(JSON.stringify([provider.id, provider.baseUrl, provider.anthropicBaseUrl, key.key])).digest('hex');
  try {
    const saved = readJson(affinityFile, null);
    if (saved?.version === 1 && Array.isArray(saved.entries)) {
      for (const pair of saved.entries.slice(-4096)) {
        if (Array.isArray(pair) && typeof pair[0] === 'string' && /^[^\0]+\0[a-f0-9]{64}$/.test(pair[0])
          && typeof pair[1] === 'string' && /^[a-f0-9]{64}$/.test(pair[1])) sessionRoutes.set(pair[0], pair[1]);
      }
      pruneBindings();
    }
  } catch (e) { log('Could not restore session routes: ' + e.message); }
  function currentQuotaIdentity(keyId) {
    for (const provider of cfg.providers) {
      const key = provider.enabled && provider.keys.find(entry => entry.id === keyId && entry.enabled);
      if (key) return quotaIdentity(provider, key);
    }
    return null;
  }
  function reconcileQuota() {
    quotaRevision++;
    for (const [keyId, snapshot] of quota) if (snapshot.identity !== currentQuotaIdentity(keyId)) quota.delete(keyId);
  }
  function quotaSnapshot(keyId) {
    if (!quotaProbeEnabled) return null; // Switching the check off stops quota from steering routing.
    const snapshot = quota.get(keyId);
    return snapshot && snapshot.identity === currentQuotaIdentity(keyId) && snapshot.checkedAt !== null
      && Date.now() - snapshot.checkedAt <= quotaTtlMs ? snapshot : null;
  }
  function quotaExhausted(keyId) { return quotaSnapshot(keyId)?.exhausted === true; }
  function quotaReason(keyId) {
    const spent = (quotaSnapshot(keyId)?.windows || []).filter(w => w.usedPercent >= 100).map(w => w.label || w.id);
    return spent.length ? `${spent.join(', ')} quota exhausted` : quotaSnapshot(keyId)?.balanceExhausted ? "Balance exhausted" : "Quota exhausted";
  }
  function quotaState() {
    return Object.fromEntries([...quota].filter(([id, snapshot]) => snapshot.identity === currentQuotaIdentity(id)).map(([id, snapshot]) => [id, {
      exhausted: quotaExhausted(id), balanceExhausted: quotaExhausted(id) && snapshot.balanceExhausted === true,
      stale: snapshot.checkedAt !== null && Date.now() - snapshot.checkedAt > quotaTtlMs,
      windows: snapshot.windows || [], balances: snapshot.balances || [], checkedAt: snapshot.checkedAt ?? null,
      attemptedAt: snapshot.attemptedAt ?? null, error: snapshot.error || null }]));
  }
  function scheduleQuotaProbe() {
    clearInterval(quotaTimer); quotaTimer = null;
    if (!quotaProbeEnabled || stopped) return;
    quotaTimer = setInterval(() => { refreshQuota().catch(() => {}); }, quotaIntervalMs);
    quotaTimer.unref();
  }
  // Settings can change the cadence while the router is serving requests, so
  // this never restarts the router or drops an in-flight answer.
  function setQuotaCheck(options = {}) {
    if (options.intervalMs >= 1000) quotaIntervalMs = options.intervalMs;
    quotaTtlMs = Math.max(quotaIntervalMs * 3, 10 * 60 * 1000);
    if (options.enabled !== undefined) quotaProbeEnabled = options.enabled !== false;
    quotaRevision++;
    scheduleQuotaProbe();
    refreshQuota().catch(() => {});
    notify();
    return quotaState();
  }
  async function refreshQuota() {
    if (!quotaProbeEnabled || stopped) return quotaState();
    if (quotaRunning) return quotaRunning; // Join the run already in flight.
    refreshDisk();
    quotaRunning = (async () => {
      for (const provider of cfg.providers) {
        if (!provider.enabled || (!quotaQueryInjected && !accountCapability(provider).supported)) continue;
        for (const key of provider.keys) {
          if (stopped || !quotaProbeEnabled) return quotaState();
          if (!key.enabled) continue;
          const identity = quotaIdentity(provider, key), revision = quotaRevision;
          if (identity !== currentQuotaIdentity(key.id)) continue;
          const applicable = () => !stopped && quotaProbeEnabled && revision === quotaRevision && identity === currentQuotaIdentity(key.id);
          const previous = quota.get(key.id);
          try {
            const result = await quotaQuery(provider, key.key);
            refreshDisk();
            if (!applicable()) continue;
            if (result.status && result.status !== 'ok') throw new Error('Account query did not return a successful reading');
            const windows = (result.windows || []).map(window => ({ id: window.id, label: window.label || window.id,
              usedPercent: typeof window.usedPercent === 'number' && Number.isFinite(window.usedPercent) ? window.usedPercent : null,
              ...(typeof window.remainingValue === 'number' && Number.isFinite(window.remainingValue)
                ? { remainingValue: window.remainingValue, unit: window.unit } : {}) }));
            const balances = (result.balances || []).map(balance => ({ id: balance.id, currency: balance.currency,
              value: typeof balance.value === 'number' && Number.isFinite(balance.value) ? balance.value : null }));
            if (!windows.some(window => window.usedPercent !== null) && !balances.some(balance => balance.value !== null)) throw new Error('Account query returned no recognized balance or quota');
            const balanceExhausted = !windows.length && balances.length > 0 && balances.every(balance => balance.value !== null && balance.value <= 0);
            const exhausted = typeof result.exhausted === 'boolean' ? result.exhausted
              : windows.some(window => window.usedPercent !== null && window.usedPercent >= 100) || balanceExhausted;
            quota.set(key.id, { identity, exhausted, balanceExhausted, windows, balances, checkedAt: Date.now(), attemptedAt: Date.now(), error: null });
            if (!exhausted) {
              const usage = cfg.usage[key.id];
              let cleared = false;
              for (const [model, cooldown] of Object.entries(usage?.models || {})) {
                if (cooldown.kind === 'quota' || cooldown.reason === reasonText.quota) { delete usage.models[model]; cleared = true; }
              }
              if (cleared) changed();
            }
            if (exhausted && !previous?.exhausted) log(`${provider.name} / ${key.id}: ${quotaReason(key.id)}. Skipping this key until the window recovers.`);
            else if (!exhausted && previous?.exhausted) log(`${provider.name} / ${key.id}: quota recovered. Returning this key to the pool.`);
          } catch (e) {
            if (!applicable()) continue;
            quota.set(key.id, { ...(previous || { identity, windows: [], balances: [], checkedAt: null }),
              attemptedAt: Date.now(), error: safeDetail(e.message || e, [key.key]) });
          }
        }
      }
      return quotaState();
    })();
    try { return await quotaRunning; }
    finally { quotaRunning = null; if (!stopped) notify(); }
  }
  function candidates(model, protocol) {
    const all = modelRoutes(cfg, model, protocol);
    const start = all.findIndex(r => r.key.id === cfg.active[model]);
    const ordered = start > 0 ? [...all.slice(start), ...all.slice(0, start)] : all;
    return ordered.sort((first, second) => second.provider.priority - first.provider.priority);
  }
  function providerCircuitKey(route, model) {
    return [route.provider.id, route.provider.baseUrl || '', route.provider.anthropicBaseUrl || '', model].join('\0');
  }
  function providerCircuit(route, model, now = Date.now()) {
    const key = providerCircuitKey(route, model);
    const state = providerCircuits.get(key);
    if (!state) return null;
    if (state.openUntil <= now && now - state.lastFailureAt > PROVIDER_CIRCUIT_WINDOW_MS) {
      providerCircuits.delete(key);
      return null;
    }
    return state;
  }
  function providerCircuitBlocked(route, model) {
    return Boolean(providerCircuit(route, model)?.openUntil > Date.now());
  }
  function noteProviderTransientFailure(route, model, kind) {
    if (!transientFailure(kind)) return null;
    const key = providerCircuitKey(route, model);
    const providerRoutes = modelRoutes(cfg, model).filter(candidate => providerCircuitKey(candidate, model) === key);
    // A single key already has per-key exponential backoff and a one-at-a-time
    // recovery probe. A provider circuit is only useful when failover could
    // otherwise spend the timeout budget on multiple sibling keys.
    if (new Set(providerRoutes.map(candidate => candidate.key.id)).size < 2) return null;
    const now = Date.now();
    let state = providerCircuit(route, model, now);
    if (!state) state = { providerId: route.provider.id, providerName: route.provider.name,
      model, failures: 0, openings: 0, openUntil: 0, lastFailureAt: now };
    state.failures = Math.min(6, state.failures + 1);
    state.lastFailureAt = now;
    if (state.failures >= PROVIDER_CIRCUIT_FAILURES && state.openUntil <= now) {
      state.openings = Math.min(4, state.openings + 1);
      const delay = Math.min(PROVIDER_CIRCUIT_MAX_MS, 60000 * 2 ** (state.openings - 1));
      state.openUntil = now + delay;
      log(`${model}: ${state.providerName} paused after repeated route failures. Retrying after ${Math.ceil(delay / 1000)}s.`);
    }
    providerCircuits.set(key, state);
    return state;
  }
  function noteProviderSuccess(route, model) {
    providerCircuits.delete(providerCircuitKey(route, model));
  }
  function recordFailureWithoutCooldown(route, model, status, kind, tokens, trackUsage) {
    const usage = usageFor(route);
    if (!usage) return;
    if (trackUsage) recordUsage(usage, model, tokens, 'failures');
    const now = Date.now();
    usage.lastError = { status, ...failure(kind), at: new Date(now).toISOString() };
    lastRoute = { model, providerId: route.provider.id, providerName: route.provider.name, keyId: route.key.id,
      ...failure(kind), at: new Date(now).toISOString(), status: 'failed' };
    log(`${model}: ${route.provider.name} / ${route.key.id} ${failure(kind).reason}`);
    changed();
  }
  function available(r, model) {
    const usage = cfg.usage[r.key.id];
    return !usage?.blocked && !(usage?.models[model]?.until > Date.now())
      && !probeInFlight(r, model) && !quotaExhausted(r.key.id) && !providerCircuitBlocked(r, model);
  }
  const probeId = (route, model) => quotaIdentity(route.provider, route.key) + ':' + model;
  const probeInFlight = (route, model) => recoveryProbes.has(probeId(route, model));
  // Load is shared across models/protocols on this account. Credential or
  // endpoint changes get a fresh identity while old requests finish normally.
  function keyLoad(provider, key) { return keyRequests.get(quotaIdentity(provider, key)) || 0; }
  function sessionRouteFor(model, key) { return key ? sessionRoutes.get(bindingId(model, key)) || '' : ''; }
  function sessionLoad(route) {
    let count = 0;
    const target = routeId(route);
    for (const id of sessionRoutes.values()) if (id === target) count++;
    return count;
  }
  function nextRoute(remaining, model, protocol, sessionKey = '') {
    if (!cfg.enabled) return null;
    const currentRoutes = candidates(model, protocol);
    const eligible = remaining.filter(route => {
      const current = currentRoutes.find(r => r.provider.id === route.provider.id && r.key.id === route.key.id
        && r.model.upstream === route.model.upstream && r.protocol === route.protocol);
      const unchanged = current && current.key.key === route.key.key && current.model.upstream === route.model.upstream
        && current.protocol === route.protocol && current.provider.baseUrl === route.provider.baseUrl
        && current.provider.anthropicBaseUrl === route.provider.anthropicBaseUrl;
      // Keep the original object's identity: the retry loop removes this exact
      // object from its remaining candidates after reserving the request.
      if (unchanged) Object.assign(route, current);
      return unchanged;
    });
    const sessionKeyId = sessionKey && sessionRouteFor(model, sessionKey);
    const preferred = eligible.find(route => routeId(route) === sessionKeyId)
      || eligible.find(route => route.key.id === cfg.active[model]) || eligible.reduce((best, route) =>
      route.provider.priority > best.provider.priority ? route : best, eligible[0]);
    const selectable = cfg.routing.multiKeyFailover ? eligible.filter(route => available(route, model))
      : eligible.filter(route => cfg.routing.multiKeyConcurrency
        ? route.provider.priority === preferred.provider.priority : route.key.id === preferred.key.id);
    // Spread overlapping requests across all keys at the highest available
    // priority. Equal loads keep the active route/provider order; a busy high
    // priority route still takes precedence over an idle lower priority route.
    const affinity = selectable.find(route => routeId(route) === sessionKeyId);
    let selected = affinity;
    if (!selected && sessionKey && cfg.routing.multiKeyConcurrency) {
      // A new conversation prefers the idlest key at the highest priority,
      // rotating equal candidates so two fresh conversations do not pile onto
      // one key before either has a binding.
      const topPriority = Math.max(...selectable.map(route => route.provider.priority));
      // A dual-protocol provider exposes the same account twice; affinity
      // belongs to the account, so only one candidate per key enters the pool.
      const seen = new Set();
      const pool = selectable.filter(route => route.provider.priority === topPriority
        && !seen.has(routeId(route)) && seen.add(routeId(route)));
      const offset = sessionCursor++ % pool.length;
      const rotated = [...pool.slice(offset), ...pool.slice(0, offset)];
      selected = rotated.reduce((best, route) => sessionLoad(route) < sessionLoad(best)
        || sessionLoad(route) === sessionLoad(best) && keyLoad(route.provider, route.key) < keyLoad(best.provider, best.key)
        ? route : best, rotated[0]);
    }
    selected ||= cfg.routing.multiKeyConcurrency ? selectable.reduce((best, route) =>
      route.provider.priority > best.provider.priority || route.provider.priority === best.provider.priority
        && keyLoad(route.provider, route.key) < keyLoad(best.provider, best.key) ? route : best, selectable[0]) : selectable[0];
    // With failover off, health does not silently replace the selected key.
    // Concurrency can still distribute new requests, but each gets one attempt.
    return selected && available(selected, model) ? selected : null;
  }
  function bindSession(route, model, sessionKey) {
    if (!sessionKey) return;
    const id = bindingId(model, sessionKey);
    const target = routeId(route);
    if (sessionRoutes.get(id) !== target) affinityDirty = true;
    sessionRoutes.delete(id);
    sessionRoutes.set(id, target);
    // Bound routes are advisory and must not accumulate forever.
    if (sessionRoutes.size > 4096) {
      for (const key of sessionRoutes.keys()) {
        sessionRoutes.delete(key);
        if (sessionRoutes.size <= 3072) break;
      }
    }
  }
  function releaseSession(model, sessionKey, boundId = '') {
    if (!sessionKey) return;
    const id = bindingId(model, sessionKey);
    if (!boundId || sessionRoutes.get(id) === boundId) affinityDirty = sessionRoutes.delete(id) || affinityDirty;
  }
  function failed(route, model, status, kind, headers = {}, tokens = {}, trackUsage = true, previousCooldown) {
    const usage = usageFor(route);
    if (!usage) return;
    if (trackUsage) recordUsage(usage, model, tokens, 'failures');
    const transient = kind === 'network' || kind === 'upstream';
    const singleKey = transient && modelRoutes(cfg, model).every(candidate => candidate.key.id === route.key.id);
    const currentCooldown = usage.models[model];
    // An earlier overlapping request must not extend or replace a newer cooldown.
    if (singleKey && currentCooldown !== previousCooldown) { changed(); return; }
    const now = Date.now();
    const transientFailures = singleKey ? Math.min((previousCooldown?.transientFailures || 0) + 1, 6) : 0;
    const fallback = transientFailures ? Math.min(60000, 3000 * 2 ** (transientFailures - 1)) : 60000;
    const delay = retryDelay(headers, now, fallback);
    usage.lastError = { status, ...failure(kind), at: new Date(now).toISOString() };
    if (kind === 'auth') usage.blocked = true;
    else usage.models[model] = {
      until: now + (kind === 'quota' ? Math.max(15 * 60000, delay) : delay), ...failure(kind),
      ...(transientFailures ? { transientFailures } : {}),
    };
    if (transient) noteProviderTransientFailure(route, model, kind);
    log(`${model}: ${route.provider.name} / ${route.key.id} ${failure(kind).reason}`);
    lastRoute = { model, providerId: route.provider.id, providerName: route.provider.name, keyId: route.key.id,
      ...failure(kind), at: new Date(now).toISOString(), status: 'failed' };
    changed();
  }
  function succeeded(route, model, tokens, switched, previousCooldown) {
    const usage = usageFor(route);
    if (!usage) return;
    recordUsage(usage, model, tokens, 'requests');
    const currentCooldown = usage.models[model];
    if (currentCooldown !== previousCooldown && (currentCooldown?.transientFailures || previousCooldown?.transientFailures)) {
      changed(); return;
    }
    noteProviderSuccess(route, model);
    usage.lastError = null;
    delete usage.models[model];
    cfg.active[model] = route.key.id;
    lastRoute = { model, providerId: route.provider.id, providerName: route.provider.name, keyId: route.key.id,
      reason: switched ? "Previous route unavailable. Switched to another route for the same model." : "Request complete", at: usage.lastUsedAt, status: 'ok' };
    changed();
  }

  function forward(route, clientProtocol, body, pathname, downstream, clientHeaders, bufferTools, thinkingEffort, sessionKey, onStreamStart) {
    const source = route.protocol;
    let payload, responseTools;
    const isGemini = source === 'openai' && (route.provider.type === 'gemini' || new URL(route.provider.baseUrl).hostname === 'generativelanguage.googleapis.com');
    const rememberTools = isGemini ? geminiTools.response(body.model) : () => {};
    try {
      if (clientProtocol === 'responses') {
        const converted = responsesToChat(body); responseTools = converted.tools;
        payload = convertRequest(converted.body, 'openai', source);
      } else payload = convertRequest(body, clientProtocol, source);
      applyHarnessThinking(payload, source, thinkingEffort, route.model.thinking);
      if (source === 'openai' && (route.provider.type === 'ollama' || new URL(route.provider.baseUrl).hostname === 'ollama.com')) {
        if (payload.thinking?.type === 'disabled' || payload.reasoning_effort === 'off') payload.reasoning_effort = 'none';
      }
      const booleanThinking = route.model.thinking?.values;
      const effort = payload.reasoning_effort || payload.output_config?.effort;
      if (booleanThinking?.length && booleanThinking.every(value => typeof value === 'boolean') && effort) {
        payload.thinking = { type: ['none', 'off'].includes(effort) || payload.thinking?.type === 'disabled' ? 'disabled' : 'enabled' };
        if (source === 'anthropic') {
          delete payload.output_config.effort;
          if (!Object.keys(payload.output_config).length) delete payload.output_config;
        } else if (route.provider.type !== 'ollama' && new URL(route.provider.baseUrl).hostname !== 'ollama.com') delete payload.reasoning_effort;
      }
      // DeepSeek's Chat/Messages APIs use a separate thinking switch. The
      // Responses "none" effort must not become an unsupported native effort.
      const host = new URL(route.provider.baseUrl).hostname;
      const deepseek = route.provider.type === 'deepseek' || host === 'api.deepseek.com'
        || (['commandcode', 'opencode', 'opencode-go'].includes(route.provider.type) || ['api.commandcode.ai', 'opencode.ai'].includes(host))
        && /^deepseek-/.test(canonicalModelId(route.model.upstream));
      if (deepseek && effort) {
        const off = ['none', 'off'].includes(effort);
        payload.thinking = { ...payload.thinking, type: off || payload.thinking?.type === 'disabled' ? 'disabled' : 'enabled' };
        if (off) {
          delete payload.reasoning_effort;
          if (payload.output_config) {
            delete payload.output_config.effort;
            if (!Object.keys(payload.output_config).length) delete payload.output_config;
          }
        }
      }
      // Kimi K3 uses reasoning_effort only; generic harness thinking blocks
      // are not a supported control on the first-party Chat Completions API.
      if (source === 'openai' && (route.provider.type === 'kimi' || ['api.moonshot.cn', 'api.moonshot.ai', 'api.kimi.ai'].includes(host))
        && ['kimi-k3', 'kimi-k3.1-pro'].includes(route.model.upstream)) delete payload.thinking;
      if (isGemini) {
        if (payload.thinking?.type === 'disabled' && !payload.reasoning_effort) payload.reasoning_effort = 'none';
        geminiTools.restore(payload, body.model);
      }
    }
    catch (e) { return Promise.resolve({ status: 400, kind: 'protocol', detail: e.message }); }
    payload.model = route.model.upstream;
    const count = pathname.endsWith('/count_tokens');
    if (count && source !== 'anthropic') return Promise.resolve({ status: 501, kind: 'protocol', detail: "This route does not provide Anthropic token counting" });
    const base = source === 'anthropic' && route.provider.anthropicBaseUrl ? route.provider.anthropicBaseUrl : route.provider.baseUrl;
    const url = new URL(base + (count ? '/messages/count_tokens' : source === 'anthropic' ? '/messages' : '/chat/completions'));
    const encoded = Buffer.from(JSON.stringify(payload));
    const headers = { 'content-type': 'application/json', 'content-length': encoded.length, 'accept-encoding': 'identity', authorization: `Bearer ${route.key.key}` };
    if (isOpenCodeGoUrl(url)) Object.assign(headers, openCodeGoHeaders(sessionKey));
    if (source === 'anthropic') { headers['x-api-key'] = route.key.key; headers['anthropic-version'] = '2023-06-01'; }
    if (source === 'anthropic' && clientProtocol === 'anthropic') {
      if (clientHeaders['anthropic-version']) headers['anthropic-version'] = clientHeaders['anthropic-version'];
      if (clientHeaders['anthropic-beta']) headers['anthropic-beta'] = clientHeaders['anthropic-beta'];
    }
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reported: false };
    let anthropicTotals = {}, finishReason = null;
    const countUsage = obj => {
      const reason = obj.choices?.[0]?.finish_reason || obj.delta?.stop_reason || obj.stop_reason;
      if (typeof reason === 'string') finishReason = reason;
      const usage = obj.message?.usage || obj.usage || obj.choices?.[0]?.usage;
      if (!usage || !['prompt_tokens', 'completion_tokens', 'input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'].some(key => typeof usage[key] === 'number')) return;
      tokens.reported = true;
      if ('prompt_tokens' in usage || 'completion_tokens' in usage) {
        tokens.input = Math.max(tokens.input, Number(usage.prompt_tokens || 0));
        tokens.output = Math.max(tokens.output, Number(usage.completion_tokens || 0));
        tokens.cacheRead = Math.max(tokens.cacheRead, Number(usage.prompt_tokens_details?.cached_tokens || 0));
      } else {
        anthropicTotals = { ...anthropicTotals, ...usage };
        tokens.input = Number(anthropicTotals.input_tokens || 0) + Number(anthropicTotals.cache_read_input_tokens || 0) + Number(anthropicTotals.cache_creation_input_tokens || 0);
        tokens.output = Number(anthropicTotals.output_tokens || 0);
        tokens.cacheRead = Number(anthropicTotals.cache_read_input_tokens || 0);
        tokens.cacheWrite = Number(anthropicTotals.cache_creation_input_tokens || 0);
      }
    };
    return new Promise(resolve => {
      let settled = false, upstream, converter, committed = false;
      const endStreamError = message => {
        if (clientProtocol === 'responses') { converter.fail(message); downstream.end(); }
        else downstream.end(frame(clientProtocol === 'anthropic' ? { type: 'error', error: { type: 'api_error', message } } : { error: { type: 'api_error', message } }, clientProtocol === 'anthropic' ? 'error' : ''));
      };
      const finish = result => {
        if (settled) return;
        settled = true;
        downstream.off('close', cancel);
        upstreams.delete(upstream);
        resolve({ ...result, committed, tokens, finishReason, maxOutputTokens: payload.max_tokens ?? payload.max_completion_tokens ?? null, hasTools: Boolean(body.tools?.length) });
      };
      const cancel = () => { if (!downstream.writableEnded) { upstream?.destroy(); finish({ cancelled: true }); } };
      downstream.on('close', cancel);
      upstream = apiTransport.request(url, { method: 'POST', headers }, response => {
        const status = response.statusCode || 502;
        const isSSE = /text\/event-stream/i.test(response.headers['content-type'] || '');
        if (status >= 400 || !isSSE || !body.stream) {
          const chunks = []; let size = 0;
          response.on('data', chunk => { size += chunk.length; if (size > 64 * 1024 * 1024) response.destroy(new Error("Response exceeded the size limit")); else chunks.push(chunk); });
          response.on('error', () => finish({ status: 502, kind: 'network' }));
          response.on('end', () => {
            if (settled) return;
            const text = Buffer.concat(chunks).toString('utf8');
            if (status >= 400) return finish({ status, kind: failureKind(status, text), detail: text, headers: response.headers });
            let obj;
            try { obj = JSON.parse(text); } catch { return finish({ status: 502, kind: 'upstream' }); }
            if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return finish({ status: 502, kind: 'upstream' });
            if (obj.error) return finish({ status: 502, kind: failureKind(Number(obj.error.status) || 429, JSON.stringify(obj.error)) || 'upstream' });
            try {
              countUsage(obj);
              rememberTools(obj);
              if (body.stream && !count) return finish({ status: 502, kind: 'upstream', detail: "The provider did not return the requested stream" });
              if (count && (!Number.isFinite(obj.input_tokens) || obj.input_tokens < 0)) return finish({ status: 502, kind: 'upstream' });
              const result = count ? obj : clientProtocol === 'responses' ? chatToResponse(obj, source, body.model, responseTools) : convertResponse(obj, source, clientProtocol, body.model);
              json(downstream, status, result);
              committed = true;
              finish({ ok: true });
            } catch (error) { finish({ status: error.code === 'GEMINI_TOOL_STATE_FULL' ? 507 : 502,
              kind: error.code === 'GEMINI_TOOL_STATE_FULL' ? null : 'upstream', detail: error.message }); }
          });
          return;
        }
        let terminal = false, messageStarted = false, visibleOutput = false, waitingForDrain = false;
        const writeStream = data => {
          if (settled || downstream.destroyed) return;
          if (!committed) {
            committed = true;
            downstream.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
            onStreamStart();
          }
          if (!downstream.write(data) && !waitingForDrain) {
            waitingForDrain = true;
            response.pause();
            downstream.once('drain', () => { waitingForDrain = false; if (!settled) response.resume(); });
          }
        };
        const bufferedTools = bufferTools ? new BufferedToolStream(writeStream) : null;
        const writeConverted = bufferedTools ? data => bufferedTools.feed(data) : writeStream;
        converter = clientProtocol === 'responses' ? new ResponsesStream(source, body.model, responseTools, writeConverted)
          : new StreamConverter(source, clientProtocol, body.model, writeConverted);
        function streamError(kind, detail = '', status = 502) {
          if (settled) return;
          if (committed && !downstream.destroyed) {
            const diagnostic = safeDetail(detail, cfg.providers.flatMap(provider => provider.keys.map(key => key.key)));
            const message = "The upstream stream was interrupted. Retry the request; started responses are not replayed automatically." + (diagnostic ? ` ${diagnostic}` : '');
            endStreamError(message);
          }
          finish({ status, kind, detail, headers: response.headers });
          response.destroy();
        }
        const parser = new SSEParser((obj, event) => {
          if (settled) return;
          if (!committed && obj?.type === 'ping') return;
          if (obj?.error || obj?.type === 'error') {
            const text = JSON.stringify(obj.error || obj);
            const status = Number(obj.error?.status) || (/rate_limit|quota|credit|overloaded/i.test(text) ? 429 : 502);
            if (!committed) { finish({ status, kind: failureKind(status, text) || 'upstream', headers: response.headers }); response.destroy(); }
            else streamError(failureKind(status, text) || 'upstream', '', status);
            return;
          }
          if (source === 'openai' ? Array.isArray(obj?.choices) && obj.choices.some(c => c.delta && typeof c.delta === 'object') : obj?.type === 'message_start' && obj.message) messageStarted = true;
          if (!visibleOutput && hasVisibleOutput(obj, source)) visibleOutput = true;
          if (source === 'openai' ? obj === '[DONE]' : obj?.type === 'message_stop') {
            if (!messageStarted) throw new Error("The upstream stream contained no valid message");
            if (!visibleOutput) {
              streamError('empty_response', EMPTY_RESPONSE_MESSAGE, 502);
              response.destroy();
              return;
            }
            terminal = true;
          }
          if (obj !== '[DONE]') { countUsage(obj); rememberTools(obj); }
          // Preserve native SSE event names, including tool and thinking deltas.
          converter.push(obj, event || (typeof obj === 'object' ? obj.type || '' : ''));
        }, { log: message => log(message) });
        response.on('data', chunk => { try { parser.feed(chunk); } catch (error) {
          streamError(error.code === 'GEMINI_TOOL_STATE_FULL' ? null : error.code === 'invalid_tool_call' ? 'protocol' : 'upstream',
            error.message, error.code === 'GEMINI_TOOL_STATE_FULL' ? 507 : 502);
        } });
        response.on('error', () => streamError('network'));
        response.on('end', () => {
          if (settled) return;
          try {
            parser.end();
            if (settled) return;
            if (!terminal) return streamError('upstream', "The stream did not end normally");
            if (!visibleOutput) return streamError('empty_response',
              EMPTY_RESPONSE_MESSAGE, 502);
            converter.end();
            downstream.end();
            finish({ ok: true });
          } catch (error) { streamError(error.code === 'GEMINI_TOOL_STATE_FULL' ? null : error.code === 'invalid_tool_call' ? 'protocol' : 'upstream',
            error.message, error.code === 'GEMINI_TOOL_STATE_FULL' ? 507 : 502); }
        });
      });
      upstreams.add(upstream);
      upstream.setTimeout(timeoutMs, () => upstream.destroy(new Error('Upstream timeout')));
      upstream.on('error', () => {
        if (committed && !settled && !downstream.destroyed) {
          const message = "The upstream connection closed before the response completed. Please retry.";
          endStreamError(message);
        }
        finish({ status: 502, kind: 'network' });
      });
      upstream.end(encoded);
    });
  }

  async function handle(req, res) {
    const host = req.headers.host || '';
    if (req.headers.origin || !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)) return apiError(res, 403, "Only local API clients are allowed", 'openai');
    const scoped = scopes.resolve(new URL(req.url, 'http://localhost').pathname);
    const scope = scoped.scope;
    const affinity = parseSessionAffinityPath(scoped.pathname);
    const thinking = parseHarnessThinkingPath(affinity.pathname);
    if (thinking.error) return apiError(res, 400, thinking.error, 'openai', 'invalid_thinking');
    const bufferTools = thinking.pathname.startsWith('/compat/antigravity/');
    const pathname = (bufferTools ? thinking.pathname.slice('/compat/antigravity'.length) : thinking.pathname).replace(/^\/v1(?=\/)/, '');
    if (bufferTools && pathname !== '/chat/completions') return apiError(res, 404, 'Unsupported Antigravity API path', 'openai');
    if (scoped.scoped && (!scope || scope.closed)) return apiError(res, 410, 'This API scope has ended', pathname.startsWith('/messages') ? 'anthropic' : 'openai');
    refreshDisk();
    if (scope) {
      scope.responses.add(res);
      res.once('close', () => scope.responses.delete(res));
      if (req.method === 'GET' && pathname === '/models') return json(res, 200, { object: 'list', data: [{ id: scope.model, object: 'model' }] });
      if (pathname.startsWith('/__')) return apiError(res, 404, 'Unsupported scoped API path', 'openai');
    }
    if (req.method === 'GET' && ['/__router/state', '/__ollama/state'].includes(pathname)) return json(res, 200, getState());
    if (req.method === 'GET' && pathname === '/models') return json(res, 200, { object: 'list', data: publicState(cfg).models.map(id => ({ id, object: 'model', owned_by: 'api-pool' })) });
    const protocol = pathname.startsWith('/messages') ? 'anthropic' : pathname === '/responses' ? 'responses' : 'openai';
    if (req.method !== 'POST' || !['/chat/completions', '/responses', '/messages', '/messages/count_tokens'].includes(pathname)) return apiError(res, 404, "Unsupported API path", protocol);
    if (!cfg.enabled) return apiError(res, 503, "The API route pool is disabled", protocol);
    if (!/application\/json/i.test(req.headers['content-type'] || '')) return apiError(res, 415, "Requests must use application/json", protocol);
    const chunks = []; let size = 0;
    for await (const chunk of req) { size += chunk.length; if (size > 64 * 1024 * 1024) return apiError(res, 413, "Request exceeded the size limit", protocol); chunks.push(chunk); }
    let body, model;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); model = modelId(routedModelId(modelId(body.model))); }
    catch { return apiError(res, 400, "Requests require valid JSON and an explicit model ID", protocol); }
    const sessionKey = requestSessionKey(req, body, affinity.sessionKey);
    const upstreamSessionKey = sessionKey || randomUUID();
    if (scope?.toolPolicy === 'none' && !pathname.endsWith('/count_tokens')) { delete body.tools; delete body.tool_choice; }
    if (scope && model !== scope.model) return apiError(res, 400, 'Scoped requests must use the selected model', protocol, 'scope_model_mismatch');
    const routes = candidates(model, protocol).filter(route => !scope || (route.provider.id === scope.providerId
      && (!scope.keyId || route.key.id === scope.keyId) && route.model.upstream === scope.upstream && routeFingerprint(route) === scope.routeFingerprint));
    if (!routes.length) return apiError(res, 404, `Model "${model}" has no configured routes. Add a route for this model; no other model will be used.`, protocol, 'model_not_found');
    try { validateHarnessThinking(thinking.effort, model, scope ? { thinking: routes[0].model.thinking } : cfg); }
    catch (error) { return apiError(res, 400, error.message, protocol, 'invalid_thinking'); }
    // Auxiliary requests (conversation titles) never block a route or a key for
    // real work: a title failing must not make the model look unhealthy.
    const auxiliary = String(req.headers['x-camellia-aux'] || '') !== '';
    const secrets = cfg.providers.flatMap(p => p.keys.map(k => k.key));
    let observer, lastFailure, progressAttempt = 0;
    const progressStartedAt = Date.now();
    if (affinity.sessionKey && !auxiliary && !scope && !pathname.endsWith('/count_tokens')) {
      try { observer = observeRequest(affinity.sessionKey); } catch {}
    }
    function progress(state, provider) {
      try {
        observer?.({ state, provider, failure: lastFailure, attempt: progressAttempt || undefined,
          elapsedMs: Date.now() - progressStartedAt });
      } catch {}
    }
    if (!pathname.endsWith('/count_tokens')) scope?.observeTools(body, protocol);
    const attempts = [];
    const transientAttempts = new Map();
    let auxiliaryFailure = null;
    const remaining = [...routes];
    while (remaining.length) {
      if (res.destroyed || stopped) return;
      // Conversation affinity belongs to real model work, not a title probe.
      const route = nextRoute(remaining, model, protocol, auxiliary ? '' : sessionKey);
      if (!route) break;
      remaining.splice(remaining.indexOf(route), 1);
      if (scope && !pathname.endsWith('/count_tokens')) {
        const reason = scope.begin();
        if (reason) return apiError(res, 429, reason, protocol, 'scope_limit');
      }
      const requestStarted = Date.now(), requestSequence = scope?.requests;
      const identity = quotaIdentity(route.provider, route.key);
      const previousCooldown = cfg.usage[route.key.id]?.models[model];
      const probe = previousCooldown?.transientFailures ? probeId(route, model) : null;
      // Reserve before starting I/O so simultaneous clients see each other's
      // requests. Hold the reservation until the entire stream has finished.
      keyRequests.set(identity, (keyRequests.get(identity) || 0) + 1);
      if (probe) recoveryProbes.add(probe);
      let pending, result;
      try {
        const provider = safeDetail(route.provider.name, secrets);
        progressAttempt++;
        progress('waiting', provider);
        pending = forward(route, protocol, body, pathname, res, req.headers, bufferTools, thinking.effort, upstreamSessionKey,
          () => progress('clear'));
        scope?.pending.add(pending);
        result = await pending;
      } finally {
        if (probe) recoveryProbes.delete(probe);
        scope?.pending.delete(pending);
        const count = keyRequests.get(identity) - 1;
        if (count > 0) keyRequests.set(identity, count); else keyRequests.delete(identity);
      }
      if (!pathname.endsWith('/count_tokens') && !result.cancelled) {
        try { onContextEvidence({ ...route, ok: result.ok, tokens: result.tokens, status: result.status, detail: result.detail, maxOutputTokens: result.maxOutputTokens }); } catch {}
      }
      if (scope && !pathname.endsWith('/count_tokens')) scope.record({ model, upstreamModel: route.model.upstream,
        sequence: requestSequence, durationMs: Date.now() - requestStarted,
        providerId: route.provider.id, tokens: result.tokens, outcome: result.cancelled ? 'cancelled' : result.ok ? 'success' : 'error',
        finishReason: result.finishReason, maxOutputTokens: result.maxOutputTokens, hasTools: result.hasTools, failureKind: result.kind || null,
        error: result.ok || result.cancelled ? null : safeDetail(result.detail || reasonText[result.kind] || 'Provider request failed', secrets) });
      if (result.cancelled || stopped) {
        progress('clear');
        const usage = usageFor(route);
        if (usage && !pathname.endsWith('/count_tokens')) { recordUsage(usage, model, result.tokens, 'cancelled'); changed(); }
        return;
      }
      if (result.ok) {
        if (!body.stream) progress('clear');
        if (!pathname.endsWith('/count_tokens')) {
          if (!auxiliary) bindSession(route, model, sessionKey);
          succeeded(route, model, result.tokens, attempts.length > 0, previousCooldown);
        }
        return;
      }
      if (!result.kind) {
        progress('clear');
        const usage = usageFor(route);
        if (usage && !pathname.endsWith('/count_tokens')) { recordUsage(usage, model, result.tokens, 'failures'); changed(); }
        if (result.committed) return;
        return apiError(res, result.status, safeDetail(result.detail, secrets) || "The provider rejected the request", protocol, 'upstream_request_error');
      }
      attempts.push(`${route.provider.name}: ${reasonText[result.kind]}`);
      lastFailure = { provider: safeDetail(route.provider.name, secrets), reason: reasonText[result.kind] };
      const routeFailure = result.kind !== 'protocol' && result.kind !== 'empty_response';
      // A failed route must not keep attracting this conversation's retries or
      // its next turn. The session then distributes to another key normally.
      if (!auxiliary && routeFailure) releaseSession(model, sessionKey, routeId(route));
      // Unsupported features are request-specific, not an exhausted credential.
      if (!auxiliary && routeFailure) failed(route, model, result.status, result.kind, result.headers, result.tokens,
        !pathname.endsWith('/count_tokens'), previousCooldown);
      else if (!auxiliary && result.kind === 'empty_response') recordFailureWithoutCooldown(route, model, result.status,
        result.kind, result.tokens, !pathname.endsWith('/count_tokens'));
      // Auxiliary callers are told what actually went wrong, so they can skip a
      // rejected credential or model instead of retrying the same way.
      if (auxiliary) auxiliaryFailure = { status: result.status, kind: result.kind };
      if (result.committed) {
        progress('interrupted');
        return; // Never replay a partially delivered answer/tool call.
      }
      if (transientFailure(result.kind)) {
        const circuitKey = providerCircuitKey(route, model);
        const count = (transientAttempts.get(circuitKey) || 0) + 1;
        transientAttempts.set(circuitKey, count);
        if (count >= PROVIDER_CIRCUIT_FAILURES) {
          // A second independent route already confirms a provider-wide
          // outage. Do not spend another timeout on the remaining keys.
          for (let index = remaining.length - 1; index >= 0; index--) {
            if (providerCircuitKey(remaining[index], model) === circuitKey) remaining.splice(index, 1);
          }
        }
      }
      if (!cfg.routing.multiKeyFailover) break;
    }
    if (auxiliary && auxiliaryFailure) {
      const status = Number.isInteger(auxiliaryFailure.status) && auxiliaryFailure.status >= 400 && auxiliaryFailure.status < 600 ? auxiliaryFailure.status : 503;
      return apiError(res, status, `Model "${model}" failed this auxiliary request. ${summarizeAttempts(attempts) || reasonText[auxiliaryFailure.kind]}`, protocol, 'model_routes_exhausted', {}, auxiliaryFailure.kind);
    }
    const now = Date.now();
    const waits = routes.map(r => cfg.usage[r.key.id]?.models[model]?.until - now).filter(ms => ms > 0);
    const circuitWaits = [];
    const pausedProviders = new Set();
    for (const state of providerCircuits.values()) {
      if (state.model !== model || state.openUntil <= now) continue;
      circuitWaits.push(state.openUntil - now);
      pausedProviders.add(`${state.providerName}: paused after repeated connection failures`);
    }
    for (const label of pausedProviders) attempts.push(label);
    const outOfQuota = routes.filter(r => quotaExhausted(r.key.id));
    for (const r of outOfQuota) attempts.push(`${r.provider.name} / ${r.key.id}: ${quotaReason(r.key.id)}`);
    const probing = routes.some(route => probeInFlight(route, model));
    if (probing) attempts.push("A recovery request is still in progress.");
    const waitMs = Math.max(waits.length ? Math.min(...waits) : 0, circuitWaits.length ? Math.max(...circuitWaits) : 0);
    const headers = waitMs ? { 'retry-after': String(Math.ceil(waitMs / 1000)) }
      : outOfQuota.length ? { 'retry-after': String(Math.ceil(quotaIntervalMs / 1000)) }
        : probing ? { 'retry-after': '1' } : {};
    progress('exhausted');
    apiError(res, attempts.length && attempts.every(a => a.endsWith(reasonText.protocol)) ? 400 : 503,
      `Model "${model}" has no available routes. The model was not changed. ${summarizeAttempts(attempts) || "Wait for quota to recover, or check the key and reset its cooldown in settings."}${cfg.routing.multiKeyFailover ? '' : ' Automatic key failover is disabled. Switch the route or reset the key in settings.'}`, protocol, 'model_routes_exhausted', headers);
  }
  const server = http.createServer((req, res) => { handle(req, res).catch(() => { if (!res.headersSent) apiError(res, 500, "Router configuration or request processing failed. Check API route settings.", req.url.includes('messages') ? 'anthropic' : 'openai'); else res.destroy(); }); });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.on('error', e => { error = `Router port ${cfg.port} failed to start (${e.code || 'unknown'})`; running = false; notify(); });
  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, '127.0.0.1', () => { running = true; server.removeListener('error', reject); notify(); resolve(); });
  });
  // Callers can await ready; avoid an unhandled rejection for historical CLI callers.
  ready.catch(() => {});
  function updateConfig(raw) {
    const previous = cfg;
    const archiveEmptyKeys = new Set(previous.providers.flatMap(provider => provider.keys
      .filter(key => keyLoad(provider, key) > 0).map(key => provider.id + '/' + key.id)));
    const next = normalizeConfig(raw, previous, { archiveEmptyKeys });
    if (next.port !== cfg.port) throw new Error("Changing the port requires a router restart");
    const previousKeys = new Map(previous.providers.flatMap(provider => provider.keys.map(key => [provider.id + '/' + key.id, key])));
    for (const provider of next.providers) for (const key of provider.keys) {
      const old = previousKeys.get(provider.id + '/' + key.id);
      if (old && old.key === key.key && previous.usage[key.id]) next.usage[key.id] = previous.usage[key.id];
    }
    writeConfig(configPath, next);
    const newArchives = next.usageArchive.slice(previous.usageArchive.length);
    for (const provider of previous.providers) for (const key of provider.keys) {
      const current = next.providers.find(p => p.id === provider.id)?.keys.find(k => k.id === key.id);
      if (current && (current.key === key.key || provider.type === 'qclaw' && key.id === 'qclaw-auto')) continue;
      const archived = newArchives.find(entry => entry.providerId === provider.id && entry.keyId === key.id);
      if (archived) retiredRequests.set(quotaIdentity(provider, key), archived.id);
    }
    clearTimeout(saveTimer); cfg = next; pruneBindings(); saveBindings(); diskMtime = fs.statSync(configPath).mtimeMs; reconcileQuota(); notify();
    void refreshModels().catch(() => {});
    return getState();
  }
  function reset(model, key) {
    const id = model ? modelId(model) : null;
    if (id) {
      for (const sessionKey of [...sessionRoutes.keys()]) if (sessionKey.startsWith(id + '\0')) sessionRoutes.delete(sessionKey);
    } else sessionRoutes.clear();
    affinityDirty = true;
    for (const [kid, u] of Object.entries(cfg.usage)) {
      if (key && kid !== key) continue;
      u.blocked = false; u.lastError = null;
      if (id) delete u.models[id]; else u.models = {};
    }
    // An explicit reset also overrides the quota verdict until the next probe.
    quotaRevision++;
    if (key) quota.delete(key); else quota.clear();
    for (const [circuitKey, state] of providerCircuits) if (!id || state.model === id) providerCircuits.delete(circuitKey);
    if (id) delete cfg.active[id];
    else if (key) { for (const [model, activeKey] of Object.entries(cfg.active)) if (activeKey === key) delete cfg.active[model]; }
    else cfg.active = {};
    changed(); return getState();
  }
  function rotate(model) {
    const id = modelId(model);
    for (const sessionKey of [...sessionRoutes.keys()]) if (sessionKey.startsWith(id + '\0')) sessionRoutes.delete(sessionKey);
    affinityDirty = true;
    const all = candidates(id, 'openai');
    const routes = all.filter(route => available(route, id));
    const preferred = all.find(route => route.key.id === cfg.active[id]) || all[0];
    const next = !cfg.routing.multiKeyFailover && routes[0]?.key.id !== preferred?.key.id ? routes[0]
      : routes.slice(1).find(route => route.provider.priority === routes[0].provider.priority);
    if (!next) throw new Error("No other route with the same priority is available for this model");
    cfg.active[id] = next.key.id; changed(); return getState();
  }
  async function stop() {
    stopped = true; running = false;
    providerCircuits.clear();
    clearInterval(discoveryTimer); discovery.close();
    clearInterval(quotaTimer); quotaTimer = null;
    scopes.closeAll();
    try { flush(); } catch (e) { log(`Could not save router state: ${e.message}`); }
    for (const upstream of upstreams) upstream.destroy();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    geminiTools.close();
  }
  function createScope(options) {
    refreshDisk();
    if (!running || stopped || !cfg.enabled) throw new Error('Enable the API route pool before creating a provider scope');
    const model = modelId(options.model);
    const matching = candidates(model, 'openai').filter(r => r.provider.id === options.providerId
      && (!options.keyId || r.key.id === options.keyId) && available(r, model));
    const route = options.routeFingerprint ? matching.find(route => routeFingerprint(route) === options.routeFingerprint) : matching[0];
    if (!route && matching.length && options.routeFingerprint) throw new Error('The provider route changed; create a new scope');
    if (!route) throw new Error('This model has no available key on the selected provider');
    const fingerprint = routeFingerprint(route);
    if (options.routeFingerprint && options.routeFingerprint !== fingerprint) throw new Error('The provider route changed; create a new scope');
    const result = scopes.create({ ...options, model, upstream: route.model.upstream, routeFingerprint: fingerprint });
    return { ...result, baseUrl: `http://127.0.0.1:${cfg.port}${result.path}`, authToken: 'proxy-managed' };
  }
  if (quotaProbeEnabled) {
    scheduleQuotaProbe();
    ready.then(() => refreshQuota().catch(() => {}), () => {});
  }
  if (modelDiscovery.enabled !== false) {
    discoveryTimer = setInterval(() => {
      try { refreshDisk(); void refreshModels().catch(() => {}); } catch (e) { log(`Model discovery: ${e.message}`); }
    }, 60000);
    discoveryTimer.unref();
    ready.then(() => refreshModels().catch(() => {}), () => {});
  }
  return { ready, getState, updateConfig, reset, rotate, createScope, refreshQuota, setQuotaCheck,
    refreshModels,
    reload: () => { refreshDisk(); notify(); return getState(); }, stop, url: `http://127.0.0.1:${cfg.port}` };
}

function routeFingerprint(route) {
  return require('node:crypto').createHash('sha256').update(JSON.stringify([route.provider.baseUrl, route.provider.anthropicBaseUrl,
    route.provider.protocol, route.model.protocol, route.model.upstream])).digest('hex');
}

module.exports = { startApiRouter, startOllamaProxy: startApiRouter, DEFAULT_PORT, PRESETS, retryDelay, failureKind };
