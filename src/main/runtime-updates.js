'use strict';

// User-initiated version checks and upgrades for the five harness runtimes.
// npm engines update the installation selected by locate(). Kimi validates
// its ACP adapter in a separate installation before swapping it in. Antigravity in
// API mode upgrades its Python SDK through the bundled uv installer; in
// Google subscription mode the CLI uses Google's SHA-512 release manifest and
// keeps the previous executable available for rollback.

const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const patchDsh = require('../../integrations/dsh/patch.cjs');
const { createDownloadConnection, chooseDownloadConnection } = require('./download-network');
const { upgradePythonRuntime } = require('./python-runtime');
const { locateRuntime } = require('./runtime-manager');
const { latestAntigravityCli, upgradeAntigravityCli, manifestUrl, MAX_VERIFIED_CLI_VERSION } = require('./antigravity-cli-release');
const { verifyKimiRuntime } = require('./kimi-runtime-check');

const REGISTRY_TIMEOUT = 30000;
const REGISTRY_ATTEMPTS = 3;
const REGISTRY_RETRY_DELAY = 250;
const TRANSIENT_REGISTRY_CODES = new Set(['ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTDOWN',
  'EHOSTUNREACH', 'EAI_AGAIN', 'ENETDOWN', 'ENETUNREACH', 'ENOTFOUND', 'EPIPE', 'ETIMEDOUT']);

