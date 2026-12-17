'use strict';
const { removeTree } = require('./test-fs.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { startApiRouter, retryDelay } = require('../src/api/api-router');
const { normalizeConfig, writeConfig, loadConfig, publicState, PRESETS } = require('../src/api/api-router-config');
const { recordUsage } = require('../src/api/api-usage');
const { frame, SSEParser, StreamConverter, convertRequest } = require('../src/api/api-protocol');
const { toolModelId } = require('../src/shared/codex-tool-model');
const { BAD_PORTS } = require('./bad-ports.cjs');
const { harnessThinkingRoute } = require('../src/api/harness-thinking');
const { withSessionAffinity } = require('../src/api/session-affinity');

test('SSE parser bounds unfinished multiline events across drained chunks', () => {
  const parser = new SSEParser(() => assert.fail('The unfinished event must not be dispatched'));
  const line = Buffer.from('data: ' + 'x'.repeat(1024 * 1024) + '\n');
  assert.throws(() => {
    for (let index = 0; index < 17; index++) parser.feed(line);
  }, /SSE event exceeded the size limit/);
});

async function port() {
  for (;;) {
    const server = http.createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const p = server.address().port; await new Promise(r => server.close(r));
    if (!BAD_PORTS.has(p)) return p; // fetch() refuses blocklisted ports.
  }
}
const mapping = (id = 'kimi-k3', upstream = 'vendor/Kimi-K3', protocol = 'auto') => ({ id, upstream, protocol });
const provider = (id, url, keys = ['secret-' + id], models = [mapping()], protocol = 'openai') => ({ id, name: id, type: 'custom', baseUrl: url, protocol, enabled: true, models, keys: keys.map((key,i) => ({ id: id+'-key-'+i, key, enabled: true })) });
const completion = (model, text = '你好') => ({ id:'test', model, choices:[{ index:0, message:{ role:'assistant', content:text }, finish_reason:'stop' }], usage:{ prompt_tokens:10, completion_tokens:4 } });
const reply = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type':'application/json', ...headers }); res.end(JSON.stringify(body)); };
function stream(res, events) { res.writeHead(200, { 'content-type':'text/event-stream' }); const data = Buffer.from(events.map(e => frame(e, e.type || '')).join('')); for (let i=0; i<data.length; i+=2) res.write(data.subarray(i,i+2)); res.end(); }
function openEvents(text = '你好', tools = false) {
  return [
    { choices:[{ index:0, delta:{ role:'assistant', reasoning_content:'先思考' } }] },
    { choices:[{ index:0, delta:{ content:text } }] },
    ...(tools ? [
      { choices:[{ index:0, delta:{ tool_calls:[{ index:0, id:'call_1', type:'function', function:{ name:'read', arguments:'{"path":' } }] } }] },
      { choices:[{ index:0, delta:{ tool_calls:[{ index:0, function:{ arguments:'"文档"}' } }] } }] },
    ] : []),
    { choices:[{ index:0, delta:{}, finish_reason:tools ? 'tool_calls' : 'stop' }] },
    { choices:[], usage:{ prompt_tokens:15, completion_tokens:9, prompt_tokens_details:{ cached_tokens:5 } } }, '[DONE]',
  ];
}
async function fixture(t, respond, makeProviders, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'dsh-api-router-'));
  const requests = [];
  const backend = http.createServer(async (req,res) => {
    const parts=[]; for await (const c of req) parts.push(c);
    const body=JSON.parse(Buffer.concat(parts).toString() || '{}');
    const record={ url:req.url, headers:req.headers, body }; requests.push(record);
    try { await respond(record,res); } catch(e) { res.destroy(e); }
  });
  backend.listen(0,'127.0.0.1'); await once(backend,'listening');
  const url = 'http://127.0.0.1:'+backend.address().port;
  const file = path.join(root,'pool.json');
  let router;
  for (let attempt = 0; ; attempt++) {
    writeConfig(file, normalizeConfig({ port:await port(), providers:makeProviders(url) }));
    router = startApiRouter({ configPath:file, timeoutMs:options.timeoutMs || 2000, onContextEvidence: options.onContextEvidence,
      observeRequest: options.observeRequest, quotaCheck: options.quotaCheck,
      modelDiscovery: options.modelDiscovery || { enabled: false }, log: options.log });
    try { await router.ready; break; }
    catch (error) { // Another parallel test file may claim a probed port first.
      if (attempt >= 2 || !/EADDRINUSE/.test(error.message)) throw error;
      await router.stop().catch(() => {});
    }
  }
  t.after(async () => {
    await router.stop(); backend.closeAllConnections(); await new Promise(r=>backend.close(r));
    if (path.dirname(path.resolve(root)) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('dsh-api-router-')) throw new Error('Unsafe fixture cleanup');
    removeTree(root);
  });
  const post=(body, endpoint='/v1/chat/completions', opts={}) => fetch(router.url+endpoint,{ method:'POST', headers:{ 'content-type':'application/json', authorization:'Bearer client-placeholder', 'x-api-key':'client-private', ...opts.headers }, body:JSON.stringify({ model:'kimi-k3', messages:[{role:'user',content:'hello'}], ...body }), signal:opts.signal });
  async function restart() {
    await router.stop();
    router = startApiRouter({ configPath: file, modelDiscovery: { enabled: false } });
    await router.ready;
    return router;
  }
  return {router,requests,file,post,url,restart};
}

test('API transport honors proxy bypass rules and never proxies local HTTP providers', () => {
  const { proxyFor } = require('../src/api/api-transport');
  const url = new URL('https://api.example.com/v1/chat/completions');
  assert.equal(proxyFor(url, { HTTPS_PROXY: 'http://proxy.test:7890', NO_PROXY: '' }), 'http://proxy.test:7890');
  assert.equal(proxyFor(url, { HTTPS_PROXY: 'http://proxy.test:7890', NO_PROXY: '.example.com' }), '');
  assert.equal(proxyFor(url, { HTTPS_PROXY: 'http://proxy.test:7890', NO_PROXY: '*' }), '');
  assert.equal(proxyFor(url, { HTTPS_PROXY: 'http://proxy.test:7890', NO_PROXY: 'api.example.com:8443' }), 'http://proxy.test:7890');
  assert.equal(proxyFor(url, { HTTPS_PROXY: 'http://proxy.test:7890', NO_PROXY: 'api.example.com:443' }), '');
  assert.equal(proxyFor(new URL('https://[::1]/v1'), { HTTPS_PROXY: 'http://proxy.test:7890', NO_PROXY: '::1' }), '');
  assert.equal(proxyFor(new URL('http://127.0.0.1:8788/v1'), { HTTP_PROXY: 'http://proxy.test:7890', NO_PROXY: '' }), '');
  assert.equal(proxyFor(url, { https_proxy: 'http://lower.test:7890', HTTPS_PROXY: 'http://upper.test:7890' }), 'http://lower.test:7890');
});

test('OpenCode Go forwards stable session IDs on subscription routes only', async t => {
  const transport = require('../src/api/api-transport');
  const upstreams = [];
  const harness = await fixture(t, (request, res) => reply(res, 200, completion(request.body.model)), url => {
    const go = PRESETS.find(p => p.type === 'opencode-go');
    t.mock.method(transport, 'request', (target, options, callback) => {
      upstreams.push(target.origin + target.pathname);
      return http.request(url + target.pathname, options, callback);
    });
    return [
      { ...provider('go', go.baseUrl), ...go, models: [mapping()] },
      { ...provider('paid', 'https://opencode.ai/inference/openai/v1', ['paid-key'], [mapping('paid-model')]), type: go.type },
    ];
  }, { quotaCheck: { enabled: false } });
  assert.equal((await harness.post({}, '/session/first/v1/chat/completions')).status, 200);
  assert.equal((await harness.post({}, '/session/first/v1/chat/completions')).status, 200);
  assert.equal((await harness.post({}, '/session/second/v1/chat/completions')).status, 200);
  assert.equal((await harness.post({ model: 'paid-model' }, '/session/first/v1/chat/completions')).status, 200);
  assert.deepEqual(upstreams, [
    ...Array(3).fill('https://opencode.ai/inference/go/openai/v1/chat/completions'),
    'https://opencode.ai/inference/openai/v1/chat/completions',
  ]);
  const [first, second, third, fourth] = harness.requests.map(request => request.headers);
  assert.match(first['user-agent'], /^Camellia\//);
  assert.match(first['x-opencode-session'], /^ses_[0-9a-f]{32}$/);
  assert.equal(second['x-opencode-session'], first['x-opencode-session']);
  assert.notEqual(third['x-opencode-session'], first['x-opencode-session']);
  assert.equal(fourth['x-opencode-session'], undefined);
});

test('router uses the current HTTPS proxy through CONNECT instead of a stale direct transport', async t => {
  const names = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy'];
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  t.after(() => {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  });
  const tunnels = [];
  const proxy = http.createServer();
  proxy.on('connect', (request, socket) => {
    tunnels.push(request.url);
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
  });
  proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening');
  t.after(async () => { proxy.closeAllConnections(); await new Promise(resolve => proxy.close(resolve)); });
  const harness = await fixture(t, () => assert.fail('A proxied HTTPS provider must not be contacted directly'),
    () => [provider('proxied', 'https://upstream.invalid/v1')]);
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  for (const name of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy']) process.env[name] = proxyUrl;
  process.env.NO_PROXY = ''; process.env.no_proxy = '';
  const response = await harness.post({});
  assert.equal(response.status, 503);
  assert.deepEqual(tunnels, ['upstream.invalid:443']);
  assert.equal(harness.requests.length, 0);
});

test('startup and saved routes automatically discover, publish and persist thinking metadata without inference', async t => {
  let calls = 0;
  const thinking = { values: [false, 'low', 'high', 'max'], default: 'high' };
  const harness = await fixture(t, () => assert.fail('metadata discovery issued an inference request'),
    url => [{ ...provider('auto-thinking', url), type: 'ollama' }], { modelDiscovery: { fetchImpl: async (url, options) => {
      calls++;
      assert.ok(url.endsWith('/api/show'));
      return { ok: true, json: async () => ({ thinking }) };
    } } });
  await harness.router.refreshModels();
  assert.deepEqual(harness.router.getState().modelThinking['kimi-k3'], thinking);
  assert.deepEqual(loadConfig(harness.file).providers[0].models[0].thinking, thinking);
  assert.equal(calls, 1);
  const draft = harness.router.getState();
  delete draft.providers[0].models[0].thinking;
  draft.providers[0].name = 'Edited while discovery finished';
  harness.router.updateConfig(draft);
  assert.deepEqual(harness.router.getState().modelThinking['kimi-k3'], thinking);
  draft.providers[0].models.push({ id: 'new-model', upstream: 'new-model:cloud' });
  harness.router.updateConfig(draft);
  await harness.router.refreshModels();
  assert.deepEqual(harness.router.getState().modelThinking['new-model'], thinking);
  assert.equal(calls, 3);
  assert.equal(harness.requests.length, 0);
});

test('router reports context evidence on its actual route without letting observers break requests', async t => {
  const evidence = [];
  const harness = await fixture(t, (request, response) => {
    if (request.body.max_tokens === 999) return reply(response, 400, { error: { code: 'context_length_exceeded', message: 'maximum context length is 32768 tokens' } });
    reply(response, 200, completion(request.body.model));
  }, url => [provider('first', url)], { onContextEvidence: result => { evidence.push(result); throw new Error('observer error'); } });
  assert.equal((await harness.post({ max_tokens: 128 })).status, 200);
  assert.equal(evidence.length, 1); assert.equal(evidence[0].tokens.input, 10);
  assert.equal(evidence[0].provider.id, 'first'); assert.equal(evidence[0].model.upstream, 'vendor/Kimi-K3');
  assert.equal(evidence[0].protocol, 'openai'); assert.equal(evidence[0].maxOutputTokens, 128);
  assert.equal((await harness.post({ max_tokens: 999 })).status, 400);
  assert.equal(evidence.length, 2); assert.match(evidence[1].detail, /context_length_exceeded/);
});

test('capacity budgets retain the exact failing route after provider failover', async t => {
  let capacity;
  const harness = await fixture(t, (request, response) => {
    if (request.headers.authorization === 'Bearer secret-first') return reply(response, 503, { error: { message: 'unavailable' } });
    return reply(response, 400, { error: { message: 'The input token count (120000) exceeds the maximum number of tokens allowed (16000).' } });
  }, url => [provider('first', url), provider('second', url)], { onContextEvidence: evidence => capacity.observe(evidence) });
  capacity = require('../src/api/context-capacity').createContextCapacity({ file: path.join(path.dirname(harness.file), 'capacity.json'), getConfig: () => loadConfig(harness.file) });
  assert.equal((await harness.post({ max_tokens: 128 })).status, 400);
  assert.equal(harness.requests.length, 2);
  const budget = capacity.budget({ model: 'kimi-k3', protocol: 'openai' });
  assert.equal(budget.cap, 16000);
  assert.equal(budget.routes.find(route => route.providerId === 'first').confirmedUpperBound, null);
  assert.equal(budget.routes.find(route => route.providerId === 'second').confirmedUpperBound, 16000);
  assert.equal(budget.routes.find(route => route.providerId === 'second').upperBoundScope, 'input');
});

test('unknown Responses tools report the cause without cooling down a healthy route', async t => {
  const harness = await fixture(t, (request, response) => {
    if (!request.body.tools) return reply(response, 200, completion(request.body.model));
    stream(response, [
      { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'bad-call', type: 'function', function: { name: 'update_plan', arguments: '{}' } }] } }] },
      '[DONE]',
    ]);
  }, url => [provider('mimo', url)]);
  const response = await harness.post({ stream: true, input: 'Plan a code change', tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object', properties: {} } }] }, '/v1/responses');
  assert.equal(response.status, 200);
  const output = await response.text();
  assert.match(output, /response.failed/);
  assert.match(output, /unknown tool: update_plan/);
  assert.doesNotMatch(output, /response.completed/);
  const usage = harness.router.getState().usage['mimo-key-0'];
  assert.ok(!usage?.blocked);
  assert.ok(!usage?.models?.['kimi-k3']);
  assert.equal((await harness.post({})).status, 200);
  assert.equal(harness.requests.length, 2);
});

test('Codex tool profile alias routes to the configured model and returns a native function call', async t => {
  const harness = await fixture(t, (request, response) => reply(response, 200, {
    id: 'tool-test', choices: [{ index: 0, message: { role: 'assistant', content: null,
      tool_calls: [{ id: 'call-probe', type: 'function', function: { name: 'probe', arguments: '{"value":"ok"}' } }] },
      finish_reason: 'tool_calls' }], usage: { prompt_tokens: 12, completion_tokens: 5 },
  }), url => [provider('codex-pool', url, ['secret'], [mapping('gpt-6-sol', 'gpt-6-sol')])]);
  const response = await harness.post({ model: toolModelId('gpt-6-sol'), input: 'Call probe', stream: false,
    tools: [{ type: 'function', name: 'probe', parameters: { type: 'object', properties: { value: { type: 'string' } } } }] }, '/v1/responses');
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.output[0].type, 'function_call');
  assert.equal(result.output[0].name, 'probe');
  assert.equal(harness.requests[0].body.model, 'gpt-6-sol');
  assert.equal(harness.requests[0].body.tools[0].function.name, 'probe');
});

test('MiMo Token Plan presets use regional subscription endpoints and current coding models', () => {
  const presets = PRESETS.filter(preset => preset.type.startsWith('mimo-token-plan-'));
  assert.equal(presets.length, 3);
  for (const region of ['cn', 'sgp', 'ams']) {
    const preset = presets.find(entry => entry.type === `mimo-token-plan-${region}`);
    assert.equal(preset.baseUrl, `https://token-plan-${region}.xiaomimimo.com/v1`);
    assert.equal(preset.anthropicBaseUrl, `https://token-plan-${region}.xiaomimimo.com/anthropic/v1`);
    assert.equal(preset.protocol, 'dual');
    const config = normalizeConfig({ providers: [{ ...preset, keys: [{ key: 'tp-test-subscription' }] }] });
    assert.deepEqual(config.providers[0].models.map(model => model.id), ['mimo-v2.6-pro', 'mimo-v2.6-flash']);
    assert.ok(config.providers[0].models.every(model => model.id === model.upstream));
    assert.ok(!JSON.stringify(publicState(config)).includes('tp-test-subscription'));
  }
});

test('MiMo pay-as-you-go preset uses ordinary API endpoints and current coding models', () => {
  const preset = PRESETS.find(entry => entry.type === 'mimo');
  assert.equal(preset.name, 'MiMo (pay-as-you-go)');
  assert.equal(preset.baseUrl, 'https://api.xiaomimimo.com/v1');
  assert.equal(preset.anthropicBaseUrl, 'https://api.xiaomimimo.com/anthropic/v1');
  assert.equal(preset.protocol, 'dual');
  const config = normalizeConfig({ providers: [{ ...preset, keys: [{ key: 'mimo-test-api-key' }] }] });
  assert.deepEqual(config.providers[0].models.map(model => model.id), ['mimo-v2.6-pro', 'mimo-v2.6-flash']);
  assert.ok(config.providers[0].models.every(model => model.id === model.upstream));
  assert.ok(!JSON.stringify(publicState(config)).includes('mimo-test-api-key'));
});

