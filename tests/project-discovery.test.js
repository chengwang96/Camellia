'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { discoverLocalProjects, extractLocalUrls, candidateScore, pathContained, startWorkspaceProject, restartLocalProject, stopLocalProject } = require('../src/main/project-discovery');
const { removeTree } = require('./test-fs.cjs');

test('localhost URL extraction keeps ports and ignores trailing prose', () => {
  const urls = extractLocalUrls('Open http://127.0.0.1:4173/ then http://localhost:5173/settings. Also https://example.com:3000');
  assert.deepEqual(urls.sort(), ['http://127.0.0.1:4173/', 'http://localhost:5173/settings']);
});

test('workspace matching handles absolute Windows paths and case', () => {
  assert.equal(pathContained('D:\\Code\\Demo', '"C:\\Program Files\\node.exe" D:\\code\\demo\\server.js', 'win32'), true);
  assert.equal(pathContained('D:\\Code\\Demo', 'node /opt/other/server.js', 'win32'), false);
});

test('discovery ranks conversation links before common ports and filters non-HTTP services', async () => {
  const inventory = [
    { port: 4173, pid: 42, name: 'node.exe', executablePath: 'C:\\node\\node.exe', commandLine: 'node D:\\work\\shop\\server.js' },
    { port: 5173, pid: 43, name: 'node.exe', executablePath: 'C:\\node\\node.exe', commandLine: 'node D:\\other\\vite.js' },
    { port: 3000, pid: 44, name: 'node.exe', executablePath: 'C:\\node\\node.exe', commandLine: 'node D:\\other\\app.js' },
    { port: 8000, pid: 45, name: 'system.exe', executablePath: 'C:\\windows\\system.exe', commandLine: 'system' },
    { port: 9000, pid: 46, name: 'node.exe', executablePath: 'C:\\node\\node.exe', commandLine: 'node D:\\other\\dead.js' },
    { port: 3579, pid: 47, name: 'node.exe', executablePath: 'C:\\node\\node.exe', commandLine: 'node D:\\other\\internal.js' },
    { port: 9601, pid: 48, name: 'Camellia Dev.exe', executablePath: 'D:\\work\\shop\\Camellia Dev.exe', commandLine: 'D:\\work\\shop\\Camellia Dev.exe --remote-debugging' },
    { port: 9602, pid: 49, name: 'node.exe', executablePath: 'C:\\node\\node.exe', commandLine: 'node D:\\work\\shop\\api.js' },
  ];
  const candidates = await discoverLocalProjects({
    context: {
      cwd: 'D:\\work\\shop', workspacePath: 'D:\\work\\shop', platform: 'win32',
      urls: ['http://127.0.0.1:4173/', 'http://localhost:5173/'],
      selfPids: [999], selfProcessName: 'Camellia Dev.exe', selfExecutablePath: 'D:\\work\\shop\\Camellia Dev.exe',
    },
    inventory,
    probe: async candidate => candidate.port === 9000 ? { ok: false } : {
      ok: true, html: candidate.port !== 9602, title: candidate.port === 4173 ? 'Interface calibration bench' : 'Vite app', status: 200,
    },
  });
  assert.equal(candidates[0].url, 'http://127.0.0.1:4173/');
  assert.equal(candidates[0].title, 'Interface calibration bench');
  assert.equal(candidates[0].relation, 'conversation');
  assert.ok(candidates[0].score > candidates[1].score);
  assert.equal(candidates[1].url, 'http://127.0.0.1:5173/');
  assert.deepEqual(candidates.map(row => row.port), [4173, 5173]);
  assert.equal(candidates.some(row => row.port === 3000), false);
  assert.equal(candidates.some(row => row.port === 3579), false);
  assert.equal(candidates.some(row => row.port === 9601), false);
  assert.equal(candidates.some(row => row.port === 9602), false);
  assert.equal(candidates.some(row => row.port === 8000), false);
  assert.equal(candidates.some(row => row.port === 9000), false);
});

test('workspace manifests appear stopped without launching during discovery', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-stopped-project-'));
  try {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      name: 'Stopped demo', scripts: { dev: 'node server.js --port 4310' },
    }));
    let probed = false;
    const candidates = await discoverLocalProjects({
      context: { cwd: root, workspacePath: root, platform: process.platform, urls: [], selfAppRoot: path.join(root, 'camellia-app') },
      inventory: [], probe: async () => { probed = true; return { ok: false }; },
    });
    assert.equal(probed, false);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].runtimeState, 'stopped');
    assert.equal(candidates[0].startCwd, root);
    assert.equal(candidates[0].startScript, 'dev');
    assert.equal(candidates[0].port, 4310);
  } finally { removeTree(root); }
});

