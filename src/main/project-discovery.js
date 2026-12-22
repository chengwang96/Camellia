'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { nodeCandidates, npmCandidates } = require('./runtime-paths');
const { startBackgroundProcess } = require('../engines/background-process.cjs');

const COMMON_PORTS = new Set([3000, 3001, 4173, 4200, 5000, 5173, 5174, 7000, 8000, 8001, 8080, 8081, 8888, 9000]);
const DEV_EXECUTABLES = /^(?:node|nodejs|npm|npx|bun|deno|python|python3|pythonw|ruby|php|java|javaw|dotnet|go|cmd|powershell|pwsh)(?:\.exe)?$/i;
const CAMELLIA_EXECUTABLES = /^(?:camellia(?:\s+dev)?|camellia-remote-guard|camellia-tailnet)(?:\.exe)?$/i;
const RESTART_EXECUTABLES = /^(?:node|nodejs|bun|deno|python|python3|pythonw|ruby|php|java|javaw|dotnet)(?:\.exe)?$/i;
const DEV_SERVER_COMMANDS = [
  /(?:^|[\\/\s])vite(?:\.js)?(?:\s|$)/i,
  /(?:^|[\\/\s])(?:next(?:-server|\.js)?|nuxt(?:\.js)?|astro|remix|react-scripts|vue-cli-service|webpack-dev-server|parcel|http-server|live-server|storybook)(?:\s|$)/i,
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve)\b/i,
  /\bhttp\.server\b/i, /\bmanage\.py\s+runserver\b/i,
  /\b(?:uvicorn|gunicorn|flask|rails\s+server)\b/i,
  /\bphp\s+-s\b/i, /\bdotnet\s+run\b/i,
];