test('Command Code GOAT uses current case-sensitive upstream IDs and normalizes pasted request endpoints', () => {
  const preset = PRESETS.find(entry => entry.type === 'commandcode');
  assert.deepEqual(preset.models.map(model => model.upstream), [
    'deepseek/deepseek-v4.1-flash', 'moonshotai/Kimi-K3', 'zai-org/GLM-5.3',
    'moonshotai/Kimi-K2.6', 'moonshotai/Kimi-K2.5',
  ]);
  for (const suffix of ['', '/chat/completions/', '/responses', '/messages', '/messages/count_tokens', '/models']) {
    const config = normalizeConfig({ providers: [{ ...preset, baseUrl: preset.baseUrl + suffix,
      anthropicBaseUrl: preset.baseUrl + '/messages', keys: [{ key: 'command-test' }] }] });
    assert.equal(config.providers[0].baseUrl, preset.baseUrl);
    assert.equal(config.providers[0].anthropicBaseUrl, preset.baseUrl);
    const roundtrip = normalizeConfig(publicState(config), config);
    assert.equal(roundtrip.providers[0].baseUrl, preset.baseUrl);
    assert.equal(roundtrip.providers[0].keys[0].key, 'command-test');
  }
  const custom = normalizeConfig({ providers: [provider('custom', 'https://relay.example/provider/v1/messages')] });
  assert.equal(custom.providers[0].baseUrl, 'https://relay.example/provider/v1/messages');
});

for (const [type, key] of [['mimo-token-plan-cn', 'tp-test-subscription'], ['mimo', 'mimo-test-api-key']]) {
test(`${type} routes OpenAI and Anthropic requests to distinct paths with provider auth`, async t => {
  const preset = PRESETS.find(entry => entry.type === type);
  const harness = await fixture(t, (request, response) => {
    if (request.url === '/v1/chat/completions') return stream(response, openEvents('MiMo', true));
    reply(response, 200, { type: 'message', role: 'assistant', model: request.body.model,
      content: [{ type: 'text', text: 'MiMo' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } });
  }, url => [{ ...preset, id: 'mimo', baseUrl: url + '/v1', anthropicBaseUrl: url + '/anthropic/v1',
    keys: [{ id: 'mimo-key', key }] }]);
  const streamed = await harness.post({ model: 'mimo-v2.6-pro', stream: true });
  assert.equal(streamed.status, 200);
  const output = await streamed.text();
  assert.match(output, /reasoning_content/);
  assert.match(output, /tool_calls/);
  assert.match(output, /\[DONE\]/);
  const message = await harness.post({ model: 'mimo-v2.6-flash', max_tokens: 32 }, '/v1/messages');
  assert.equal(message.status, 200);
  assert.equal((await message.json()).content[0].text, 'MiMo');
  assert.deepEqual(harness.requests.map(request => request.url), ['/v1/chat/completions', '/anthropic/v1/messages']);
  assert.deepEqual(harness.requests.map(request => request.body.model), ['mimo-v2.6-pro', 'mimo-v2.6-flash']);
  assert.ok(harness.requests.every(request => request.headers.authorization === `Bearer ${key}`));
  assert.equal(harness.requests[1].headers['x-api-key'], key);
  assert.equal(harness.router.getState().usage['mimo-key'].requests, 2);
});
}

test('scoped requests preserve the actual output cap and stream finish reason after a recovered quota error', async t => {
  const f = await fixture(t, (request, res) => {
    if (request.headers.authorization === 'Bearer exhausted') return reply(res, 402, { error: 'monthly usage limit reached' });
    const events = openEvents('truncated reply');
    events.find(event => event.choices?.[0]?.finish_reason).choices[0].finish_reason = 'length';
    stream(res, events);
  }, url => [provider('p', url, ['exhausted', 'working'])]);
  const usage = [], scope = f.router.createScope({ model: 'kimi-k3', providerId: 'p',
    onUsage: record => usage.push(record) });
  const response = await f.post({ stream: true, max_tokens: 8192 }, scope.path + '/v1/messages');
  assert.match(await response.text(), /max_tokens/); await scope.close();
  assert.equal(usage.length, 2); assert.equal(usage[0].failureKind, 'quota');
  assert.equal(usage[1].outcome, 'success'); assert.equal(usage[1].finishReason, 'length');
  assert.equal(usage[1].maxOutputTokens, 8192);
  assert.deepEqual(usage.map(r => r.sequence), [1, 2]);
  assert.ok(usage.every(r => Number.isFinite(r.durationMs) && r.durationMs >= 0));
});

test('Codex Responses streams preserve tool calls, same-model failover and per-key usage', async t => {
  const f = await fixture(t, (r, res) => r.headers.authorization === 'Bearer empty' ? reply(res, 402, { error: 'quota exhausted' })
    : stream(res, openEvents('Codex reply', true)), url => [provider('p', url, ['empty', 'working'])]);
  const response = await f.post({ input: [{ role: 'user', content: [{ type: 'input_text', text: 'read the document' }] }],
    tools: [{ type: 'function', name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } }], stream: true }, '/v1/responses');
  assert.equal(response.status, 200);
  const events = []; const parser = new SSEParser(event => events.push(event)); parser.feed(Buffer.from(await response.text())); parser.end();
  const complete = events.find(e => e.type === 'response.completed').response;
  assert.equal(complete.output[0].summary[0].text, '先思考');
  assert.equal(complete.output[1].content[0].text, 'Codex reply');
  assert.equal(complete.output[2].name, 'read'); assert.deepEqual(JSON.parse(complete.output[2].arguments), { path: '文档' });
  assert.deepEqual(complete.usage.input_tokens_details, { cached_tokens: 5 });
  assert.deepEqual(f.requests.map(r => r.headers.authorization), ['Bearer empty', 'Bearer working']);
  assert.ok(f.requests.every(r => r.body.model === 'vendor/Kimi-K3'));
  assert.equal(f.requests[1].body.messages[0].content[0].text, 'read the document');
  assert.equal(f.router.getState().usage['p-key-1'].byModel['kimi-k3'].inputTokens, 15);
});

test('API harness selections survive conflicting native defaults across client protocols', async t => {
  const profiles = [
    { id: 'deepseek-flash', type: 'deepseek', values: ['none', 'low', 'high', 'max'] },
    { id: 'glm-5.3', type: 'custom', values: ['low', 'high', 'max'] },
    { id: 'kimi-k3', type: 'kimi', values: ['low', 'high', 'max'] },
    { id: 'kimi-k2.6', type: 'kimi', values: [false, true] },
    { id: 'gemini-3-flash-preview', type: 'gemini', values: ['minimal', 'low', 'medium', 'high'] },
    { id: 'fixed-thinking', type: 'custom', values: [] },
    { id: 'reported-off', type: 'custom', values: ['off', 'low'] },
  ];
  const harness = await fixture(t, (request, res) => reply(res, 200, completion(request.body.model)), url => profiles.map(profile => ({
    ...provider(profile.id, url, ['secret'], [{ id: profile.id, upstream: profile.id, thinking: { values: profile.values } }]), type: profile.type,
  })));
  for (const profile of profiles) for (const effort of ['', ...profile.values.map(value => value === false ? 'none' : value === true ? 'high' : value)]) {
    for (const endpoint of ['/v1/messages', '/v1/responses', '/v1/chat/completions']) {
      // These reproduce Claude's High with Off, and DSH's disabled/default
      // or budget-only request. None of them should supersede the composer.
      const native = endpoint === '/v1/responses' ? { input: 'OK', reasoning: { effort: 'high' } }
        : endpoint === '/v1/messages' ? { max_tokens: 32, output_config: { effort: 'high' }, thinking: { type: 'enabled', budget_tokens: 16384 } }
          : { reasoning_effort: 'high', thinking: { type: 'disabled' } };
      const route = harnessThinkingRoute({ baseUrl: '' }, effort);
      const response = await harness.post({ model: profile.id, ...native }, route.baseUrl + endpoint);
      assert.equal(response.status, 200, `${profile.id} ${effort || 'Default'} ${endpoint}`);
      await response.json();
      const sent = harness.requests.at(-1);
      assert.equal(sent.url, '/chat/completions');
      const boolean = profile.values.length && profile.values.every(value => typeof value === 'boolean');
      assert.equal(sent.body.reasoning_effort, !effort || boolean || profile.type === 'deepseek' && effort === 'none' ? undefined : effort);
      assert.deepEqual(sent.body.thinking, effort && (boolean || profile.type === 'deepseek')
        ? { type: effort === 'none' ? 'disabled' : 'enabled' } : undefined);
    }
  }
});

test('controlled native Messages routes preserve response formats and distinguish Off from Default', async t => {
  const model = { ...mapping('deepseek-flash', 'deepseek-flash'), thinking: { values: ['none', 'low', 'high', 'max'] } };
  const harness = await fixture(t, (_, res) => reply(res, 200, {
    id: 'reply', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 },
  }), url => [{ ...provider('deepseek', url, ['secret'], [model], 'anthropic'), type: 'deepseek' }]);
  const format = { type: 'json_schema', schema: { type: 'object' } };
  for (const effort of ['', 'none', 'max']) {
    const endpoint = harnessThinkingRoute({ baseUrl: '' }, effort).baseUrl + '/v1/messages';
    const response = await harness.post({ model: model.id, max_tokens: 32, thinking: { type: 'disabled' }, output_config: { effort: 'high', format } }, endpoint);
    assert.equal(response.status, 200); await response.json();
    const sent = harness.requests.at(-1).body;
    assert.deepEqual(sent.output_config, effort && effort !== 'none' ? { effort, format } : { format });
    assert.deepEqual(sent.thinking, effort ? { type: effort === 'none' ? 'disabled' : 'enabled' } : undefined);
  }
});

test('controlled API routes isolate concurrent efforts, validate current metadata and keep scope limits', async t => {
  const model = { ...mapping('deepseek-flash', 'deepseek-flash'), thinking: { values: ['none', 'low', 'high', 'max'] } };
  const harness = await fixture(t, (request, res) => reply(res, 200, completion(request.body.model, request.body.reasoning_effort || 'default')),
    url => [provider('local', url, ['secret'], [model])]);
  const results = await Promise.all(['', 'low', 'max', 'none'].map(async effort => {
    const endpoint = harnessThinkingRoute({ baseUrl: '' }, effort).baseUrl + '/v1/messages';
    const response = await harness.post({ model: model.id, max_tokens: 32, output_config: { effort: 'high' } }, endpoint);
    assert.equal(response.status, 200);
    return (await response.json()).content[0].text;
  }));
  assert.deepEqual(results, ['default', 'low', 'max', 'none']);
  const invalid = await harness.post({ model: model.id }, '/harness-thinking/medium/v1/chat/completions');
  assert.equal(invalid.status, 400);
  assert.match((await invalid.json()).error.message, /not supported/);
  const scope = harness.router.createScope({ model: model.id, providerId: 'local', maxRequests: 1 });
  const endpoint = harnessThinkingRoute(scope, 'max').baseUrl.slice(harness.router.url.length) + '/v1/chat/completions';
  let response = await harness.post({ model: model.id }, endpoint);
  assert.equal(response.status, 200); await response.json();
  response = await harness.post({ model: model.id }, endpoint);
  assert.equal(response.status, 429); await response.json();
  await scope.close();
  response = await harness.post({ model: model.id }, endpoint);
  assert.equal(response.status, 410); await response.json();
});

test('Responses preserve explicit thinking controls and leave the default effort unset', async context => {
  const harness = await fixture(context, (request, response) => reply(response, 200, completion(request.body.model)), url => [provider('ollama', url)]);
  for (const effort of [undefined, 'max', 'none']) {
    const response = await harness.post({ input: 'Reply OK.', ...(effort ? { reasoning: { effort } } : {}) }, '/v1/responses');
    assert.equal(response.status, 200);
    await response.json();
    assert.equal(harness.requests.at(-1).body.reasoning_effort, effort);
  }
});

test('Ollama OpenAI routes translate disabled native thinking into the supported none effort', async context => {
  const harness = await fixture(context, (request, response) => reply(response, 200, completion(request.body.model)), url => [{ ...provider('ollama', url), type: 'ollama' }]);
  const response = await harness.post({ max_tokens: 32, thinking: { type: 'disabled' } }, '/v1/messages');
  assert.equal(response.status, 200);
  await response.json();
  assert.equal(harness.requests.at(-1).body.reasoning_effort, 'none');
});

test('boolean-only provider controls translate Responses efforts to native thinking switches', async context => {
  const model = { ...mapping('mimo-v2.6-pro', 'mimo-v2.6-pro'), thinking: { values: [false, true], default: true } };
  const harness = await fixture(context, (request, response) => reply(response, 200, completion(request.body.model)), url => [provider('mimo', url, ['secret'], [model])]);
  for (const effort of [undefined, 'none', 'high']) {
    const response = await harness.post({ model: 'mimo-v2.6-pro', input: 'Reply OK.', ...(effort ? { reasoning: { effort } } : {}) }, '/v1/responses');
    assert.equal(response.status, 200);
    await response.json();
    const request = harness.requests.at(-1).body;
    assert.equal(request.reasoning_effort, undefined);
    assert.deepEqual(request.thinking, effort ? { type: effort === 'none' ? 'disabled' : 'enabled' } : undefined);
  }
});

test('boolean-only Anthropic routes use thinking switches instead of fabricated effort levels', async context => {
  const model = { ...mapping('mimo-v2.6-pro', 'mimo-v2.6-pro'), thinking: { values: [false, true], default: true } };
  const harness = await fixture(context, (request, response) => reply(response, 200, {
    id: 'reply', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 },
  }), url => [provider('mimo', url, ['secret'], [model], 'anthropic')]);
  for (const effort of [undefined, 'none', 'high']) {
    const response = await harness.post({ model: 'mimo-v2.6-pro', max_tokens: 32, ...(effort ? { output_config: { effort } } : {}) }, '/v1/messages');
    assert.equal(response.status, 200);
    await response.json();
    const request = harness.requests.at(-1).body;
    assert.equal(request.output_config, undefined);
    assert.deepEqual(request.thinking, effort ? { type: effort === 'none' ? 'disabled' : 'enabled' } : undefined);
  }
});

test('boolean-only thinking controls preserve an explicit disabled switch alongside a named effort', async t => {
  const model = { ...mapping('kimi-k2.6', 'kimi-k2.6'), thinking: { values: [false, true] } };
  const harness = await fixture(t, (request, response) => reply(response, 200, completion(request.body.model)),
    url => [{ ...provider('kimi', url, ['secret'], [model]), type: 'kimi' }]);
  for (const path of ['/v1/messages', '/v1/chat/completions']) {
    const response = await harness.post({ model: model.id, max_tokens: 32, thinking: { type: 'disabled' },
      ...(path === '/v1/messages' ? { output_config: { effort: 'high' } } : { reasoning_effort: 'high' }) }, path);
    assert.equal(response.status, 200); await response.json();
    const request = harness.requests.at(-1).body;
    assert.deepEqual(request.thinking, { type: 'disabled' });
    assert.equal(request.reasoning_effort, undefined);
  }
});

test('DeepSeek effort selections use the native switch across client protocols and built-in API routes', async context => {
  for (const type of ['deepseek', 'commandcode', 'opencode', 'opencode-go']) {
    await context.test(type, async t => {
      const model = { ...mapping('deepseek-v4.1-flash', 'deepseek/deepseek-v4.1-flash'), thinking: { values: ['none', 'low', 'high', 'max'] } };
      const harness = await fixture(t, (request, response) => reply(response, 200, completion(request.body.model)),
        url => [{ ...provider(type, url, ['secret'], [model]), type }]);
      for (const path of ['/v1/responses', '/v1/messages', '/v1/chat/completions']) for (const effort of [undefined, 'none', 'low', 'high', 'max']) {
        const body = { model: model.id, ...(path === '/v1/responses' ? { input: 'Reply OK.', ...(effort ? { reasoning: { effort } } : {}) }
          : { max_tokens: 32, ...(effort ? path === '/v1/messages' ? { output_config: { effort } } : { reasoning_effort: effort } : {}) }) };
        const response = await harness.post(body, path);
        assert.equal(response.status, 200); await response.json();
        const request = harness.requests.at(-1).body;
        assert.equal(request.reasoning_effort, effort === 'none' ? undefined : effort);
        assert.deepEqual(request.thinking, effort ? { type: effort === 'none' ? 'disabled' : 'enabled' } : undefined);
      }
    });
  }
});

test('DeepSeek preserves an explicit disabled thinking switch when a named effort is also present', async t => {
  const model = { ...mapping('deepseek-flash', 'deepseek-flash'), thinking: { values: ['none', 'low', 'high', 'max'] } };
  const harness = await fixture(t, (request, response) => reply(response, 200, completion(request.body.model)),
    url => [{ ...provider('deepseek', url, ['secret'], [model]), type: 'deepseek' }]);
  for (const path of ['/v1/messages', '/v1/chat/completions']) {
    const response = await harness.post({ model: model.id, max_tokens: 32, thinking: { type: 'disabled' },
      ...(path === '/v1/messages' ? { output_config: { effort: 'high' } } : { reasoning_effort: 'high' }) }, path);
    assert.equal(response.status, 200); await response.json();
    const request = harness.requests.at(-1).body;
    assert.deepEqual(request.thinking, { type: 'disabled' });
    assert.equal(request.reasoning_effort, 'high');
  }
});

