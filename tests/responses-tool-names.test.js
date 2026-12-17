'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { responsesToChat, ResponsesStream, chatToResponse } = require('../src/api/responses-protocol');
const { convertRequest } = require('../src/api/api-protocol');

function setup(tools) {
  const converted = responsesToChat({ model: 'mimo-v2.6-pro', input: 'Run a diagnostic.', tools });
  return { ...converted, converter: new ResponsesStream('openai', 'mimo-v2.6-pro', converted.tools, () => {}) };
}

const commandTool = { type: 'function', name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } };
const namespace = (name, tools = [commandTool]) => ({ type: 'namespace', name, tools });
const toolDelta = (name, args = '', id = 'call-diagnostic') => ({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: args } }] } }] });

test('MiMo unqualified streamed tool names restore the unique Responses namespace', () => {
  const { body, converter } = setup([namespace('functions')]);
  assert.equal(body.tools[0].function.name, 'functions__exec_command');
  converter.push(toolDelta('exec_command'));
  converter.push(toolDelta(null, '{"cmd":', null));
  converter.push(toolDelta(null, '"pwd"}', null));
  converter.push('[DONE]');
  assert.equal(converter.response.status, 'completed');
  const call = converter.response.output[0];
  assert.equal(call.name, 'exec_command');
  assert.equal(call.namespace, 'functions');
  assert.equal(call.call_id, 'call-diagnostic');
  assert.deepEqual(JSON.parse(call.arguments), { cmd: 'pwd' });
  const continuation = responsesToChat({ model: 'mimo-v2.6-pro', input: [call, { type: 'function_call_output', call_id: call.call_id, output: 'workspace' }], tools: [namespace('functions')] });
  assert.equal(continuation.body.messages[0].tool_calls[0].function.name, 'functions__exec_command');
});

test('non-streaming MiMo custom tool names retain namespace and decode input', () => {
  const { tools } = setup([namespace('functions', [{ type: 'custom', name: 'apply_patch' }])]);
  const response = chatToResponse({ choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'patch-call', type: 'function', function: { name: 'apply_patch', arguments: JSON.stringify({ input: '*** Begin Patch\n*** End Patch' }) } }] }, finish_reason: 'tool_calls' }] }, 'openai', 'mimo-v2.6-pro', tools);
  assert.equal(response.output[0].type, 'custom_tool_call');
  assert.equal(response.output[0].namespace, 'functions');
  assert.equal(response.output[0].input, '*** Begin Patch\n*** End Patch');
});

test('ambiguous or unknown unqualified tool names are never guessed', () => {
  const { converter } = setup([namespace('functions'), namespace('other')]);
  assert.throws(() => converter.push(toolDelta('exec_command')), /unknown tool/);
  assert.throws(() => converter.push(toolDelta('not_registered')), /unknown tool/);
  converter.push(toolDelta('other__exec_command', '{}'));
  converter.end();
  assert.equal(converter.response.output[0].namespace, 'other');
});

test('an exact unqualified tool name takes precedence over namespace fallback', () => {
  const { converter } = setup([namespace('functions'), commandTool]);
  converter.push(toolDelta('exec_command', '{}'));
  converter.end();
  assert.equal(converter.response.output[0].name, 'exec_command');
  assert.equal(converter.response.output[0].namespace, undefined);
});

test('Responses image tool results retain real image parts for routing conversions', () => {
  const { body } = responsesToChat({ model: 'deepseek-flash-opencode', input: [
    { type: 'function_call', call_id: 'view-1', name: 'view_image', arguments: '{"path":"band_top.png"}' },
    { type: 'function_call_output', call_id: 'view-1', output: [
      { type: 'input_text', text: 'Read band_top.png' },
      { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'high' },
    ] },
  ] });
  const tool = body.messages.find(message => message.role === 'tool');
  assert.deepEqual(tool.content, [
    { type: 'text', text: 'Read band_top.png' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'high' } },
  ]);
});

test('Responses image tool results reach Chat Completions in a following user message', () => {
  const { body } = responsesToChat({ model: 'deepseek-flash-opencode', input: [
    { type: 'function_call', call_id: 'view-1', name: 'view_image', arguments: '{"path":"band_top.png"}' },
    { type: 'function_call_output', call_id: 'view-1', output: [
      { type: 'input_text', text: 'Read band_top.png' },
      { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'high' },
      { type: 'input_image', image_url: 'https://example.com/extra.jpg', detail: 'low' },
    ] },
  ] });
  const converted = convertRequest(body, 'openai', 'openai');
  const tool = converted.messages.find(message => message.role === 'tool');
  assert.equal(tool.content, 'Read band_top.png\n[Image: attached]\n[Image: attached]');
  const imageMessage = converted.messages[converted.messages.indexOf(tool) + 1];
  assert.equal(imageMessage.role, 'user');
  assert.deepEqual(imageMessage.content, [
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'high' } },
    { type: 'image_url', image_url: { url: 'https://example.com/extra.jpg', detail: 'low' } },
  ]);
});

test('Responses image tool results reach Anthropic Messages inside tool_result', () => {
  const { body } = responsesToChat({ model: 'deepseek-flash-opencode', input: [
    { type: 'function_call', call_id: 'view-1', name: 'view_image', arguments: '{"path":"band_top.png"}' },
    { type: 'function_call_output', call_id: 'view-1', output: [
      { type: 'input_text', text: 'Read band_top.png' },
      { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'high' },
    ] },
  ] });
  const converted = convertRequest(body, 'openai', 'anthropic');
  const user = converted.messages.find(message => message.role === 'user');
  const result = user.content.find(block => block.type === 'tool_result');
  assert.deepEqual(result.content, [
    { type: 'text', text: 'Read band_top.png' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
  ]);
});

test('Responses text arrays collapse to a single tool content string', () => {
  const { body } = responsesToChat({ model: 'deepseek-flash-opencode', input: [
    { type: 'function_call', call_id: 'shell-1', name: 'exec_command', arguments: '{}' },
    { type: 'function_call_output', call_id: 'shell-1', output: [
      { type: 'input_text', text: 'Wall time: 0.1 seconds' },
      { type: 'input_text', text: 'Output:\nok' },
    ] },
  ] });
  const tool = body.messages.find(message => message.role === 'tool');
  assert.equal(typeof tool.content, 'string');
  assert.equal(tool.content, 'Wall time: 0.1 seconds\nOutput:\nok');
});

test('malformed or structured tool outputs still produce a string', () => {
  for (const output of [undefined, null, { type: 'input_text', text: 'x' }, [{ type: 'unknown' }, null, 'raw']]) {
    const { body } = responsesToChat({ model: 'deepseek-flash-opencode', input: [
      { type: 'function_call', call_id: 'odd-1', name: 'odd', arguments: '{}' },
      { type: 'function_call_output', call_id: 'odd-1', output },
    ] });
    const tool = body.messages.find(message => message.role === 'tool');
    assert.equal(typeof tool.content, 'string', JSON.stringify(output));
  }
});
