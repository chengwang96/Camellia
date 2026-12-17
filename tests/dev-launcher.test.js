'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { filterStream, isChromiumTlsRetry, blinkWidgetRejection, explainExit } = require('../scripts/dev.js');

const noise = (code = 100) =>
  `[314300:1125/035542.931:ERROR:net\\socket\\ssl_client_socket_impl.cc:962] handshake failed; returned -1, SSL error code 1, net_error -${code}`;
const rejected = (message, interfaceName = 'WidgetHost') =>
  `[255516:1207/205717.686:ERROR:mojo\\public\\cpp\\bindings\\lib\\interface_endpoint_client.cc:748] Message ${message} rejected by interface blink.mojom.${interfaceName}`;

test('Chromium TLS handshake retries are recognised as noise', () => {
  assert.equal(isChromiumTlsRetry(noise()), true);
  assert.equal(isChromiumTlsRetry(noise(100)), true);
  assert.equal(isChromiumTlsRetry(noise(101)), true);
  assert.equal(isChromiumTlsRetry(noise() + '\r'), true, 'Windows line endings are handled before matching');
  assert.equal(isChromiumTlsRetry('[314300:1125/035542.931:ERROR:net\\socket\\ssl_client_socket_impl.cc:962] handshake failed; returned -1, SSL error code 1, net_error -104'), false);
  assert.equal(isChromiumTlsRetry('[314300:1125/035542.931:ERROR:net\\socket\\ssl_client_socket_impl.cc:962] handshake failed; returned -1, SSL error code 1.3, net_error -100'), false);
  assert.equal(isChromiumTlsRetry('before ERROR:net\\socket\\ssl_client_socket_impl.cc:962] handshake failed; returned -1, SSL error code 1, net_error -100'), false);
  assert.equal(isChromiumTlsRetry('Some ordinary startup line'), false);
});

test('blink widget rejections are identified without matching unrelated Mojo errors', () => {
  assert.equal(blinkWidgetRejection(rejected(6)), 'blink.WidgetHost#6');
  assert.equal(blinkWidgetRejection(rejected(2, 'Widget')), 'blink.Widget#2');
  assert.equal(blinkWidgetRejection(rejected(6) + '\r'), 'blink.WidgetHost#6', 'Windows line endings are handled before matching');
  assert.equal(blinkWidgetRejection(rejected(2, 'Widget') + '\r'), 'blink.Widget#2', 'Windows line endings are handled before matching');
  assert.equal(blinkWidgetRejection('[1:1/1:1:ERROR:mojo\\public\\cpp\\bindings\\lib\\interface_endpoint_client.cc:1] Message 6 rejected by interface blink.mojom.FrameWidget'), null);
  assert.equal(blinkWidgetRejection('Some ordinary startup line'), null);
});

test('filtering drops only noise and keeps unrelated output in order', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.setEncoding('utf8');
  output.on('data', chunk => { text += chunk; });
  filterStream(input, output, { endOutput: true });

  input.write('starting\n');
  input.write(noise() + '\n');
  input.write('deepseek load failed: ERR_CONNECTION_CLOSED\n');
  input.write(noise(101) + '\n');
  input.end('ready\n');
  await new Promise(resolve => output.on('end', resolve));

  assert.equal(text, 'starting\ndeepseek load failed: ERR_CONNECTION_CLOSED\nready\n');
});

test('a burst of stale widget messages becomes one counted line at its original position', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.setEncoding('utf8');
  output.on('data', chunk => { text += chunk; });
  filterStream(input, output, { endOutput: true });

  input.write('before\n');
  input.write(rejected(6) + '\n' + rejected(7) + '\n');
  input.write('after\n');
  input.write(rejected(2, 'Widget') + '\n');
  input.end('ready\n');
  await new Promise(resolve => output.on('end', resolve));

  assert.equal(text, 'before\n'
    + '[chromium] ignored stale window message ×2: blink.WidgetHost#6, blink.WidgetHost#7 (normal while a page or window is closing)\n'
    + 'after\n'
    + '[chromium] ignored stale window message: blink.Widget#2 (normal while a page or window is closing)\n'
    + 'ready\n');
});

