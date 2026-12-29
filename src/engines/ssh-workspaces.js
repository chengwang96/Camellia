'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const SSH_HOST = /^(?:[A-Za-z0-9_.-]+@)?(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])$/;
const SSH_PORT = /^\d{1,5}$/;
const REMOTE_PATH = /^\/(?!\/)(?:[^\0\r\n])*$/;
const MAX_OUTPUT = 4 * 1024 * 1024;

function sshQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function sshTarget(value) {
  return String(value || '').trim();
}

function normalizeSshWorkspace(value = {}) {
  const host = sshTarget(value.host || value.hostAlias);
  if (!host || host.length > 255 || !SSH_HOST.test(host) || host.startsWith('-'))
    throw new Error('Enter an SSH host as user@host, an alias, or an address');
  const port = value.port === undefined || value.port === null || value.port === ''
    ? 22 : Number(value.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SSH port must be between 1 and 65535');
  const remotePath = String(value.remotePath || value.path || '').trim();
  if (!REMOTE_PATH.test(remotePath) || remotePath.includes('..'))
    throw new Error('Choose an absolute Linux directory without parent segments');
  return {
    kind: 'ssh',
    host,
    port,
    remotePath: path.posix.normalize(remotePath).replace(/\/+$/, '') || '/',
    ...(value.name ? { name: String(value.name).trim().slice(0, 120) } : {}),
  };
}

function isSshWorkspace(workspace) {
  return workspace?.kind === 'ssh' && typeof workspace.host === 'string'
    && typeof workspace.remotePath === 'string' && workspace.remotePath.startsWith('/');
}

function sshDisplayPath(workspace) {
  return workspace.remotePath || workspace.path;
}

function sshCommandArgs(workspace, extraArgs = []) {
  const host = sshTarget(workspace.host);
  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=15',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=4',
    ...(Number(workspace.port) && Number(workspace.port) !== 22 ? ['-p', String(Number(workspace.port))] : []),
  ];
  // System OpenSSH reads the user's config and agent. Never prompt on the
  // desktop's hidden pipes; missing key/agent auth gets an actionable error.
  if (host.startsWith('-')) throw new Error('Invalid SSH host');
  args.push('--', host, ...extraArgs);
  return args;
}

// A reverse port forward gives the remote Codex process a private loopback
// route back to the desktop API router. The tunnel is owned by the remote
// app-server process and closes with it; no public listener is opened.
function sshTunnelArgs(workspace, localPort, remotePort, extraArgs = []) {
  const host = sshTarget(workspace.host);
  localPort = Number(localPort);
  remotePort = Number(remotePort);
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535
      || !Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535)
    throw new Error('Invalid SSH tunnel ports');
  if (host.startsWith('-')) throw new Error('Invalid SSH host');
  return [
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4',
    ...(Number(workspace.port) && Number(workspace.port) !== 22 ? ['-p', String(Number(workspace.port))] : []),
    '-R', '127.0.0.1:' + remotePort + ':127.0.0.1:' + localPort,
    '--', host, ...extraArgs,
  ];
}

function runSsh(executable, workspace, command, {
  timeout = 30000, input = '', maxOutput = MAX_OUTPUT, env = process.env, signal,
} = {}) {
  return new Promise((resolve, reject) => {
    if (!path.isAbsolute(executable)) return reject(new Error('OpenSSH executable path must be absolute'));
    const args = sshCommandArgs(workspace, [command]);
    const child = spawn(executable, args, {
      env, cwd: os.tmpdir(), windowsHide: true, shell: false,
      stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '', size = 0, settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!child.killed && child.exitCode === null && child.signalCode === null) child.kill();
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('SSH command timed out after ' + Math.round(timeout / 1000) + 's')),
      Math.max(1000, Number(timeout) || 30000));
    const abort = () => finish(Object.assign(new Error('SSH command canceled'), { name: 'AbortError' }));
    if (signal) {
      if (signal.aborted) return abort();
      signal.addEventListener('abort', abort, { once: true });
    }
    child.stdout.on('data', data => {
      size += data.length;
      if (size > maxOutput) return finish(new Error('SSH command output exceeded the limit'));
      stdout += data;
    });
    child.stderr.on('data', data => { stderr = (stderr + data).slice(-16000); });
    child.once('error', error => finish(Object.assign(new Error('Could not run OpenSSH: ' + error.message), { cause: error })));
    child.once('close', code => {
      if (signal) signal.removeEventListener('abort', abort);
      if (code === 0) return finish(null, { stdout, stderr });
      const detail = stderr.trim() || stdout.trim() || 'OpenSSH exited with code ' + code;
      finish(new Error(detail.slice(0, 4000)));
    });
    if (input) child.stdin.end(input);
  });
}