test('DeepSeek Anthropic routes remove only the off effort and preserve other output configuration', async t => {
  const model = { ...mapping('deepseek-flash', 'deepseek-flash'), thinking: { values: ['none', 'low', 'high', 'max'] } };
  const harness = await fixture(t, (request, response) => reply(response, 200, {
    id: 'reply', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 },
  }), url => [{ ...provider('deepseek', url, ['secret'], [model], 'anthropic'), type: 'deepseek' }]);
  const format = { type: 'json_schema', schema: { type: 'object' } };
  for (const effort of ['none', 'max']) {
    const response = await harness.post({ model: model.id, max_tokens: 32, output_config: { effort, format } }, '/v1/messages');
    assert.equal(response.status, 200); await response.json();
    const request = harness.requests.at(-1).body;
    assert.deepEqual(request.output_config, effort === 'none' ? { format } : { effort, format });
    assert.deepEqual(request.thinking, { type: effort === 'none' ? 'disabled' : 'enabled' });
  }
});

test('Kimi K3 effort requests strip unsupported generic thinking fields without affecting toggle models', async t => {
  const models = [mapping('kimi-k3', 'kimi-k3'), mapping('kimi-k3.1-pro', 'kimi-k3.1-pro'),
    { ...mapping('kimi-k2.6', 'kimi-k2.6'), thinking: { values: [false, true] } }];
  const harness = await fixture(t, (request, response) => reply(response, 200, completion(request.body.model)),
    url => [{ ...provider('kimi', url, ['secret'], models), type: 'kimi' }]);
  for (const model of models) {
    const response = await harness.post({ model: model.id, max_tokens: 32, thinking: { type: 'adaptive' }, output_config: { effort: 'high' } }, '/v1/messages');
    assert.equal(response.status, 200); await response.json();
    const request = harness.requests.at(-1).body;
    assert.equal(request.reasoning_effort, model.id === 'kimi-k2.6' ? undefined : 'high');
    assert.deepEqual(request.thinking, model.id === 'kimi-k2.6' ? { type: 'enabled' } : undefined);
  }
});

test('Gemini preserves native off selections as none effort and forwards named levels', async t => {
  const harness = await fixture(t, (request, response) => reply(response, 200, completion(request.body.model)),
    url => [{ ...provider('gemini', url, ['secret'], [mapping('gemini-2.5-flash', 'gemini-2.5-flash')]), type: 'gemini' }]);
  for (const effort of [undefined, 'low', 'high']) {
    const response = await harness.post({ model: 'gemini-2.5-flash', max_tokens: 32,
      thinking: { type: effort ? 'adaptive' : 'disabled' }, ...(effort ? { output_config: { effort } } : {}) }, '/v1/messages');
    assert.equal(response.status, 200); await response.json();
    const request = harness.requests.at(-1).body;
    assert.equal(request.reasoning_effort, effort || 'none');
    assert.equal(request.thinking, undefined);
  }
});

test('Responses tool continuation retains reasoning and groups parallel calls', async t => {
  const f = await fixture(t, (r, res) => reply(res, 200, completion(r.body.model)), url => [provider('p', url)]);
  const response = await f.post({ input: [
    { role: 'user', content: 'read both files' },
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Read the two files together.' }] },
    ...['one', 'two'].map(id => ({ type: 'function_call', call_id: id, namespace: 'files', name: 'read', arguments: JSON.stringify({ path: id }) })),
    ...['one', 'two'].map(id => ({ type: 'function_call_output', call_id: id, output: 'contents of ' + id })),
  ] }, '/v1/responses');
  assert.equal(response.status, 200);
  const messages = f.requests[0].body.messages;
  assert.equal(messages.length, 4); assert.equal(messages[1].reasoning_content, 'Read the two files together.');
  assert.deepEqual(messages[1].tool_calls.map(call => call.function.name), ['files__read', 'files__read']);
});

test('every harness protocol preserves image tool results in protocol-valid positions', async t => {
  const f = await fixture(t, (r, res) => r.url.endsWith('/messages')
    ? reply(res, 200, { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'read' }], usage: { input_tokens: 1, output_tokens: 1 } })
    : reply(res, 200, completion(r.body.model)), url => [provider('p', url), provider('a', url, ['a-secret'], [mapping('native-model', 'native-model', 'anthropic')], 'anthropic')]);
  const image = { type: 'input_image', image_url: 'data:image/png;base64,AAAA' };
  const responses = await f.post({ input: [
    { type: 'function_call', call_id: 'view-1', name: 'view_image', arguments: '{}' },
    { type: 'function_call_output', call_id: 'view-1', output: [image] },
  ] }, '/v1/responses');
  assert.equal(responses.status, 200); await responses.json();
  const anthropic = await f.post({ messages: [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'view-2', name: 'view_image', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'view-2', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ] }] },
  ] }, '/v1/messages');
  assert.equal(anthropic.status, 200); await anthropic.json();
  const native = await f.post({ model: 'native-model', messages: [
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'view-4', content: [
      { type: 'text', text: 'Read band_top.png' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ] }] },
  ] }, '/v1/messages');
  assert.equal(native.status, 200); await native.json();
  const openai = await f.post({ messages: [
    { role: 'assistant', content: '', tool_calls: [{ id: 'view-3', type: 'function', function: { name: 'view_image', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'view-3', content: [
      { type: 'text', text: 'Read band_top.png' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ] },
  ] });
  assert.equal(openai.status, 200); await openai.json();
  const openaiRequests = f.requests.filter(request => request.url === '/chat/completions');
  assert.equal(openaiRequests.length, 3);
  for (const request of openaiRequests) {
    const messages = request.body.messages;
    const index = messages.findIndex(message => message.role === 'tool');
    assert.ok(index >= 0, JSON.stringify(messages));
    assert.equal(typeof messages[index].content, 'string');
    assert.equal(messages[index + 1]?.role, 'user');
    assert.ok(Array.isArray(messages[index + 1].content));
    assert.ok(messages[index + 1].content.some(part => part.type === 'image_url'
      && part.image_url?.url === 'data:image/png;base64,AAAA'), JSON.stringify(messages[index + 1]));
  }
  const anthropicRequest = f.requests.find(request => request.url === '/messages');
  assert.ok(anthropicRequest);
  const nativeImage = anthropicRequest.body.messages
    .flatMap(message => Array.isArray(message.content) ? message.content : [])
    .filter(block => block.type === 'tool_result')
    .flatMap(block => Array.isArray(block.content) ? block.content : [])
    .find(block => block.type === 'image');
  assert.deepEqual(nativeImage?.source, { type: 'base64', media_type: 'image/png', data: 'AAAA' });
});

test('cross-protocol image tool results reach Anthropic tool_result and retain multiple Chat images', async t => {
  const f = await fixture(t, (r, res) => r.url.endsWith('/messages')
    ? reply(res, 200, { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'read' }], usage: { input_tokens: 1, output_tokens: 1 } })
    : reply(res, 200, completion(r.body.model)), url => [provider('p', url), provider('a', url, ['a-secret'], [mapping('native-model', 'native-model', 'anthropic')], 'anthropic')]);
  const first = await f.post({ model: 'native-model', input: [
    { type: 'function_call', call_id: 'view-1', name: 'view_image', arguments: '{}' },
    { type: 'function_call_output', call_id: 'view-1', output: [
      { type: 'input_text', text: 'Read band_top.png' },
      { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'high' },
    ] },
  ] }, '/v1/responses');
  assert.equal(first.status, 200); await first.json();
  const fromResponses = f.requests.at(-1);
  assert.equal(fromResponses.url, '/messages');
  assert.ok(fromResponses.body.messages.find(message => message.role === 'assistant')
    .content.some(block => block.type === 'tool_use' && block.id === 'view-1'));
  const firstResult = fromResponses.body.messages.find(message => message.role === 'user')
    .content.find(block => block.type === 'tool_result');
  assert.deepEqual(firstResult, { type: 'tool_result', tool_use_id: 'view-1', content: [
    { type: 'text', text: 'Read band_top.png' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
  ] });

  const second = await f.post({ model: 'native-model', messages: [
    { role: 'assistant', content: '', tool_calls: [{ id: 'view-2', type: 'function', function: { name: 'view_image', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'view-2', content: [
      { type: 'text', text: 'Read band_top.png' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'high' } },
    ] },
  ] });
  assert.equal(second.status, 200); await second.json();
  const fromOpenAI = f.requests.at(-1);
  assert.equal(fromOpenAI.url, '/messages');
  assert.deepEqual(fromOpenAI.body.messages.find(message => message.role === 'user'), { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'view-2', content: [
      { type: 'text', text: 'Read band_top.png' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ] },
  ] });

  const third = await f.post({ input: [
    { type: 'function_call', call_id: 'view-3', name: 'view_image', arguments: '{}' },
    { type: 'function_call_output', call_id: 'view-3', output: [
      { type: 'input_text', text: 'Read two images' },
      { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'high' },
      { type: 'input_image', image_url: 'data:image/jpeg;base64,BBBB', detail: 'low' },
    ] },
  ] }, '/v1/responses');
  assert.equal(third.status, 200); await third.json();
  const multiRequest = f.requests.at(-1);
  assert.equal(multiRequest.url, '/chat/completions');
  const messages = multiRequest.body.messages;
  const index = messages.findIndex(message => message.role === 'tool');
  assert.equal(messages[index].content, 'Read two images\n[Image: attached]\n[Image: attached]');
  assert.deepEqual(messages[index + 1], { role: 'user', content: [
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'high' } },
    { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BBBB', detail: 'low' } },
  ] });
});

test('Antigravity compatibility routes coalesce tools while preserving scoped usage and ordinary OpenAI streaming', async t => {
  const f = await fixture(t, (_r, res) => stream(res, openEvents('Working', true)), url => [provider('p', url)]);
  const observed = [], route = f.router.createScope({ model: 'kimi-k3', providerId: 'p', onToolResult: result => observed.push(result) });
  const endpoint = route.path + '/compat/antigravity/v1/chat/completions';
  const response = await f.post({ stream: true, messages: [
    { role: 'assistant', tool_calls: [{ id: 'old', type: 'function', function: { name: 'run_command', arguments: '{"CommandLine":"exit 7"}' } }] },
    { role: 'tool', tool_call_id: 'old', content: '\nThe command exited with code 7.\nOutput:\nx' },
  ] }, endpoint);
  const events = [], parser = new SSEParser(obj => events.push(obj)); parser.feed(Buffer.from(await response.text())); parser.end();
  const calls = events.flatMap(e => e.choices || []).flatMap(c => c.delta?.tool_calls || []);
  assert.equal(calls.length, 1); assert.deepEqual(JSON.parse(calls[0].function.arguments), { path: '文档' });
  assert.equal(observed[0].name, 'run_command'); assert.equal(observed[0].is_error, true);
  assert.equal(route.scope.requests, 1); assert.ok(route.scope.tokens > 0);
  assert.equal(f.requests[0].url, '/chat/completions', 'Client compatibility prefix never reaches the provider');
  const ordinary = await f.post({ stream: true });
  const native = [], parseNative = new SSEParser(obj => native.push(obj)); parseNative.feed(Buffer.from(await ordinary.text()));
  assert.equal(native.flatMap(e => e.choices || []).flatMap(c => c.delta?.tool_calls || []).length, 2, 'Other clients retain streamed tool arguments');
  await route.close();
  assert.equal((await f.post({ stream: true }, endpoint)).status, 410, 'A compatibility path cannot bypass closed scopes');
});

test('Antigravity compatibility buffers tools after Anthropic to OpenAI conversion', async t => {
  const f = await fixture(t, (_r, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'message_start', message: { id: 'a', role: 'assistant', content: [], usage: { input_tokens: 3, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'read-a', name: 'read', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"词🙂"}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ]) res.write(frame(event, event.type));
    res.end();
  }, url => [provider('p', url, ['local'], [mapping()], 'anthropic')]);
  const response = await f.post({ stream: true }, '/compat/antigravity/v1/chat/completions');
  const events = [], parser = new SSEParser(obj => events.push(obj)); parser.feed(Buffer.from(await response.text()));
  assert.equal(events.at(-1), '[DONE]');
  const calls = events.flatMap(e => e.choices || []).flatMap(c => c.delta?.tool_calls || []);
  assert.equal(calls.length, 1); assert.equal(calls[0].id, 'read-a');
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { path: '词🙂' });
});

test('Responses stream failure is terminal and does not fail over after partial output', async t => {
  const f = await fixture(t, (_r, res) => stream(res, [
    { choices: [{ delta: { content: 'Partial answer' } }] },
    { error: { message: 'quota exceeded', status: 429 } },
  ]), url => [provider('p', url, ['first', 'unused'])]);
  const response = await f.post({ input: 'hello', stream: true }, '/v1/responses');
  const events = [], parser = new SSEParser(event => events.push(event)); parser.feed(Buffer.from(await response.text())); parser.end();
  assert.equal(events.at(-1).type, 'response.failed'); assert.equal(events.at(-1).response.status, 'failed');
  assert.equal(events.some(event => event.type === 'response.completed'), false);
  assert.equal(f.requests.length, 1); assert.equal(f.router.getState().activeRequests, 0);
});

test('Responses adapts custom tools and Anthropic replies without losing tool input', async t => {
  const f = await fixture(t, (r, res) => reply(res, 200, { id: 'msg-native', role: 'assistant', type: 'message',
    content: [{ type: 'tool_use', id: 'tool-patch', name: 'apply_patch', input: { input: '*** Begin Patch\n*** End Patch' } }],
    stop_reason: 'tool_use', usage: { input_tokens: 4, output_tokens: 8 } }), url => [provider('a', url, ['local'], [mapping()], 'anthropic')]);
  const response = await f.post({ input: 'edit the file', tools: [{ type: 'custom', name: 'apply_patch', format: { type: 'grammar' } }] }, '/v1/responses');
  assert.equal(response.status, 200); const value = await response.json();
  assert.equal(value.output[0].type, 'custom_tool_call'); assert.equal(value.output[0].input, '*** Begin Patch\n*** End Patch');
  assert.equal(f.requests[0].url, '/messages'); assert.equal(value.usage.input_tokens, 4);
});

test('provider scopes pin provider and model, isolate usage, and expire on close', async t => {
  const f = await fixture(t, (r, res) => reply(res, 200, completion(r.body.model)), url => [provider('chat', url + '/chat'), provider('discussion', url + '/discussion')]);
  const usage = [];
  const scoped = f.router.createScope({ model: 'kimi-k3', providerId: 'discussion', onUsage: record => usage.push(record) });
  assert.equal((await f.post({})).status, 200);
  assert.equal((await f.post({}, scoped.path + '/v1/chat/completions')).status, 200);
  assert.deepEqual(f.requests.map(r => r.headers.authorization), ['Bearer secret-chat', 'Bearer secret-discussion']);
  assert.equal(usage.length, 1); assert.equal(usage[0].tokens.input, 10); assert.equal(usage[0].tokens.output, 4);
  assert.equal(f.router.getState().usage['chat-key-0'].requests, 1);
  assert.equal(f.router.getState().usage['discussion-key-0'].requests, 1);
  assert.equal((await f.post({ model: 'another' }, scoped.path + '/v1/chat/completions')).status, 400);
  assert.equal((await fetch(scoped.baseUrl + '/__router/state')).status, 404);
  assert.deepEqual((await fetch(scoped.baseUrl + '/v1/models').then(r => r.json())).data.map(m => m.id), ['kimi-k3']);
  await scoped.close();
  assert.equal((await f.post({}, scoped.path + '/v1/chat/completions')).status, 410);
  assert.equal(f.requests.length, 2);
});

test('tool-free discussion scopes remove declarations without changing ordinary routes', async t => {
  const f = await fixture(t, (_r, res) => reply(res, 200, completion('kimi-k3')), url => [provider('discussion', url)]);
  const scope = f.router.createScope({ model: 'kimi-k3', providerId: 'discussion', toolPolicy: 'none' });
  const tools = [{ name: 'read_file', description: 'Read', input_schema: { type: 'object' } }];
  assert.equal((await f.post({ tools, tool_choice: { type: 'tool', name: 'read_file' } }, scope.path + '/v1/messages')).status, 200);
  assert.equal('tools' in f.requests[0].body, false);
  assert.equal('tool_choice' in f.requests[0].body, false);
  assert.equal((await f.post({ tools })).status, 200);
  assert.equal(f.requests[1].body.tools[0].name, 'read_file');
  await scope.close();
});

