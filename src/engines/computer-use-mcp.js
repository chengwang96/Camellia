'use strict';

// Minimal line-delimited MCP client for the two upstream runtimes. Keeping
// this dependency-free lets the Electron host own process lifetime and error
// boundaries instead of loading a second MCP SDK into the main process.
const { spawn, execFile } = require('node:child_process');
const { once } = require('node:events');
const path = require('node:path');

const MAX_LINE = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120000;

class McpProcess {
  constructor({ file, args = [], cwd = process.cwd(), env = {}, label = 'mcp', log = () => {}, verboseLog = () => {} }) {
    Object.assign(this, { file, args, cwd, env, label, log, verboseLog });
    this.child = null;
    this.buffer = '';
    this.pending = new Map();
    this.nextId = 1;
    this.ready = false;
    this.closed = false;
    this.closePromise = null;
  }

  async start({ timeoutMs = 20000 } = {}) {
    if (this.ready) return this;
    if (this.closed) throw new Error(this.label + ' session is already closed');
    const child = spawn(this.file, this.args, {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      shell: false,
      windowsHide: true,
      // Give the force-close path a whole process group to terminate on
      // POSIX. Window descendants are terminated by taskkill /T below.
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.on('error', error => this.#failAll(error));
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => this.#onData(chunk));
    // Upstream runtimes print module-loading and proxy traces on stderr. Keep
    // them behind the detailed diagnostic switch; malformed protocol lines are
    // still ordinary errors because the transport cannot use them.
    child.stderr.on('data', chunk => this.verboseLog(this.label + ': ' + String(chunk).trim().slice(0, 2000)));
    child.once('error', error => this.#failAll(error));
    child.once('exit', (code, signal) => this.#failAll(new Error(this.label + ' exited (' + (signal || code) + ')')));
    const init = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'Camellia', version: '1.0.0' },
    }, { timeoutMs });
    this.serverInfo = init?.serverInfo || null;
    this.capabilities = init?.capabilities || null;
    this.instructions = String(init?.instructions || '');
    this.serverVersion = this.serverInfo?.version || '';
    this.#notify('notifications/initialized', {});
    this.ready = true;
    return this;
  }

  #onData(chunk) {
    this.buffer += chunk;
    if (Buffer.byteLength(this.buffer, 'utf8') > MAX_LINE + 64 * 1024) {
      this.#failAll(new Error(this.label + ' response exceeded the transport bound'));
      return;
    }
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); }
      catch { this.verboseLog(this.label + ': ignored a malformed JSON line'); continue; }
      if (message.id === undefined) continue;
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message || 'MCP request failed'));
      else pending.resolve(message.result);
    }
  }

  #failAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  request(method, params, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (!this.child || this.closed) return Promise.reject(new Error(this.label + ' is not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(this.label + ' request timed out: ' + method));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.stdin.write(JSON.stringify(this.#envelope(id, method, params)) + '\n');
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  #notify(method, params) {
    if (!this.child || this.closed) return;
    try { this.child.stdin.write(JSON.stringify(this.#envelope(undefined, method, params)) + '\n'); } catch {}
  }

  #envelope(id, method, params) {
    const message = { jsonrpc: '2.0', method, params };
    if (id !== undefined) message.id = id;
    // Cua Driver's modern wire profile only retains the legacy initialize
    // flow when later requests omit namespaced protocol metadata. Chrome
    // DevTools MCP accepts the same legacy shape.
    return message;
  }

  async listTools() {
    return this.request('tools/list', {});
  }

  async callTool(name, args = {}, options = {}) {
    return this.request('tools/call', { name, arguments: args }, options);
  }

  #terminateTree(child) {
    return new Promise(resolve => {
      if (!child?.pid) { resolve(); return; }
      if (process.platform === 'win32') {
        execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => resolve());
        return;
      }
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch { try { child.kill('SIGKILL'); } catch {} }
      resolve();
    });
  }

  close({ force = false } = {}) {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const child = this.child;
    const closing = (async () => {
      if (!child) {
        this.#failAll(new Error(this.label + ' closed'));
        return;
      }
      // Tell a conforming upstream to abandon work it has not finished, then
      // give it a short chance to exit. A forced close is used by Stop and
      // Take over: waiting for the process to actually leave is what makes the
      // no-late-input guarantee meaningful.
      for (const id of [...this.pending.keys()]) {
        try {
          child.stdin.write(JSON.stringify(this.#envelope(undefined, 'notifications/cancelled',
            { requestId: id, reason: force ? 'Camellia stopped the task' : 'Camellia closed the task' })) + '\n');
        } catch {}
      }
      if (force) this.#failAll(new Error(this.label + ' stopped'));
      try { child.stdin.end(); } catch {}
      const waitExit = milliseconds => new Promise(resolve => {
        if (child.exitCode !== null) { resolve(true); return; }
        const timer = setTimeout(() => { child.off('exit', exited); resolve(false); }, milliseconds);
        timer.unref?.();
        const exited = () => { clearTimeout(timer); resolve(true); };
        child.once('exit', exited);
      });
      // A forced stop (Stop, Take over, shutdown) must terminate the upstream
      // before a delayed action can land. Only an ordinary close waits for the
      // child to drain its own shutdown.
      let exited = force ? false : await waitExit(4000);
      if (!exited) {
        await this.#terminateTree(child);
        exited = await waitExit(force ? 5000 : 2000);
      }
      if (!exited) {
        this.#failAll(new Error(this.label + ' did not stop'));
        throw new Error(this.label + ' did not stop');
      }
      this.#failAll(new Error(this.label + (force ? ' stopped' : ' closed')));
    })();
    // A failed termination must be retryable. Caching the rejection would make
    // a second Stop call return the same failure without touching the process.
    this.closePromise = closing.catch(error => {
      this.closePromise = null;
      throw error;
    });
    return this.closePromise;
  }
}

function toolText(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  return content.map(item => item?.type === 'text' ? String(item.text || '')
    : item?.type === 'image' ? '[image: ' + String(item.mimeType || 'image') + ']' : '').filter(Boolean).join('\n');
}

function toolImages(result) {
  return (Array.isArray(result?.content) ? result.content : [])
    .filter(item => item?.type === 'image' && item.data)
    .map(item => ({ mimeType: item.mimeType || 'image/png', data: String(item.data) }));
}

function unwrapToolResult(result) {
  return {
    ok: result?.isError !== true,
    text: toolText(result),
    images: toolImages(result),
    structured: result?.structuredContent ?? null,
  };
}

module.exports = { McpProcess, unwrapToolResult, toolText, toolImages };
