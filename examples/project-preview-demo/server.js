'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const root = __dirname;
const port = Number(process.env.PORT || 4173);
const state = { count: 0, note: '', upload: null, events: [] };
const files = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
]);

function event(type, detail = '') {
  state.events.unshift({ type, detail, at: new Date().toISOString() });
  state.events = state.events.slice(0, 6);
}

function json(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  response.end(body);
}

function text(response, status, value, type = 'text/plain; charset=utf-8') {
  response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  response.end(value);
}

async function body(request, limit = 65536) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) {
      const error = new Error('Request body is too large');
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/api/state' && request.method === 'GET') return json(response, 200, state);
    if (url.pathname === '/api/increment' && request.method === 'POST') {
      state.count += 1;
      event('Counter incremented', `Count is now ${state.count}`);
      return json(response, 200, state);
    }
    if (url.pathname === '/api/note' && request.method === 'POST') {
      const input = JSON.parse(await body(request));
      state.note = String(input.note || '').slice(0, 500);
      event('Note saved', state.note || '(empty)');
      return json(response, 200, state);
    }
    if (url.pathname === '/api/upload' && request.method === 'POST') {
      const content = await body(request);
      const name = path.basename(String(request.headers['x-file-name'] || 'upload.txt')).slice(0, 120);
      state.upload = { name, size: Buffer.byteLength(content), preview: content.slice(0, 500) };
      event('File uploaded', `${name} · ${state.upload.size} bytes`);
      return json(response, 200, state);
    }
    if (url.pathname === '/api/reset' && request.method === 'POST') {
      state.count = 0;
      state.note = '';
      state.upload = null;
      state.events = [];
      event('Workspace reset', 'Counter, note and upload cleared');
      return json(response, 200, state);
    }
    const asset = files.get(url.pathname);
    if (!asset || !['GET', 'HEAD'].includes(request.method)) return text(response, 404, 'Not found');
    const [name, type] = asset;
    const content = fs.readFileSync(path.join(root, name));
    response.writeHead(200, {
      'content-type': type,
      'content-length': content.length,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'",
    });
    if (request.method === 'HEAD') return response.end();
    response.end(content);
  } catch (error) {
    json(response, error.status || 400, { error: error.message });
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Interface calibration bench: http://127.0.0.1:${port}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