test('explicit key scopes remain pinned across cooldowns and config changes', async t => {
  const f = await fixture(t, (r, res) => reply(res, r.headers.authorization === 'Bearer two' ? 429 : 200,
    r.headers.authorization === 'Bearer two' ? { error: { message: 'selected key exhausted' } } : completion(r.body.model)),
  url => [provider('p', url, ['one', 'two'])]);
  const scoped = f.router.createScope({ model: 'kimi-k3', providerId: 'p', keyId: 'p-key-1' });
  assert.equal((await f.post({}, scoped.path + '/v1/chat/completions')).status, 503);
  assert.deepEqual(f.requests.map(r => r.headers.authorization), ['Bearer two']);
  assert.throws(() => f.router.createScope({ model: 'kimi-k3', providerId: 'p', keyId: 'p-key-1' }), /no available key/);
  assert.equal((await f.post({})).status, 200, 'ordinary chat retains existing key rotation');
  const cfg = f.router.getState(); cfg.providers[0].keys = cfg.providers[0].keys.filter(k => k.id !== 'p-key-1'); f.router.updateConfig(cfg);
  assert.equal((await f.post({}, scoped.path + '/v1/chat/completions')).status, 404);
  assert.equal(f.requests.length, 2); await scoped.close();
});

test('discussion provider scopes rotate keys inside the selected provider only', async t => {
  const f = await fixture(t, (r, res) => reply(res, r.headers.authorization === 'Bearer two' ? 200 : 429,
    r.headers.authorization === 'Bearer two' ? completion(r.body.model) : { error: { message: 'quota exhausted' } }),
  url => [provider('p', url + '/selected', ['one', 'two']), provider('other', url + '/other', ['other-key'])]);
  const config = f.router.getState(), selected = config.providers[0];
  const account = JSON.parse(require('../src/engines/discussions/catalog').apiAccountRef(selected, selected.models[0]));
  const scope = f.router.createScope({ model: 'kimi-k3', providerId: account.providerId, routeFingerprint: account.route });
  const endpoint = scope.path + '/v1/chat/completions';
  assert.equal((await f.post({}, endpoint)).status, 200);
  assert.deepEqual(f.requests.map(r => r.headers.authorization), ['Bearer one', 'Bearer two']);
  config.providers[0].keys = config.providers[0].keys.filter(k => k.id !== 'p-key-0'); f.router.updateConfig(config);
  assert.equal((await f.post({}, endpoint)).status, 200, 'removing the old key does not invalidate the selected provider');
  config.providers[0].keys[0].enabled = false; f.router.updateConfig(config);
  assert.equal((await f.post({}, endpoint)).status, 404);
  assert.ok(f.requests.every(r => r.url.startsWith('/selected/')));
  await scope.close();
});

test('scoped API limits stop requests without falling through to other keys or models', async t => {
  const f = await fixture(t, (r, res) => reply(res, 200, completion(r.body.model)), url => [provider('p', url, ['one', 'two'])]);
  const limited = f.router.createScope({ model: 'kimi-k3', providerId: 'p', maxRequests: 1 });
  assert.equal((await f.post({}, limited.path + '/v1/chat/completions')).status, 200);
  assert.equal((await f.post({}, limited.path + '/v1/chat/completions')).status, 429);
  assert.equal(limited.scope.limited, true); assert.equal(f.requests.length, 1); await limited.close();
  const tokens = f.router.createScope({ model: 'kimi-k3', providerId: 'p', maxTokens: 14 });
  assert.equal((await f.post({}, tokens.path + '/v1/chat/completions')).status, 200);
  assert.equal((await f.post({}, tokens.path + '/v1/chat/completions')).status, 429);
  assert.equal(tokens.scope.limited, true); assert.equal(f.requests.length, 2); await tokens.close();
});

test('provider scopes reject endpoint changes and close in-flight provider connections', async t => {
  let received;
  const entered = new Promise(resolve => { received = resolve; });
  const f = await fixture(t, async (r, res) => { received(res); }, url => [provider('p', url)]);
  const scoped = f.router.createScope({ model: 'kimi-k3', providerId: 'p' });
  const pending = f.post({}, scoped.path + '/v1/chat/completions').catch(error => error);
  const upstream = await entered, closed = once(upstream, 'close');
  await scoped.close(); await closed;
  assert.ok((await pending) instanceof Error); assert.equal(f.router.getState().activeRequests, 0);
  const pinned = f.router.createScope({ model: 'kimi-k3', providerId: 'p' });
  const config = f.router.getState(); config.providers[0].baseUrl += '/changed'; f.router.updateConfig(config);
  assert.equal((await f.post({}, pinned.path + '/v1/chat/completions')).status, 404);
  assert.throws(() => f.router.createScope({ model: 'kimi-k3', providerId: 'p', routeFingerprint: pinned.scope.routeFingerprint }), /route changed/);
  assert.equal(f.requests.length, 1); await pinned.close();
});

test('per-model, per-day and per-key token counts survive config saves and keep old unclassified totals', async t => {
  const f=await fixture(t,(r,res)=> r.headers.authorization==='Bearer bad-key' ? reply(res,402,{error:'quota'}) : r.body.stream ? stream(res,openEvents()) : reply(res,200,completion(r.body.model)), url=>[
    provider('multi',url,['bad-key','good-key'],[mapping('m1','M1'),mapping('m2','M2')])]);
  await f.post({model:'m1',stream:true}).then(r=>r.text()); await f.post({model:'m2'});
  const state=f.router.getState(), usage=state.usage['multi-key-1'];
  assert.equal(usage.requests,2);assert.equal(usage.byModel.m1.inputTokens,15);assert.equal(usage.byModel.m1.cacheReadTokens,5);assert.equal(usage.byModel.m2.outputTokens,4);
  assert.equal(state.usage['multi-key-0'].byModel.m1.failures,1);assert.equal(Object.keys(usage.daily).length,1);
  f.router.updateConfig(state);assert.deepEqual(f.router.getState().usage['multi-key-1'].byModel,usage.byModel);
  const old=normalizeConfig({keys:['old-key'],usage:[{requests:10,inputTokens:100}]});
  assert.equal(Object.values(old.usage)[0].requests,10);assert.deepEqual(Object.values(old.usage)[0].byModel,{});
});

test('missing token fields are reported as unavailable and failed token counts do not enter business usage', async t => {
  const f=await fixture(t,(r,res)=>reply(res, r.url.endsWith('count_tokens') ? 429 : 200,
    r.url.endsWith('count_tokens') ? {error:'rate limit'} : {...completion(r.body.model), usage:{cost:1.2}}),
    url=>[provider('a',url,['secret'],[mapping()],'anthropic')]);
  assert.equal((await f.post({},'/v1/messages/count_tokens')).status,503);
  assert.equal(f.router.getState().usage['a-key-0'].failures,0);
  f.router.reset();
  const cfg=f.router.getState();cfg.providers[0].protocol='openai';f.router.updateConfig(cfg);
  assert.equal((await f.post({})).status,200);
  assert.equal(f.router.getState().usage['a-key-0'].unreported,1);
  assert.equal(f.router.getState().usage['a-key-0'].inputTokens,0);
});

test('legacy Ollama pool migrates keys, active order and usage without exposing credentials', () => {
  const cfg=normalizeConfig({ keys:['original-account-secret-1','original-account-secret-2'], activeIndex:1, usage:[{requests:7,inputTokens:100}] });
  assert.equal(cfg.version,2); assert.equal(cfg.providers[0].keys.length,2);
  assert.equal(cfg.active['kimi-k3'],cfg.providers[0].keys[1].id);
  assert.equal(cfg.usage[cfg.providers[0].keys[0].id].requests,7);
  assert.equal(cfg.providers[0].models[0].upstream,'kimi-k3:cloud');
  assert.ok(!JSON.stringify(publicState(cfg)).includes('original-account-secret'));
  const edited=publicState(cfg); edited.providers[0].keys.reverse();
  const next=normalizeConfig(edited,cfg);
  assert.equal(next.providers[0].keys[0].key,'original-account-secret-2');
  assert.equal(next.usage[cfg.providers[0].keys[0].id].requests,7);
});

test('provider priority defaults, validation and masked configuration roundtrip', () => {
  const raw = { providers: [provider('first', 'https://example.com/v1')] };
  assert.equal(normalizeConfig(raw).providers[0].priority, 0);
  assert.equal(normalizeConfig({ keys: ['legacy-secret'] }).providers[0].priority, 0);
  for (const priority of [-1, 0, 1, '-1', '0', '1', 9999, '25']) {
    raw.providers[0].priority = priority;
    const config = normalizeConfig(raw);
    const next = normalizeConfig(publicState(config), config);
    assert.equal(next.providers[0].priority, Math.sign(Number(priority)));
    assert.equal(next.providers[0].keys[0].key, 'secret-first');
  }
  for (const priority of [-2, 10000, 1.5, '', ' ', 'invalid', null, true, [], {}, Infinity]) {
    raw.providers[0].priority = priority;
    assert.throws(() => normalizeConfig(raw), /API priority/);
  }
});

test('higher provider priority overrides sticky routes and updates without restart', async t => {
  const harness = await fixture(t, (request, response) => reply(response, 200, completion(request.body.model)), url => [
    provider('low', url + '/low'),
    provider('high', url + '/high'),
    { ...provider('disabled', url + '/disabled'), priority: 9999, enabled: false },
    { ...provider('unrelated', url + '/unrelated', ['other'], [mapping('other-model')]), priority: 9999 },
    { ...provider('disabled-key', url + '/disabled-key'), priority: 9999, keys: [{ id: 'off', key: 'off', enabled: false }] },
  ]);
  assert.equal((await harness.post({})).status, 200);
  const config = harness.router.getState();
  config.providers[1].priority = 1;
  harness.router.updateConfig(config);
  assert.equal(loadConfig(harness.file).providers[1].priority, 1);
  assert.equal((await harness.post({})).status, 200);
  const changed = harness.router.getState();
  changed.providers[1].priority = -1;
  harness.router.updateConfig(changed);
  assert.equal((await harness.post({})).status, 200);
  assert.deepEqual(harness.requests.map(request => request.url), ['/low/chat/completions', '/high/chat/completions', '/low/chat/completions']);
});

test('priority failover tries higher-priority keys first and returns after cooldown', async t => {
  let fail = true;
  const harness = await fixture(t, (request, response) => request.url.startsWith('/high') && fail
    ? reply(response, 429, { error: 'rate limit' }) : reply(response, 200, completion(request.body.model)), url => [
    provider('low', url + '/low'),
    { ...provider('high', url + '/high', ['high-one', 'high-two']), priority: 1 },
  ]);
  assert.equal((await harness.post({})).status, 200);
  assert.equal((await harness.post({})).status, 200);
  assert.deepEqual(harness.requests.map(request => request.headers.authorization), [
    'Bearer high-one', 'Bearer high-two', 'Bearer secret-low', 'Bearer secret-low',
  ]);
  fail = false;
  const afterCooldown = Date.now() + 61000;
  t.mock.method(Date, 'now', () => afterCooldown);
  assert.equal((await harness.post({})).status, 200);
  assert.equal(harness.requests.at(-1).headers.authorization, 'Bearer high-one');
});

test('provider-wide timeouts open a circuit and leave remaining keys untouched', async t => {
  let unavailable = true;
  const logs = [];
  const harness = await fixture(t, (request, response) => unavailable
    ? reply(response, 502, { error: { message: 'upstream unavailable' } })
    : reply(response, 200, completion(request.body.model)),
  url => [provider('ollama', url, ['one', 'two', 'three'])],
  { timeoutMs: 5000, log: message => logs.push(message) });

  let response = await harness.post({});
  assert.equal(response.status, 503);
  assert.deepEqual(harness.requests.map(request => request.headers.authorization), ['Bearer one', 'Bearer two']);
  assert.match((await response.json()).error.message, /paused after repeated connection failures/);
  assert.match(response.headers.get('retry-after'), /^\d+$/);
  assert.ok(logs.some(message => /paused after repeated route failures/.test(message)));

  const attempts = harness.requests.length;
  response = await harness.post({});
  assert.equal(response.status, 503);
  assert.equal(harness.requests.length, attempts, 'an open provider circuit skips every key without new I/O');

  unavailable = false;
  const afterCooldown = Date.now() + 61000;
  t.mock.method(Date, 'now', () => afterCooldown);
  response = await harness.post({});
  assert.equal(response.status, 200);
  assert.equal(harness.requests.length, attempts + 1);
});

test('a circuit for one provider still permits failover to another provider', async t => {
  const harness = await fixture(t, (request, response) => request.url.startsWith('/first')
    ? reply(response, 502, { error: { message: 'upstream unavailable' } })
    : reply(response, 200, completion(request.body.model)),
  url => [
    { ...provider('first', url + '/first', ['one', 'two', 'three']), priority: 1 },
    provider('peer', url + '/peer', ['peer-key']),
  ], { timeoutMs: 5000 });

  assert.equal((await harness.post({})).status, 200);
  assert.deepEqual(harness.requests.map(request => request.headers.authorization),
    ['Bearer one', 'Bearer two', 'Bearer peer-key']);

  assert.equal((await harness.post({})).status, 200);
  assert.equal(harness.requests.at(-1).headers.authorization, 'Bearer peer-key');
  assert.equal(harness.requests.filter(request => request.url.startsWith('/first')).length, 2);
});

test('manual rotation respects priority and preserves equal-priority key rotation', async t => {
  const harness = await fixture(t, (request, response) => reply(response, 200, completion(request.body.model)), url => [
    provider('low', url + '/low'),
    { ...provider('high', url + '/high', ['high-one', 'high-two']), priority: 1 },
  ]);
  harness.router.rotate('kimi-k3');
  assert.equal((await harness.post({})).status, 200);
  assert.equal(harness.requests.at(-1).headers.authorization, 'Bearer high-two');
  harness.router.reset('kimi-k3');
  assert.equal((await harness.post({})).status, 200);
  assert.equal(harness.requests.at(-1).headers.authorization, 'Bearer high-one');
  const config = harness.router.getState();
  config.providers[1].keys[1].enabled = false;
  harness.router.updateConfig(config);
  assert.throws(() => harness.router.rotate('kimi-k3'), /same priority/);
});

async function waitForRouting(predicate) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for router state');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('routing switches default on, validate booleans and preserve omitted preferences', () => {
  const original = normalizeConfig({ providers: [provider('pool', 'http://127.0.0.1:19099')] });
  assert.deepEqual(original.routing, { multiKeyConcurrency: true, multiKeyFailover: true });
  assert.deepEqual(normalizeConfig({ keys: ['legacy-secret'] }).routing, original.routing);
  for (const multiKeyConcurrency of [true, false]) for (const multiKeyFailover of [true, false]) {
    const routing = { multiKeyConcurrency, multiKeyFailover };
    const config = normalizeConfig({ ...original, routing });
    assert.deepEqual(normalizeConfig(publicState(config), config).routing, routing);
    const omitted = publicState(config); delete omitted.routing;
    assert.deepEqual(normalizeConfig(omitted, config).routing, routing);
    assert.deepEqual(normalizeConfig({ ...omitted, routing: { multiKeyConcurrency: !multiKeyConcurrency } }, config).routing,
      { multiKeyConcurrency: !multiKeyConcurrency, multiKeyFailover });
  }
  for (const routing of [null, [], false, 'invalid']) assert.throws(() => normalizeConfig({ ...original, routing }), /routing settings/);
  for (const field of ['multiKeyConcurrency', 'multiKeyFailover']) for (const value of [null, 0, 1, 'false', [], {}]) {
    assert.throws(() => normalizeConfig({ ...original, routing: { [field]: value } }), /true or false/);
  }
});

test('conversation affinity keeps one key across turns and spreads separate conversations', async t => {
  const held = [];
  const f = await fixture(t, (request, response) => held.push({ request, response }),
    url => [provider('pool', url, ['a', 'b', 'c'])], { timeoutMs: 5000 });
  const post = (sessionId, content = 'hello') => fetch(withSessionAffinity({ baseUrl: f.router.url }, sessionId).baseUrl
    + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json',
    authorization: 'Bearer client-placeholder' }, body: JSON.stringify({ model: 'kimi-k3', messages: [{ role: 'user', content }] }) });
  const first = post('conversation-a', 'first turn'), second = post('conversation-b', 'first turn'),
    separate = post('conversation-c', 'first turn');
  await waitForRouting(() => held.length === 3);
  assert.deepEqual(held.map(item => item.request.headers.authorization).sort(), ['Bearer a', 'Bearer b', 'Bearer c']);
  for (const item of held.splice(0)) reply(item.response, 200, completion(item.request.body.model));
  for (const response of [first, second, separate]) {
    const result = await response; assert.equal(result.status, 200); await result.text();
  }

  const third = post('conversation-a', 'second turn');
  await waitForRouting(() => held.length === 1);
  const firstKey = f.requests[0].headers.authorization;
  assert.equal(held[0].request.headers.authorization, firstKey, 'A conversation stays on its key across turns');
  reply(held[0].response, 200, completion(held[0].request.body.model));
  const turn = await third; assert.equal(turn.status, 200); await turn.text();
  held.splice(0);

  const fourth = post('conversation-d');
  await waitForRouting(() => held.length === 1);
  assert.ok(['Bearer a', 'Bearer b', 'Bearer c'].includes(held[0].request.headers.authorization),
    'A new conversation uses an available key after all pools are balanced');
  reply(held[0].response, 200, completion(held[0].request.body.model));
  assert.equal((await fourth).status, 200);
});

