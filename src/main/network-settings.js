'use strict';

const { providerTargets, subscriptionTargets, probeTargets, probeTarget: probeConnection, summarize } = require('./network-probe');

const PROXY_KEYS = /^(https?|all|no)_proxy$|^npm_config_(proxy|https?_proxy|noproxy)$/i;
function detectedProxy(result) {
  // Respect the first route: a leading DIRECT is not permission to use a
  // later fallback. SOCKS-only routes cannot be shared by all our runtimes.
  const first = String(result || '').split(';')[0].trim();
  const match = /^(PROXY|HTTPS)\s+([^\s/]+)$/i.exec(first);
  if (!match) return { url: '', unsupported: Boolean(first && first !== 'DIRECT') };
  try {
    const url = new URL((match[1].toUpperCase() === 'HTTPS' ? 'https://' : 'http://') + match[2]);
    if (url.username || url.password) return { url: '', unsupported: true };
    return { url: url.href, unsupported: false };
  } catch { return { url: '', unsupported: true }; }
}
function networkEnvironment(source, { mode = 'direct', url = '', subscriptionProxy, directHosts = [], kimiDirect = false } = {}) {
  const env = { ...source };
  for (const key of Object.keys(env)) if (PROXY_KEYS.test(key)) delete env[key];
  const proxy = mode !== 'direct' ? url : '';
  const bypassHosts = (Array.isArray(directHosts) ? directHosts : []).map(String)
    .map(value => value.trim()).filter(Boolean);
  const bypass = proxy ? [...new Set(['localhost', '127.0.0.1', '::1',
    ...bypassHosts])].join(',') : '*';
  // "Prefer direct" hands every other process a loopback bridge that dials
  // direct first. A subscription CLI cannot wait for that: its login and
  // streaming endpoints are exactly the hosts a direct attempt cannot reach,
  // so it gets the real detected proxy instead.
  const subscription = mode !== 'direct' ? subscriptionProxy ?? url : '';
  Object.assign(env, { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: '',
    NO_PROXY: bypass, NODE_USE_ENV_PROXY: '1',
    npm_config_proxy: proxy, npm_config_https_proxy: proxy, npm_config_noproxy: bypass,
    CAMELLIA_NETWORK_MODE: mode, CAMELLIA_NETWORK_PROXY: proxy, CAMELLIA_SUBSCRIPTION_PROXY: subscription,
    CAMELLIA_NETWORK_DIRECT_HOSTS: proxy ? bypassHosts.join(',') : '',
    // Kimi Code's official hosts work directly on networks where the other
    // subscription providers do not. Keep the shared proxy for its tools, but
    // let Kimi's own API and OAuth traffic bypass it when the probe passed.
    CAMELLIA_KIMI_DIRECT: mode === 'direct' || kimiDirect ? '1' : '0' });
  return env;
}
// The provider CLIs (Codex app-server, Claude Code) are spawned with this
// resolved transport so a "prefer direct" policy cannot make them try a direct
// route first. An empty value means no system proxy was detected, which is the
// only case where they connect directly. Outside the desktop there is no such
// policy, so the caller's own proxy configuration is preserved.
function subscriptionEnvironment(source) {
  if (source.CAMELLIA_SUBSCRIPTION_PROXY === undefined) return { ...source };
  const env = { ...source };
  const proxy = String(env.CAMELLIA_SUBSCRIPTION_PROXY ?? '');
  const directHosts = String(env.CAMELLIA_NETWORK_DIRECT_HOSTS || '').split(',').map(value => value.trim()).filter(Boolean);
  for (const key of Object.keys(env)) if (PROXY_KEYS.test(key)) delete env[key];
  Object.assign(env, { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: '',
    NO_PROXY: proxy ? [...new Set(['localhost', '127.0.0.1', '::1', ...directHosts])].join(',') : '*', NODE_USE_ENV_PROXY: '1' });
  return env;
}
// A proxy that accepts connections but cannot reach the internet leaves every
// request hanging. Probing over raw TCP tells a working proxy apart from a
// stale one without paying for an application request. HTTPS probes also
// complete TLS, because an accepted TCP connection can still be unusable.
function probeTarget(url) {
  const parsed = new URL(url);
  return { host: parsed.hostname.replace(/^\[|\]$/g, ''), port: Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80), secure: parsed.protocol === 'https:' };
}
// The probe reuses the release/update endpoint the app already depends on, so
// "healthy" matches something the user actually needs, and a machine that must
// route everything through a proxy is never mistaken for a broken one.
async function healthCheck(proxyUrl, { url = 'https://api.github.com', timeout = 5000 } = {}) {
  const { direct, proxy } = await probeConnection(probeTarget(url), { proxyUrl, timeout });
  return { direct, proxy };
}
function matchingProxyUrl(left, right) {
  if (!left && !right) return true;
  try {
    return new URL(left).href === new URL(right).href;
  } catch {
    return String(left || '') === String(right || '');
  }
}
const VERIFY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'CAMELLIA_NETWORK_PROXY',
  'CAMELLIA_SUBSCRIPTION_PROXY', 'CAMELLIA_NETWORK_MODE', 'CAMELLIA_NETWORK_DIRECT_HOSTS', 'CAMELLIA_KIMI_DIRECT',
  'npm_config_proxy', 'npm_config_https_proxy', 'npm_config_noproxy'];
