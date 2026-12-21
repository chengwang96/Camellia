'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const patchDsh = require('../../integrations/dsh/patch.cjs');
const { locatePythonRuntime, installPythonRuntime, globalPythonEnvironment, detectSystemPythonAsync, detectSystemPythonCached } = require('./python-runtime');
const { createDownloadConnection } = require('./download-network');
const { locateAntigravityCliAsync, locateAntigravityCliCached, installAntigravityCli, checkedAntigravityCliVersionAsync, checkedAntigravityCliVersionCached, checkedAntigravityCliError } = require('./antigravity-cli-runtime');
const { createLocalRuntimeDiscovery } = require('./local-runtimes');
const { checkRuntimeFile, validateRuntimePath, validatePythonPath } = require('./custom-runtimes');
const { runtimeRemovalPlan, removeRuntime } = require('./runtime-removal');
const { writeText } = require('../shared/json-store');

// Python is not an engine runtime: one interpreter is shared by every harness
// and is stored as its own top-level setting.
const PYTHON_KEY = 'python';
// Fast runtime reads consult cached probes. Full executable validation runs
// asynchronously and is shared by identical file versions.
const pythonCache = new Map();

const ENGINES = {
  // The official wrapper installs the native binary at this path on every OS.
  claude: { name: 'Claude Code', package: '@anthropic-ai/claude-code', entry: 'bin/claude.exe' },
  codex: { name: 'Codex CLI', package: '@openai/codex' },
  // DSH is a microkernel plus ~240 sibling plugin packages, so its entry file
  // can survive while a wiped install leaves most companions as empty
  // directories. Require one companion to tell a real install from a shell.
  dsh: { name: 'DeepSeek Harness', package: '@deepseek-ai/dsh', entry: 'lib/bin.js',
    requires: ['node_modules/@deepseek-ai/dsh-app-boot/package.json'] },
  kimi: { name: 'Kimi Code', package: '@moonshot-ai/kimi-code', entry: 'dist/main.mjs' },
  grok: { name: 'Grok Build', package: '@xai-official/grok', entry: '.grok/bin/grok' },
  antigravity: { name: 'Antigravity', type: 'python' },
};
// Except for Antigravity, both connections use the same executable and files.
const runtimeKey = (engine, mode) => engine === 'antigravity' && mode === 'subscription' ? 'antigravity-cli' : engine;