function shellJson(value) {
  return sshQuote(JSON.stringify(value));
}

function sshWorkspaceCommand(workspace, script) {
  return 'cd -- ' + sshQuote(workspace.remotePath) + ' && ' + script;
}

async function probeSsh(executable, workspace, options = {}) {
  const script = [
    'set -eu',
    'printf "camellia-ssh-v1\\n"',
    'printf "home=%s\\n" "$HOME"',
    'printf "os=%s\\n" "$(uname -s 2>/dev/null || echo unknown)"',
    'printf "arch=%s\\n" "$(uname -m 2>/dev/null || echo unknown)"',
    'test -d ' + sshQuote(workspace.remotePath),
    'printf "path=%s\\n" ' + sshQuote(workspace.remotePath),
  ].join('\n');
  const result = await runSsh(executable, workspace, script, { ...options, timeout: options.timeout || 30000 });
  const rows = Object.fromEntries(result.stdout.split('\n').filter(Boolean)
    .map(line => line.includes('=') ? [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)] : [line, '']));
  if (!Object.hasOwn(rows, 'camellia-ssh-v1')) throw new Error('The SSH host did not answer as a Camellia-capable Linux shell');
  if (rows.os !== 'Linux') throw new Error('SSH workspaces currently require a Linux host');
  return { host: workspace.host, port: workspace.port, remotePath: workspace.remotePath,
    home: rows.home || '', os: rows.os, arch: rows.arch || '', path: rows.path || workspace.remotePath };
}

async function listRemoteDirectories(executable, workspace, folder, options = {}) {
  const target = path.posix.resolve(folder || workspace.remotePath);
  const script = [
    'set -eu',
    'test -d ' + sshQuote(target),
    'printf "@@camellia-list@@\\n"',
    'find -- ' + sshQuote(target) + ' -mindepth 1 -maxdepth 1 -type d -printf "%f\\n"',
  ].join('\n');
  const result = await runSsh(executable, workspace, script, { ...options, timeout: options.timeout || 30000 });
  const marker = '@@camellia-list@@\n';
  const index = result.stdout.indexOf(marker);
  return { path: target, directories: (index < 0 ? '' : result.stdout.slice(index + marker.length)).split('\n')
    .filter(Boolean).map(name => ({ name, path: path.posix.join(target, name) })).slice(0, 1000) };
}

async function installRemoteCodex(executable, workspace, {
  packageFile, version, options = {}, signal,
} = {}) {
  const home = options.home || '$HOME';
  const base = '.camellia/codex/' + String(version || 'pinned').replace(/[^A-Za-z0-9._-]/g, '_');
  const remoteFile = base + '.tgz';
  const script = [
    'set -eu',
    'mkdir -p "$HOME/.camellia/codex"',
    'cat > "$HOME/' + remoteFile + '"',
    'cd "$HOME/.camellia/codex"',
    'rm -rf "' + base + '.unpack"',
    'mkdir -p "' + base + '.unpack"',
    'tar -xzf "' + remoteFile + '" -C "' + base + '.unpack"',
    'node_bin="$(command -v node || true)"',
    'if [ -z "$node_bin" ]; then echo "Node.js is required on the SSH host before installing the Codex runtime" >&2; exit 42; fi',
    'find "' + base + '.unpack/package" -type f -path "*/vendor/*/bin/codex" -print -quit | while read -r codex; do test -n "$codex"; chmod +x "$codex"; mkdir -p "' + base + '"; ln -sfn "$(cd "$(dirname "$codex")" && pwd)/$(basename "$codex")" "$HOME/' + base + '/runtime/codex"; done',
    'test -x "$HOME/' + base + '/runtime/codex"',
    'printf "%s" "$HOME/' + base + '/runtime/codex"',
  ].join('\n');
  if (!packageFile) throw new Error('A Linux Codex runtime archive is required');
  return runSsh(executable, workspace, script, { input: fs.readFileSync(packageFile), timeout: 180000, maxOutput: 16000, signal });
}

function scopedRouterCommand({ routerUrl, token, model }) {
  return {
    ssh: ['-R', '0:127.0.0.1:' + new URL(routerUrl).port],
    env: { CAMELLIA_SSH_ROUTER: routerUrl, CAMELLIA_SSH_ROUTER_TOKEN: token, CAMELLIA_SSH_MODEL: model },
  };
}

module.exports = {
  SSH_HOST, SSH_PORT, REMOTE_PATH, MAX_OUTPUT,
  sshQuote, normalizeSshWorkspace, isSshWorkspace, sshDisplayPath, sshCommandArgs, sshTunnelArgs, sshWorkspaceCommand,
  runSsh, probeSsh, listRemoteDirectories, installRemoteCodex, scopedRouterCommand, shellJson,
};
