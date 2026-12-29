'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { sshQuote, sshCommandArgs, sshTunnelArgs, isSshWorkspace } = require('./ssh-workspaces');

function findSystemSsh(env = process.env) {
  const candidates = process.platform === 'win32'
    ? [path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe'),
      path.join(env.ProgramFiles || 'C:\\Program Files', 'OpenSSH', 'ssh.exe')]
    : ['/usr/bin/ssh', '/bin/ssh'];
  return candidates.find(file => { try { return fs.statSync(file).isFile(); } catch { return false; } }) || '';
}

function shellEnvironment(values = {}) {
  return Object.entries(values).filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => 'export ' + key + '=' + sshQuote(String(value)) + ';').join(' ');
}

function remoteCodexSpec({ workspace, remoteExe, home, route, model, contextWindow, cwd, env = {}, developerInstructions,
  tunnelPort = 18788 }) {
  if (!isSshWorkspace(workspace)) throw new Error('A verified SSH workspace is required');
  const target = cwd || workspace.remotePath;
  if (!target || !target.startsWith('/')) throw new Error('SSH conversations require an absolute Linux working directory');
  const configHome = '$HOME/' + String(home || '.camellia/codex').replace(/^\/+/, '').replace(/\/+$/, '') + '/config';
  // OpenSSH -R starts a listener on the remote loopback. Keep the router URL
  // and this forward in lockstep; the remote process never receives the key.
  const apiBase = `http://127.0.0.1:${tunnelPort}`;
  const localRouterPort = new URL(route.baseUrl).port || (new URL(route.baseUrl).protocol === 'https:' ? 443 : 80);
  const environment = {
    ...env,
    CODEX_HOME: configHome,
    CAMELLIA_CODEX_API_KEY: route.authToken || 'proxy-managed',
  };
  const config = [
    'model_provider = "camellia"',
    'cli_auth_credentials_store = "file"',
    'web_search = "disabled"',
    'model_providers.camellia.name = "Camellia API routes"',
    'model_providers.camellia.base_url = ' + JSON.stringify(apiBase + '/v1'),
    'model_providers.camellia.wire_api = "responses"',
    'model_providers.camellia.env_key = "CAMELLIA_CODEX_API_KEY"',
    'model_providers.camellia.supports_websockets = false',
    'model_providers.camellia.request_max_retries = 1',
    'model_providers.camellia.stream_max_retries = 1',
    'model_providers.camellia.stream_idle_timeout_ms = 180000',
    '',
  ].join('\n');
  const instructions = [
    'You are running through Camellia on an SSH workspace.',
    'Use only Linux paths and commands. The working directory is on the remote host.',
    developerInstructions || '',
    '',
  ].filter(Boolean).join('\n');
  const setup = [
    'set -eu',
    'cd -- ' + sshQuote(target),
    'camellia_base="$HOME/.camellia/codex"',
    'camellia_runtime="$camellia_base/runtime/codex"',
    'camellia_config="$camellia_base/config"',
    'mkdir -p -- "$camellia_config"',
    '[ -x "$camellia_runtime" ] || { echo "Install the Codex runtime from Camellia Workspace settings before starting this conversation" >&2; exit 40; }',
    'cat > "$camellia_config/config.toml" <<\'CAMELLIA_CONFIG\'',
    config,
    'CAMELLIA_CONFIG',
    'cat > "$camellia_config/AGENTS.md" <<\'CAMELLIA_INSTRUCTIONS\'',
    instructions,
    'CAMELLIA_INSTRUCTIONS',
    shellEnvironment({ CODEX_HOME: '$camellia_config', CAMELLIA_CODEX_API_KEY: route.authToken || 'proxy-managed' }),
    'exec "$camellia_runtime" app-server' +
      (Number.isInteger(contextWindow) && contextWindow >= 4096 ? ' -c ' + sshQuote('model_context_window=' + contextWindow) : '') +
      ' -c ' + sshQuote('features.default_mode_request_user_input=true'),
  ].join('\n');
  return {
    exe: findSystemSsh(),
    // The local working directory must exist for Node's spawn options. The
    // remote process immediately changes to the verified Linux path.
    cwd: os.tmpdir(),
    remoteCwd: target,
    args: sshTunnelArgs(workspace, localRouterPort, tunnelPort, [setup]),
    env: process.env,
    model,
    developerInstructions: instructions,
    permissions: { approvalPolicy: 'untrusted', sandbox: 'workspace-write' },
    ssh: { workspace, home: configHome, remoteExe },
  };
}

class SshCodexTransport {
  constructor({ spec, spawnProcess = spawn, log = () => {} }) {
    this.spec = spec;
    this.log = log;
    this.child = spawnProcess(spec.exe, spec.args, {
      env: spec.env, cwd: spec.cwd || os.tmpdir(), windowsHide: true, shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }
  destroy() {
    try { this.child.kill(); } catch { /* already gone */ }
  }
}

module.exports = { findSystemSsh, remoteCodexSpec, SshCodexTransport, shellEnvironment };