test('session routes survive restart, fail over and ignore corrupt snapshots', async t => {
  let fail = false;
  const f = await fixture(t, (req, res) => fail && req.headers.authorization === 'Bearer secret-b'
    ? reply(res, 429, { error: 'rate limit' }, { 'retry-after': '120' })
    : reply(res, 200, completion(req.body.model)), url => [provider('pool', url, ['secret-a', 'secret-b'])]);
  const turn = async session => {
    const response = await f.post({}, '/session/' + session + '/v1/chat/completions', { headers: { connection: 'close' } });
    assert.equal(response.status, 200);
    await response.json();
    return f.requests.at(-1).headers.authorization;
  };
  assert.equal(await turn('private-one'), 'Bearer secret-a');
  assert.equal(await turn('private-two'), 'Bearer secret-b');
  assert.equal(await turn('private-one'), 'Bearer secret-a');
  await f.restart();
  const file = f.file + '.session-routes.json';
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /private-|secret-/);
  assert.equal(await turn('private-two'), 'Bearer secret-b');
  fail = true;
  assert.equal(await turn('private-two'), 'Bearer secret-a');
  await f.restart();
  assert.equal(new Set(JSON.parse(fs.readFileSync(file, 'utf8')).entries.map(pair => pair[1])).size, 1);
  fs.writeFileSync(file, '{');
  await f.restart();
  assert.equal(await turn('private-two'), 'Bearer secret-a');
});

test('a failed affinity route is released so the conversation can move on', async t => {
  const calls = [];
  const f = await fixture(t, (request, response) => {
    calls.push(request.headers.authorization);
    return request.headers.authorization === 'Bearer a'
      ? reply(response, 429, { error: 'rate limit' }, { 'retry-after': '120' })
      : reply(response, 200, completion(request.body.model));
  }, url => [provider('pool', url, ['a', 'b'])]);
  const endpoint = withSessionAffinity({ baseUrl: '' }, 'moving').baseUrl + '/v1/chat/completions';
  let response = await f.post({}, endpoint);
  assert.equal(response.status, 200);
  assert.deepEqual(calls, ['Bearer a', 'Bearer b']);
  response = await f.post({}, endpoint);
  assert.equal(response.status, 200);
  assert.equal(calls.at(-1), 'Bearer b');
});

test('native session headers bind affinity without an injected URL', async t => {
  const held = [];
  const f = await fixture(t, (request, response) => held.push({ request, response }),
    url => [provider('pool', url, ['a', 'b'])], { timeoutMs: 5000 });
  const post = headers => f.post({}, '/v1/messages', { headers });
  const first = post({ 'x-session-affinity': 'session-from-dsh' });
  await waitForRouting(() => held.length === 1);
  reply(held[0].response, 200, completion(held[0].request.body.model));
  const firstResult = await first; assert.equal(firstResult.status, 200); await firstResult.text();
  const used = f.requests.at(-1).headers.authorization;
  held.splice(0);
  const second = post({ 'x-session-affinity': 'session-from-dsh' });
  await waitForRouting(() => held.length === 1);
  assert.equal(held[0].request.headers.authorization, used);
  reply(held[0].response, 200, completion(held[0].request.body.model));
  assert.equal((await second).status, 200);
});

test('all four routing switch combinations independently control distribution and failover', async t => {
  for (const multiKeyConcurrency of [true, false]) for (const multiKeyFailover of [true, false]) {
    await t.test(`concurrency=${multiKeyConcurrency}, failover=${multiKeyFailover}`, async t => {
      const held = []; let mode = 'hold';
      const f = await fixture(t, (request, response) => {
        if (mode === 'hold') return held.push({ request, response });
        return request.headers.authorization === 'Bearer first-secret'
          ? reply(response, 401, { error: 'invalid key' }) : reply(response, 200, completion(request.body.model));
      }, url => [provider('first', url + '/first', ['first-secret']), provider('peer', url + '/peer', ['peer-secret'])], { timeoutMs: 5000 });
      f.router.updateConfig({ ...f.router.getState(), routing: { multiKeyConcurrency, multiKeyFailover } });
      assert.deepEqual(loadConfig(f.file).routing, { multiKeyConcurrency, multiKeyFailover });
      const pending = Array.from({ length: 5 }, () => f.post({}).then(response => response.json()));
      await waitForRouting(() => held.length === 5);
      assert.deepEqual(f.router.getState().keyActiveRequests,
        { 'first-key-0': multiKeyConcurrency ? 3 : 5, 'peer-key-0': multiKeyConcurrency ? 2 : 0 });
      for (const { request, response } of held) reply(response, 200, completion(request.body.model));
      await Promise.all(pending);
      assert.ok(Object.values(f.router.getState().keyActiveRequests).every(count => count === 0));

      f.router.reset('kimi-k3'); mode = 'fail'; f.requests.length = 0;
      const response = await f.post({});
      assert.equal(response.status, multiKeyFailover ? 200 : 503);
      assert.deepEqual(f.requests.map(request => request.headers.authorization),
        multiKeyFailover ? ['Bearer first-secret', 'Bearer peer-secret'] : ['Bearer first-secret']);
      if (!multiKeyFailover) {
        assert.match((await response.json()).error.message, /failover is disabled/);
        assert.equal((await f.post({})).status, 503, 'known blocked key is not replaced on the next request');
        assert.equal(f.requests.length, 1);
        f.router.rotate('kimi-k3');
        assert.equal((await f.post({})).status, 200, 'manual rotation still selects the only healthy key');
        assert.equal(f.requests.at(-1).headers.authorization, 'Bearer peer-secret');
      }
      assert.ok(Object.values(f.router.getState().keyActiveRequests).every(count => count === 0));
    });
  }
});

test('routing switches update during active requests without dropping them', async t => {
  const held = [];
  const f = await fixture(t, (request, response) => held.push({ request, response }),
    url => [provider('pool', url, ['one', 'two'])], { timeoutMs: 5000 });
  f.router.updateConfig({ ...f.router.getState(), routing: { multiKeyConcurrency: false, multiKeyFailover: true } });
  const first = f.post({});
  await waitForRouting(() => held.length === 1);
  f.router.updateConfig({ ...f.router.getState(), routing: { multiKeyConcurrency: true, multiKeyFailover: false } });
  const second = f.post({});
  await waitForRouting(() => held.length === 2);
  assert.deepEqual(held.map(item => item.request.headers.authorization), ['Bearer one', 'Bearer two']);
  reply(held[0].response, 429, { error: 'rate limited' });
  reply(held[1].response, 200, completion(held[1].request.body.model));
  assert.equal((await first).status, 503); assert.equal((await second).status, 200);
  assert.equal(f.requests.length, 2, 'disabled failover does not replay the failed request');
  assert.equal(f.router.getState().activeRequests, 0);
});

test('manual switching can recover a lower-priority key with failover disabled and scopes stay pinned', async t => {
  const f = await fixture(t, (request, response) => request.headers.authorization === 'Bearer bad'
    ? reply(response, 429, { error: 'rate limited' }) : reply(response, 200, completion(request.body.model)), url => [
      { ...provider('high', url + '/high', ['bad']), priority: 1 },
      provider('low', url + '/low', ['good', 'pinned']),
    ]);
  f.router.updateConfig({ ...f.router.getState(), routing: { multiKeyConcurrency: false, multiKeyFailover: false } });
  assert.equal((await f.post({})).status, 503);
  f.router.rotate('kimi-k3');
  assert.equal((await f.post({})).status, 200);
  assert.equal(f.requests.at(-1).headers.authorization, 'Bearer good');
  const scoped = f.router.createScope({ model: 'kimi-k3', providerId: 'low', keyId: 'low-key-1' });
  for (const multiKeyConcurrency of [true, false]) for (const multiKeyFailover of [true, false]) {
    f.router.updateConfig({ ...f.router.getState(), routing: { multiKeyConcurrency, multiKeyFailover } });
    assert.equal((await f.post({}, scoped.path + '/v1/chat/completions')).status, 200);
    assert.equal(f.requests.at(-1).headers.authorization, 'Bearer pinned');
  }
  await scoped.close();
});

test('eight concurrent requests balance all same-priority provider keys and release all reservations', async t => {
  const held = [];
  const f = await fixture(t, (r, res) => held.push({ r, res }), url => {
    const pool = provider('pool', url + '/pool', ['account-a', 'account-b', 'disabled']);
    pool.keys[2].enabled = false;
    return [{ ...provider('low', url + '/low'), priority: -1 }, pool,
      provider('peer', url + '/peer', ['peer-account'], [mapping('moonshotai/Kimi-K3', 'moonshotai/Kimi-K3')])];
  }, { timeoutMs: 5000 });
  const pending = Array.from({ length: 8 }, () => f.post({}).then(async res => { assert.equal(res.status, 200); return res.json(); }));
  await waitForRouting(() => held.length === 8);
  assert.deepEqual(f.router.getState().keyActiveRequests, {
    'low-key-0': 0, 'pool-key-0': 3, 'pool-key-1': 3, 'pool-key-2': 0, 'peer-key-0': 2,
  });
  assert.ok(f.requests.every(r => ['/pool/chat/completions', '/peer/chat/completions'].includes(r.url)));
  assert.equal(f.requests.filter(r => r.headers.authorization === 'Bearer account-a').length, 3);
  assert.equal(f.requests.filter(r => r.headers.authorization === 'Bearer account-b').length, 3);
  for (const { r, res } of held) reply(res, 200, completion(r.body.model));
  await Promise.all(pending);
  assert.ok(Object.values(f.router.getState().keyActiveRequests).every(n => n === 0));
  assert.equal(f.router.getState().usage['pool-key-0'].requests, 3);
  assert.equal(f.router.getState().usage['pool-key-1'].requests, 3);
  assert.equal(f.router.getState().usage['peer-key-0'].requests, 2);
});

test('prefixed legacy names fail over to the same canonical model and keep each upstream spelling', async t => {
  const model = 'gpt-6-astra', alias = 'openai/openai/gpt-6-astra';
  const harness = await fixture(t, (request, response) => request.url.startsWith('/relay')
    ? reply(response, 429, { error: 'rate limit' }, { 'retry-after': '120' })
    : reply(response, 200, completion(request.body.model)), url => [
      provider('relay', url + '/relay', ['relay-key'], [mapping(alias, 'openai/openai/GPT-6-Astra')]),
      provider('direct', url + '/direct', ['direct-key'], [mapping(model, model)]),
      provider('other', url + '/other', ['other-key'], [mapping('gpt-6-sol', 'gpt-6-sol')]),
    ]);
  assert.equal((await harness.post({ model: alias })).status, 200);
  assert.equal((await harness.post({ model: 'OpenAI/GPT-6-Astra' })).status, 200);
  assert.deepEqual(harness.requests.map(request => request.body.model), ['openai/openai/GPT-6-Astra', model, model]);
  assert.deepEqual(harness.router.getState().models, [model, 'gpt-6-sol']);
  assert.ok(harness.router.getState().usage['relay-key-0'].models[model].until > Date.now());
  assert.equal(harness.router.getState().usage['direct-key-0'].byModel[model].requests, 2);
  harness.router.reset(alias);
  assert.deepEqual(harness.router.getState().usage['relay-key-0'].models, {});
  assert.equal((await harness.post({ model: 'unknown/' + model })).status, 404);
  assert.equal(harness.requests.length, 3);
});

test('busy high-priority keys retain priority over idle lower-priority providers', async t => {
  const held = [];
  const harness = await fixture(t, (request, response) => held.push({ request, response }), url => [
    { ...provider('high', url + '/high', ['high-one', 'high-two']), priority: 1 },
    provider('default', url + '/default'), { ...provider('low', url + '/low'), priority: -1 },
  ], { timeoutMs: 5000 });
  const pending = Array.from({ length: 5 }, () => harness.post({}));
  await waitForRouting(() => held.length === 5);
  assert.deepEqual(harness.router.getState().keyActiveRequests,
    { 'high-key-0': 3, 'high-key-1': 2, 'default-key-0': 0, 'low-key-0': 0 });
  for (const { request, response } of held) reply(response, 200, completion(request.body.model));
  assert.ok((await Promise.all(pending)).every(response => response.status === 200));
  assert.ok(Object.values(harness.router.getState().keyActiveRequests).every(load => load === 0));
});

test('provider scopes can pin either upstream alias of a shared routing model', async t => {
  const harness = await fixture(t, (request, response) => reply(response, 200, completion(request.body.model)), url => [
    provider('relay', url, ['one'], [mapping('openai/gpt-6-astra', 'openai/gpt-6-astra'), mapping('gpt-6-astra', 'gpt-6-astra')]),
  ]);
  const selected = harness.router.getState().providers[0];
  const account = JSON.parse(require('../src/engines/discussions/catalog').apiAccountRef(selected, selected.models[1]));
  const scope = harness.router.createScope({ model: 'openai/gpt-6-astra', providerId: selected.id, routeFingerprint: account.route });
  assert.equal((await harness.post({ model: 'gpt-6-astra' }, scope.path + '/v1/chat/completions')).status, 200);
  assert.equal(harness.requests[0].body.model, 'gpt-6-astra');
  await scope.close();
});

test('stream reservations span models and client protocols, release on cancel, and keep idle affinity', async t => {
  const f = await fixture(t, (r, res) => {
    if (r.body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(frame(openEvents()[0]));
    } else reply(res, 200, completion(r.body.model));
  }, url => [provider('pool', url, ['a', 'b'], [mapping(), mapping('other', 'Other')])]);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await f.post({ stream: true }, '/v1/messages', { signal: controller.signal });
  await response.body.getReader().read();
  assert.equal(f.router.getState().keyActiveRequests['pool-key-0'], 1);
  assert.equal((await f.post({ model: 'other' })).status, 200);
  assert.equal(f.requests.at(-1).headers.authorization, 'Bearer b');
  assert.equal(f.router.getState().keyActiveRequests['pool-key-0'], 1, 'Receiving stream headers must not release load');
  controller.abort();
  await waitForRouting(() => f.router.getState().keyActiveRequests['pool-key-0'] === 0);
  assert.equal(f.router.getState().usage['pool-key-0'].cancelled, 1);
  const before = f.requests.length;
  for (let i = 0; i < 2; i++) assert.equal((await f.post({ model: 'other' })).status, 200);
  assert.deepEqual(f.requests.slice(before).map(r => r.headers.authorization), ['Bearer b', 'Bearer b']);
  assert.ok(Object.values(f.router.getState().keyActiveRequests).every(n => n === 0));
});

test('failover reselects the least busy remaining key and skips keys in cooldown', async t => {
  let held;
  const f = await fixture(t, (r, res) => {
    if (r.body.messages[0].content === 'hold') { held = { r, res }; return; }
    if (r.headers.authorization === 'Bearer b') return reply(res, 429, { error: 'rate limit' });
    reply(res, 200, completion(r.body.model));
  }, url => [provider('pool', url, ['a', 'b', 'c'])], { timeoutMs: 5000 });
  const pending = f.post({ messages: [{ role: 'user', content: 'hold' }] });
  await waitForRouting(() => Boolean(held));
  assert.equal((await f.post({})).status, 200);
  assert.deepEqual(f.requests.map(r => r.headers.authorization), ['Bearer a', 'Bearer b', 'Bearer c']);
  assert.ok(f.router.getState().usage['pool-key-1'].models['kimi-k3'].until > Date.now());
  assert.deepEqual(f.router.getState().keyActiveRequests, { 'pool-key-0': 1, 'pool-key-1': 0, 'pool-key-2': 0 });
  assert.equal((await f.post({})).status, 200);
  assert.equal(f.requests.at(-1).headers.authorization, 'Bearer c');
  reply(held.res, 200, completion(held.r.body.model));
  assert.equal((await pending).status, 200);
  assert.ok(Object.values(f.router.getState().keyActiveRequests).every(n => n === 0));
});

test('credential replacement isolates new load from old in-flight requests', async t => {
  const held = new Map();
  const f = await fixture(t, (r, res) => {
    const content = r.body.messages[0].content;
    if (content.startsWith('hold')) { held.set(content, { r, res }); return; }
    reply(res, 200, completion(r.body.model));
  }, url => [provider('pool', url, ['old-a', 'b'])], { timeoutMs: 5000 });
  const old = f.post({ messages: [{ role: 'user', content: 'hold-old' }] });
  await waitForRouting(() => held.has('hold-old'));
  const state = f.router.getState();
  state.providers[0].keys[0].key = 'new-a';
  f.router.updateConfig(state);
  assert.equal(f.router.getState().keyActiveRequests['pool-key-0'], 0);
  const current = f.post({ messages: [{ role: 'user', content: 'hold-new' }] });
  await waitForRouting(() => held.has('hold-new'));
  assert.equal(held.get('hold-new').r.headers.authorization, 'Bearer new-a');
  reply(held.get('hold-old').res, 200, completion('vendor/Kimi-K3'));
  assert.equal((await old).status, 200);
  assert.equal(f.router.getState().keyActiveRequests['pool-key-0'], 1, 'Old completion must not release the new credential');
  assert.equal((await f.post({})).status, 200);
  assert.equal(f.requests.at(-1).headers.authorization, 'Bearer b');
  reply(held.get('hold-new').res, 200, completion('vendor/Kimi-K3'));
  assert.equal((await current).status, 200);
  assert.ok(Object.values(f.router.getState().keyActiveRequests).every(n => n === 0));
  assert.equal(f.router.getState().usageArchive.length, 1);
  assert.equal(f.router.getState().usageArchive[0].usage.inputTokens, 10,
    'A request started before replacement belongs to the retired key');
  assert.equal(f.router.getState().usage['pool-key-0'].inputTokens, 10,
    'The replacement key keeps only its own request');
});

