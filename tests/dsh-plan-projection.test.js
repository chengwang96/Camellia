'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DshSession } = require('../src/engines/dsh-session');

function fixture() {
  const session = new DshSession({ gen: 1, settings: { cwd: process.cwd(), model: 'fixture' }, opts: {},
    exe: 'fixture', spec: {}, spawn() {}, log() {}, history: { find() {} } });
  const events = [];
  session.onEvent = event => events.push(event);
  session.running = true;
  session.eventSeq = 0;
  session.replayEvents = [];
  session.opts = { workspaceId: null };
  session.tools.set('todo-1', { id: 'todo-1', name: 'todo_write',
    input: { todos: [{ content: 'Inspect the runtime', status: 'in_progress' }] } });
  return { session, events };
}

test('DSH projects a successful todo_write once and ignores a failed result', () => {
  const { session, events } = fixture();
  session.update({ sessionUpdate: 'tool_call_update', toolCallId: 'todo-1', status: 'failed',
    content: [{ type: 'content', content: { type: 'text', text: 'Todo validation failed' } }] });
  assert.equal(events.filter(event => event.type === 'gui:plan').length, 0);
  session.update({ sessionUpdate: 'tool_call_update', toolCallId: 'todo-1', status: 'failed',
    content: [{ type: 'content', content: { type: 'text', text: 'Tool error: invalid todo status' } }] });
  assert.equal(events.filter(event => event.type === 'gui:plan').length, 0);
  session.update({ sessionUpdate: 'tool_call_update', toolCallId: 'todo-1', status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: '2 tasks' } }] });
  assert.deepEqual(events.find(event => event.type === 'gui:plan').entries,
    [{ content: 'Inspect the runtime', status: 'in_progress' }]);
  session.update({ sessionUpdate: 'tool_call_update', toolCallId: 'todo-1', status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: '2 tasks' } }] });
  assert.equal(events.filter(event => event.type === 'gui:plan').length, 1);
});

test('a native ACP plan takes priority over a later todo snapshot', () => {
  const { session, events } = fixture();
  session.update({ sessionUpdate: 'plan', entries: [{ content: 'Native plan step', status: 'pending' }] });
  session.update({ sessionUpdate: 'tool_call_update', toolCallId: 'todo-1', status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] });
  assert.deepEqual(events.filter(event => event.type === 'gui:plan').map(event => event.source), ['acp']);
});

test('a new turn clears the DSH projection dedupe state', () => {
  const { session, events } = fixture();
  session.update({ sessionUpdate: 'tool_call_update', toolCallId: 'todo-1', status: 'completed' });
  assert.equal(events.filter(event => event.type === 'gui:plan').length, 1);
  const before = events.filter(event => event.type === 'gui:plan').length;
  session.run = async () => {};
  session.sendUserMessage('next');
  session.tools.set('todo-2', { id: 'todo-2', name: 'todo_write',
    input: { todos: [{ content: 'Inspect the runtime', status: 'in_progress' }] } });
  session.update({ sessionUpdate: 'tool_call_update', toolCallId: 'todo-2', status: 'completed' });
  assert.equal(events.filter(event => event.type === 'gui:plan').length, before + 1);
});

test('a second send without an intervening result cannot duplicate the same plan', () => {
  const { session, events } = fixture();
  session.update({ sessionUpdate: 'tool_call_update', toolCallId: 'todo-1', status: 'completed' });
  session.sendUserMessage('next');
  session.tools.set('todo-2', { id: 'todo-2', name: 'todo_write',
    input: { todos: [{ content: 'Inspect the runtime', status: 'in_progress' }] } });
  session.update({ sessionUpdate: 'tool_call_update', toolCallId: 'todo-2', status: 'completed' });
  assert.equal(events.filter(event => event.type === 'gui:plan').length, 2);
});

test('a replayed DSH tool record cannot recreate a plan without a completed result', () => {
  const { session, events } = fixture();
  session.update({ sessionUpdate: 'tool_call', toolCallId: 'todo-1', title: 'todo_write',
    rawInput: { todos: [{ content: 'Inspect the runtime', status: 'in_progress' }] }, status: 'in_progress' });
  assert.equal(events.filter(event => event.type === 'gui:plan').length, 0);
});

test('a completed tool result with a plain error-looking note is treated as completed', () => {
  const { session, events } = fixture();
  session.tools.set('todo-2', { id: 'todo-2', name: 'todo_write',
    input: { todos: [{ content: 'Must not appear', status: 'pending' }] } });
  session.update({ sessionUpdate: 'tool_call_update', toolCallId: 'todo-2', status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'Updated 1 task' } }] });
  assert.equal(events.filter(event => event.type === 'gui:plan').length, 1);
});
