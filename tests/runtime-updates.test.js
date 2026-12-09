'use strict';
const { removeTree } = require('./test-fs.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { compareVersions, createRuntimeUpdates } = require('../src/main/runtime-updates');
const { createRuntimeManager, ENGINES } = require('../src/main/runtime-manager');
const { createDownloadConnection } = require('../src/main/download-network');
const { BAD_PORTS } = require('./bad-ports.cjs');

function fixtureRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-updates-'));
  t.after(() => removeTree(root));
  return root;
}

// A runtime directory the real runtime-manager can locate: entry file plus a
// node_modules package.json carrying the installed version.
function npmRuntime(root, engine, version) {
  const dir = path.join(root, 'runtimes', engine);
  const pkgDir = path.join(dir, 'node_modules', ENGINES[engine].package);
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: ENGINES[engine].package, version }));
  const entry = path.join(pkgDir, ENGINES[engine].entry);
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, '');
  return dir;
}

function pythonRuntime(root, sdk) {
  const dir = path.join(root, 'runtimes', 'antigravity');
  const key = process.platform + '-' + process.arch;
  const platform = { uv: 'uv-binary', python: 'python-binary', url: 'https://example.invalid/uv.whl', sha256: '0'.repeat(64), archive: 'uv.whl' };
  fs.mkdirSync(path.join(dir, 'installer'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'installer', platform.uv), '');
  fs.mkdirSync(path.join(dir, 'python'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'python', platform.python), '');
  fs.mkdirSync(path.join(dir, 'packages', 'google', 'antigravity'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'packages', 'google', 'antigravity', '__init__.py'), '');
  fs.writeFileSync(path.join(dir, 'runtime.json'), JSON.stringify({ sdk, python: '3.13.14', platforms: { [key]: platform } }));
  fs.writeFileSync(path.join(dir, 'installed.json'), JSON.stringify({ sdk, python: '3.13.14' }));
  return dir;
}

// Loopback registry serving both the npm "latest" document and the PyPI JSON
// API from path-based routes.
async function registryFixture(t, versions, onRequest = () => {}) {
  const server = http.createServer(async (req, res) => {
    await onRequest(req);
    if (req.url === '/antigravity-cli') {
      const release = versions['antigravity-cli'];
      if (!release) { res.statusCode = 404; res.end(); return; }
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(release)); return;
    }
    if (req.url.startsWith('/npm/')) {
      const version = versions[decodeURIComponent(req.url.slice(5))];
      if (version === undefined) { res.statusCode = 404; res.end(); return; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ version, dist: { tarball: `${base}/archive/${encodeURIComponent(req.url.slice(5))}` } }));
      return;
    }
    if (req.url.startsWith('/pypi/')) {
      const version = versions[decodeURIComponent(req.url.slice(6))];
      if (version === undefined) { res.statusCode = 404; res.end(); return; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ info: { version }, urls: [{ url: `${base}/archive/pypi`, size: 1024 }] }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  for (;;) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    if (!BAD_PORTS.has(server.address().port)) break;
    await new Promise(resolve => server.close(resolve));
  }
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    npm: pkg => `${base}/npm/${encodeURIComponent(pkg)}`,
    pypi: pkg => `${base}/pypi/${encodeURIComponent(pkg)}`,
    antigravity: () => `${base}/antigravity-cli`,
  };
}

async function httpProxy(t) {
  const proxy = http.createServer((req, res) => {
    const target = new URL(req.url);
    const upstream = http.request({ hostname: target.hostname, port: target.port || 80,
      path: target.pathname + target.search, method: req.method, headers: req.headers }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => { res.statusCode = 502; res.end('proxy failed'); });
    req.pipe(upstream);
  });
  for (;;) {
    await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
    if (!BAD_PORTS.has(proxy.address().port)) break;
    await new Promise(resolve => proxy.close(resolve));
  }
  t.after(async () => {
    proxy.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
  });
  return `http://127.0.0.1:${proxy.address().port}/`;
}

const direct = () => ({ mode: 'direct', url: '' });

