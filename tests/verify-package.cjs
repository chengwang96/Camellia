'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const asar = require('@electron/asar');
const manifest = require('../package.json');
const { createRuntimeManager } = require('../src/main/runtime-manager');
const { verifyMacNode } = require('../scripts/bundle-macos-node.cjs');
const { verifyNode } = require('../scripts/bundle-node.cjs');
const { readNodeVersion } = require('../scripts/node-version.cjs');

const root = path.resolve(__dirname, '..');
const defaultBundle = process.platform === 'darwin' ? 'dist/mac-arm64/' + manifest.build.productName + '.app' : 'dist/win-unpacked';
const unpacked = path.resolve(process.argv[2] || path.join(root, defaultBundle));
const isMac = path.extname(unpacked) === '.app';
const resources = path.join(unpacked, isMac ? 'Contents/Resources' : 'resources');
const executable = path.join(unpacked, isMac ? 'Contents/MacOS/' + manifest.build.productName : manifest.build.productName + '.exe');
const archive = path.join(resources, 'app.asar');
const packagedManifest = JSON.parse(asar.extractFile(archive, 'package.json'));
assert.equal(packagedManifest.name, manifest.name);
assert.equal(packagedManifest.version, manifest.version);
assert.equal(packagedManifest.main, manifest.main);
assert.ok(fs.existsSync(executable), 'Product executable uses the current brand');
let count = 0;
for (const file of fs.globSync(manifest.build.files.filter(file => file !== 'package.json'), { cwd: root })
  .filter(file => fs.statSync(path.join(root, file)).isFile() && !/(^|[\\/])__pycache__([\\/]|$)|\.py[co]$/i.test(file))) {
  assert.ok(asar.extractFile(archive, file).equals(fs.readFileSync(path.join(root, file))), 'Packaged source differs: ' + file);
  count++;
}
assert.ok(!asar.listPackage(archive).some(file => /^\\?tests[\\/]/.test(file)), 'Tests must not be packaged');
const runtimeNode = isMac ? 'runtime/node' : 'runtime/node.exe';
const runtimeInfo = JSON.parse(fs.readFileSync(path.join(resources, 'runtime/version.json')));
if (isMac) {
  const jobHelper = path.join(resources, 'runtime/camellia-discussion-job');
  assert.ok(fs.statSync(jobHelper).mode & 0o111, 'Missing executable macOS discussion supervisor');
  const jobInfo = JSON.parse(fs.readFileSync(path.join(resources, 'runtime/discussion-job-version.json')));
  assert.deepEqual(jobInfo, { protocol: 1, platform: 'darwin', arch: 'arm64' });
  const jobHeader = fs.readFileSync(jobHelper);
  assert.equal(jobHeader.readUInt32LE(0), 0xfeedfacf, 'Discussion helper is a Mach-O executable');
  assert.equal(jobHeader.readUInt32LE(4), 0x0100000c, 'Discussion helper targets Apple Silicon');
  assert.match(fs.readFileSync(path.join(resources, 'runtime/DISCUSSION-JOB-NOTICES.txt'), 'utf8'), /Go runtime and standard library:/);
  const tailnetHelper = path.join(resources, 'runtime/camellia-tailnet');
  assert.ok(fs.statSync(tailnetHelper).mode & 0o111, 'Missing executable embedded-network helper');
  const tailnetHeader = fs.readFileSync(tailnetHelper);
  assert.equal(tailnetHeader.readUInt32LE(0), 0xfeedfacf, 'Embedded-network helper is a Mach-O executable');
  assert.equal(tailnetHeader.readUInt32LE(4), 0x0100000c, 'Embedded-network helper targets Apple Silicon');
  const guardHelper = path.join(resources, 'runtime/camellia-remote-guard');
  assert.ok(fs.statSync(guardHelper).mode & 0o111, 'Missing executable remote guard helper');
  const guardHeader = fs.readFileSync(guardHelper);
  assert.equal(guardHeader.readUInt32LE(0), 0xfeedfacf, 'Remote guard helper is a Mach-O executable');
  assert.equal(guardHeader.readUInt32LE(4), 0x0100000c, 'Remote guard helper targets Apple Silicon');
}
assert.equal(runtimeInfo.platform, isMac ? 'darwin' : 'win32');
assert.equal(runtimeInfo.arch, isMac ? 'arm64' : 'x64');
assert.equal(runtimeInfo.node, readNodeVersion(root), 'Bundled Node must match the project version pin');
assert.equal(runtimeInfo.source, 'nodejs.org', 'Node must come from the official distribution');
assert.match(runtimeInfo.sha256, /^[a-f0-9]{64}$/i, 'Official Node archive checksum must be recorded');
for (const engine of ['claude', 'codex', 'dsh', 'kimi', 'grok']) {
  for (const name of ['package.json', 'package-lock.json']) {
    const file = path.join('runtimes', engine, name);
    assert.ok(fs.readFileSync(path.join(resources, file)).equals(fs.readFileSync(path.join(root, file))), 'Installer manifest differs: ' + file);
  }
}
for (const file of [runtimeNode, 'runtime/npm/bin/npm-cli.js', 'runtime/NODE-LICENSE']) {
  assert.ok(fs.existsSync(path.join(resources, file)), 'Missing runtime asset: ' + file);
}
for (const file of [isMac ? 'camellia-tailnet' : 'camellia-tailnet.exe', 'TAILNET-NOTICES.txt', 'tailnet-version.json']) {
  assert.ok(fs.existsSync(path.join(resources, 'runtime', file)), 'Missing embedded network asset: ' + file);
}
const tailnetInfo = JSON.parse(fs.readFileSync(path.join(resources, 'runtime/tailnet-version.json')));
assert.equal(tailnetInfo.platform, runtimeInfo.platform);
assert.equal(tailnetInfo.arch, runtimeInfo.arch);
assert.equal(tailnetInfo.tailscale, 'v1.104.7');
for (const file of [isMac ? 'camellia-remote-guard' : 'camellia-remote-guard.exe',
  'remote-guard-version.json', 'REMOTE-GUARD-NOTICES.txt']) {
  assert.ok(fs.existsSync(path.join(resources, 'runtime', file)), 'Missing remote guard asset: ' + file);
}
const guardInfo = JSON.parse(fs.readFileSync(path.join(resources, 'runtime/remote-guard-version.json')));
assert.deepEqual(guardInfo, { protocol: 1, platform: runtimeInfo.platform, arch: runtimeInfo.arch });
assert.match(fs.readFileSync(path.join(resources, 'runtime/REMOTE-GUARD-NOTICES.txt'), 'utf8'), /Go runtime and standard library:/);
assert.ok(asar.listPackage(archive).some(file => file.includes('smol-toml')));
assert.ok(asar.listPackage(archive).some(file => /[\\/]src[\\/]main[\\/]remote[\\/]feishu[\\/]index\.js$/.test(file)),
  'Feishu channel must be packaged');