test('explicitly pinned scopes keep their key even when a sibling is idle', async t => {
  const held = [];
  const f = await fixture(t, (r, res) => held.push({ r, res }), url => [provider('pool', url, ['a', 'b'])], { timeoutMs: 5000 });
  const scope = f.router.createScope({ model: 'kimi-k3', providerId: 'pool', keyId: 'pool-key-0' });
  const endpoint = scope.path + '/v1/chat/completions';
  const pending = [f.post({}, endpoint), f.post({}, endpoint)];
  await waitForRouting(() => held.length === 2);
  assert.deepEqual(f.router.getState().keyActiveRequests, { 'pool-key-0': 2, 'pool-key-1': 0 });
  const ordinary = f.post({});
  await waitForRouting(() => held.length === 3);
  assert.equal(f.requests.at(-1).headers.authorization, 'Bearer b');
  for (const { r, res } of held) reply(res, 200, completion(r.body.model));
  for (const response of await Promise.all([...pending, ordinary])) assert.equal(response.status, 200);
  await scope.close();
  assert.ok(Object.values(f.router.getState().keyActiveRequests).every(n => n === 0));
});

test('quota failure advances across providers for the same model, then stays on that key', async t => {
  const f=await fixture(t,(r,res)=>r.url.startsWith('/first') ? reply(res,402,{error:'insufficient balance'}) : reply(res,200,completion(r.body.model)),url=>[
    provider('first',url+'/first'), provider('unrelated',url+'/wrong',['other'],[mapping('kimi-k2.6','K2.6')]), provider('second',url+'/second')]);
  assert.equal((await f.post({model:'kimi-k3:cloud'})).status,200);
  assert.equal((await f.post({})).status,200);
  assert.deepEqual(f.requests.map(r=>r.url),['/first/chat/completions','/second/chat/completions','/second/chat/completions']);
  assert.ok(f.requests.every(r=>r.body.model==='vendor/Kimi-K3'));
  assert.equal(f.router.getState().active['kimi-k3'],'second-key-0');
  assert.equal(f.router.getState().usage['first-key-0'].failures,1);
  assert.equal(f.router.getState().usage['second-key-0'].inputTokens,20);
  assert.equal(f.requests[1].headers.authorization,'Bearer secret-second');
  assert.equal(f.requests[1].headers['x-api-key'],undefined);
});

test('exhaustion and unknown models return errors without crossing into another model', async t => {
  const f=await fixture(t,(_r,res)=>reply(res,429,{error:'quota'}, {'retry-after':'120'}),url=>[
    provider('a',url+'/a'),provider('b',url+'/b',['b'],[mapping('kimi-k2.6','K2.6')])]);
  const res=await f.post({}); assert.equal(res.status,503); assert.match((await res.json()).error.message,/model was not changed/); assert.ok(Number(res.headers.get('retry-after'))>=119);
  assert.equal((await f.post({})).status,503);
  assert.equal((await f.post({model:'unconfigured'})).status,404);
  assert.equal(f.requests.length,1);
});

test('cooldowns are per model and authentication failures pause the entire key', async t => {
  const f=await fixture(t,(r,res)=>r.body.model==='M1' ? reply(res,429,{error:'rate_limit'}) : reply(res,200,completion(r.body.model)),url=>[
    provider('a',url+'/a',['secret'],[mapping('m1','M1'),mapping('m2','M2')])]);
  await f.post({model:'m1'}); assert.equal((await f.post({model:'m2'})).status,200);
  f.router.reset('m1'); await f.post({model:'m1'}); assert.equal(f.requests.length,3);
  assert.equal(f.router.getState().usage['a-key-0'].blocked,false);
});

test('auxiliary title requests never cool down a model or block a key for real work', async t => {
  // The provider is unhealthy exactly while the title is generated, which is
  // the failure that used to leave conversations named "New session".
  let unhealthy = true;
  const f=await fixture(t,(_r,res)=>unhealthy ? reply(res,503,{error:'temporarily unavailable'}) : reply(res,200,completion('kimi-k3')),
    url=>[provider('a',url)]);
  const title=await f.post({max_tokens:256}, '/v1/chat/completions', {headers:{'x-camellia-aux':'title'}});
  assert.equal(title.status,503);
  assert.deepEqual(f.router.getState().usage['a-key-0'].models,{}, 'A failed title must not start a model cooldown');
  assert.equal(f.router.getState().usage['a-key-0'].blocked,false);
  assert.equal(f.router.getState().usage['a-key-0'].failures,0,'Titles are not counted as failed agent requests');

  // The very next real request still reaches the provider and succeeds.
  unhealthy=false;
  assert.equal((await f.post({})).status,200);
  assert.equal(f.requests.length,2);
});

test('an authentication failure from a title request does not block the shared key', async t => {
  // The shared internal marker is never forwarded upstream, so the provider
  // distinguishes the small auxiliary request by its output budget.
  const f=await fixture(t,(r,res)=>r.body.max_tokens===256 ? reply(res,401,{error:'invalid key'}) : reply(res,200,completion(r.body.model)),
    url=>[provider('a',url,['secret'])]);
  assert.equal((await f.post({max_tokens:256}, '/v1/chat/completions', {headers:{'x-camellia-aux':'title'}})).status,401);
  assert.equal(f.router.getState().usage['a-key-0'].blocked,false);
  assert.equal((await f.post({})).status,200,'Real work still uses a key that only failed for a title');
});

test('identical auxiliary route failures are counted instead of repeated', async t => {
  const f=await fixture(t,(_r,res)=>reply(res,503,{error:'temporarily unavailable'}),
    url=>[provider('OpenCode Go',url,['first-secret','second-secret'])]);
  const res=await f.post({max_tokens:256}, '/v1/chat/completions', {headers:{'x-camellia-aux':'compaction'}});
  assert.equal(res.status,503);
  const message=(await res.json()).error.message;
  assert.match(message,/OpenCode Go: Provider temporarily unavailable \(2 routes\)/);
  assert.equal((message.match(/Provider temporarily unavailable/g)||[]).length,1);
  assert.equal(f.requests.length,2,'Both enabled keys were attempted');
});

test('401 key is skipped; replacing it clears its block and does not inherit old usage', async t => {
  const f=await fixture(t,(r,res)=>r.headers.authorization==='Bearer bad-secret' ? reply(res,401,{error:'invalid key'}) : reply(res,200,completion(r.body.model)),url=>[provider('a',url,['bad-secret','good-secret'])]);
  assert.equal((await f.post({})).status,200);
  assert.equal(f.router.getState().usage['a-key-0'].blocked,true);
  const cfg=f.router.getState(); cfg.providers[0].keys[0].key='replacement-secret'; f.router.updateConfig(cfg);
  assert.equal(f.router.getState().usage['a-key-0'].blocked,false);
  assert.equal(f.router.getState().usage['a-key-1'].requests,1);
  f.router.reset(); await f.post({}); assert.equal(f.requests.at(-1).headers.authorization,'Bearer replacement-secret');
});

test('generic 400 errors are not retried and keys cannot leak through error/state responses', async t => {
  const key='sk-secret-never-display';
  const f=await fixture(t,(_r,res)=>reply(res,400,{error:{message:'invalid input '+key}}),url=>[provider('a',url,[key,'next-secret'])]);
  const res=await f.post({}); assert.equal(res.status,400); assert.ok(!(await res.text()).includes(key));
  assert.equal(f.requests.length,1);
  const state=await (await fetch(f.router.url+'/__router/state')).text(); assert.ok(!state.includes(key)); assert.ok(!state.includes('next-secret'));
  assert.equal((await f.post({},'/v1/messages',{headers:{origin:'https://unrelated.test'}})).status,403);
});

test('Anthropic to OpenAI bridge preserves system, tool history, images and streamed tool arguments', async t => {
  const f=await fixture(t,(_r,res)=>stream(res,openEvents('你好',true)),url=>[provider('command',url+'/provider/v1')]);
  const body={ stream:true, max_tokens:1024, system:[{type:'text',text:'system rules'}], tools:[{name:'read',description:'read',input_schema:{type:'object',properties:{path:{type:'string'}}}}], messages:[
    {role:'user',content:[{type:'text',text:'look'},{type:'image',source:{type:'base64',media_type:'image/png',data:'aGVsbG8='}}]},
    {role:'assistant',content:[{type:'thinking',thinking:'previous reasoning',signature:''},{type:'tool_use',id:'call_old',name:'read',input:{path:'old'}}]},
    {role:'user',content:[{type:'tool_result',tool_use_id:'call_old',content:'old result'},{type:'text',text:'continue'}]},
  ]};
  const res=await f.post(body,'/v1/messages'); assert.equal(res.status,200);
  const events=[]; const parser=new SSEParser(obj=>events.push(obj)); parser.feed(Buffer.from(await res.text())); parser.end();
  const request=f.requests[0].body;
  assert.equal(f.requests[0].url,'/provider/v1/chat/completions');
  assert.equal(request.messages[0].content,'system rules');
  assert.match(request.messages[1].content[1].image_url.url,/^data:image\/png/);
  assert.equal(request.messages[2].reasoning_content,'previous reasoning');
  assert.equal(request.messages[3].tool_call_id,'call_old');
  assert.equal(request.messages[4].content,'continue');
  assert.equal(request.tools[0].function.name,'read');
  assert.equal(events[0].type,'message_start'); assert.equal(events[0].message.model,'kimi-k3');
  assert.equal(events.filter(e=>e.delta?.type==='text_delta').map(e=>e.delta.text).join(''),'你好');
  assert.deepEqual(JSON.parse(events.filter(e=>e.delta?.type==='input_json_delta').map(e=>e.delta.partial_json).join('')),{path:'文档'});
  assert.equal(events.at(-2).delta.stop_reason,'tool_use'); assert.equal(events.at(-1).type,'message_stop');
  assert.equal(f.router.getState().usage['command-key-0'].inputTokens,15);
  assert.equal(f.router.getState().usage['command-key-0'].outputTokens,9);
});

test('OpenAI to Anthropic tool streaming never emits incomplete Unicode escapes', () => {
  const events = [], parser = new SSEParser(event => events.push(event));
  const converter = new StreamConverter('openai', 'anthropic', 'fixture', data => parser.feed(Buffer.from(data)));
  const args = JSON.stringify({ path: '文档🙂', escaped: '\\u8bcd\\ud83d' });
  for (let offset = 0; offset < args.length; offset++) {
    converter.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function',
      function: { name: 'read_file', arguments: args[offset] } }] } }] });
  }
  converter.push({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  converter.end(); parser.end();
  const parts = events.filter(event => event.delta?.type === 'input_json_delta').map(event => event.delta.partial_json);
  assert.equal(parts.join(''), args);
  for (const part of parts) {
    assert.doesNotMatch(part, /[\uD800-\uDBFF]$/);
    assert.doesNotMatch(part, /(?<!\\)(?:\\\\)*\\u[\da-f]{0,3}$/i);
    assert.doesNotMatch(part, /(?<!\\)(?:\\\\)*\\$/);
  }
  assert.deepEqual(JSON.parse(parts.join('')), { path: '文档🙂', escaped: '\\u8bcd\\ud83d' });
});

test('Anthropic native messages and count_tokens use their configured base path and auth', async t => {
  const f=await fixture(t,(r,res)=>reply(res,200,r.url.endsWith('count_tokens') ? {input_tokens:8} : {type:'message',model:r.body.model,role:'assistant',content:[{type:'text',text:'native'}],usage:{input_tokens:3,cache_read_input_tokens:7,output_tokens:2}}),url=>[
    {...provider('deepseek',url+'/v1',['secret'],[mapping()], 'dual'),anthropicBaseUrl:url+'/anthropic/v1'}]);
  assert.equal((await f.post({},'/v1/messages')).status,200);
  assert.equal((await f.post({},'/v1/messages/count_tokens')).status,200);
  assert.deepEqual(f.requests.map(r=>r.url),['/anthropic/v1/messages','/anthropic/v1/messages/count_tokens']);
  assert.equal(f.requests[0].headers['x-api-key'],'secret');
  assert.equal(f.router.getState().usage['deepseek-key-0'].inputTokens,10);
  assert.equal(f.router.getState().usage['deepseek-key-0'].requests,1);
});

test('OpenAI clients can use an Anthropic-only line with reasoning, tools and final usage', async t => {
  const events=[
    {type:'message_start',message:{id:'a1',model:'upstream',usage:{input_tokens:6,cache_read_input_tokens:4,output_tokens:0}}},
    {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
    {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'Claude output'}},
    {type:'content_block_stop',index:0},
    {type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:7}}, {type:'message_stop'},
  ];
  const f=await fixture(t,(_r,res)=>stream(res,events),url=>[provider('anthropic',url+'/v1',['secret'],[mapping('claude-model','claude-model')],'anthropic')]);
  const res=await f.post({model:'claude-model',stream:true}); const text=await res.text();
  assert.match(text,/Claude output/); assert.match(text,/"prompt_tokens":10/); assert.match(text,/"completion_tokens":7/); assert.match(text,/\[DONE\]/);
  assert.equal(f.requests[0].url,'/v1/messages'); assert.equal(f.requests[0].body.model,'claude-model');
});

test('a quota SSE error before content can fail over, while partial output never replays', async t => {
  let partial=false;
  const f=await fixture(t,(r,res)=> {
    if (r.url.startsWith('/a')) {
      if (partial) stream(res,[openEvents('partial')[0],{error:{type:'rate_limit_error',message:'quota'}}]);
      else stream(res,[{error:{type:'rate_limit_error',message:'quota'}}]);
    } else stream(res,openEvents('backup'));
  },url=>[provider('a',url+'/a'),provider('b',url+'/b')]);
  const first=await f.post({stream:true},'/v1/messages'); assert.match(await first.text(),/backup/); assert.equal(f.requests.length,2);
  f.router.reset(); partial=true;
  const second=await f.post({stream:true},'/v1/messages'); assert.match(await second.text(),/"type":"error"/);
  assert.equal(f.requests.length,3);
  assert.equal(f.router.getState().usage['a-key-0'].requests,0);
});

test('timeout before output retries another line of the same model', async t => {
  const updates = [];
  const observeRequest = id => update => updates.push({ id, ...update });
  const f=await fixture(t,(r,res)=> {
    if (r.url.startsWith('/slow')) return;
    stream(res,openEvents());
  },url=>[provider('slow',url+'/slow'),provider('fast',url+'/fast')],{timeoutMs:60, observeRequest});
  const res = await f.post({ stream: true }, '/session/chat-a/v1/messages');
  assert.equal(res.status, 200);
  await res.text();
  assert.equal(f.requests.length,2);
  assert.deepEqual(updates.map(({ id, state, provider }) => [id, state, provider]), [
    ['chat-a', 'waiting', 'slow'], ['chat-a', 'waiting', 'fast'], ['chat-a', 'clear', undefined],
  ]);
  assert.deepEqual(updates.map(update => update.attempt), [1, 2, 2]);
  assert.ok(updates.every(update => Number.isFinite(update.elapsedMs) && update.elapsedMs >= 0));
  assert.deepEqual(updates[1].failure, { provider: 'slow', reason: 'Connection failed or timed out' });
});

test('reasoning-only streams fail instead of ending as an empty turn', async t => {
  let visible = false;
  const f = await fixture(t, (request, response) => visible ? stream(response, openEvents('visible reply')) : stream(response, [
    { choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'Thinking without a reply.' } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
      usage: { prompt_tokens: 10, completion_tokens: 64, completion_tokens_details: { reasoning_tokens: 64 } } },
    '[DONE]',
  ]), url => [provider('only', url)]);
  const response = await f.post({ stream: true, input: 'Use the full budget' }, '/v1/responses');
  assert.equal(response.status, 200);
  const output = await response.text();
  assert.match(output, /response\.failed/);
  assert.match(output, /only reasoning and no visible reply/);
  assert.doesNotMatch(output, /response\.completed/);
  const usage = f.router.getState().usage['only-key-0'];
  assert.equal(usage.models['kimi-k3'], undefined, 'an empty reply does not cool down a healthy route');
  assert.equal(usage.lastError.kind, 'empty_response');

  visible = true;
  const retry = await f.post({ stream: true, input: 'Use less thinking' }, '/v1/responses');
  assert.equal(retry.status, 200);
  assert.match(await retry.text(), /response\.completed/);
  assert.equal(f.requests.length, 2);
});

test('timeout after a partial response ends with an error and never replays', async t => {
  const updates = [];
  const f=await fixture(t,(_r,res)=>{
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write(frame({choices:[{index:0,delta:{content:'partial'}}]}));
  },url=>[provider('a',url,['a','b'])],{timeoutMs:60, observeRequest: () => update => updates.push(update)});
  const res=await f.post({stream:true},'/session/chat-a/v1/messages'); const text=await res.text();
  assert.match(text,/partial/); assert.match(text,/"type":"error"/);
  assert.equal(f.requests.length,1); assert.equal(f.router.getState().usage['a-key-0'].requests,0);
  assert.deepEqual(updates.map(update => update.state), ['waiting', 'clear', 'interrupted']);
  assert.equal(updates.at(-1).failure.reason, 'Connection failed or timed out');
});