// Semver-ish comparison: numeric core first, then release-outranks-prerelease.
function compareVersions(a, b) {
  const parts = value => {
    const [core, ...rest] = String(value ?? '').trim().replace(/^v/i, '').split('-');
    return { nums: core.split('.').map(part => parseInt(part, 10) || 0), pre: rest.join('-') };
  };
  const x = parts(a), y = parts(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const delta = (x.nums[i] || 0) - (y.nums[i] || 0);
    if (delta) return delta < 0 ? -1 : 1;
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre < y.pre ? -1 : 1;
}

function registryRoutes(settings) {
  const routes = [{ route: settings?.mode === 'proxy' ? 'proxy' : settings ? 'direct' : 'environment', settings }];
  if (settings?.mode === 'proxy') routes.push({ route: 'direct', settings: { mode: 'direct', url: '' } });
  return routes;
}

function retryableRegistryError(error) {
  if (typeof error?.retryable === 'boolean') return error.retryable;
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return false;
  const codes = new Set();
  for (let cause = error; cause; cause = cause.cause) {
    if (cause.code) codes.add(String(cause.code).toUpperCase());
  }
  return [...codes].some(code => TRANSIENT_REGISTRY_CODES.has(code) || code.startsWith('UND_ERR_'))
    || /fetch failed/i.test(error?.message || '');
}

function registryErrorText(error) {
  const codes = [];
  for (let cause = error; cause; cause = cause.cause) {
    if (cause.code && !codes.includes(cause.code)) codes.push(cause.code);
  }
  return codes.length ? `${error.message} (${codes.join(', ')})` : error.message;
}

function unverifiedAntigravityCli(engine, mode, version) {
  if (engine !== 'antigravity' || mode !== 'subscription' || !version
      || compareVersions(version, MAX_VERIFIED_CLI_VERSION) <= 0) return '';
  return `Antigravity CLI ${version} is newer than the verified ${MAX_VERIFIED_CLI_VERSION} and remains disabled until it passes the Windows ACP cancellation check.`;
}

function createRuntimeUpdates({ manager, engines, node, npm, run, downloadSettings = () => undefined, registries = {}, beforeInstall = async () => {}, onChange = () => {}, log = () => {}, cliUpgrade = upgradeAntigravityCli, chooseConnection = chooseDownloadConnection, verifyKimi = verifyKimiRuntime, createConnection = createDownloadConnection }) {
  const pending = new Map();
  const reinstalling = new Set();
  const uninstalling = new Set();
  let checked = new Map(), checking = null, checkRevision = 0;
  // An update failure outlives the transient status toast. Persist which
  // candidate was rejected and which version is still active so every window
  // can explain the failure without asking the user to repeat the update.
  const updateFailures = new Map();
  const installation = row => JSON.stringify([row.id, row.status, row.version, row.file, row.mode, Boolean(row.external)]);
  // Both windows read the same completed check. A result belongs to the exact
  // installation checked, so a path, version or connection change invalidates it.
  const state = (rows = manager.state()) => rows.map(row => {
    const cached = checked.get(row.id);
    const failure = updateFailures.get(row.id);
    return { ...row, updating: pending.has(row.id), reinstalling: reinstalling.has(row.id), uninstalling: uninstalling.has(row.id),
      updateInfo: cached?.installation === installation(row) ? cached.info : null,
      updateFailure: failure && failure.installation === installation(row) ? failure : null };
  });
  const stateAsync = async () => state(manager.stateAsync ? await manager.stateAsync() : manager.state());
  const registryUrls = {
    npm: registries.npm || (pkg => `https://registry.npmjs.org/${pkg}/latest`),
    pypi: registries.pypi || (pkg => `https://pypi.org/pypi/${pkg}/json`),
    antigravity: registries.antigravity || manifestUrl,
  };

  async function fetchJson(connection, url, signal = AbortSignal.timeout(REGISTRY_TIMEOUT)) {
    const response = await connection.fetch(url, { signal });
    if (!response.ok) {
      await response.body.cancel();
      const error = new Error(`Registry request failed (HTTP ${response.status})`);
      error.retryable = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
      throw error;
    }
    return response.json();
  }

  function pythonProbeUrl(data, latest, fallback) {
    const files = Array.isArray(data.urls) ? data.urls : data.releases?.[latest] || [];
    return files.filter(file => typeof file?.url === 'string' && /^https?:\/\//.test(file.url))
      .sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0))[0]?.url || fallback;
  }

  async function resolveLatest(connection, engine, mode, signal) {
    if (engines[engine].type === 'python') {
      if (mode === 'subscription') {
        const release = await latestAntigravityCli(connection, { url: registryUrls.antigravity(), signal });
        return { latest: release.version, release, probeUrl: release.url };
      }
      const registryUrl = registryUrls.pypi('google-antigravity');
      const data = await fetchJson(connection, registryUrl, signal);
      const latest = data.info?.version || null;
      return { latest, probeUrl: pythonProbeUrl(data, latest, registryUrl) };
    }
    const registryUrl = registryUrls.npm(engines[engine].package);
    const data = await fetchJson(connection, registryUrl, signal);
    return { latest: data.version || null, probeUrl: data.dist?.tarball || registryUrl };
  }

  async function resolveWithRecovery(engine, mode, routes, connectionFor, signal) {
    let lastError;
    for (let routeIndex = 0; routeIndex < routes.length; routeIndex++) {
      const route = routes[routeIndex];
      const attempts = engine === 'antigravity' && mode === 'subscription' ? 1 : REGISTRY_ATTEMPTS;
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (signal.aborted) throw lastError || signal.reason;
        try {
          return await resolveLatest(await connectionFor(route), engine, mode, signal);
        } catch (error) {
          lastError = error;
          if (!retryableRegistryError(error) || signal.aborted) throw error;
          if (attempt + 1 < attempts) {
            try { await delay(REGISTRY_RETRY_DELAY * (attempt + 1), null, { signal }); }
            catch { throw lastError; }
          }
        }
      }
      if (routeIndex + 1 < routes.length) {
        log(`runtime update check ${engine}: ${route.route} route failed (${registryErrorText(lastError)}); trying ${routes[routeIndex + 1].route}`);
      }
    }
    throw lastError;
  }

  function registrySession(settings) {
    const routes = registryRoutes(settings);
    const connections = new Map();
    const connectionFor = route => {
      if (!connections.has(route.route)) connections.set(route.route, createConnection(route.settings));
      return connections.get(route.route);
    };
    return {
      routes,
      connectionFor,
      signal: AbortSignal.timeout(REGISTRY_TIMEOUT),
      close: () => Promise.all([...connections.values()].map(connection => connection.close())),
    };
  }

  // Windows can briefly keep a directory handle after a child process exits.
  // Retry only the transient sharing/access errors; never hide a real failure.
  async function renameWithRetry(from, to, attempts = 11) {
    for (let attempt = 0; ; attempt++) {
      try { return fs.renameSync(from, to); }
      catch (error) {
        if (!['EBUSY', 'EPERM', 'EACCES'].includes(error.code) || attempt + 1 >= attempts) throw error;
        await delay(100 * Math.min(attempt + 1, 5));
      }
    }
  }

  function check() {
    const rows = manager.state().map(row => ({ ...row }));
    const signature = JSON.stringify(rows.map(installation));
    if (checking?.signature === signature) return checking.task;
    const revision = ++checkRevision;
    const task = Promise.resolve().then(async () => {
      const current = manager.stateAsync ? await manager.stateAsync() : rows;
      return performCheck(current, revision);
    }).finally(() => {
      if (checking?.task === task) checking = null;
    });
    checking = { signature, task };
    return task;
  }

  async function performCheck(rows, revision) {
    const registry = registrySession(downloadSettings());
    try {
      registry.connectionFor(registry.routes[0]);
      const results = await Promise.all(rows.map(async row => {
        const base = { id: row.id, name: row.name, mode: row.mode, external: Boolean(row.external), installed: row.status === 'ready' ? row.version || null : null, latest: null, updateAvailable: false, checkable: true, error: null };
        if (row.external) return { ...base, checkable: false };
        try {
          const { latest } = await resolveWithRecovery(row.id, row.mode, registry.routes, registry.connectionFor, registry.signal);
          const blocked = unverifiedAntigravityCli(row.id, row.mode, latest);
          return { ...base, latest, updateAvailable: !blocked && Boolean(base.installed && latest && compareVersions(latest, base.installed) > 0),
            ...(blocked ? { error: blocked } : {}) };
        } catch (error) {
          log(`runtime update check failed for ${row.id}: ${registryErrorText(error)}`);
          return { ...base, error: registryErrorText(error) };
        }
      }));
      // An older in-flight check must not replace a newer installation's check.
      if (revision === checkRevision) {
        checked = new Map(results.map((info, index) => [info.id, { info, installation: installation(rows[index]) }]));
        onChange(state());
      }
      return results;
    } finally {
      await registry.close();
    }
  }

  function schedule(engine, operation, action) {
    if (!engines[engine]) return Promise.reject(new Error('Unknown engine'));
    if (pending.has(engine)) return pending.get(engine).operation === operation ? pending.get(engine).task
      : Promise.reject(new Error('Wait for the runtime update to finish'));
    if (operation === 'reinstall') reinstalling.add(engine);
    if (operation === 'uninstall') uninstalling.add(engine);
    const task = Promise.resolve().then(action).finally(() => {
      pending.delete(engine);
      reinstalling.delete(engine);
      uninstalling.delete(engine);
      onChange(state());
    });
    pending.set(engine, { task, operation });
    onChange(state());
    return task;
  }
  const failureKind = error => {
    const message = String(error?.message || '');
    if (/compatibility check|adapter could not be applied|newer than the verified/i.test(message)) return 'incompatible';
    if (retryableRegistryError(error)) return 'network';
    return 'unknown';
  };
  const update = engine => {
    const row = manager.state().find(item => item.id === engine);
    let candidate = null, completed = false;
    const task = schedule(engine, 'update', async () => {
      try {
        return await perform(engine, value => { candidate = value; }, () => {
          updateFailures.delete(engine);
          completed = true;
        });
      } catch (error) {
        // Record the rejected candidate against the installation that is
        // still active. A later path, mode or version change invalidates it.
        if (row && !completed) updateFailures.set(engine, {
          installation: installation(row),
          engine,
          from: row.version || null,
          attempted: candidate?.to || null,
          kind: failureKind(error),
          error: error.message,
        });
        throw error;
      }
    });
    return task;
  };
  function uninstall(engine, plan) {
    return schedule(engine, 'uninstall', async () => {
      updateFailures.delete(engine);
      const restore = await beforeInstall(engine, 'uninstall');
      try {
        await manager.uninstall(engine, plan);
        checked.delete(engine);
        return { ok: true, engine, mode: plan.mode };
      } catch (error) {
        let available = false;
        try { available = Boolean(manager.locate(engine, plan.mode)); } catch { /* A partial removal may leave a stale custom path. */ }
        if (available && typeof restore === 'function') {
          try { await restore({ updated: false, error }); }
          catch (restoreError) { throw new AggregateError([error, restoreError], `${error.message}; ${restoreError.message}`); }
        }
        throw error;
      }
    });
  }
  function reinstall(engine, expected) {
    return schedule(engine, 'reinstall', async () => {
      updateFailures.delete(engine);
      const plan = expected || manager.reinstallPlan(engine);
      const restore = await beforeInstall(engine);
      let result, installError;
      try {
        const runtime = await manager.reinstall(engine, plan);
        result = { ok: true, engine, from: plan.version, to: runtime.version, changed: true, runtime, restartRequired: false, restarting: false };
      } catch (error) { installError = error; }
      try { if (typeof restore === 'function') await restore({ updated: Boolean(result), error: installError }); }
      catch (error) {
        if (installError) throw new AggregateError([installError, error], `${installError.message}; ${engines[engine].name} could not restart: ${error.message}`);
        throw new Error(`${engines[engine].name} reinstalled with Camellia, but could not restart: ${error.message}`, { cause: error });
      }
      if (installError) throw installError;
      return result;
    });
  }

  async function perform(engine, onCandidate = () => {}, onSuccess = () => {}) {
    const found = await locateRuntime(manager, engine);
    if (!found) throw new Error('Download this engine before updating it');
    if (found.external) throw new Error('This CLI is installed outside Camellia. Update it using its original installer.');
    const settings = downloadSettings();
    const registry = registrySession(settings);
    let resolved;
    try {
      registry.connectionFor(registry.routes[0]);
      resolved = await resolveWithRecovery(engine, found.mode, registry.routes, registry.connectionFor, registry.signal);
    } finally {
      await registry.close();
    }
    const { latest, release: cliRelease } = resolved;
    if (!latest) throw new Error('Could not determine the latest version');
    const blocked = unverifiedAntigravityCli(engine, found.mode, latest);
    if (blocked) throw new Error(blocked);
    if (compareVersions(latest, found.version) <= 0) {
      onSuccess();
      return { ok: true, engine, from: found.version, to: found.version, changed: false, restartRequired: false, restarting: false };
    }
    onCandidate({ from: found.version, to: latest });
    let choice;
    try {
      choice = await chooseConnection(settings, { probeUrl: resolved.probeUrl, log });
    } catch (error) {
      log(`runtime update ${engine}: download speed test failed: ${error.message}`);
      choice = { connection: createDownloadConnection(settings), route: 'configured', results: [] };
    }
    const connection = choice.connection;
    let staging, keepBackup = false;
    try {
      log(`runtime update ${engine}: using the ${choice.route} download connection`);
      if (engine === 'kimi') {
        staging = fs.mkdtempSync(path.join(path.dirname(found.dir), '.kimi-update-'));
        const candidate = path.join(staging, 'candidate');
        fs.cpSync(found.dir, candidate, { recursive: true, filter: source => source !== path.join(found.dir, 'node_modules') });
        await upgradeNpmRuntime(engine, candidate, connection, latest);
        try {
          await verifyKimi({ node, runtime: path.join(candidate, 'node_modules', engines.kimi.package, engines.kimi.entry),
            version: latest });
        } catch (error) {
          throw new Error(`Kimi v${latest} failed the compatibility check. Kept v${found.version}. ${error.message}`, { cause: error });
        }
      }
      const restore = await beforeInstall(engine);
      let result, updateError;
      try {
        if (staging) {
          const backup = path.join(staging, 'previous');
          const candidate = path.join(staging, 'candidate');
          const current = await locateRuntime(manager, engine);
          if (current?.dir !== found.dir || current.version !== found.version)
            throw new Error('The installed Kimi runtime changed during verification. Check for updates again.');
          await renameWithRetry(found.dir, backup);
          let activated = false;
          try {
            await renameWithRetry(candidate, found.dir);
            activated = true;
            if ((await locateRuntime(manager, engine))?.version !== latest) throw new Error(`The update to v${latest} could not be activated.`);
          } catch (error) {
            try {
              if (activated) await renameWithRetry(found.dir, candidate);
              await renameWithRetry(backup, found.dir);
            } catch (rollbackError) {
              keepBackup = true;
              throw new AggregateError([error, rollbackError], `Kimi update rollback failed. The previous installation is at ${backup}.`);
            }
            throw error;
          }
        } else if (cliRelease) {
          await cliUpgrade({ dir: found.dir, release: cliRelease, connection, run, report: message => log(message) });
        } else if (engines[engine].type === 'python') {
          await upgradePythonRuntime({ dir: found.dir, run, connection, sdk: latest, report: () => {},
            python: manager.pythonSelection?.() });
        }
        else await upgradeNpmRuntime(engine, found.dir, connection, latest);
        const updated = await locateRuntime(manager, engine);
        if (!updated || compareVersions(updated.version, latest) !== 0) throw new Error(`The update to v${latest} did not complete. Please retry.`);
        result = { ok: true, engine, from: found.version, to: latest, changed: true, restartRequired: false, restarting: false };
      } catch (error) { updateError = error; }
      try { if (typeof restore === 'function') await restore({ updated: Boolean(result), error: updateError }); }
      catch (error) {
        if (updateError) throw new AggregateError([updateError, error], `${updateError.message}; ${engines[engine].name} could not restart: ${error.message}`);
        throw new Error(`${engines[engine].name} updated to v${latest}, but could not restart: ${error.message}`, { cause: error });
      }
      if (updateError) throw updateError;
      onSuccess();
      return result;
    } finally {
      try { await connection.close(); }
      finally {
        if (staging && !keepBackup) {
          try { await fs.promises.rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
          catch (error) { log(`Kimi update staging cleanup failed: ${error.message}`); }
        }
      }
    }
  }

  async function upgradeNpmRuntime(engine, dir, connection, latest) {
    if (!node || !npm) throw new Error('Node.js/npm not found. Install Node.js 22.19+ (or 24.22.3+ for DSH 0.3) and retry.');
    // npm 11 can reject a valid prefix containing a symlink (including macOS
    // /var -> /private/var). Install from the physical path, as the initial
    // runtime installation does.
    const installDir = fs.realpathSync.native(dir);
    const args = [npm, 'install', '--prefix', installDir, '--save-exact', `${engines[engine].package}@${latest}`, '--no-audit', '--no-fund'];
    if (engine === 'kimi') args.push('--omit=optional', '--ignore-scripts');
    await run(node, args, { cwd: installDir, env: { ...connection.env,
      ...(engine === 'grok' ? { GROK_HOME: path.join(installDir, '.grok') } : {}),
      PATH: path.dirname(node) + path.delimiter + process.env.PATH } });
    if (engine === 'dsh') patchDsh(dir);
  }

  return { check, update, reinstall, uninstall, state, stateAsync, isUpdating: engine => pending.has(engine) };
}

module.exports = { compareVersions, createRuntimeUpdates };