test('compareVersions orders numeric cores and releases before prereleases', () => {
  assert.equal(compareVersions('0.43.1', '0.43.1'), 0);
  assert.equal(compareVersions('0.43.2', '0.43.1'), 1);
  assert.equal(compareVersions('0.43.1', '0.43.2'), -1);
  assert.equal(compareVersions('2.1.273', '2.1.99'), 1);
  assert.equal(compareVersions('v1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('1.0.0', '1.0.0-beta.1'), 1);
  assert.equal(compareVersions('1.0.0-alpha', '1.0.0-beta'), -1);
  assert.equal(compareVersions('0.9', '0.9.0'), 0);
});

test('check reports latest versions, update flags, and registry errors per engine', async t => {
  const root = fixtureRoot(t);
  npmRuntime(root, 'claude', '2.1.0');
  npmRuntime(root, 'kimi', '0.43.1');
  const registries = await registryFixture(t, {
    '@anthropic-ai/claude-code': '2.2.0',
    '@moonshot-ai/kimi-code': '0.43.1',
    '@openai/codex': '0.154.0',
    '@deepseek-ai/dsh': '1.2.3',
    'google-antigravity': '0.2.0',
  });
  const manager = createRuntimeManager({ root, installRoot: path.join(root, 'elsewhere'), discoverLocal: false });
  const updates = createRuntimeUpdates({ manager, engines: ENGINES, node: null, npm: null, run: async () => {}, downloadSettings: direct, registries });
  const rows = Object.fromEntries((await updates.check()).map(row => [row.id, row]));
  assert.equal(rows.claude.installed, '2.1.0');
  assert.equal(rows.claude.latest, '2.2.0');
  assert.equal(rows.claude.updateAvailable, true);
  assert.equal(rows.kimi.updateAvailable, false, 'Same version is not an update');
  assert.equal(rows.codex.installed, null, 'Missing engines report no installed version');
  assert.equal(rows.codex.latest, '0.154.0');
  assert.equal(rows.codex.updateAvailable, false, 'Nothing to update before the engine is downloaded');
  assert.equal(rows.antigravity.checkable, true);
  assert.equal(rows.antigravity.latest, '0.2.0');
  assert.equal(rows.antigravity.installed, null);
  assert.equal(rows.dsh.error, null);
});

test('a transient registry disconnect is retried before an error is reported', async t => {
  const registries = await registryFixture(t, { '@anthropic-ai/claude-code': '2.0.0' });
  const row = { id: 'claude', status: 'ready', version: '1.0.0', file: '/managed/claude', mode: 'api' };
  let attempts = 0;
  const updates = createRuntimeUpdates({
    manager: { state: () => [row] }, engines: ENGINES, downloadSettings: direct, registries,
    createConnection: settings => {
      const connection = createDownloadConnection(settings);
      return {
        env: connection.env,
        close: connection.close,
        fetch: (url, options) => {
          if (++attempts === 1) {
            const cause = Object.assign(new Error('socket disconnected'), { code: 'ECONNRESET' });
            throw Object.assign(new TypeError('fetch failed'), { cause });
          }
          return connection.fetch(url, options);
        },
      };
    },
  });
  const [info] = await updates.check();
  assert.equal(attempts, 2);
  assert.equal(info.error, null);
  assert.equal(info.latest, '2.0.0');
  assert.equal(info.updateAvailable, true);
});

test('a failed proxy registry route falls back to direct before reporting an error', async t => {
  const registries = await registryFixture(t, { '@anthropic-ai/claude-code': '2.0.0' });
  const row = { id: 'claude', status: 'ready', version: '1.0.0', file: '/managed/claude', mode: 'api' };
  const logs = [];
  let proxyAttempts = 0, directRequests = 0, proxyCloses = 0, directCloses = 0;
  const networkError = () => {
    const cause = Object.assign(new Error('Client network socket disconnected before secure TLS connection was established'), { code: 'ECONNRESET' });
    return Object.assign(new TypeError('fetch failed'), { cause });
  };
  const updates = createRuntimeUpdates({
    manager: { state: () => [row] }, engines: ENGINES, registries, log: message => logs.push(message),
    downloadSettings: () => ({ mode: 'proxy', url: 'http://127.0.0.1:7890/' }),
    createConnection: settings => {
      if (settings.mode === 'proxy') return {
        env: {},
        fetch: async () => { proxyAttempts++; throw networkError(); },
        close: async () => { proxyCloses++; },
      };
      const connection = createDownloadConnection(settings);
      return {
        env: connection.env,
        fetch: (url, options) => { directRequests++; return connection.fetch(url, options); },
        close: async () => { directCloses++; connection.close(); },
      };
    },
  });
  const [info] = await updates.check();
  assert.equal(proxyAttempts, 3);
  assert.equal(directRequests, 1);
  assert.equal(proxyCloses, 1);
  assert.equal(directCloses, 1);
  assert.equal(info.error, null);
  assert.equal(info.latest, '2.0.0');
  assert.match(logs.join('\n'), /proxy route failed \(fetch failed \(ECONNRESET\)\); trying direct/);
});

test('completed checks are shared with new windows without another registry request, while manual checks refresh', async t => {
  const versions = { '@anthropic-ai/claude-code': '2.0.0' };
  let requests = 0;
  const registries = await registryFixture(t, versions, () => requests++);
  const row = { id: 'claude', name: 'Claude Code', status: 'ready', version: '1.0.0', file: '/managed/claude', mode: 'api' };
  const snapshots = [];
  const updates = createRuntimeUpdates({ manager: { state: () => [row] }, engines: ENGINES,
    downloadSettings: direct, registries, onChange: rows => snapshots.push(rows) });
  assert.equal(updates.state()[0].updateInfo, null);
  const first = updates.check();
  assert.strictEqual(updates.check(), first, 'Concurrent windows share the in-flight check');
  const [info] = await first;
  assert.equal(info.updateAvailable, true);
  assert.deepEqual(updates.state()[0].updateInfo, info);
  assert.deepEqual(snapshots.at(-1)[0].updateInfo, info, 'Open windows receive the completed check');
  assert.deepEqual(updates.state()[0].updateInfo, info, 'Reopened windows read the same result');
  assert.equal(requests, 1, 'Reading runtime state never checks the registry');
  versions['@anthropic-ai/claude-code'] = '3.0.0';
  await updates.check();
  assert.equal(updates.state()[0].updateInfo.latest, '3.0.0');
  assert.equal(requests, 2, 'An explicit check still refreshes the registry');
});

test('shared update results are invalidated by version, path, mode, status and external-installation changes', async t => {
  const registries = await registryFixture(t, { '@anthropic-ai/claude-code': '2.0.0' });
  const row = { id: 'claude', status: 'ready', version: '1.0.0', file: '/managed/claude', mode: 'api', external: false };
  const updates = createRuntimeUpdates({ manager: { state: () => [row] }, engines: ENGINES, downloadSettings: direct, registries });
  await updates.check();
  for (const [field, value] of Object.entries({ version: '2.0.0', file: '/other/claude', mode: 'subscription', status: 'missing', external: true })) {
    const previous = row[field];
    row[field] = value;
    assert.equal(updates.state()[0].updateInfo, null, `${field} changes invalidate the cached check`);
    row[field] = previous;
    assert.equal(updates.state()[0].updateInfo.updateAvailable, true);
  }
});

test('an older check cannot publish results for a changed installation or replace a newer check', async t => {
  const requested = Promise.withResolvers(), release = Promise.withResolvers();
  const versions = { '@anthropic-ai/claude-code': '2.0.0' };
  let requests = 0;
  const registries = await registryFixture(t, versions, async () => {
    if (++requests === 1) { requested.resolve(); await release.promise; }
  });
  const row = { id: 'claude', status: 'ready', version: '1.0.0', file: '/first/claude', mode: 'api' };
  const updates = createRuntimeUpdates({ manager: { state: () => [row] }, engines: ENGINES, downloadSettings: direct, registries });
  const first = updates.check();
  await requested.promise;
  row.file = '/second/claude';
  row.mode = 'subscription';
  versions['@anthropic-ai/claude-code'] = '3.0.0';
  await updates.check();
  versions['@anthropic-ai/claude-code'] = '2.0.0';
  release.resolve();
  assert.equal((await first)[0].latest, '2.0.0');
  assert.equal(updates.state()[0].updateInfo.latest, '3.0.0');
});

test('subscription CLI checks and upgrades use the native release manifest rather than the Python SDK', async t => {
  let version = '1.2.14';
  const release = { version: '1.3.5', url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.3.5-123/windows-x64/cli_windows_x64.exe', sha512: 'a'.repeat(128) };
  const registries = await registryFixture(t, { 'antigravity-cli': release });
  const lifecycle = [];
  let probedUrl = '';
  const manager = {
    state: () => [{ id: 'antigravity', name: 'Antigravity', mode: 'subscription', version, status: 'ready' }],
    locate: () => ({ file: 'x', dir: 'x', version, mode: 'subscription' }),
  };
  const updates = createRuntimeUpdates({ manager, engines: ENGINES, node: null, npm: null,
    run: async () => assert.fail('No npm or Python SDK installation'), downloadSettings: direct, registries,
    chooseConnection: async (_settings, options) => {
      probedUrl = options.probeUrl;
      return { connection: { env: {}, close: async () => {} }, route: 'proxy', results: [] };
    },
    beforeInstall: async () => { lifecycle.push('stop'); return async result => { lifecycle.push(result.updated ? 'restart updated' : 'restart previous'); }; },
    cliUpgrade: async options => { assert.deepEqual(options.release, release); assert.equal(options.dir, 'x'); lifecycle.push('native upgrade'); version = release.version; } });
  const [row] = await updates.check();
  assert.equal(row.checkable, true);
  assert.equal(row.mode, 'subscription');
  assert.equal(row.latest, '1.3.5');
  assert.equal(row.updateAvailable, true);
  const result = await updates.update('antigravity');
  assert.equal(result.to, '1.3.5'); assert.equal(result.changed, true);
  assert.deepEqual(lifecycle, ['stop', 'native upgrade', 'restart updated']);
  assert.equal(probedUrl, release.url);
  assert.equal((await updates.check())[0].updateAvailable, false);
});

test('an Antigravity CLI newer than the verified cancellation-compatible release is not offered or installed', async t => {
  const release = { version: '1.5.28',
    url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.28-4790387785728000/windows-x64/cli_windows_x64.exe',
    sha512: 'a'.repeat(128) };
  const registries = await registryFixture(t, { 'antigravity-cli': release });
  const manager = {
    state: () => [{ id: 'antigravity', mode: 'subscription', version: '1.5.27', status: 'ready' }],
    locate: () => ({ file: 'x', dir: 'x', version: '1.5.27', mode: 'subscription' }),
  };
  const updates = createRuntimeUpdates({ manager, engines: ENGINES, downloadSettings: direct, registries,
    beforeInstall: async () => assert.fail('An unverified CLI must not stop sessions'),
    cliUpgrade: async () => assert.fail('An unverified CLI must not be installed') });
  const [row] = await updates.check();
  assert.equal(row.latest, '1.5.28');
  assert.equal(row.updateAvailable, false);
  assert.match(row.error, /newer than the verified 1\.5\.27/);
  await assert.rejects(() => updates.update('antigravity'), /newer than the verified 1\.5\.27/);
});

test('an unavailable native CLI manifest reports a check failure without stopping the installed engine', async t => {
  const registries = await registryFixture(t, {});
  const manager = { state: () => [{ id: 'antigravity', mode: 'subscription', version: '1.2.14', status: 'ready' }] };
  const updates = createRuntimeUpdates({ manager, engines: ENGINES, downloadSettings: direct, registries,
    beforeInstall: async () => assert.fail('A version check never stops sessions') });
  const [row] = await updates.check();
  assert.equal(row.checkable, true); assert.equal(row.updateAvailable, false); assert.equal(row.latest, null);
  assert.match(row.error, /HTTP 404/);
});

test('npm update installs the latest version and restores the harness without restarting Camellia', async t => {
  const root = fixtureRoot(t);
  const dir = npmRuntime(root, 'kimi', '0.43.0');
  const registries = await registryFixture(t, { '@moonshot-ai/kimi-code': '0.43.1' });
  const manager = createRuntimeManager({ root, installRoot: path.join(root, 'elsewhere') });
  const calls = [];
  const run = async (exe, args, options) => {
    lifecycle.push('install');
    calls.push(args);
    const spec = args.find(arg => arg.startsWith('@moonshot-ai/kimi-code@'));
    const version = spec.slice('@moonshot-ai/kimi-code@'.length);
    const candidate = path.join(options.cwd, 'node_modules', '@moonshot-ai', 'kimi-code');
    fs.mkdirSync(path.join(candidate, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(candidate, 'dist/main.mjs'), '');
    fs.writeFileSync(path.join(candidate, 'package.json'),
      JSON.stringify({ name: '@moonshot-ai/kimi-code', version }));
  };
  const lifecycle = [];
  const updates = createRuntimeUpdates({ manager, engines: ENGINES, node: '/node', npm: '/npm-cli.js', run,
    downloadSettings: direct, registries, verifyKimi: async ({ runtime }) => {
      assert.ok(fs.existsSync(runtime));
      assert.equal(manager.locate('kimi').version, '0.43.0');
      assert.notEqual(path.dirname(runtime), path.dirname(manager.locate('kimi').file));
      lifecycle.push('verify');
    },
    beforeInstall: async () => { lifecycle.push('stop'); return async () => { lifecycle.push('restore'); }; } });
  const result = await updates.update('kimi');
  assert.deepEqual({ ...result }, { ok: true, engine: 'kimi', from: '0.43.0', to: '0.43.1', changed: true, restartRequired: false, restarting: false });
  assert.deepEqual(lifecycle, ['install', 'verify', 'stop', 'restore']);
  assert.equal(calls.length, 1);
  const args = calls[0];
  assert.ok(args.includes('install') && args.includes('--save-exact'), `npm install args: ${args.join(' ')}`);
  assert.ok(args.includes('@moonshot-ai/kimi-code@0.43.1'));
  assert.ok(args.includes('--omit=optional') && args.includes('--ignore-scripts'), 'Kimi keeps its install flags on update');
  assert.equal(manager.locate('kimi').version, '0.43.1');
});

test('Kimi updates probe the archive route and retain the current install if verification fails', async t => {
  const root = fixtureRoot(t);
  const dir = npmRuntime(root, 'kimi', '0.43.0');
  const registries = await registryFixture(t, { '@moonshot-ai/kimi-code': '0.43.1' });
  const manager = createRuntimeManager({ root, installRoot: path.join(root, 'elsewhere') });
  const settings = { mode: 'proxy', url: await httpProxy(t) };
  let probeUrl = '', npmEnv;
  const updates = createRuntimeUpdates({ manager, engines: ENGINES, node: '/node', npm: '/npm-cli.js',
    downloadSettings: () => settings, registries, verifyKimi: async () => { throw new Error('Incompatible ACP events'); },
    beforeInstall: async () => assert.fail('An incompatible candidate must leave active sessions alone'),
    chooseConnection: async (received, options) => {
      assert.deepEqual(received, settings);
      probeUrl = options.probeUrl;
      return { connection: { env: { HTTPS_PROXY: '', NO_PROXY: '*' }, close: async () => {} }, route: 'direct', results: [] };
    },
    run: async (_exe, args, options) => {
      npmEnv = options.env;
      const spec = args.find(arg => arg.startsWith('@moonshot-ai/kimi-code@'));
      const version = spec.slice('@moonshot-ai/kimi-code@'.length);
      const candidate = path.join(options.cwd, 'node_modules', '@moonshot-ai', 'kimi-code');
      fs.mkdirSync(candidate, { recursive: true });
      fs.writeFileSync(path.join(candidate, 'package.json'),
        JSON.stringify({ name: '@moonshot-ai/kimi-code', version }));
    } });
  await assert.rejects(updates.update('kimi'), /Kept v0.43.0. Incompatible ACP events/);
  assert.match(probeUrl, /\/archive\//, 'The probe uses the npm tarball, not only the small version document');
  assert.equal(npmEnv.HTTPS_PROXY, '');
  assert.equal(manager.locate('kimi').version, '0.43.0');
  assert.deepEqual(fs.readdirSync(path.dirname(dir)), ['kimi']);
  const row = updates.state().find(item => item.id === 'kimi');
  assert.equal(row.updateFailure.from, '0.43.0');
  assert.equal(row.updateFailure.attempted, '0.43.1');
  assert.equal(row.updateFailure.kind, 'incompatible');
  assert.match(row.updateFailure.error, /Kept v0\.43\.0/);
});

test('a failed update stays visible until a successful retry or a different installation', async t => {
  const root = fixtureRoot(t);
  npmRuntime(root, 'kimi', '0.43.0');
  const registries = await registryFixture(t, { '@moonshot-ai/kimi-code': '0.43.1' });
  const manager = createRuntimeManager({ root, installRoot: path.join(root, 'elsewhere'), discoverLocal: false });
  let fail = true;
  const updates = createRuntimeUpdates({ manager, engines: ENGINES, node: '/node', npm: '/npm-cli.js',
    downloadSettings: direct, registries,
    verifyKimi: async () => { if (fail) throw new Error('Incompatible ACP events'); },
    beforeInstall: async () => () => {},
    run: async (_exe, args, options) => {
      const spec = args.find(arg => arg.startsWith('@moonshot-ai/kimi-code@'));
      const candidate = path.join(options.cwd, 'node_modules', '@moonshot-ai', 'kimi-code');
      fs.mkdirSync(path.join(candidate, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(candidate, 'dist/main.mjs'), '');
      fs.writeFileSync(path.join(candidate, 'package.json'),
        JSON.stringify({ name: '@moonshot-ai/kimi-code', version: spec.split('@').at(-1) }));
    } });
  await assert.rejects(updates.update('kimi'), /compatibility check/);
  assert.equal(updates.state().find(row => row.id === 'kimi').updateFailure.attempted, '0.43.1');
  fail = false;
  await updates.update('kimi');
  const row = updates.state().find(item => item.id === 'kimi');
  assert.equal(row.updateFailure, null, 'A successful update clears the stale failure');
  assert.equal(row.version, '0.43.1');
});

test('update with no newer version leaves the running harness alone', async t => {
  const root = fixtureRoot(t);
  npmRuntime(root, 'claude', '2.1.0');
  const registries = await registryFixture(t, { '@anthropic-ai/claude-code': '2.1.0' });
  const manager = createRuntimeManager({ root, installRoot: path.join(root, 'elsewhere') });
  let stopped = false, ran = false;
  const updates = createRuntimeUpdates({ manager, engines: ENGINES, node: '/node', npm: '/npm-cli.js',
    run: async () => { ran = true; }, downloadSettings: direct, registries, beforeInstall: async () => { stopped = true; } });
  const result = await updates.update('claude');
  assert.deepEqual({ ...result }, { ok: true, engine: 'claude', from: '2.1.0', to: '2.1.0', changed: false, restartRequired: false, restarting: false });
  assert.equal(ran, false, 'No installer runs when already up to date');
  assert.equal(stopped, false);
});

test('a transient registry disconnect does not abort an update request', async t => {
  const root = fixtureRoot(t);
  npmRuntime(root, 'claude', '2.1.0');
  const registries = await registryFixture(t, { '@anthropic-ai/claude-code': '2.1.0' });
  const manager = createRuntimeManager({ root, installRoot: path.join(root, 'elsewhere') });
  let attempts = 0, stopped = false, ran = false;
  const updates = createRuntimeUpdates({
    manager, engines: ENGINES, node: '/node', npm: '/npm-cli.js',
    run: async () => { ran = true; }, downloadSettings: direct, registries,
    beforeInstall: async () => { stopped = true; },
    createConnection: settings => {
      const connection = createDownloadConnection(settings);
      return {
        env: connection.env,
        close: connection.close,
        fetch: (url, options) => {
          if (++attempts === 1) {
            const cause = Object.assign(new Error('socket disconnected'), { code: 'ECONNRESET' });
            throw Object.assign(new TypeError('fetch failed'), { cause });
          }
          return connection.fetch(url, options);
        },
      };
    },
  });
  const result = await updates.update('claude');
  assert.equal(result.changed, false);
  assert.equal(result.from, '2.1.0');
  assert.equal(result.to, '2.1.0');
  assert.equal(attempts, 2);
  assert.equal(ran, false);
  assert.equal(stopped, false);
});

test('update waits for runtime users to stop before installing', async t => {
  const root = fixtureRoot(t);
  const dir = npmRuntime(root, 'claude', '2.1.0');
  const registries = await registryFixture(t, { '@anthropic-ai/claude-code': '2.2.0' });
  const manager = createRuntimeManager({ root, installRoot: path.join(root, 'elsewhere') });
  let release, entered;
  const stopped = new Promise(resolve => { release = resolve; });
  const stopping = new Promise(resolve => { entered = resolve; });
  let installed = false;
  const updates = createRuntimeUpdates({ manager, engines: ENGINES, node: '/node', npm: '/npm-cli.js',
    downloadSettings: direct, registries,
    beforeInstall: async () => { entered(); await stopped; },
    run: async () => {
      installed = true;
      fs.writeFileSync(path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'package.json'),
        JSON.stringify({ name: '@anthropic-ai/claude-code', version: '2.2.0' }));
    } });
  const pending = updates.update('claude');
  await stopping;
  assert.equal(updates.isUpdating('claude'), true);
  assert.equal(installed, false);
  release();
  await pending;
  assert.equal(installed, true);
  assert.equal(updates.isUpdating('claude'), false);
});

test('harness stays unavailable until its previous service has been restored', async t => {
  const root = fixtureRoot(t);
  const dir = npmRuntime(root, 'claude', '2.1.0');
  const registries = await registryFixture(t, { '@anthropic-ai/claude-code': '2.2.0' });
  const manager = createRuntimeManager({ root, installRoot: path.join(root, 'elsewhere') });
  const restoring = Promise.withResolvers(), finishRestore = Promise.withResolvers();
  const updates = createRuntimeUpdates({ manager, engines: ENGINES, node: '/node', npm: '/npm-cli.js',
    downloadSettings: direct, registries,
    beforeInstall: async () => async () => { restoring.resolve(); await finishRestore.promise; },
    run: async () => fs.writeFileSync(path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'package.json'),
      JSON.stringify({ name: '@anthropic-ai/claude-code', version: '2.2.0' })) });
  const pending = updates.update('claude');
  await restoring.promise;
  assert.equal(updates.isUpdating('claude'), true);
  finishRestore.resolve();
  assert.equal((await pending).restartRequired, false);
  assert.equal(updates.isUpdating('claude'), false);
});

test('a failed service restoration reports the update result and releases the updating state', async t => {
  const root = fixtureRoot(t);
  const dir = npmRuntime(root, 'claude', '2.1.0');
  const registries = await registryFixture(t, { '@anthropic-ai/claude-code': '2.2.0' });
  const manager = createRuntimeManager({ root, installRoot: path.join(root, 'elsewhere') });
  const updates = createRuntimeUpdates({ manager, engines: ENGINES, node: '/node', npm: '/npm-cli.js',
    downloadSettings: direct, registries,
    beforeInstall: async () => async () => { throw new Error('startup failed'); },
    run: async () => fs.writeFileSync(path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'package.json'),
      JSON.stringify({ name: '@anthropic-ai/claude-code', version: '2.2.0' })) });
  await assert.rejects(updates.update('claude'), /updated to v2\.2\.0, but could not restart: startup failed/);
  assert.equal(updates.isUpdating('claude'), false);
});

test('concurrent updates of one engine share a single task', async t => {
  const root = fixtureRoot(t);
  npmRuntime(root, 'claude', '2.1.0');
  const registries = await registryFixture(t, { '@anthropic-ai/claude-code': '2.2.0' });
  const manager = createRuntimeManager({ root, installRoot: path.join(root, 'elsewhere') });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const updates = createRuntimeUpdates({ manager, engines: ENGINES, node: '/node', npm: '/npm-cli.js',
    run: async () => { await gate; }, downloadSettings: direct, registries });
  const first = updates.update('claude');
  const second = updates.update('claude');
  assert.equal(first, second);
  release();
  await first.catch(() => {});
});

test('antigravity API runtime upgrades its SDK through the bundled installer', async t => {
  const root = fixtureRoot(t);
  const dir = pythonRuntime(root, '0.1.17');
  const registries = await registryFixture(t, { 'google-antigravity': '0.2.0' });
  const manager = createRuntimeManager({ root, installRoot: path.join(root, 'elsewhere') });
  const calls = [];
  let probedUrl = '';
  const run = async (exe, args) => {
    calls.push({ exe, args });
    if (args[0] === 'pip' && args[1] === 'compile') fs.writeFileSync(args[args.indexOf('--output-file') + 1], '# lock\n');
  };
  const updates = createRuntimeUpdates({ manager, engines: ENGINES, node: null, npm: null, run,
    downloadSettings: direct, registries,
    chooseConnection: async (_settings, options) => {
      probedUrl = options.probeUrl;
      return { connection: { env: {}, close: async () => {} }, route: 'proxy', results: [] };
    } });
  const result = await updates.update('antigravity');
  assert.deepEqual({ ...result }, { ok: true, engine: 'antigravity', from: '0.1.17', to: '0.2.0', changed: true, restartRequired: false, restarting: false });
  const compile = calls.find(call => call.args[0] === 'pip' && call.args[1] === 'compile');
  assert.ok(compile, 'uv pip compile regenerates the lockfile');
  assert.ok(compile.args.includes('--generate-hashes') && compile.args.includes('--universal'));
  assert.equal(fs.readFileSync(path.join(dir, 'requirements.in'), 'utf8'), 'google-antigravity==0.2.0\n');
  const install = calls.find(call => call.args[0] === 'pip' && call.args[1] === 'install');
  assert.ok(install.args.includes('--require-hashes'), 'Installs stay hash-locked');
  const smoke = calls.find(call => call.args[0] === '-c');
  assert.ok(smoke, 'The upgraded SDK is import-checked');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'runtime.json'), 'utf8')).sdk, '0.2.0');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'installed.json'), 'utf8')).sdk, '0.2.0');
  assert.equal(manager.locate('antigravity').version, '0.2.0');
  assert.match(probedUrl, /\/archive\/pypi$/, 'The SDK probe uses the published wheel rather than only the JSON metadata');
});