assert.ok(asar.listPackage(archive).some(file => /[\\/]@larksuiteoapi[\\/]node-sdk[\\/]lib[\\/]index\.js$/.test(file)),
  'Feishu SDK must be packaged');

const sdkDir = path.join(resources, 'runtimes/antigravity');
for (const file of ['runtime.json', 'requirements.lock']) {
  assert.ok(fs.readFileSync(path.join(sdkDir, file)).equals(fs.readFileSync(path.join(root, 'runtimes/antigravity', file))), 'Antigravity manifest differs: ' + file);
}
assert.ok(fs.existsSync(path.join(resources, 'app.asar.unpacked/src/engines/antigravity/bridge.py')), 'Python bridge must be outside the ASAR archive');
assert.ok(fs.existsSync(path.join(resources, 'app.asar.unpacked/src/engines/antigravity/session_storage.py')), 'Python session storage must be importable outside the ASAR archive');
assert.ok(fs.existsSync(path.join(resources, 'app.asar.unpacked/src/engines/antigravity/app_version.py')), 'Python version reader must be importable outside the ASAR archive');
for (const file of ['goal-mcp-stdio.js', 'goal-tools.js', 'goal-mcp-result.js', 'task-tools.js', 'conversation-tools.js', 'find-tools.js', 'context-tools.js', 'skill-tools.js', 'review-tools.js', 'memory-tools.js']) {
  assert.ok(fs.existsSync(path.join(resources, 'app.asar.unpacked/src/engines', file)), 'Goal MCP helper must run under bundled Node outside ASAR: ' + file);
}
assert.ok(fs.existsSync(path.join(resources, 'app.asar.unpacked/src/engines/antigravity/cli-bridge.cjs')), 'The Google CLI bridge must run under bundled Node outside ASAR');
assert.ok(fs.existsSync(path.join(resources, 'app.asar.unpacked/src/main/word-com-edit.py')), 'The Word COM bridge must run under Python outside ASAR');
for (const engine of ['claude', 'codex', 'dsh', 'kimi', 'antigravity', 'grok']) {
  const files = fs.readdirSync(path.join(resources, 'runtimes', engine));
  assert.ok(files.every(file => ['package.json', 'package-lock.json', 'runtime.json', 'requirements.lock', 'README.md'].includes(file)), 'Only download manifests belong in the base package: ' + engine);
}
assert.ok(createRuntimeManager({ root: resources, installRoot: resources, discoverLocal: false }).state().every(row => row.status === 'missing'), 'No harness runtime is bundled');
assert.equal(createRuntimeManager({ root: resources, installRoot: resources, discoverLocal: false }).locate('antigravity', 'subscription'), null, 'The Google CLI is an optional download too');

if (isMac) {
  const infoPlist = fs.readFileSync(path.join(unpacked, 'Contents/Info.plist'), 'utf8');
  for (const key of ['NSDesktopFolderUsageDescription', 'NSDocumentsFolderUsageDescription',
    'NSDownloadsFolderUsageDescription', 'NSRemovableVolumesUsageDescription',
    'NSNetworkVolumesUsageDescription', 'NSLocalNetworkUsageDescription']) {
    assert.match(infoPlist, new RegExp('<key>' + key + '</key>'), 'Missing macOS usage description: ' + key);
  }
  const header = fs.readFileSync(path.join(resources, runtimeNode));
  assert.equal(header.readUInt32LE(0), 0xfeedfacf, 'Bundled Node is a Mach-O executable');
  assert.equal(header.readUInt32LE(4), 0x0100000c, 'Bundled Node targets Apple Silicon');
  verifyMacNode({ node: path.join(resources, runtimeNode), arch: runtimeInfo.arch, version: readNodeVersion(root) });
} else {
  verifyNode({ node: path.join(resources, runtimeNode), platform: runtimeInfo.platform, arch: runtimeInfo.arch, version: readNodeVersion(root) });
}
console.log('PASS: ' + count + ' source files match; six engine download manifests and shared Node/npm bundled; no harness runtimes included.');