test('exhausted API routes show the connection failure only for scoped chat traffic', async t => {
  const updates = [];
  const f = await fixture(t, () => {}, url => [provider('slow', url)], {
    timeoutMs: 60, observeRequest: id => update => updates.push({ id, ...update }),
  });
  for (const [endpoint, opts] of [
    ['/v1/messages', { headers: { 'x-session-id': 'chat-a' } }],
    ['/session/chat-a/v1/messages', { headers: { 'x-camellia-aux': 'title' } }],
    ['/session/chat-a/v1/messages', {}],
  ]) {
    const response = await f.post({ stream: true }, endpoint, opts);
    assert.equal(response.status, 503);
    const error = (await response.json()).error;
    assert.equal(error.code || error.type, 'model_routes_exhausted');
  }
  assert.deepEqual(updates.map(({ id, state }) => [id, state]), [['chat-a', 'exhausted']]);
});

test('a key removed during failover is never tried from an old route snapshot', async t => {
  let release; const gate=new Promise(r=>release=r);
  const f=await fixture(t,async(r,res)=>{
    if(r.url.startsWith('/a')){await gate;reply(res,402,{error:'quota'});}else reply(res,200,completion(r.body.model));
  },url=>[provider('a',url+'/a'),provider('b',url+'/b')]);
  const pending=f.post({});
  while(!f.requests.length) await new Promise(r=>setTimeout(r,5));
  const state=f.router.getState();state.providers.pop();f.router.updateConfig(state);release();
  assert.equal((await pending).status,503);assert.equal(f.requests.length,1);
});

test('disconnect cancels the upstream without trying another key', async t => {
  let closedResolve; const closed=new Promise(r=>closedResolve=r);
  const f=await fixture(t,(_r,res)=> { res.on('close',closedResolve); res.writeHead(200,{'content-type':'text/event-stream'}); res.write(frame(openEvents()[0])); },url=>[provider('a',url,['a','b'])]);
  const controller=new AbortController(); const res=await f.post({stream:true},'/v1/messages',{signal:controller.signal});
  await res.body.getReader().read(); controller.abort();
  await Promise.race([closed,new Promise((_,reject)=>setTimeout(()=>reject(new Error('upstream not cancelled')),1000).unref())]);
  assert.equal(f.requests.length,1); assert.equal(f.router.getState().usage['a-key-0'].requests,0);
});

test('usage survives shutdown and masked edits/reordering; invalid config never overwrites the pool', async t => {
  const f=await fixture(t,(r,res)=>reply(res,200,completion(r.body.model)),url=>[provider('a',url,['one-secret','two-secret'])]);
  await f.post({}); const state=f.router.getState(); state.providers[0].keys.reverse(); f.router.updateConfig(state);
  assert.throws(()=>f.router.updateConfig({...state,providers:[{...state.providers[0],baseUrl:'http://remote.invalid/v1'}]}),/HTTPS/);
  await f.router.stop();
  const saved=loadConfig(f.file); assert.equal(saved.providers[0].keys[0].key,'two-secret'); assert.equal(saved.usage['a-key-0'].requests,1);
  assert.equal(saved.usageArchive.length, 0);
});

test('replacing and deleting API keys preserves old usage without carrying it to the new credential', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-usage-archive-'));
  t.after(() => removeTree(root));
  const file = path.join(root, 'pool.json');
  const first = normalizeConfig({ providers: [provider('history', 'http://127.0.0.1:19099', ['old-secret'])] });
  first.providers[0].keys[0].name = 'Original';
  recordUsage(first.usage['history-key-0'], 'kimi-k3', { input: 100, output: 5, cacheRead: 20, cacheWrite: 0, reported: true },
    'requests', new Date('2026-09-25T12:00:00'));
  const edit = publicState(first);
  edit.providers[0].keys[0].key = 'new-secret';
  const rotated = normalizeConfig(edit, first);
  assert.equal(rotated.usage['history-key-0'].inputTokens, 0);
  assert.equal(rotated.usageArchive.length, 1);
  assert.equal(rotated.usageArchive[0].usage.inputTokens, 100);
  assert.equal(rotated.usageArchive[0].usage.byModel['kimi-k3'].outputTokens, 5);
  assert.equal(rotated.usageArchive[0].keyName, 'Original');
  assert.ok(!JSON.stringify(publicState(rotated)).includes('old-secret'));
  recordUsage(rotated.usage['history-key-0'], 'kimi-k3', { input: 30, output: 2, cacheRead: 0, cacheWrite: 0, reported: true },
    'requests', new Date('2026-10-04T12:00:00'));
  const removed = publicState(rotated);
  removed.providers[0].keys = [];
  const next = normalizeConfig(removed, rotated);
  assert.equal(next.usageArchive.length, 2);
  assert.equal(next.usageArchive.reduce((sum, row) => sum + row.usage.inputTokens, 0), 130);
  assert.equal(Object.keys(next.usage).length, 0);
  writeConfig(file, next);
  const loaded = loadConfig(file);
  assert.equal(loaded.usageArchive.length, 2);
  assert.equal(loaded.usageArchive.reduce((sum, row) => sum + row.usage.requests, 0), 2);
});

test('recovered usage is merged once across reloads and later saves', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-usage-recovery-'));
  t.after(() => removeTree(root));
  const file = path.join(root, 'pool.json');
  const cfg = normalizeConfig({ providers: [provider('current', 'http://127.0.0.1:19099')] });
  writeConfig(file, cfg);
  fs.writeFileSync(file + '.usage-recovery.json', JSON.stringify({ version: 1, entries: [{
    id: 'history-recovered', providerId: 'removed', providerName: 'Removed provider', keyName: 'Old account',
    usage: { requests: 2, inputTokens: 200, outputTokens: 12, byModel: { 'kimi-k3': { requests: 2, inputTokens: 200, outputTokens: 12 } } },
  }] }));
  const first = loadConfig(file);
  assert.equal(first.usageArchive.length, 1);
  const { readJson, withJsonReadSnapshot } = require('../src/shared/json-store');
  withJsonReadSnapshot(() => {
    const raw = readJson(file);
    const archive = structuredClone(raw.usageArchive);
    for (let i = 0; i < 10; i++) assert.deepEqual(loadConfig(file), first);
    assert.deepEqual(raw.usageArchive, archive, 'Recovery must not append to shared read-only input on each model lookup');
  });
  writeConfig(file, first);
  const second = loadConfig(file);
  assert.equal(second.usageArchive.length, 1);
  assert.equal(second.usageArchive[0].usage.inputTokens, 200);
});

test('Retry-After accepts seconds and dates; unsupported rich blocks fail visibly', () => {
  assert.equal(retryDelay({'retry-after':'30'},1000),30000);
  assert.equal(retryDelay({'retry-after':new Date(61000).toUTCString()},1000),60000);
  assert.throws(()=>convertRequest({messages:[{role:'user',content:[{type:'document',source:{}}]}]},'anthropic','openai'),/does not support document/);
});

test('Anthropic tool results with images stay strings for OpenAI Chat Completions', () => {
  const converted = convertRequest({ messages: [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'view-1', name: 'view_image', input: { path: 'band_top.png' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'view-1', content: [
      { type: 'text', text: 'Read band_top.png' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ] }] },
  ] }, 'anthropic', 'openai');
  const tool = converted.messages.find(message => message.role === 'tool');
  assert.equal(typeof tool.content, 'string');
  assert.equal(tool.content, 'Read band_top.png\n[Image: attached]');
  assert.deepEqual(converted.messages[converted.messages.indexOf(tool) + 1], {
    role: 'user',
    content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
  });
});

test('Anthropic image tool errors stay strings for OpenAI Chat Completions', () => {
  const converted = convertRequest({ messages: [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'view-1', name: 'view_image', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'view-1', is_error: true, content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ] }] },
  ] }, 'anthropic', 'openai');
  const tool = converted.messages.find(message => message.role === 'tool');
  assert.equal(typeof tool.content, 'string');
  assert.equal(tool.content, 'Tool error: [Image: attached]');
  assert.deepEqual(converted.messages[converted.messages.indexOf(tool) + 1], {
    role: 'user',
    content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
  });
});

test('same-protocol OpenAI tool content is normalized to a string', () => {
  const converted = convertRequest({ messages: [
    { role: 'assistant', content: '', tool_calls: [{ id: 'view-1', type: 'function', function: { name: 'view_image', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'view-1', content: [
      { type: 'text', text: 'Read band_top.png' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ] },
  ] }, 'openai', 'openai');
  const tool = converted.messages.find(message => message.role === 'tool');
  assert.equal(typeof tool.content, 'string');
  assert.equal(tool.content, 'Read band_top.png\n[Image: attached]');
  assert.deepEqual(converted.messages[converted.messages.indexOf(tool) + 1], {
    role: 'user',
    content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
  });
});

test('OpenAI tool content images become Anthropic tool_result image blocks', () => {
  const converted = convertRequest({ messages: [
    { role: 'assistant', content: '', tool_calls: [
      { id: 'view-1', type: 'function', function: { name: 'view_image', arguments: '{}' } },
      { id: 'view-2', type: 'function', function: { name: 'view_image', arguments: '{}' } },
    ] },
    { role: 'tool', tool_call_id: 'view-1', content: [
      { type: 'text', text: 'Read one' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ] },
    { role: 'tool', tool_call_id: 'view-2', content: [
      { type: 'image_url', image_url: { url: 'https://example.com/two.jpg' } },
    ] },
    { role: 'user', content: 'continue' },
  ] }, 'openai', 'anthropic');
  assert.equal(converted.messages.length, 2);
  assert.deepEqual(converted.messages.find(message => message.role === 'user'), { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'view-1', content: [
      { type: 'text', text: 'Read one' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ] },
    { type: 'tool_result', tool_use_id: 'view-2', content: [
      { type: 'image', source: { type: 'url', url: 'https://example.com/two.jpg' } },
    ] },
    { type: 'text', text: 'continue' },
  ] });
});

test('Anthropic parallel tool results keep their images after all tool messages', () => {
  const converted = convertRequest({ messages: [
    { role: 'assistant', content: [
      { type: 'tool_use', id: 'one', name: 'view_image', input: {} },
      { type: 'tool_use', id: 'two', name: 'view_image', input: {} },
    ] },
    { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'one', content: [
        { type: 'text', text: 'first' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      ] },
      { type: 'tool_result', tool_use_id: 'two', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBBB' } },
      ] },
    ] },
  ] }, 'anthropic', 'openai');
  assert.deepEqual(converted.messages.slice(1), [
    { role: 'tool', tool_call_id: 'one', content: 'first\n[Image: attached]' },
    { role: 'tool', tool_call_id: 'two', content: '[Image: attached]' },
    { role: 'user', content: [
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BBBB' } },
    ] },
  ]);
});

test('single-key stream failures back off briefly and allow one recovery probe at a time', async t => {
  let headers = {};
  let recover = false;
  let enterProbe, releaseProbe;
  const probeStarted = new Promise(resolve => { enterProbe = resolve; });
  const probeReleased = new Promise(resolve => { releaseProbe = resolve; });
  const f = await fixture(t, async (request, res) => {
    if (recover) {
      enterProbe();
      await probeReleased;
      return reply(res, 200, completion(request.body.model));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', ...headers });
    res.end(frame(openEvents()[0]));
  }, url => [provider('only', url, ['one'], [mapping()], 'dual')]);
  let time = Date.now();
  t.mock.method(Date, 'now', () => time);
  const modelState = () => f.router.getState().usage['only-key-0'].models['kimi-k3'];
  const interrupt = async () => {
    const response = await f.post({ stream: true });
    assert.match(await response.text(), /upstream stream was interrupted/);
  };

  await interrupt();
  assert.equal(modelState().until - time, 3000);
  const cooling = await f.post({});
  assert.equal(cooling.status, 503);
  assert.equal(cooling.headers.get('retry-after'), '3');
  assert.equal(f.requests.length, 1);

  time = modelState().until;
  await interrupt();
  assert.equal(modelState().until - time, 6000);
  assert.equal(normalizeConfig({ ...loadConfig(f.file), usage: f.router.getState().usage }).usage['only-key-0']
    .models['kimi-k3'].transientFailures, 2);

  time = modelState().until;
  recover = true;
  const probe = f.post({});
  await probeStarted;
  try {
    const overlap = await f.post({});
    assert.equal(overlap.status, 503);
    assert.equal(overlap.headers.get('retry-after'), '1');
    assert.equal(f.requests.length, 3);
  } finally {
    releaseProbe();
  }
  assert.equal((await probe).status, 200);
  assert.equal(modelState(), undefined);

  recover = false;
  headers = { 'retry-after': '17' };
  await interrupt();
  assert.equal(modelState().until - time, 17000);
  assert.equal(modelState().transientFailures, 1);
});

test('malformed successful JSON responses retry within the model instead of crashing or recording success', async t => {
  for (const body of [null, [], 'not-a-message', {}, { choices: [] }]) {
    await t.test(JSON.stringify(body), async t => {
      const f = await fixture(t, (r, res) => reply(res, 200, r.url.startsWith('/bad') ? body : completion(r.body.model)),
        url => [provider('bad', url + '/bad'), provider('good', url + '/good')]);
      assert.equal((await f.post({})).status, 200);
      assert.equal(f.requests.length, 2);
      assert.equal(f.router.getState().usage['bad-key-0'].requests, 0);
      assert.equal(f.router.getState().usage['good-key-0'].requests, 1);
    });
  }
});

test('empty SSE completion retries the same model; native event names survive forwarding', async t => {
  const f = await fixture(t, (r, res) => {
    if (r.url.startsWith('/bad')) return stream(res, ['[DONE]']);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of openEvents('valid')) res.write(frame(event, event === '[DONE]' ? '' : 'message'));
    res.end();
  }, url => [provider('bad', url + '/bad'), provider('good', url + '/good')]);
  const res = await f.post({ stream: true });
  const text = await res.text();
  assert.match(text, /event: message/);
  assert.match(text, /valid/);
  assert.equal(f.requests.length, 2);
  assert.equal(f.router.getState().usage['bad-key-0'].requests, 0);
});

test('failed config persistence cannot change the live router', async t => {
  const f = await fixture(t, (r, res) => reply(res, 200, completion(r.body.model)), url => [provider('original', url)]);
  const edit = f.router.getState(); edit.providers[0].name = 'unsaved';
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('write failed'); });
  assert.throws(() => f.router.updateConfig(edit), /write failed/);
  rename.mock.restore();
  assert.equal(f.router.getState().providers[0].name, 'original');
  assert.equal(loadConfig(f.file).providers[0].name, 'original');
});

for (const mode of ['json', 'stream', 'started-stream']) test('Gemini signature capacity failures preserve credentials and are not retried: ' + mode, async t => {
  const { GeminiToolState } = require('../src/api/gemini-tool-state');
  t.mock.method(GeminiToolState.prototype, 'remember', () => {
    throw Object.assign(new Error('Gemini tool history storage is full; existing signatures are preserved.'), { code: 'GEMINI_TOOL_STATE_FULL' });
  });
  const call = { id: 'google-tool', type: 'function', function: { name: 'read', arguments: '{}' },
    extra_content: { google: { thought_signature: 'opaque-signature' } } };
  const f = await fixture(t, (r, res) => {
    if (mode === 'json') reply(res, 200, { ...completion(r.body.model), choices: [{ message: { role: 'assistant', tool_calls: [call] }, finish_reason: 'tool_calls' }] });
    else stream(res, [
      ...(mode === 'started-stream' ? [{ choices: [{ index: 0, delta: { role: 'assistant', content: 'Reading' } }] }] : []),
      { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, ...call }] } }] }, '[DONE]',
    ]);
  }, url => [{ ...provider('google', url, ['first', 'second'], [mapping('gemini-test', 'gemini-upstream')]), type: 'gemini' }]);
  const response = await f.post({ model: 'gemini-test', messages: [{ role: 'user', content: 'Read' }], stream: mode !== 'json' });
  assert.equal(response.status, mode === 'started-stream' ? 200 : 507);
  assert.match(await response.text(), /Gemini tool history storage is full/);
  assert.equal(f.requests.length, 1);
  assert.ok(!f.router.getState().usage['google-key-0']?.models?.['gemini-test']?.until);
});

