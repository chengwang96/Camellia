'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { discoverLocalProjects, extractLocalUrls, candidateScore, pathContained } = require('../src/main/project-discovery');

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

test('candidate scoring marks a workspace process without overstating its origin', () => {
  const result = candidateScore({ port: 3000, title: 'App', command: 'node D:\\work\\shop\\server.js', devServer: true }, {
    cwd: 'D:\\work\\shop', workspacePath: 'D:\\work\\shop', urls: [], platform: 'win32',
  });
  assert.equal(result.relation, 'conversation');
  assert.equal(result.reason, 'Matches the current project');
  assert.ok(result.score >= 100);
});