test('a CRLF burst of stale widget messages is collapsed like an LF burst', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.setEncoding('utf8');
  output.on('data', chunk => { text += chunk; });
  filterStream(input, output, { endOutput: true });

  input.write('before\r\n');
  input.write(rejected(2, 'Widget') + '\r\n' + rejected(6) + '\r\n' + rejected(7) + '\r\n');
  input.end('ready\r\n');
  await new Promise(resolve => output.on('end', resolve));

  assert.equal(text, 'before\r\n'
    + '[chromium] ignored stale window message ×3: blink.Widget#2, blink.WidgetHost#6, blink.WidgetHost#7 (normal while a page or window is closing)\n'
    + 'ready\r\n');
});

test('a burst is flushed when the stream ends without a following line', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.setEncoding('utf8');
  output.on('data', chunk => { text += chunk; });
  filterStream(input, output, { endOutput: true });

  input.end(rejected(6) + '\n' + rejected(7) + '\n');
  await new Promise(resolve => output.on('end', resolve));

  assert.equal(text, '[chromium] ignored stale window message ×2: blink.WidgetHost#6, blink.WidgetHost#7 (normal while a page or window is closing)\n');
});

test('a chunk containing several lines and a partial line is preserved', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.setEncoding('utf8');
  output.on('data', chunk => { text += chunk; });
  filterStream(input, output, { endOutput: true });

  input.write('one\n' + noise() + '\ntwo\npar');
  input.write('tial\n');
  input.end();
  await new Promise(resolve => output.on('end', resolve));

  assert.equal(text, 'one\ntwo\npartial\n');
});

test('verbose mode forwards every byte unchanged', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.setEncoding('utf8');
  output.on('data', chunk => { text += chunk; });
  filterStream(input, output, { verbose: true, endOutput: true });

  input.end('noise\n' + noise() + '\n');
  await new Promise(resolve => output.on('end', resolve));

  assert.equal(text, 'noise\n' + noise() + '\n');
});

test('the launcher reports how the desktop ended, not just its status', () => {
  assert.match(explainExit(2, 'SIGINT', true), /this launcher forwarded SIGINT/);
  assert.match(explainExit(2, 'SIGINT', false), /came from outside the launcher/);
  assert.match(explainExit(15, 'SIGTERM', true), /forwarded SIGTERM/);
  assert.match(explainExit(3221225786, null, false), /console Ctrl-C/);
  assert.match(explainExit(0, null, true), /clean exit/);
  assert.match(explainExit(1, null, false), /app\.exit\(1\) or an outside TerminateProcess/);
  assert.match(explainExit(3, null, false), /exit code 3/);
});

test('the launcher filters a real child process and exits with its status', async () => {
  const { spawn } = require('node:child_process');
  const path = require('node:path');
  const { once } = require('node:events');
  const fs = require('node:fs');
  const os = require('node:os');
  const script = path.join(__dirname, '..', 'scripts', 'dev.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-dev-launcher-'));
  const fake = path.join(dir, 'fake-electron.cjs');
  fs.writeFileSync(fake, [
    "'use strict';",
    `process.stdout.write('ready\\n');`,
    `process.stderr.write(${JSON.stringify(noise() + '\n')});`,
    `process.stderr.write('real failure\\n');`,
    `process.exitCode = 3;`,
  ].join('\n'));
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, CAMELLIA_DEV_ELECTRON: process.execPath, CAMELLIA_DEV_ELECTRON_SCRIPT: fake },
    cwd: path.join(__dirname, '..'),
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdin.end();
  const [code] = await once(child, 'exit');
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(code, 3, 'the child status is preserved');
  assert.doesNotMatch(stderr, /handshake failed/);
  assert.match(stderr, /real failure/);
  assert.match(stderr, /\[dev\] desktop exited after \d+\.\ds: code=3 signal=null forwarded=false/,
    'the launcher records the exit fingerprint');
  assert.equal(stdout, 'ready\n');
});
