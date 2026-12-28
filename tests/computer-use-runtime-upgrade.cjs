'use strict';

// Live managed-runtime upgrade: install an older Chrome DevTools MCP into a
// fresh Camellia data folder, then let the production installer move it to the
// pinned version and prove the upgraded server actually starts.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createComputerUse, __test } = require('../src/engines/computer-use');
const { McpProcess } = require('../src/engines/computer-use-mcp');
const { npmCandidates } = require('../src/main/runtime-paths');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cu-upgrade-'));
const npmCli = npmCandidates(process.execPath, { env: process.env }).find(file => fs.existsSync(file));

function npmInstall(spec) {
  const prefix = path.join(root, 'computer-use');
  fs.mkdirSync(prefix, { recursive: true });
  const result = spawnSync(process.execPath, [npmCli, 'install', '--prefix', prefix,
    '--no-audit', '--no-fund', '--omit=dev', spec], {
    cwd: prefix, encoding: 'utf8', windowsHide: true, timeout: 8 * 60 * 1000,
  });
  if (result.status !== 0) {
    throw new Error('npm install ' + spec + ' failed: '
      + String(result.error?.message || result.stderr || result.stdout || '').slice(-3000));
  }
}

function manifest() {
  return JSON.parse(fs.readFileSync(path.join(root, 'computer-use', 'node_modules',
    'chrome-devtools-mcp', 'package.json'), 'utf8'));
}

function packageJson() {
  return JSON.parse(fs.readFileSync(path.join(root, 'computer-use', 'package.json'), 'utf8'));
}

async function main() {
  assert.equal(fs.existsSync(npmCli), true, 'npm was not found beside ' + process.execPath);
  let startedAt = Date.now();
  npmInstall('chrome-devtools-mcp@1.15.0');
  const before = manifest();
  assert.equal(before.version, '1.15.0');
  const oldExecutable = __test.installedWebExecutable(root);
  assert.ok(oldExecutable, 'the older runtime resolves before the upgrade');
  const installMs = Date.now() - startedAt;
  const computer = createComputerUse({
    dataDir: root,
    node: () => process.execPath,
    loadConfig: () => ({ computerUse: { enabled: true } }),
    createMcpProcess: () => { throw new Error('not used by the installer'); },
  });

  startedAt = Date.now();
  const upgraded = await computer.installWebRuntime();
  const upgradeMs = Date.now() - startedAt;
  const after = manifest();
  assert.equal(after.version, '1.16.0');
  assert.equal(upgraded.version, '1.16.0');
  assert.equal(upgraded.executable, __test.installedWebExecutable(root));
  assert.match(JSON.stringify(packageJson()), /chrome-devtools-mcp/);
  assert.match(fs.readFileSync(path.join(root, 'computer-use', 'package-lock.json'), 'utf8'),
    /"version": "1\.16\.0"/);

  const bin = path.join(root, 'computer-use', 'node_modules', 'chrome-devtools-mcp',
    'out', 'Default', 'gen', 'src', 'bin', 'chrome-devtools-mcp.js');
  assert.equal(fs.existsSync(bin), true);
  const server = new McpProcess({
    file: process.execPath,
    args: [bin, '--headless', '--isolated=false', '--no-usage-statistics'],
    cwd: path.join(root, 'computer-use'),
    label: 'upgraded Chrome DevTools MCP',
    log: message => console.log('SERVER', message),
  });
  try {
    await server.start();
    assert.equal(server.serverVersion, '1.16.0');
    const tools = await server.listTools();
    assert.ok(tools.tools.some(tool => tool.name === 'take_screenshot'));
  } finally {
    await server.close();
  }

  startedAt = Date.now();
  const repeated = await computer.installWebRuntime();
  assert.equal(repeated.version, '1.16.0');
  const repeatMs = Date.now() - startedAt;
  console.log('RUNTIME_UPGRADE_RESULT ' + JSON.stringify({
    ok: true, from: before.version, to: after.version, executable: upgraded.executable,
    installMs, upgradeMs, repeatMs, serverStarted: true,
  }));
  await computer.close();
}

main().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
}).finally(() => {
  fs.rmSync(root, { recursive: true, force: true });
});