test('Gemini tool signatures round-trip through streamed Anthropic conversion and same-model key failover', async t => {
  const f = await fixture(t, (r, res) => {
    if (r.headers.authorization === 'Bearer exhausted') return reply(res, 429, { error: 'quota exhausted' });
    if (r.body.messages.some(message => message.role === 'tool')) return reply(res, 200, completion(r.body.model, 'read complete'));
    stream(res, [
      { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'google-tool', type: 'function', function: { name: 'read', arguments: '{"path":"marker.txt"}' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, extra_content: { google: { thought_signature: 'opaque-signature' } } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 15, completion_tokens: 9 } }, '[DONE]',
    ]);
  }, url => [{ ...provider('google', url, ['exhausted', 'working'], [mapping('gemini-test', 'gemini-upstream')]), type: 'gemini' },
    provider('unrelated', url, ['never-use'], [mapping('different-model', 'different-model')])]);
  const user = { role: 'user', content: 'read marker.txt' };
  const first = await f.post({ model: 'gemini-test', messages: [user], stream: true, max_tokens: 100,
    thinking: { type: 'enabled', budget_tokens: 50 }, tools: [{ name: 'read', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }] }, '/v1/messages');
  const events = [], parser = new SSEParser(value => events.push(value));
  parser.feed(Buffer.from(await first.text())); parser.end();
  const tool = events.find(event => event.type === 'content_block_start' && event.content_block.type === 'tool_use').content_block;
  const args = events.filter(event => event.type === 'content_block_delta' && event.delta.type === 'input_json_delta').map(event => event.delta.partial_json).join('');
  const second = await f.post({ model: 'gemini-test', max_tokens: 100, messages: [user,
    { role: 'assistant', content: [{ ...tool, input: JSON.parse(args) }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool.id, content: 'file contents' }] },
  ] }, '/v1/messages');
  assert.equal(second.status, 200);
  assert.equal((await second.json()).content[0].text, 'read complete');
  assert.equal(f.requests.at(-1).body.messages.find(message => message.tool_calls).tool_calls[0].extra_content.google.thought_signature, 'opaque-signature');
  assert.equal(f.requests[1].body.thinking, undefined);
  assert.deepEqual(f.requests.map(request => request.headers.authorization), ['Bearer exhausted', 'Bearer working', 'Bearer working']);
  assert.ok(f.requests.every(request => request.body.model === 'gemini-upstream'));
  assert.equal(f.router.getState().usage['google-key-1'].byModel['gemini-test'].requests, 2);
});

test('Command Code monthly readings retain credit units in routing state and cannot become a percentage', async t => {
  let monthly = 34.96, purchased = 0;
  const f = await fixture(t, (r, res) => reply(res, 200, completion(r.body.model)),
    () => [provider('commandcode', 'https://api.commandcode.ai/provider/v1', ['test-key'])],
    { quotaCheck: { intervalMs: 60000, fetchImpl: async url => ({ ok: true, status: 200, json: async () =>
      url.includes('whoami') ? {} : url.includes('subscriptions') ? { success: true, data: { status: 'active' } }
        : { credits: { monthlyCredits: monthly, purchasedCredits: purchased, freeCredits: 0 }, windowLimits: { fiveHour: { used: 0, cap: 14 }, weekly: { used: 0, cap: 35 } } } }) } });
  await f.router.refreshQuota();
  let state = f.router.getState().quota['commandcode-key-0'];
  assert.deepEqual(state.windows[2], { id: 'monthly', label: 'Monthly', usedPercent: null, remainingValue: 34.96, unit: 'credits' });
  assert.equal(state.exhausted, false);
  monthly = 0; await f.router.refreshQuota();
  assert.equal(f.router.getState().quota['commandcode-key-0'].exhausted, true);
  purchased = 5; await f.router.refreshQuota();
  assert.equal(f.router.getState().quota['commandcode-key-0'].exhausted, false);
});

test('the built-in Ollama quota probe shares its fetch transport and respects purchased credit availability', async t => {
  let purchased = 5;
  const calls = [];
  const f = await fixture(t, (r, res) => reply(res, 200, completion(r.body.model)),
    url => [provider('ollama', 'https://ollama.com/v1', ['test-key']), provider('relay', url)],
    { quotaCheck: { intervalMs: 60000, fetchImpl: async (url, options) => {
      calls.push(url); assert.equal(options.headers.Authorization, 'Bearer test-key');
      return { ok: true, status: 200, json: async () => ({ included: { balance_usd: 0, allowance_usd: 60 }, purchased: { balance_usd: purchased } }) };
    } } });
  await f.router.refreshQuota();
  assert.ok(calls.length > 0); assert.ok(calls.every(url => url === 'https://ollama.com/api/balance'));
  assert.equal(f.router.getState().quota['ollama-key-0'].windows[0].usedPercent, 100);
  assert.equal(f.router.getState().quota['ollama-key-0'].exhausted, false);
  assert.equal(f.router.getState().quota['relay-key-0'], undefined);
  purchased = 0; await f.router.refreshQuota();
  assert.equal(f.router.getState().quota['ollama-key-0'].exhausted, true);
  purchased = 3; await f.router.refreshQuota();
  assert.equal(f.router.getState().quota['ollama-key-0'].exhausted, false);
});

test('keys out of quota leave the pool and return once their window recovers', async t => {
  const exhaustedKeys = new Set(['spent']);
  const logs = [];
  const f = await fixture(t, (r, res) => reply(res, 200, completion(r.body.model)), url => [provider('ollama', url, ['spent', 'healthy'])],
    { log: message => logs.push(message),
      quotaCheck: { intervalMs: 60000, query: async (p, key) => ({ windows: [{ id: 'weekly', label: 'Weekly', usedPercent: exhaustedKeys.has(key) ? 100 : 0.22 }] }) } });
  await f.router.refreshQuota();
  assert.equal(f.router.getState().quota['ollama-key-0'].exhausted, true);
  assert.match(logs.join('\n'), /Weekly quota exhausted/);
  assert.throws(() => f.router.rotate('kimi-k3'), /No other route/); // Nothing else is left to rotate to.
  assert.equal((await f.post({})).status, 200);
  assert.deepEqual(f.requests.map(request => request.headers.authorization), ['Bearer healthy']);
  // The provider window resets: no manual reset is needed for the key to return.
  exhaustedKeys.delete('spent');
  await f.router.refreshQuota();
  assert.equal(f.router.getState().quota['ollama-key-0'].exhausted, false);
  assert.match(logs.join('\n'), /quota recovered/);
  f.router.rotate('kimi-k3');
  assert.equal((await f.post({})).status, 200);
  assert.deepEqual(f.requests.map(request => request.headers.authorization), ['Bearer healthy', 'Bearer spent']);
});

test('a model whose keys are all out of quota reports the quota instead of calling the provider', async t => {
  const f = await fixture(t, (r, res) => reply(res, 200, completion(r.body.model)), url => [provider('ollama', url, ['one', 'two'])],
    { quotaCheck: { intervalMs: 60000, query: async () => ({ windows: [{ id: 'monthly', label: 'Monthly', usedPercent: 100 }] }) } });
  await f.router.refreshQuota();
  const response = await f.post({});
  assert.equal(response.status, 503);
  assert.match((await response.json()).error.message, /Monthly quota exhausted/);
  assert.equal(response.headers.get('retry-after'), '60');
  assert.equal(f.requests.length, 0); // An exhausted key is never asked to fail again.
  assert.equal(f.router.getState().usage['ollama-key-0'].failures, 0);
});

test('a quota probe failure keeps the previous verdict and never resurrects a spent key', async t => {
  const f = await fixture(t, (r, res) => reply(res, 200, completion(r.body.model)), url => [provider('ollama', url, ['spent', 'healthy'])],
    { quotaCheck: { intervalMs: 60000, query: async (p, key) => {
      if (key === 'healthy') throw new Error('account API is unreachable');
      return { windows: [{ id: 'monthly', label: 'Monthly', usedPercent: 100 }] };
    } } });
  await f.router.refreshQuota();
  assert.equal(f.router.getState().quota['ollama-key-0'].exhausted, true);
  assert.match(f.router.getState().quota['ollama-key-1'].error, /unreachable/);
  assert.equal((await f.post({})).status, 200);
  assert.deepEqual(f.requests.map(request => request.headers.authorization), ['Bearer healthy']);
});

test('an exhausted usage limit cools a key down like a quota verdict, not a 60 second rate limit', async t => {
  const f = await fixture(t, (r, res) => reply(res, 429, { error: { message: 'you (acct) have reached your monthly usage limit, upgrade for higher limits' } }),
    url => [provider('ollama', url, ['only'])]);
  const response = await f.post({});
  assert.equal(response.status, 503);
  assert.match((await response.json()).error.message, /Quota exhausted or plan unavailable/);
  const state = f.router.getState().usage['ollama-key-0'];
  assert.equal(state.models['kimi-k3'].reason, 'Quota exhausted or plan unavailable');
  assert.ok(state.models['kimi-k3'].until - Date.now() > 14 * 60 * 1000, 'an exhausted window must not be retried after 60 seconds');
});

test('the quota check can be switched and re-timed without restarting the router', async t => {
  const f = await fixture(t, (r, res) => reply(res, 200, completion(r.body.model)), url => [provider('ollama', url, ['spent', 'healthy'])],
    { quotaCheck: { intervalMs: 60000, query: async (p, key) => ({ windows: [{ id: 'weekly', label: 'Weekly', usedPercent: key === 'spent' ? 100 : 0.5 }] }) } });
  await f.router.refreshQuota();
  assert.throws(() => f.router.rotate('kimi-k3'), /No other route/); // Only the healthy key is in rotation.
  // Settings can turn the check off; quota must then stop steering routing.
  f.router.setQuotaCheck({ enabled: false });
  assert.equal(f.router.getState().quota['ollama-key-0'].exhausted, false);
  assert.equal((await f.post({})).status, 200);
  assert.deepEqual(f.requests.map(request => request.headers.authorization), ['Bearer spent']);
  // Turning it back on re-reads the account API and skips the spent key again.
  f.router.setQuotaCheck({ enabled: true, intervalMs: 5 * 60000 });
  await f.router.refreshQuota();
  assert.equal((await f.post({})).status, 200);
  assert.deepEqual(f.requests.map(request => request.headers.authorization), ['Bearer spent', 'Bearer healthy']);
});

test('zero and negative balances skip a key; top-ups restore it without blocking unknown or mixed balances', async context => {
  let reading = { balances: [{ value: 0, currency: 'CNY' }], windows: [] };
  const harness = await fixture(context, (request, response) => reply(response, 200, completion(request.body.model)),
    url => [provider('balance', url)], { quotaCheck: { query: async () => reading } });
  for (const values of [[0], [-2], [0, -1]]) {
    reading = { balances: values.map(value => ({ value, currency: 'CNY' })) };
    await harness.router.refreshQuota();
    assert.equal((await harness.post({})).status, 503);
    assert.equal(harness.router.getState().quota['balance-key-0'].balanceExhausted, true);
  }
  assert.equal(harness.requests.length, 0);
  for (const values of [[12], [0, 12], [0, null]]) {
    reading = { balances: values.map(value => ({ value, currency: 'CNY' })) };
    await harness.router.refreshQuota();
    assert.equal((await harness.post({})).status, 200);
  }
  reading = { balances: [{ value: 0 }], windows: [{ id: 'weekly', usedPercent: 25 }] };
  await harness.router.refreshQuota();
  assert.equal((await harness.post({})).status, 200);
});

test('failed quota probes preserve successful timestamp and expire both routing and displayed verdicts', async context => {
  let fail = false;
  const harness = await fixture(context, (request, response) => reply(response, 200, completion(request.body.model)),
    url => [provider('stale', url)], { quotaCheck: { intervalMs: 60000, query: async () => {
      if (fail) throw new Error('temporary outage');
      return { windows: [{ id: 'weekly', usedPercent: 100 }] };
    } } });
  await harness.router.refreshQuota();
  const checkedAt = harness.router.getState().quota['stale-key-0'].checkedAt;
  let clock = checkedAt + 60000;
  const mockedClock = context.mock.method(Date, 'now', () => clock);
  fail = true;
  await harness.router.refreshQuota();
  assert.equal(harness.router.getState().quota['stale-key-0'].checkedAt, checkedAt);
  assert.equal(harness.router.getState().quota['stale-key-0'].attemptedAt, clock);
  assert.equal((await harness.post({})).status, 503);
  clock += 10 * 60000;
  await harness.router.refreshQuota();
  const expired = harness.router.getState().quota['stale-key-0'];
  assert.equal(expired.checkedAt, checkedAt);
  assert.equal(expired.exhausted, false);
  assert.equal(expired.stale, true);
  assert.equal((await harness.post({})).status, 200);
  mockedClock.mock.restore();
});

test('key replacement and endpoint edits invalidate snapshots and discard in-flight quota results', async context => {
  let release;
  let delayed = false;
  const harness = await fixture(context, (request, response) => reply(response, 200, completion(request.body.model)),
    url => [provider('identity', url)], { quotaCheck: { query: async () => {
      if (delayed) await new Promise(resolve => { release = resolve; });
      return { windows: [{ id: 'weekly', usedPercent: 100 }] };
    } } });
  await harness.router.refreshQuota();
  assert.equal(harness.router.getState().quota['identity-key-0'].exhausted, true);
  delayed = true;
  const pending = harness.router.refreshQuota();
  const edit = harness.router.getState();
  edit.providers[0].keys[0].key = 'replacement-secret';
  harness.router.updateConfig(edit);
  assert.equal(harness.router.getState().quota['identity-key-0'], undefined);
  release();
  await pending;
  assert.equal(harness.router.getState().quota['identity-key-0'], undefined);
  assert.equal((await harness.post({})).status, 200);
  assert.equal(harness.requests.at(-1).headers.authorization, 'Bearer replacement-secret');
  delayed = false;
  await harness.router.refreshQuota();
  const endpointEdit = harness.router.getState();
  endpointEdit.providers[0].baseUrl += '/new-endpoint';
  harness.router.updateConfig(endpointEdit);
  assert.equal(harness.router.getState().quota['identity-key-0'], undefined);
});

test('disabled checks and shutdown discard delayed account responses', async context => {
  let release;
  let delayed = false;
  const harness = await fixture(context, (request, response) => reply(response, 200, completion(request.body.model)),
    url => [provider('lifecycle', url)], { quotaCheck: { query: async () => {
      if (delayed) await new Promise(resolve => { release = resolve; });
      return { windows: [{ id: 'weekly', usedPercent: 100 }] };
    } } });
  await harness.router.refreshQuota();
  const checkedAt = harness.router.getState().quota['lifecycle-key-0'].checkedAt;
  delayed = true;
  const pending = harness.router.refreshQuota();
  harness.router.setQuotaCheck({ enabled: false });
  release();
  await pending;
  assert.equal(harness.router.getState().quota['lifecycle-key-0'].exhausted, false);
  assert.equal(harness.router.getState().quota['lifecycle-key-0'].checkedAt, checkedAt);
  harness.router.setQuotaCheck({ enabled: true });
  const stopping = harness.router.refreshQuota();
  await harness.router.stop();
  release();
  await stopping;
  assert.equal(harness.router.getState().quota['lifecycle-key-0'].checkedAt, checkedAt);
});

test('recovered balances clear only quota cooldowns and leave authentication and network failures intact', async context => {
  const harness = await fixture(context, (request, response) => reply(response, 200, completion(request.body.model)),
    url => [provider('recovery', url)], { quotaCheck: { query: async () => ({ balances: [{ value: 12 }] }) } });
  await harness.router.refreshQuota();
  const edit = loadConfig(harness.file);
  edit.usage['recovery-key-0'].models = {
    'kimi-k3': { until: Date.now() + 900000, reason: 'Quota exhausted or plan unavailable' },
    'network-model': { until: Date.now() + 900000, reason: 'Connection failed or timed out' },
  };
  edit.usage['recovery-key-0'].blocked = true;
  writeConfig(harness.file, edit);
  await harness.router.stop();
  const saved = loadConfig(harness.file);
  saved.usage['recovery-key-0'] = edit.usage['recovery-key-0'];
  writeConfig(harness.file, saved);
  const router = startApiRouter({ configPath: harness.file, quotaCheck: { query: async () => ({ balances: [{ value: 12 }] }) } });
  try {
    await router.ready;
    await router.refreshQuota();
    const usage = router.getState().usage['recovery-key-0'];
    assert.equal(usage.models['kimi-k3'], undefined);
    assert.ok(usage.models['network-model']);
    assert.equal(usage.blocked, true);
  } finally { await router.stop(); }
});

test('malformed or missing balances never count as a confirmed zero balance', async context => {
  let reading = { balances: [{ value: null }] };
  const harness = await fixture(context, (request, response) => reply(response, 200, completion(request.body.model)),
    url => [provider('unknown', url)], { quotaCheck: { query: async () => reading } });
  for (const value of [null, undefined, '', 'invalid', NaN]) {
    reading = { balances: [{ value }] };
    await harness.router.refreshQuota();
    const snapshot = harness.router.getState().quota['unknown-key-0'];
    assert.equal(snapshot.exhausted, false);
    assert.equal(snapshot.checkedAt, null);
    assert.match(snapshot.error, /no recognized/);
    assert.equal((await harness.post({})).status, 200);
  }
});

test('disk replacement during a quota query cannot block the replacement credential', async context => {
  let release, delayed = false;
  const harness = await fixture(context, (request, response) => reply(response, 200, completion(request.body.model)),
    url => [provider('disk', url)], { quotaCheck: { query: async () => {
      if (delayed) await new Promise(resolve => { release = resolve; });
      return { windows: [{ id: 'weekly', usedPercent: 100 }] };
    } } });
  await harness.router.refreshQuota();
  delayed = true;
  const pending = harness.router.refreshQuota();
  const edit = loadConfig(harness.file);
  edit.providers[0].keys[0].key = 'disk-replacement';
  writeConfig(harness.file, edit);
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(harness.file, future, future);
  release();
  await pending;
  assert.equal(harness.router.getState().quota['disk-key-0'], undefined);
  assert.equal((await harness.post({})).status, 200);
  assert.equal(harness.requests.at(-1).headers.authorization, 'Bearer disk-replacement');
});