function proxyFingerprint(env = {}) {
  return Object.fromEntries(VERIFY_ENV_KEYS.map(key => [key, String(env[key] || '')]));
}
function sameProxyFingerprint(left, right) {
  return Boolean(left && right) && VERIFY_ENV_KEYS.every(key => left[key] === right[key]);
}
function proxyBypassHost(result) {
  const port = Number(result.port) || (result.secure === false ? 80 : 443);
  const standard = result.secure === false ? 80 : 443;
  return port === standard ? result.host : `${result.host}:${port}`;
}
function createNetworkSettings({ loadConfig, saveConfig, sessions, applyEnvironment, onHealthChange = () => {}, probeUrl = 'https://chatgpt.com',
  healthCheckImpl = healthCheck, createFallback = require('./network-fallback').createFallbackProxy,
  loadRoutes = () => ({ providers: [] }), providerTargetsImpl = providerTargets, subscriptionEngines = () => [],
  configuredSubscriptionEngines = subscriptionEngines, probeImpl = probeTargets, environment = () => process.env }) {
  let detected = { url: '', unsupported: false }, error = '', queue = Promise.resolve(), degraded = false, monitor = null, closed = false;
  let kimiDirect = false;
  let appliedEnvironment = null;
  let autoRoutes = [], autoDirectHosts = [];
  const bridges = [];
  // Whether the live transport is the direct-first bridge, or the real system
  // proxy. "Auto" is allowed to fall back to the proxy when direct is blocked,
  // so the settings page can explain the outcome instead of only the choice.
  let directFirst = false;
  // "auto" is the stored name for the direct-first bridge that tries direct and
  // falls back to the detected proxy. Older configs still say "prefer-direct",
  // so both spellings resolve to the same behaviour.
  const mode = () => {
    const saved = loadConfig().network?.mode;
    if (saved === 'prefer-direct') return 'auto';
    return ['direct', 'system', 'auto'].includes(saved) ? saved : 'direct';
  };
  // `mode` reports the transport actually in use so a background downgrade is
  // visible; `configured` is the stored choice, always one of the selectable
  // modes, so the settings page never renders an option that no longer exists.
  // A downgrade is never persisted, so a restart re-probes a proxy the user may
  // have fixed in the meantime.
  const state = () => ({ mode: degraded ? 'prefer-direct' : mode(), configured: mode() === 'prefer-direct' ? 'auto' : mode(),
    degraded, directFirst, autoFallback: mode() === 'auto' && !directFirst && !degraded,
    autoDirectHosts: [...autoDirectHosts],
    autoRoutes: autoRoutes.map(route => ({ ...route })),
    detectedUrl: detected.url, unsupported: detected.unsupported, error });
  // The explicit test covers every configured provider host and added
  // subscription, including disabled and signed-out entries. Automatic mode
  // keeps using only live routes so an unused entry cannot force the proxy.
  async function testConnectivity() {
    if (closed) return { ok: false, error: 'Network settings are closed' };
    await detectProxy();
    const engines = configuredSubscriptionEngines();
    const targets = [...providerTargetsImpl(loadRoutes(), { includeConfigured: true }), ...subscriptionTargets(engines)];
    const results = targets.length ? await probeImpl(targets, { proxyUrl: detected.url }) : [];
    const summary = summarize(results);
    return { ok: true, at: new Date().toISOString(), detectedUrl: detected.url, unsupported: detected.unsupported,
      results, summary, subscriptionEngines: engines };
  }
  async function detectProxy() {
    error = '';
    try {
      const detector = sessions().fromPartition('camellia-system-proxy-detector');
      await detector.setProxy({ mode: 'system' });
      await detector.forceReloadProxyConfig?.();
      detected = detectedProxy(await detector.resolveProxy(probeUrl));
    } catch { detected = { url: '', unsupported: false }; error = 'Could not detect the system proxy.'; }
    return state();
  }
  // Detection only refreshes which proxy is in use. It must not clear the
  // downgrade: reading the state from the settings page goes through here, and
  // doing so would hide the warning until the next probe. An explicit save
  // clears it, and a proxy that starts working again is picked up by
  // checkHealth().
  async function detect() { return detectProxy(); }
  function schedule(period) {
    clearTimeout(monitor);
    if (closed) return;
    monitor = setTimeout(async () => {
      try { await checkHealth(); } catch { /* keep the last known result */ }
      schedule(degraded ? 15000 : 60000);
    }, period);
    monitor.unref?.();
  }
  async function apply(nextMode, persist = false, probe = false) {
    if (!['direct', 'system', 'auto', 'prefer-direct'].includes(nextMode)) throw new Error('Choose direct connection or system proxy');
    // Keep the user's choice ("auto") for persistence even when the resolved
    // transport for this run is the proxy.
    const requested = nextMode;
    if (requested !== 'auto') {
      autoRoutes = [];
      autoDirectHosts = [];
    }
    // Check auto at startup as well as on an explicit save. The bridge only
    // retries TCP establishment; a route that accepts TCP but stalls TLS
    // needs the working system proxy before model requests are sent.
    if (nextMode === 'auto' && (persist || probe)) {
      // Automatic mode tests connectivity for real and only takes the
      // direct-first bridge when direct connections work; otherwise it stays on
      // the proxy, so a machine that needs the proxy is never cut off.
      await detectProxy();
      const engines = subscriptionEngines();
      const targets = [...providerTargetsImpl(loadRoutes()), ...subscriptionTargets(engines)];
      const results = targets.length ? await probeImpl(targets, { proxyUrl: detected.url }) : [];
      const summary = targets.length ? summarize(results) : { direct: 0, total: 0, subscriptionDirect: true, hasSubscriptions: false };
      const kimi = results.find(result => result.kind === 'subscription' && result.engine === 'kimi');
      kimiDirect = Boolean(kimi?.direct);
      autoRoutes = results.map(({ direct, proxy, ...result }) => ({
        id: result.id, kind: result.kind, host: result.host, port: result.port, secure: result.secure,
        label: result.label, ...(result.engine ? { engine: result.engine } : {}), direct, proxy,
        preferred: direct ? 'direct' : proxy ? 'proxy' : 'none',
      }));
      autoDirectHosts = [...new Set(results.filter(result => result.direct).map(proxyBypassHost))];
      const eligible = summary.total === 0 || (summary.direct === summary.total && summary.subscriptionDirect);
      // Auto can use a mixed route: direct for hosts that passed their probe
      // and the system proxy for the rest. It only becomes a pure direct-first
      // bridge when every target passed.
      nextMode = eligible ? 'auto' : detected.url ? 'system' : 'direct';
    }
    if (nextMode !== 'direct') {
      // Probe without clearing the downgrade flag: checkHealth() re-applies
      // "prefer direct" through this path and must not erase its own state.
      await detectProxy();
      if (!detected.url && nextMode === 'system') {
        error ||= detected.unsupported ? 'The detected proxy protocol is not supported. Enable an HTTP or mixed proxy port.' : 'No system proxy detected. Enable the system proxy and detect again.';
        if (persist) throw new Error(error);
      }
      // Startup installs the environment before any window exists, so a proxy
      // that is already broken must be caught here. Otherwise the embedded
      // network node starts on a dead proxy and stays stuck until the page
      // happens to re-probe. A user's explicit save uses the monitor instead,
      // so the choice they made is applied immediately.
      if (probe && detected.url && nextMode === 'system') {
        const health = await healthCheckImpl(detected.url, { url: probeUrl });
        if (health.direct && !health.proxy) {
          degraded = true;
          nextMode = 'prefer-direct';
          onHealthChange({ degraded: true, proxy: detected.url, state: state() });
        }
      }
    }
    // An unavailable system proxy must not become a loopback proxy with no
    // upstream. Every request through such a proxy fails, and callers that
    // read the inherited HTTP_PROXY instead of the Electron session (the
    // embedded Tailscale node) then never reach the control plane and hang.
    // Report the problem and fall back to a direct connection; only
    // "prefer direct" keeps a bridge, because it dials direct first.
    let url = nextMode === 'system' ? detected.url : '';
    if (nextMode === 'auto' || nextMode === 'prefer-direct') {
      const bridge = await createFallback(detected.url, { allowDirect: true });
      bridges.push(bridge); // Existing engines retain their transport until restart.
      url = bridge.url;
      directFirst = true;
    } else {
      directFirst = false;
    }
    // A mixed Auto route keeps the system proxy as the default and bypasses it
    // only for hosts that passed their direct probe.
    const bypassHosts = requested === 'auto' && nextMode === 'system' ? autoDirectHosts : [];
    // A degraded proxy is dead, so the subscription CLIs share the bridge that
    // still falls back rather than the address that would hang. Otherwise they
    // take the real detected proxy, never the loopback bridge that tries direct
    // first.
    const subscriptionProxy = nextMode === 'direct' ? '' : degraded ? url : detected.url || url;
    // Auto may stay on the system proxy for ChatGPT, Grok or Google while
    // Kimi's own hosts remain directly reachable. An explicit system choice
    // still applies to Kimi.
    const kimiProxy = requested === 'auto' && nextMode === 'system' && kimiDirect;
    // One resolved HTTP proxy is shared by Electron, Node and engine processes.
    // Chromium proxy rules accept scheme://host:port, not a URL path. URL.href
    // adds a trailing slash, which Chromium rejects with ERR_NO_SUPPORTED_PROXIES.
    const bypassRules = ['<local>', 'localhost', '127.0.0.1', '[::1]', ...bypassHosts].join(';');
    await sessions().defaultSession.setProxy(url ? { mode: 'fixed_servers', proxyRules: new URL(url).origin, proxyBypassRules: bypassRules } : { mode: 'direct' });
    const environmentMode = nextMode === 'prefer-direct' || (requested === 'auto' && nextMode === 'system') ? 'auto' : nextMode;
    const nextEnvironment = networkEnvironment(environment(), { mode: environmentMode,
      url, subscriptionProxy, directHosts: bypassHosts, kimiDirect: kimiProxy });
    applyEnvironment(nextEnvironment);
    appliedEnvironment = proxyFingerprint(nextEnvironment);
    // The environment is the cross-runtime contract. Record exactly what was
    // installed so an external edit can be distinguished from a fresh start.
    saveConfig({ ...(persist ? { network: { mode: requested } } : {}), downloadProxy: { mode: url ? 'proxy' : 'direct', url } });
    schedule(nextMode === 'system' && requested !== 'auto' ? 4000 : 60000);
    return state();
  }
  // A selected system proxy that cannot reach the internet is downgraded to
  // "prefer direct": direct connectivity is tried first, so work resumes
  // immediately, while the proxy stays in the chain for hosts only it serves.
  // The user is told through onHealthChange and must investigate the cause.
  async function checkHealth() {
    if (closed || mode() !== 'system' || !detected.url) return state();
    const result = await healthCheckImpl(detected.url, { url: probeUrl });
    if (closed) return state();
    if (result.direct && !result.proxy && !degraded) {
      degraded = true;
      await apply('prefer-direct');
      onHealthChange({ degraded: true, proxy: detected.url, state: state() });
    } else if (degraded && result.proxy) {
      degraded = false;
      // Restore the stored choice so the chain matches the proxy in use now;
      // the bridge built for the broken proxy must not outlive it.
      await apply(mode());
      onHealthChange({ degraded: false, proxy: detected.url, state: state() });
    }
    return state();
  }
  function enqueue(run) {
    const result = queue.then(run, run);
    queue = result.catch(() => {});
    return result;
  }
  function verify() {
    const saved = loadConfig().downloadProxy || {};
    const env = environment() || {};
    const configuredMode = mode();
    let expected = saved.mode === 'proxy' ? String(saved.url || '') : '';
    if (configuredMode === 'direct') expected = '';
    else if (configuredMode === 'system' && !degraded) expected = detected.url || '';
    const http = String(env.HTTP_PROXY || '');
    const https = String(env.HTTPS_PROXY || '');
    const proxySetting = String(env.CAMELLIA_NETWORK_PROXY || '');
    const noProxy = String(env.NO_PROXY || env.no_proxy || '');
    const consistent = matchingProxyUrl(http, expected) && matchingProxyUrl(https, expected)
      && matchingProxyUrl(proxySetting, expected)
      && noProxy === (expected ? 'localhost,127.0.0.1,::1' : '*')
      && sameProxyFingerprint(proxyFingerprint(env), appliedEnvironment);
    return { consistent, expected, actual: https || http };
  }
  return { state, detect, checkHealth, testConnectivity, verify,
    close() { closed = true; clearTimeout(monitor); bridges.forEach(bridge => bridge.close()); },
    initialize() { return apply(mode(), false, true); },
    reapply() {
      if (closed) return Promise.reject(new Error('Network settings are closed'));
      return enqueue(() => { degraded = false; return apply(mode(), false, true); });
    },
    save(value) {
      // An explicit choice supersedes an automatic downgrade: the new setting
      // is applied as chosen and the health monitor re-probes it from scratch.
      return enqueue(() => { degraded = false; return apply(value?.mode, true); });
    } };
}
module.exports = { detectedProxy, networkEnvironment, subscriptionEnvironment, createNetworkSettings, healthCheck, probeTarget, PROXY_KEYS };