test('explicit project start uses native Node and npm without a shell', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-start-project-'));
  try {
    const node = path.join(root, process.platform === 'win32' ? 'node.exe' : 'node');
    const npm = path.join(root, 'npm-cli.js');
    fs.writeFileSync(node, 'runtime'); fs.writeFileSync(npm, 'npm');
    let spec;
    const receipt = await startWorkspaceProject({
      candidate: { startCwd: root, startScript: 'dev' }, logRoot: root, resourcesPath: '',
      env: { ...process.env, PATH: root, npm_execpath: npm },
      start: async value => { spec = value; return { pid: 12345 }; },
    });
    assert.equal(receipt.pid, 12345);
    assert.equal(spec.file, node);
    assert.equal(spec.cwd, root);
    assert.deepEqual(spec.args, [npm, 'run', 'dev']);
    assert.equal(spec.waitForExit, false);
    assert.equal(path.isAbsolute(spec.logFile), true);
  } finally { removeTree(root); }
});

test('an external discovered project keeps native restart metadata without a shell', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-restart-project-'));
  try {
    const project = path.join(root, 'project with spaces');
    fs.mkdirSync(project);
    const server = path.join(project, 'server.js');
    fs.writeFileSync(server, 'console.log("fixture")');
    fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'External fixture' }));
    const candidates = await discoverLocalProjects({
      context: { cwd: root, workspacePath: root, platform: process.platform, urls: ['http://127.0.0.1:4310/'] },
      inventory: [{
        port: 4310, pid: 42, name: path.basename(process.execPath), executablePath: process.execPath,
        commandLine: `"${process.execPath}" "${server}" --port 4310`,
      }],
      probe: async () => ({ ok: true, html: true, title: 'External fixture', status: 200 }),
    });
    const candidate = candidates.find(row => row.port === 4310);
    assert.equal(candidate.restartFile, process.execPath);
    assert.deepEqual(candidate.restartArgs, [server, '--port', '4310']);
    assert.equal(candidate.restartCwd, project);
    let spec;
    await restartLocalProject({
      candidate: { ...candidate, runtimeState: 'starting' }, logRoot: root,
      start: async value => { spec = value; return { pid: 12345 }; },
    });
    assert.equal(spec.file, process.execPath);
    assert.equal(spec.cwd, project);
    assert.deepEqual(spec.args, [server, '--port', '4310']);
    assert.equal(spec.waitForExit, false);
    await assert.rejects(restartLocalProject({ candidate, logRoot: root }), /not allowlisted/);
  } finally { removeTree(root); }
});

test('project stop targets a validated process tree without a shell', async () => {
  let windows;
  const result = await stopLocalProject({
    candidate: { pid: 42, runtimeState: 'stopping' }, platform: 'win32',
    execute: async (file, args, timeout) => { windows = { file, args, timeout }; },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(windows, { file: 'taskkill.exe', args: ['/PID', '42', '/T', '/F'], timeout: 12000 });
  let posix;
  await stopLocalProject({
    candidate: { pid: 43, runtimeState: 'stopping' }, platform: 'linux',
    kill: (pid, signal) => { posix = { pid, signal }; },
  });
  assert.deepEqual(posix, { pid: 43, signal: 'SIGTERM' });
  await assert.rejects(stopLocalProject({ candidate: { pid: 0, runtimeState: 'stopping' } }), /not allowlisted/);
  await assert.rejects(stopLocalProject({ candidate: { pid: 42, runtimeState: 'running' } }), /not allowlisted/);
});

test('candidate scoring marks a workspace process without overstating its origin', () => {
  const result = candidateScore({ port: 3000, title: 'App', command: 'node D:\\work\\shop\\server.js', devServer: true }, {
    cwd: 'D:\\work\\shop', workspacePath: 'D:\\work\\shop', urls: [], platform: 'win32',
  });
  assert.equal(result.relation, 'conversation');
  assert.equal(result.reason, 'Matches the current project');
  assert.ok(result.score >= 100);
});