function extractLocalUrls(value) {
  const text = String(value || '');
  const urls = new Set();
  for (const match of text.matchAll(/https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/[\w\-./?%&=+#~]*)?/gi)) {
    try {
      const url = new URL(match[0].replace(/[.,;:!?，。；！？、)\]}"']+$/u, ''));
      if (!url.port) continue;
      url.hash = '';
      urls.add(url.href);
    } catch {}
  }
  return [...urls];
}

function processCommand(process) {
  return [process?.name, process?.executablePath, process?.commandLine].filter(Boolean).join(' ').toLowerCase();
}

function executableName(value) {
  return String(value || '').split(/[\\/]/).pop();
}

function splitCommandLine(value) {
  const args = [];
  let token = '', quoted = false, active = false, slashes = 0;
  const flushSlashes = () => { token += '\\'.repeat(slashes); slashes = 0; };
  for (const char of String(value || '')) {
    if (char === '\\') { slashes++; active = true; continue; }
    if (char === '"') {
      token += '\\'.repeat(Math.floor(slashes / 2));
      if (slashes % 2) token += '"';
      else quoted = !quoted;
      slashes = 0; active = true; continue;
    }
    flushSlashes();
    if (/\s/.test(char) && !quoted) {
      if (active) args.push(token);
      token = ''; active = false;
    } else { token += char; active = true; }
  }
  flushSlashes();
  if (active) args.push(token);
  return args;
}

function processRestartSpec(row, platform = process.platform, projectRoot = '') {
  const pathApi = platform === 'win32' ? path.win32 : path;
  const argv = splitCommandLine(row.commandLine);
  const file = row.executablePath || (pathApi.isAbsolute(argv[0] || '') ? argv[0] : '');
  if (!pathApi.isAbsolute(file) || !RESTART_EXECUTABLES.test(executableName(file))) return null;
  const args = argv.slice(1);
  if (args.some(value => value.includes('\0'))) return null;
  let cwd = pathApi.isAbsolute(projectRoot || '') ? projectRoot : '';
  if (!cwd) {
    for (const arg of args) {
      if (!pathApi.isAbsolute(arg)) continue;
      let stat;
      try { stat = fs.statSync(arg); } catch { continue; }
      const base = stat.isDirectory() ? arg : pathApi.dirname(arg);
      const normalized = arg.replace(/\\/g, '/');
      const marker = normalized.toLowerCase().lastIndexOf('/node_modules/');
      if (marker > 0) {
        const candidate = arg.slice(0, marker);
        try { if (fs.statSync(candidate).isDirectory()) { cwd = candidate; break; } } catch {}
      }
      let current = base;
      while (true) {
        if (fs.existsSync(pathApi.join(current, 'package.json'))) { cwd = current; break; }
        const parent = pathApi.dirname(current);
        if (parent === current) break;
        current = parent;
      }
      if (!cwd) cwd = base;
      break;
    }
  }
  if (!cwd) return null;
  return { restartFile: file, restartArgs: args, restartCwd: cwd };
}

function isCamelliaProcess(row, context) {
  const executable = executableName(row.executablePath || row.name || '');
  if (CAMELLIA_EXECUTABLES.test(executable)) return true;
  if ((context.selfPids || []).map(Number).includes(Number(row.pid))) return true;
  const selfName = executableName(context.selfProcessName || context.selfExecutablePath || '').toLowerCase();
  if (selfName && executable.toLowerCase() === selfName) return true;
  if (!context.selfExecutablePath || !row.executablePath) return false;
  const normalize = value => {
    const text = String(value).replace(/\\/g, '/');
    return context.platform === 'win32' ? text.toLowerCase() : text;
  };
  return normalize(row.executablePath) === normalize(context.selfExecutablePath);
}

function workspaceProjects(context) {
  const projects = [], seen = new Set();
  const normalize = value => {
    const resolved = path.resolve(String(value || ''));
    return context.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const selfRoot = context.selfAppRoot ? normalize(context.selfAppRoot) : '';
  for (const value of [context.workspacePath, context.cwd]) {
    if (!value) continue;
    const root = path.resolve(value), key = normalize(root);
    if (seen.has(key) || key === selfRoot) continue;
    seen.add(key);
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); } catch { continue; }
    const script = ['dev', 'start'].find(name => typeof manifest.scripts?.[name] === 'string' && manifest.scripts[name].trim());
    if (!script) continue;
    const command = manifest.scripts[script];
    const portMatch = /(?:--port(?:=|\s+)|\bPORT=)(\d{1,5})\b/i.exec(command);
    projects.push({
      root, script, command, running: false,
      port: portMatch ? Number(portMatch[1]) : null,
      name: String(manifest.productName || manifest.name || path.basename(root)).slice(0, 160),
    });
  }
  return projects;
}

function pathContained(root, candidate, platform = process.platform) {
  if (!root || !candidate) return false;
  const normalize = value => {
    let text = String(value).replace(/\\/g, '/').replace(/\/$/, '');
    return platform === 'win32' ? text.toLowerCase() : text;
  };
  const parent = normalize(root), child = normalize(candidate);
  return child.includes(parent);
}

function candidateScore(candidate, context = {}) {
  const urls = new Set(context.urls || []);
  const portUrl = `http://127.0.0.1:${candidate.port}/`;
  const mentioned = urls.has(portUrl) || urls.has(`http://localhost:${candidate.port}/`);
  const command = candidate.command || '';
  const workspaceMatch = [context.cwd, context.workspacePath].filter(Boolean)
    .some(root => pathContained(root, command, context.platform));
  const mentionedProject = [...urls].some(url => command.includes(url.toLowerCase()));
  let score = 0, relation = 'machine', reason = 'Running on this computer';
  if (workspaceMatch) {
    score += 90;
    relation = 'conversation';
    reason = 'Matches the current project';
  }
  if (mentioned || mentionedProject) {
    score += 110;
    relation = 'conversation';
    reason = 'Linked from this conversation';
  }
  if (COMMON_PORTS.has(candidate.port)) score += 18;
  if (candidate.title) score += 4;
  if (candidate.devServer) score += 6;
  return { score, relation, reason };
}

function windowsInventoryScript() {
  return `$listeners = Get-NetTCPConnection -State Listen;
$ids = @($listeners | Select-Object -ExpandProperty OwningProcess -Unique);
$processes = Get-CimInstance Win32_Process | Where-Object { $ids -contains $_.ProcessId } |
  Select-Object ProcessId,Name,ExecutablePath,CommandLine,CreationDate;
[pscustomobject]@{
  listeners = @($listeners | Select-Object LocalAddress,LocalPort,OwningProcess);
  processes = @($processes)
} | ConvertTo-Json -Depth 4 -Compress`;
}

function execText(file, args, timeout = 12000) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => error ? reject(Object.assign(new Error(stderr || error.message), { cause: error })) : resolve(stdout));
  });
}