for (const failures of [[], ['kimi'], ['claude'], ['claude', 'kimi']]) {
  test(`concurrent updates restore each harness and publish state independently (failures: ${failures.join(', ') || 'none'})`, async t => {
    const root = fixtureRoot(t);
    const ids = ['claude', 'kimi'];
    const directories = Object.fromEntries(ids.map(id => [id, npmRuntime(root, id, '1.0.0')]));
    const registries = await registryFixture(t, Object.fromEntries(ids.map(id => [ENGINES[id].package, '2.0.0'])));
    const manager = createRuntimeManager({ root, installRoot: path.join(root, 'elsewhere'), discoverLocal: false });
    const gates = Object.fromEntries(ids.map(id => [id, Promise.withResolvers()]));
    const started = Object.fromEntries(ids.map(id => [id, Promise.withResolvers()]));
    const snapshots = [], restorations = [], calls = [];
    const updates = createRuntimeUpdates({ manager, engines: ENGINES, node: '/node', npm: '/npm-cli.js',
      downloadSettings: direct, registries, onChange: rows => snapshots.push(rows), verifyKimi: async () => {},
      beforeInstall: async id => async ({ updated, error }) => {
        assert.equal(updates.isUpdating(id), true);
        restorations.push({ id, updated, failed: Boolean(error) });
      },
      run: async (_exe, args, options) => {
        const id = ids.find(id => args.includes(`${ENGINES[id].package}@2.0.0`));
        calls.push(id);
        started[id].resolve();
        await gates[id].promise;
        if (failures.includes(id)) throw new Error(`${id} installation failed`);
        const candidate = path.join(options.cwd, 'node_modules', ENGINES[id].package);
        fs.mkdirSync(path.join(candidate, 'dist'), { recursive: true });
        fs.writeFileSync(path.join(candidate, ENGINES[id].entry), '');
        fs.writeFileSync(path.join(candidate, 'package.json'),
          JSON.stringify({ name: ENGINES[id].package, version: '2.0.0' }));
      } });
    const first = updates.update('claude');
    const second = updates.update('kimi');
    const firstSettled = first.catch(error => error);
    const secondSettled = second.catch(error => error);
    assert.strictEqual(updates.update('claude'), first);
    assert.deepEqual(updates.state().filter(row => row.updating).map(row => row.id).sort(), ids);
    await Promise.all(ids.map(id => started[id].promise));
    gates.claude.resolve();
    const firstResult = await firstSettled;
    assert.equal(firstResult instanceof Error, failures.includes('claude'));
    assert.deepEqual(restorations.map(row => row.id), ['claude']);
    assert.deepEqual(updates.state().filter(row => row.updating).map(row => row.id), ['kimi']);
    gates.kimi.resolve();
    const secondResult = await secondSettled;
    assert.equal(secondResult instanceof Error, failures.includes('kimi'));
    assert.deepEqual(restorations, ids.filter(id => id !== 'kimi' || !failures.includes(id))
      .map(id => ({ id, updated: !failures.includes(id), failed: failures.includes(id) })));
    assert.equal(updates.state().some(row => row.updating), false);
    assert.equal(snapshots.at(-1).some(row => row.updating), false);
    assert.deepEqual(calls.sort(), ids);
    if (!failures.length) {
      await updates.update('kimi');
      assert.equal(restorations.length, 2, 'An up-to-date harness is not stopped again');
    }
  });
}

test('update rejects engines that are not installed and surfaces registry failures', async t => {
  const root = fixtureRoot(t);
  const registries = await registryFixture(t, {});
  const manager = createRuntimeManager({ root, installRoot: path.join(root, 'elsewhere') });
  const updates = createRuntimeUpdates({ manager, engines: ENGINES, node: '/node', npm: '/npm-cli.js', run: async () => {},
    downloadSettings: direct, registries });
  await assert.rejects(() => updates.update('kimi'), /Download this engine before updating it/);
  const dir = npmRuntime(root, 'claude', '2.1.0');
  void dir;
  const rows = Object.fromEntries((await updates.check()).map(row => [row.id, row]));
  assert.match(rows.claude.error, /Registry request failed|fetch failed/, 'A failing registry reports an error, not a crash');
});