function run(exe, args, options = {}, onOutput = () => {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { ...options, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let head = '', tail = '', length = 0;
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => {
      const text = String(data);
      length += text.length;
      const remaining = 4000 - head.length;
      head += text.slice(0, remaining);
      tail = (tail + text.slice(remaining)).slice(-4000);
      onOutput(text);
    });
    child.once('error', reject);
    child.once('close', code => {
      const output = head + (length > 8000 ? '\n…\n' : '') + tail;
      code === 0 ? resolve() : reject(new Error(`Installation failed (${code}): ${output.trim()}`));
    });
  });
}
function createRuntimeManager({ root, installRoot, node, npm, onChange = () => {}, runCommand = run, downloadOptions = () => undefined, runtimeMode = () => 'api', platform = process.platform, arch = process.arch, discoverLocal = true, env = process.env, home, customPaths = () => ({}), saveCustomPaths, beforePathSave = () => {}, probe }) {
  const pending = new Map(), progress = new Map();
  const changingPaths = new Set();
  const uninstalling = new Set();
  // A second copy in the checkout, on PATH or in a shared npm prefix must
  // stay out of this profile until the user chooses to enable it again.
  const uninstallMarker = (engine, mode) => path.join(installRoot, 'runtimes', `.${runtimeKey(engine, mode)}.uninstalled`);
  const isUninstalled = (engine, mode = runtimeMode(engine)) => fs.existsSync(uninstallMarker(engine, mode));
  const clearUninstallMarker = (engine, mode) => fs.rmSync(uninstallMarker(engine, mode), { force: true });
  const locateLocal = createLocalRuntimeDiscovery({ engines: ENGINES, node, platform, arch, env, home });
  const managedPackages = () => path.join(installRoot, 'runtimes', 'antigravity', 'packages');
  // Saving an interpreter is explicit; an unset choice falls back to the first
  // usable Python 3 on PATH so installs and launches work without configuration.
  const pythonSelection = () => {
    const saved = customPaths()[PYTHON_KEY];
    if (saved?.file) return { ...saved, source: 'Custom local path', configured: true };
    // Auto-detection is part of local discovery: profiles that opt out of
    // scanning for local CLIs must not probe the machine for Python either.
    return discoverLocal ? detectSystemPythonCached({ platform, env, home, cache: pythonCache }) : null;
  };
  const pythonSelectionAsync = async () => {
    const saved = customPaths()[PYTHON_KEY];
    if (saved?.file) return { ...saved, source: 'Custom local path', configured: true };
    return discoverLocal ? detectSystemPythonAsync({ platform, env, home, cache: pythonCache }) : null;
  };
  const entry = (dir, engine) => {
    if (engine === 'codex') {
      const cpu = { x64: 'x86_64', arm64: 'aarch64' }[arch];
      const suffix = { win32: 'pc-windows-msvc', darwin: 'apple-darwin', linux: 'unknown-linux-musl' }[platform];
      if (!cpu || !suffix) throw new Error('Unsupported Codex runtime platform');
      return path.join(dir, 'node_modules', '@openai', `codex-${platform}-${arch}`, 'vendor', `${cpu}-${suffix}`, 'bin', platform === 'win32' ? 'codex.exe' : 'codex');
    }
    const relative = ENGINES[engine].entry;
    if (engine === 'grok') {
      // Grok 1.0.116+ extracts the native executable beside the npm package
      // for a local install; older releases wrote it under the isolated GROK_HOME.
      const suffix = platform === 'win32' ? '.exe' : '';
      const local = path.join(dir, 'node_modules', ENGINES[engine].package, 'bin', 'grok-native' + suffix);
      const legacy = path.join(dir, relative + suffix);
      return fs.existsSync(local) || !fs.existsSync(legacy) ? local : legacy;
    }
    return path.join(dir, 'node_modules', ENGINES[engine].package, relative);
  };
  // Antigravity consumes a runtime only in Google subscription mode; API mode
  // runs on the shared Python interpreter instead.
  const usesCustomPath = (engine, mode) => engine !== 'antigravity' || mode === 'subscription';
  function locateIn(dir, engine, mode) {
    if (ENGINES[engine].type === 'python') return (mode === 'subscription' ? locateAntigravityCliCached
      : runtimeDir => locatePythonRuntime(runtimeDir, pythonSelection()))(dir);
    const file = entry(dir, engine);
    const complete = (ENGINES[engine].requires || []).every(relative => fs.existsSync(path.join(dir, relative)));
    if (!fs.existsSync(file) || !complete) return null;
    return { file, dir, version: JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', ENGINES[engine].package, 'package.json'))).version };
  }
  function locate(engine, mode = runtimeMode(engine)) {
    if (!Object.hasOwn(ENGINES, engine)) throw new Error("Unknown engine");
    if (isUninstalled(engine, mode)) return null;
    const custom = usesCustomPath(engine, mode) ? customPaths()[engine] : null;
    if (custom?.file) {
      checkRuntimeFile(custom.file, platform);
      // Older releases accepted any executable with a version number. Recheck
      // saved CLI paths after restart or file changes before declaring Ready.
      const version = engine === 'antigravity' ? checkedAntigravityCliVersionCached(custom.file) || custom.version : custom.version;
      if (engine === 'antigravity') {
        const failure = checkedAntigravityCliError(custom.file);
        if (failure) throw failure;
      }
      return { ...custom, version, dir: path.dirname(custom.file), external: true, custom: true, mode, source: 'Custom local path' };
    }
    for (const [base, source] of [[installRoot, "Installed by Camellia"], [root, "Available locally"]]) {
      const found = locateIn(path.join(base, 'runtimes', engine), engine, mode);
      if (found) return { ...found, source };
    }
    return discoverLocal ? locateLocal.cached(engine, mode) : null;
  }
  async function locateAsync(engine, mode = runtimeMode(engine)) {
    if (!Object.hasOwn(ENGINES, engine)) throw new Error('Unknown runtime');
    if (isUninstalled(engine, mode)) return null;
    const found = await findRuntimeAsync(engine, mode);
    // A version probe can finish after the user uninstalls the engine.
    return isUninstalled(engine, mode) ? null : found;
  }
  async function findRuntimeAsync(engine, mode) {
    const custom = usesCustomPath(engine, mode) ? customPaths()[engine] : null;
    if (custom?.file) {
      checkRuntimeFile(custom.file, platform);
      const version = engine === 'antigravity' ? await checkedAntigravityCliVersionAsync(custom.file, env) : custom.version;
      return { ...custom, version, dir: path.dirname(custom.file), external: true, custom: true, mode, source: 'Custom local path' };
    }
    for (const [base, source] of [[installRoot, 'Installed by Camellia'], [root, 'Available locally']]) {
      const dir = path.join(base, 'runtimes', engine);
      let found;
      if (ENGINES[engine].type === 'python') {
        found = mode === 'subscription' ? await locateAntigravityCliAsync(dir)
          : locatePythonRuntime(dir, await pythonSelectionAsync());
        if (found) found = { ...found };
      } else found = locateIn(dir, engine, mode);
      if (found) return { ...found, source };
    }
    return discoverLocal ? locateLocal.async(engine, mode) : null;
  }
  function runtimeState(id, engine, mode) {
    const customPath = usesCustomPath(id, mode) ? customPaths()[id]?.file || '' : '';
    const paths = Object.fromEntries(['api', 'subscription'].map(connection =>
      [connection, usesCustomPath(id, connection) ? customPaths()[id]?.file || '' : '']));
    try {
      const found = locate(id, mode);
      return { id, name: engine.name, mode, customPath, paths, ...found, status: found ? 'ready' : 'missing', ...progress.get(runtimeKey(id, mode)) };
    } catch (error) { return { id, name: engine.name, mode, customPath, paths, external: Boolean(customPath), status: 'error', message: error.message }; }
  }
  function state() {
    return Object.entries(ENGINES).map(([id, engine]) => {
      const mode = runtimeMode(id), row = runtimeState(id, engine, mode);
      // The CLI path is configurable even when the last conversation used API
      // mode. Report its actual status instead of showing the API interpreter
      // as the result of saving or detecting a subscription CLI.
      if (id === 'antigravity') row.subscriptionRuntime = mode === 'subscription' ? { ...row } : runtimeState(id, engine, 'subscription');
      return row;
    });
  }
  async function stateAsync() {
    const rows = await Promise.all(Object.entries(ENGINES).map(async ([id, engine]) => {
      const mode = runtimeMode(id);
      const runtimeStateAsync = async connection => {
        const customPath = usesCustomPath(id, connection) ? customPaths()[id]?.file || '' : '';
        try {
          const found = await locateAsync(id, connection);
          return { id, name: engine.name, mode: connection, customPath,
            paths: Object.fromEntries(['api', 'subscription'].map(value => [value, usesCustomPath(id, value) ? customPaths()[id]?.file || '' : ''])),
            ...found, status: found ? 'ready' : 'missing', ...progress.get(runtimeKey(id, connection)) };
        } catch (error) {
          return { id, name: engine.name, mode: connection, customPath,
            paths: Object.fromEntries(['api', 'subscription'].map(value => [value, usesCustomPath(id, value) ? customPaths()[id]?.file || '' : ''])),
            external: Boolean(customPath), status: 'error', message: error.message };
        }
      };
      const row = await runtimeStateAsync(mode);
      if (id === 'antigravity') row.subscriptionRuntime = mode === 'subscription' ? { ...row } : await runtimeStateAsync('subscription');
      return row;
    }));
    // Waiting for another engine's probe can outlive this engine's uninstall.
    const current = row => isUninstalled(row.id, row.mode) ? runtimeState(row.id, ENGINES[row.id], row.mode) : row;
    return rows.map(row => row.subscriptionRuntime
      ? { ...current(row), subscriptionRuntime: current(row.subscriptionRuntime) } : current(row));
  }
  function report(engine, mode, value) { progress.set(runtimeKey(engine, mode), value); onChange(state()); }
  async function install(engine, mode, options) {
    const connection = createDownloadConnection(options);
    const source = path.join(root, 'runtimes', engine);
    const dir = path.join(installRoot, 'runtimes', engine);
    let cleanupWarning;
    const update = value => report(engine, mode, value);
    update({ status: 'installing', message: engine === 'antigravity' ? `Preparing the official Antigravity ${mode === 'subscription' ? 'CLI' : 'SDK'}…` : "Preparing runtime from the official npm package…" });
    try {
      if (ENGINES[engine].type === 'python') {
        const installer = mode === 'subscription' ? installAntigravityCli : installPythonRuntime;
        const found = await installer({ source, dir, run: runCommand, connection, python: pythonSelection(),
          report: message => update({ status: 'installing', message }) });
        if (!found) throw new Error('Installation did not produce an executable. Please retry.');
        clearUninstallMarker(engine, mode);
        update({ status: 'ready', message: 'Ready' });
        return found;
      }
      if (!node || !npm) throw new Error("Node.js/npm not found. Install Node.js 22.19+ (or 24.22.3+ for DSH 0.3) and retry.");
      // Build in a sibling staging directory instead of in place. `npm ci`
      // deletes node_modules before it installs, so an interrupted run
      // (antivirus, a cancelled download, or quitting mid-install) would
      // otherwise leave the engine as an empty directory shell that still
      // looks installed. The finished tree replaces the old one only after
      // the install completes.
      const staging = path.join(installRoot, 'runtimes', `.${engine}.staging-${randomUUID()}`);
      try {
        fs.rmSync(staging, { recursive: true, force: true });
        fs.mkdirSync(staging, { recursive: true });
        for (const name of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(source, name), path.join(staging, name));
        // npm 11 can reject a valid lockfile when the prefix contains a symlink
        // (including macOS /var -> /private/var). Install from the physical path.
        const installDir = fs.realpathSync.native(staging);
        const args = [npm, 'ci', '--prefix', installDir, '--no-audit', '--no-fund'];
        if (engine === 'kimi') args.push('--omit=optional', '--ignore-scripts');
        await runCommand(node, args, { cwd: installDir, env: { ...connection.env, ...(engine === 'grok' ? { GROK_HOME: path.join(installDir, '.grok') } : {}), PATH: path.dirname(node) + path.delimiter + process.env.PATH } });
        if (engine === 'dsh') patchDsh(staging);
        if (!locateIn(staging, engine, mode)) throw new Error('Installation did not produce an executable. Please retry.');
        // Keep the previous tree until the swap succeeds, then drop it.
        const backup = path.join(installRoot, 'runtimes', `.${engine}.old-${randomUUID()}`);
        let moved = false, activated = false;
        try {
          if (fs.existsSync(dir)) { fs.renameSync(dir, backup); moved = true; }
          fs.renameSync(staging, dir);
          activated = true;
        } catch (error) {
          if (moved && !fs.existsSync(dir)) {
            try { fs.renameSync(backup, dir); moved = false; }
            catch (rollbackError) {
              throw Object.assign(new AggregateError([error, rollbackError], `${error.message}; the previous runtime could not be restored. Backup retained at ${backup}: ${rollbackError.message}`), { backupDir: backup });
            }
          }
          throw error;
        } finally {
          if (moved && activated) {
            try { fs.rmSync(backup, { recursive: true, force: true }); }
            catch (error) { cleanupWarning = 'Installed; previous runtime cleanup is pending: ' + error.message; }
          }
        }
      } finally {
        try { fs.rmSync(staging, { recursive: true, force: true }); }
        catch (error) { cleanupWarning = 'Runtime temporary cleanup is pending: ' + error.message; }
      }
      const found = locateIn(dir, engine, mode);
      if (!found) throw new Error("Installation did not produce an executable. Please retry.");
      clearUninstallMarker(engine, mode);
      update({ status: 'ready', message: cleanupWarning || 'Ready', ...(cleanupWarning ? { warning: cleanupWarning } : {}) });
      return { ...found, source: 'Installed by Camellia' };
    } catch (e) { update({ status: 'error', message: e.message }); throw e; }
    finally { await connection.close(); }
  }
  function ensure(engine, mode = runtimeMode(engine), { explicitInstall = false } = {}) {
    if (!Object.hasOwn(ENGINES, engine) || !['api', 'subscription'].includes(mode)) return Promise.reject(new Error('Unknown runtime'));
    if (uninstalling.has(engine)) return Promise.reject(new Error('Wait for the engine uninstall to finish'));
    if (changingPaths.has(engine)) return Promise.reject(new Error('Wait for runtime path validation to finish'));
    if (!explicitInstall && isUninstalled(engine, mode))
      return Promise.reject(new Error('Download this engine in Settings → Engine Settings first.'));
    const key = runtimeKey(engine, mode);
    if (pending.has(key)) return pending.get(key);
    const task = Promise.resolve().then(() => locateAsync(engine, mode)).then(found => {
      if (found) {
        // Downloaded DSH survives application upgrades; refresh our integration
        // when it is reused so it stays in step with the installed workbench.
        if (engine === 'dsh' && !found.external) patchDsh(found.dir);
        progress.delete(key);
        return found;
      }
      return Promise.resolve().then(() => downloadOptions(engine, mode)).then(options => install(engine, mode, options));
    }).finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }
  function reinstallPlan(engine, mode = runtimeMode(engine)) {
    if (!Object.hasOwn(ENGINES, engine)) throw new Error('Unknown engine');
    if (!['api', 'subscription'].includes(mode)) throw new Error('Unknown runtime');
    const found = locate(engine, mode);
    if (!found?.external) throw new Error('This runtime is already managed by Camellia');
    if (found.custom && !saveCustomPaths) throw new Error('Custom runtime paths are unavailable');
    const runtimeDir = path.join(installRoot, 'runtimes', engine);
    const destination = ENGINES[engine].type === 'python' ? path.join(runtimeDir, 'cli') : runtimeDir;
    const removal = runtimeRemovalPlan({ engine, definition: ENGINES[engine], file: found.file, destination, platform, env, home });
    return { engine, mode, file: found.file, version: found.version, destination, removal };
  }
  function uninstallPlan(engine, mode = runtimeMode(engine)) {
    if (!Object.hasOwn(ENGINES, engine) || !['api', 'subscription'].includes(mode)) throw new Error('Unknown runtime');
    const found = locate(engine, mode);
    if (!found) throw new Error('This engine is not installed');
    const realFile = fs.realpathSync.native(found.file), stat = fs.statSync(realFile);
    const plan = { engine, mode, file: found.file, version: found.version,
      realFile, signature: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}` };
    // Only these exact engine directories belong to Camellia. Never remove a
    // containing npm prefix, personal CLI home, or the shared interpreter.
    const runtimeDir = [installRoot, root].map(base => path.join(base, 'runtimes', engine)).find(dir => {
      try {
        const physical = fs.realpathSync.native(dir), relative = path.relative(physical, realFile);
        return physical === fs.realpathSync.native(found.dir)
          || found.custom && relative && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
      } catch { return false; }
    });
    if (runtimeDir) {
      const directory = fs.realpathSync.native(runtimeDir);
      if (directory !== path.join(fs.realpathSync.native(path.dirname(runtimeDir)), engine)) throw new Error('The runtime directory points outside its installation');
      const targets = engine === 'grok' ? ['node_modules', '.grok'] : engine !== 'antigravity' ? ['node_modules']
        : mode === 'subscription' ? ['cli'] : ['packages', 'installed.json'];
      plan.targets = targets.map(name => path.join(directory, name));
      for (const target of plan.targets) {
        if (!fs.existsSync(target)) continue;
        if (fs.lstatSync(target).isSymbolicLink()) throw new Error('The runtime directory points outside its installation');
        const relative = path.relative(directory, fs.realpathSync.native(target));
        if (!relative || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('The runtime directory points outside its installation');
        const python = customPaths()[PYTHON_KEY]?.file;
        if (python) {
          const protectedFile = fs.existsSync(python) ? fs.realpathSync.native(python) : path.resolve(python);
          const overlap = path.relative(target, protectedFile);
          if (!overlap || !overlap.startsWith('..' + path.sep) && !path.isAbsolute(overlap)) throw new Error('This installation contains the shared Python interpreter');
        }
      }
      if (!(engine === 'antigravity' && mode === 'api') && !plan.targets.some(target => {
        const relative = path.relative(target, realFile);
        return relative && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
      })) throw new Error('Could not identify this CLI installation');
    } else {
      plan.removal = runtimeRemovalPlan({ engine, definition: ENGINES[engine], file: found.file,
        destination: path.join(installRoot, 'runtimes', engine), platform, env, home });
      if (plan.removal.kind === 'replacement') throw new Error('Could not identify this CLI installation');
    }
    if (found.custom && !saveCustomPaths) throw new Error('Custom runtime paths are unavailable');
    return plan;
  }
  function uninstall(engine, expected) {
    if (changingPaths.size || pending.size) return Promise.reject(new Error('Wait for runtime installation or path validation to finish'));
    const plan = uninstallPlan(engine, expected?.mode), key = runtimeKey(engine, plan.mode);
    if (!expected || JSON.stringify(plan) !== JSON.stringify(expected)) return Promise.reject(new Error('The runtime path changed. Review the installation before uninstalling.'));
    const task = Promise.resolve().then(async () => {
      // Recheck after idle sessions have stopped and immediately before removal.
      if (JSON.stringify(uninstallPlan(engine, plan.mode)) !== JSON.stringify(plan)) throw new Error('The runtime path changed. Review the installation before uninstalling.');
      let recorded = false;
      try {
        // Persist the user's choice before touching the installation. A
        // failed removal rolls it back so the surviving runtime can be used.
        writeText(uninstallMarker(engine, plan.mode), '');
        recorded = true;
        report(engine, plan.mode, { status: 'uninstalling', message: 'Uninstalling…' });
        if (plan.targets) {
          // DSH owns hundreds of sibling packages. Removing that tree
          // synchronously blocks every window and IPC call in the main process.
          for (const target of plan.targets) await fs.promises.rm(target, { recursive: true, force: true });
        } else await removeRuntime(plan.removal, { node, npm, run: runCommand, env });
        if (customPaths()[engine]?.file === plan.file) {
          const paths = { ...customPaths() }; delete paths[engine]; saveCustomPaths(paths);
        }
        return { engine, mode: plan.mode };
      } catch (error) {
        if (recorded) {
          try { clearUninstallMarker(engine, plan.mode); }
          catch (rollbackError) {
            throw new AggregateError([error, rollbackError], `${error.message}; could not restore runtime discovery: ${rollbackError.message}`);
          }
        }
        throw error;
      } finally { progress.delete(key); onChange(state()); }
    }).finally(() => { pending.delete(key); uninstalling.delete(engine); });
    uninstalling.add(engine);
    pending.set(key, task);
    return task;
  }
  function reinstall(engine, expected) {
    if (uninstalling.has(engine)) return Promise.reject(new Error('Wait for the engine uninstall to finish'));
    if (changingPaths.has(engine)) return Promise.reject(new Error('Wait for runtime path validation to finish'));
    const plan = reinstallPlan(engine, expected?.mode), key = runtimeKey(engine, plan.mode);
    if (pending.has(key)) return Promise.reject(new Error('Wait for the runtime download to finish'));
    const matches = previous => previous.file === plan.file && previous.mode === plan.mode
      && previous.removal.realFile === plan.removal.realFile && previous.removal.signature === plan.removal.signature;
    if (expected && !matches(expected)) {
      return Promise.reject(new Error('The runtime path changed. Retry the reinstall.'));
    }
    const task = Promise.resolve().then(() => downloadOptions(engine, plan.mode)).then(async options => {
      const connection = createDownloadConnection(options);
      const source = path.join(root, 'runtimes', engine), dir = plan.destination;
      const staging = path.join(installRoot, 'runtimes', `.${engine}.staging-${randomUUID()}`);
      const backup = path.join(installRoot, 'runtimes', `.${engine}.old-${randomUUID()}`);
      let moved = false, activated = false, committed = false, pathSaved = false, previousPath;
      let installedRuntime, failure;
      report(engine, plan.mode, { status: 'installing', message: 'Reinstalling with Camellia…' });
      try {
        fs.mkdirSync(staging, { recursive: true });
        if (ENGINES[engine].type === 'python') {
          await installAntigravityCli({ source, dir: staging, connection, run: runCommand,
            report: message => report(engine, plan.mode, { status: 'installing', message }) });
        } else {
          if (!node || !npm) throw new Error('Node.js/npm not found. Install Node.js 22.19+ (or 24.22.3+ for DSH 0.3) and retry.');
          for (const name of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(source, name), path.join(staging, name));
          const installDir = fs.realpathSync.native(staging);
          const args = [npm, 'ci', '--prefix', installDir, '--no-audit', '--no-fund'];
          if (engine === 'kimi') args.push('--omit=optional', '--ignore-scripts');
          await runCommand(node, args, { cwd: installDir, env: { ...connection.env, ...(engine === 'grok' ? { GROK_HOME: path.join(installDir, '.grok') } : {}), PATH: path.dirname(node) + path.delimiter + (env.PATH || env.Path || '') } });
          if (engine === 'dsh') patchDsh(staging);
        }
        const prepared = locateIn(staging, engine, plan.mode);
        if (!prepared) throw new Error('Installation did not produce an executable. Please retry.');
        const checked = await validateRuntimePath({ engine, mode: plan.mode, file: prepared.file, node, locateLocal, platform, probe,
          env: engine === 'antigravity' ? { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } : env });
        if (checked.version !== prepared.version) throw new Error('The reinstalled CLI version could not be verified');
        const current = reinstallPlan(engine, plan.mode);
        if (!matches(current)) {
          throw new Error('The runtime path changed. Retry the reinstall.');
        }
        // Keep both the external CLI and any previous managed copy until the
        // staged executable has passed its version probe.
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        if (fs.existsSync(dir)) { fs.renameSync(dir, backup); moved = true; }
        fs.renameSync(ENGINES[engine].type === 'python' ? path.join(staging, 'cli') : staging, dir); activated = true;
        previousPath = customPaths()[engine];
        if (previousPath) {
          const paths = { ...customPaths() }; delete paths[engine]; saveCustomPaths(paths); pathSaved = true;
        }
        const found = locate(engine, plan.mode);
        if (!found || found.external || path.resolve(found.dir) !== path.resolve(installRoot, 'runtimes', engine)) throw new Error('Could not activate the Camellia-managed runtime');
        installedRuntime = found;
        try {
          await removeRuntime(plan.removal, { node, npm, run: runCommand,
            env: { ...connection.env, PATH: (node ? path.dirname(node) + path.delimiter : '') + (env.PATH || env.Path || '') } });
        } catch (error) {
          // npm can fail after it has already removed files. Keep the verified
          // managed copy if the external executable is no longer usable.
          let originalUsable = false;
          try {
            await validateRuntimePath({ engine, mode: plan.mode, file: plan.file, node, locateLocal, platform, probe,
              env: engine === 'antigravity' ? { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } : env });
            originalUsable = true;
          } catch { /* The new installation must remain available. */ }
          if (!originalUsable) {
            committed = true;
            throw new Error(`Reinstalled with Camellia, but the original CLI could not be uninstalled: ${error.message}`, { cause: error });
          }
          throw error;
        }
        committed = true;
        progress.delete(key); onChange(state());
        return found;
      } catch (error) {
        failure = error;
        if (!committed) {
          try {
            if (pathSaved) saveCustomPaths({ ...customPaths(), [engine]: previousPath });
            if (activated) fs.rmSync(dir, { recursive: true, force: true });
            if (moved) { fs.renameSync(backup, dir); moved = false; }
          } catch (rollbackError) {
            failure = Object.assign(new AggregateError([error, rollbackError], `${error.message}; runtime rollback failed${moved ? '. Backup retained at ' + backup : ''}: ${rollbackError.message}`),
              moved ? { backupDir: backup } : {});
          }
          report(engine, plan.mode, { status: 'error', message: failure.message });
        } else { progress.delete(key); onChange(state()); }
        throw failure;
      } finally {
        const warnings = [];
        for (const file of [staging, ...(moved && committed ? [backup] : [])]) {
          try { fs.rmSync(file, { recursive: true, force: true }); }
          catch (error) { warnings.push('Cleanup pending at ' + file + ': ' + error.message); }
        }
        try { await connection.close(); }
        catch (error) { warnings.push('Download connection cleanup failed: ' + error.message); }
        if (warnings.length) {
          const warning = warnings.join('; ');
          if (committed) installedRuntime.warning = warning;
          if (failure) { failure.cleanupWarning = warning; failure.message += '; ' + warning; }
          report(engine, plan.mode, { status: committed ? 'ready' : 'error', message: failure?.message || 'Ready. ' + warning,
            ...(committed ? { warning } : {}) });
        }
      }
    }).finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }
  async function setPath(engine, file, mode = runtimeMode(engine)) {
    if (!Object.hasOwn(ENGINES, engine) || !['api', 'subscription'].includes(mode)) throw new Error('Unknown runtime');
    if (!usesCustomPath(engine, mode)) throw new Error('Antigravity API mode uses the shared Python interpreter, not an engine path');
    if (!saveCustomPaths) throw new Error('Custom runtime paths are unavailable');
    if (changingPaths.has(engine)) throw new Error('Wait for runtime path validation to finish');
    if (['api', 'subscription'].some(connection => pending.has(runtimeKey(engine, connection)))) throw new Error('Wait for the runtime download to finish');
    if (typeof file !== 'string') throw new Error('Choose an executable path');
    changingPaths.add(engine);
    try {
      const selected = file.trim() ? await validateRuntimePath({ engine, mode, file, node, locateLocal, platform, probe, env }) : null;
      beforePathSave(engine);
      const paths = { ...customPaths() };
      if (selected) paths[engine] = selected;
      else delete paths[engine];
      saveCustomPaths(paths);
      clearUninstallMarker(engine, mode);
      progress.delete(runtimeKey(engine, mode));
      const engines = await stateAsync();
      onChange(engines);
      return engines;
    } finally { changingPaths.delete(engine); }
  }

  async function setPython(file) {
    if (!saveCustomPaths) throw new Error('Custom runtime paths are unavailable');
    if (changingPaths.has(PYTHON_KEY)) throw new Error('Wait for Python validation to finish');
    if (pending.size) throw new Error('Wait for the runtime download to finish');
    if (typeof file !== 'string') throw new Error('Choose an executable path');
    changingPaths.add(PYTHON_KEY);
    try {
      // A shared interpreter is in use whenever any engine is running, and the
      // Antigravity SDK can also come from the managed package directory.
      beforePathSave(PYTHON_KEY);
      const selected = file.trim() ? await validatePythonPath({ file, platform, probe, env,
        managedPackages: managedPackages() }) : null;
      const paths = { ...customPaths() };
      if (selected) paths[PYTHON_KEY] = selected;
      else delete paths[PYTHON_KEY];
      saveCustomPaths(paths);
      const snapshot = await stateAsync();
      onChange(snapshot);
      return snapshot;
    } finally { changingPaths.delete(PYTHON_KEY); }
  }
  // Python lives outside the engine list: it is one shared interpreter rather
  // than a per-engine runtime, and it is reported separately to the settings UI.
  function pythonState() {
    const selected = pythonSelection();
    return { ...selected, file: selected?.file || '', packages: managedPackages(),
      configured: Boolean(customPaths()[PYTHON_KEY]?.file) };
  }
  async function pythonStateAsync() {
    const selected = await pythonSelectionAsync();
    return { ...selected, file: selected?.file || '', packages: managedPackages(),
      configured: Boolean(customPaths()[PYTHON_KEY]?.file) };
  }
  // pythonSelection is handed to engine launchers so the same interpreter
  // serves every harness; pythonState carries it to the settings page.
  return { locate, locateAsync, ensure, reinstallPlan, reinstall, uninstallPlan, uninstall, isUninstalled, state, stateAsync, setPath, setPython, pythonState, pythonStateAsync, pythonSelection,
    get busy() { return pending.size > 0 || changingPaths.size > 0; } };
}
async function locateRuntime(manager, engine, mode) {
  return manager.locateAsync ? manager.locateAsync(engine, mode) : manager.locate(engine, mode);
}
module.exports = { ENGINES, createRuntimeManager, locateRuntime, run };