async function listListeningProcesses(platform = process.platform) {
  if (platform === 'win32') {
    const output = await execText('powershell.exe', ['-NoProfile', '-Command', windowsInventoryScript()]);
    const inventory = JSON.parse(output);
    const processes = new Map((inventory.processes || []).map(row => [Number(row.ProcessId), row]));
    return (inventory.listeners || []).map(row => {
      const process = processes.get(Number(row.OwningProcess)) || {};
      return {
        address: row.LocalAddress,
        port: Number(row.LocalPort),
        pid: Number(row.OwningProcess),
        name: process.Name || 'process',
        executablePath: process.ExecutablePath || '',
        commandLine: process.CommandLine || '',
        createdAt: process.CreationDate || null,
      };
    });
  }
  const output = await execText('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn']);
  const ids = new Set();
  const listeners = [];
  let current = null;
  for (const line of output.split('\n')) {
    const prefix = line[0], value = line.slice(1);
    if (prefix === 'p') {
      current = { pid: Number(value), name: '', commandLine: '', address: '', port: 0 };
      ids.add(current.pid);
      listeners.push(current);
    } else if (prefix === 'c' && current) current.name = value;
    else if (prefix === 'n' && current) {
      const match = /:(\d+)$/.exec(value);
      current.port = Number(match?.[1]) || 0;
      current.address = value.startsWith('*') ? '0.0.0.0' : value.split(':')[0];
    }
  }
  if (ids.size) {
    const details = await execText('ps', ['-p', [...ids].join(','), '-o', 'pid=,comm=,args=']);
    const commands = new Map(details.split('\n').map(line => {
      const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
      return match ? [Number(match[1]), { name: match[2], commandLine: match[3] }] : null;
    }).filter(Boolean));
    for (const listener of listeners) Object.assign(listener, commands.get(listener.pid) || {});
  }
  return listeners;
}

function probeProject(candidate, timeoutMs = 1500) {
  return new Promise(resolve => {
    const url = `http://127.0.0.1:${candidate.port}/`;
    const request = http.get(url, { timeout: timeoutMs, agent: false }, response => {
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 65536) { request.destroy(); return; }
        chunks.push(chunk);
      });
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const html = /text\/html|application\/xhtml/i.test(response.headers['content-type'] || '') || /^\s*(?:<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>])/i.test(text);
        const title = html ? (/<title[^>]*>([^<]{1,200})<\/title>/i.exec(text)?.[1] || '').replace(/\s+/g, ' ').trim() : '';
        resolve({ ok: true, html, title, status: response.statusCode || 0 });
      });
      response.on('error', () => resolve({ ok: false }));
    });
    request.on('timeout', () => { request.destroy(); resolve({ ok: false }); });
    request.on('error', () => resolve({ ok: false }));
  });
}

async function discoverLocalProjects({
  context = {}, inventory = null, probe = probeProject, maxCandidates = 12,
} = {}) {
  const rows = inventory || await listListeningProcesses(context.platform);
  const projects = workspaceProjects(context);
  const ports = new Map();
  for (const row of rows) {
    if (!Number.isInteger(row.port) || row.port < 1 || row.port > 65535 || ports.has(row.port) || isCamelliaProcess(row, context)) continue;
    const executable = executableName(row.executablePath || row.name || '');
    const devRuntime = DEV_EXECUTABLES.test(executable);
    const command = processCommand(row);
    const recognizedDevServer = DEV_SERVER_COMMANDS.some(pattern => pattern.test(command));
    const workspaceMatch = [context.cwd, context.workspacePath].filter(Boolean)
      .some(root => pathContained(root, command, context.platform));
    const mentioned = (context.urls || []).some(url => command.includes(url.toLowerCase())
      || Number(new URL(url).port) === row.port);
    if (!mentioned && !workspaceMatch && !(devRuntime && recognizedDevServer)) continue;
    ports.set(row.port, {
      port: row.port, pid: row.pid, processName: row.name || executable,
      executablePath: row.executablePath || '', commandLine: row.commandLine || '',
      command, devServer: devRuntime && recognizedDevServer, title: '', status: 0,
    });
  }
  const ordered = [...ports.values()].sort((a, b) => Number(COMMON_PORTS.has(b.port)) - Number(COMMON_PORTS.has(a.port)) || a.port - b.port);
  const candidates = [];
  for (const candidate of ordered.slice(0, 32)) {
    const result = await probe(candidate);
    if (!result.ok || !result.html) continue;
    Object.assign(candidate, result);
    const scored = candidateScore(candidate, context);
    const project = projects.find(item => !item.running
      && (pathContained(item.root, candidate.command, context.platform) || (item.port && item.port === candidate.port)));
    if (project) project.running = true;
    candidates.push({
      id: `${candidate.pid}:${candidate.port}`,
      url: `http://127.0.0.1:${candidate.port}/`,
      title: candidate.title || `Local project :${candidate.port}`,
      port: candidate.port,
      pid: candidate.pid,
      processName: candidate.processName,
      status: candidate.status,
      runtimeState: 'running',
      ...(project ? { projectRoot: project.root, startCwd: project.root, startScript: project.script } : {}),
      ...(processRestartSpec(candidate, context.platform, project?.root) || {}),
      ...scored,
    });
  }
  for (const project of projects.filter(item => !item.running)) {
    const id = createHash('sha256').update(project.root).digest('hex').slice(0, 16);
    candidates.push({
      id: 'workspace:' + id,
      url: project.port ? `http://127.0.0.1:${project.port}/` : '',
      title: project.name,
      port: project.port,
      pid: null,
      processName: '',
      status: 0,
      runtimeState: 'stopped',
      reason: 'Project in this workspace', relation: 'workspace', score: 45,
      projectRoot: project.root, startCwd: project.root, startScript: project.script,
    });
  }
  return candidates.sort((a, b) => b.score - a.score || (a.port || 0) - (b.port || 0)).slice(0, maxCandidates);
}

async function startWorkspaceProject({
  candidate, logRoot, resourcesPath = process.resourcesPath, platform = process.platform,
  env = process.env, start = startBackgroundProcess,
}) {
  if (!candidate || !path.isAbsolute(candidate.startCwd || '') || !['dev', 'start'].includes(candidate.startScript))
    throw new Error('The project start action is not allowlisted');
  const node = nodeCandidates({ resourcesPath, platform, env }).find(file => { try { return fs.statSync(file).isFile(); } catch { return false; } });
  if (!node) throw new Error('Node.js is required to start this project');
  const npm = npmCandidates(node, { resourcesPath, platform, env }).find(file => { try { return fs.statSync(file).isFile(); } catch { return false; } });
  if (!npm) throw new Error('npm is required to start this project');
  const logs = path.join(logRoot, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const id = createHash('sha256').update(path.resolve(candidate.startCwd)).digest('hex').slice(0, 16);
  return start({
    file: node,
    cwd: path.resolve(candidate.startCwd),
    args: [npm, 'run', candidate.startScript],
    logFile: path.join(logs, id + '.log'),
    waitForExit: false,
  });
}

async function restartLocalProject({
  candidate, logRoot, platform = process.platform, start = startBackgroundProcess,
}) {
  const pathApi = platform === 'win32' ? path.win32 : path;
  if (candidate?.runtimeState !== 'starting' || !pathApi.isAbsolute(candidate.restartFile || '')
      || !pathApi.isAbsolute(candidate.restartCwd || '') || !RESTART_EXECUTABLES.test(executableName(candidate.restartFile))
      || !Array.isArray(candidate.restartArgs) || candidate.restartArgs.some(value => typeof value !== 'string' || value.includes('\0')))
    throw new Error('The project restart action is not allowlisted');
  const logs = path.join(logRoot, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const id = createHash('sha256').update(JSON.stringify([candidate.restartFile, candidate.restartCwd, candidate.restartArgs])).digest('hex').slice(0, 16);
  return start({
    file: candidate.restartFile,
    cwd: candidate.restartCwd,
    args: [...candidate.restartArgs],
    logFile: path.join(logs, id + '.log'),
    waitForExit: false,
  });
}

async function stopLocalProject({ candidate, platform = process.platform, execute = execText,
  kill = (pid, signal) => process.kill(pid, signal),
} = {}) {
  const pid = Number(candidate?.pid);
  if (candidate?.runtimeState !== 'stopping' || !Number.isInteger(pid) || pid < 1)
    throw new Error('The project stop action is not allowlisted');
  if (platform === 'win32') await execute('taskkill.exe', ['/PID', String(pid), '/T', '/F'], 12000);
  else kill(pid, 'SIGTERM');
  return { ok: true, pid };
}

module.exports = { discoverLocalProjects, extractLocalUrls, candidateScore, pathContained, listListeningProcesses, probeProject, startWorkspaceProject, restartLocalProject, stopLocalProject, processRestartSpec, splitCommandLine };
