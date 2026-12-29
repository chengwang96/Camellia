'use strict';

const { validateReply } = require('./schema');

const MAX_DEPTH = 4;
const MAX_TASKS = 4;

function directive(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Delegation requires a JSON object');
  if (Array.isArray(value.tasks)) {
    if (!value.tasks.length || value.tasks.length > MAX_TASKS) throw new Error('Use between one and four delegated tasks');
    return value.tasks.map(task => {
      if (!task || typeof task !== 'object' || Array.isArray(task)
        || Object.keys(task).some(key => !['targetId', 'task'].includes(key))
        || typeof task.targetId !== 'string' || typeof task.task !== 'string' || !task.task.trim()) {
        throw new Error('Each delegated task requires exactly targetId and task');
      }
      return { targetId: task.targetId, task: task.task.trim() };
    });
  }
  if (Object.keys(value).some(key => !['targetId', 'task'].includes(key))
    || typeof value.targetId !== 'string' || typeof value.task !== 'string' || !value.task.trim()) {
    throw new Error('Delegation requires exactly targetId and task');
  }
  return [{ targetId: value.targetId, task: value.task.trim() }];
}

function blocks(text) {
  const lines = text.split(/\r?\n/), found = [];
  let fence = null, directiveStart = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index], marker = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      // A closing fence uses the same character, is at least as long, and has
      // no info string. The opening line is never treated as its own close.
      if (index > fence.line && marker && marker[1][0] === fence.char
        && marker[1].length >= fence.length && !marker[2].trim()) {
        if (directiveStart !== null) {
          const body = lines.slice(directiveStart + 1, index).join('\n').trim();
          let parsed;
          try { parsed = JSON.parse(body); } catch { throw new Error('Invalid delegation JSON'); }
          found.push({ start: directiveStart, end: index, tasks: directive(parsed) });
          directiveStart = null;
        }
        fence = null;
      }
      continue;
    }
    if (marker) {
      const info = marker[2].trim(), isDirective = marker[1][0] === '`' && marker[1].length === 3
        && /^camellia-delegate[ \t]*$/.test(info);
      fence = { char: marker[1][0], length: marker[1].length, directive: isDirective, line: index };
      if (isDirective) directiveStart = index;
      continue;
    }
    const inline = /^[ \t]*<camellia_delegate>([\s\S]*?)<\/camellia_delegate>[ \t]*$/.exec(line);
    if (inline) {
      let parsed;
      try { parsed = JSON.parse(inline[1]); } catch { throw new Error('Invalid delegation JSON'); }
      found.push({ start: index, end: index, tasks: directive(parsed) });
    }
  }
  if (fence?.directive) throw new Error('Unclosed delegation block');
  if (found.length > 1) throw new Error('Use at most one delegation block in a reply');
  return found;
}

function parseDelegation(text) {
  const found = blocks(text);
  if (!found.length) return { text, tasks: null, directive: null };
  const [block] = found;
  const lines = text.split(/\r?\n/);
  lines.splice(block.start, block.end - block.start + 1);
  return { text: lines.join('\n').trim(), tasks: block.tasks,
    directive: block.tasks.length === 1 ? block.tasks[0] : null };
}

function prepareDelegation(state, delivery, text) {
  const parsed = parseDelegation(text);
  if (!parsed.tasks) return { text, tasks: null };
  if (delivery.canDelegate !== true) throw new Error('This member is not allowed to delegate tasks');
  const request = state.requests.find(r => r.id === delivery.requestId);
  const source = state.messages.find(m => m.id === request?.messageId);
  const depth = (source?.delegation?.depth || 0) + 1;
  const seen = new Set();
  const tasks = parsed.tasks.map(item => {
    validateReply(item.task);
    if (item.targetId === delivery.participantId) throw new Error('A member cannot delegate to itself');
    if (seen.has(item.targetId)) throw new Error('Each delegated task must use a different member');
    seen.add(item.targetId);
    const target = state.participants.find(p => p.id === item.targetId && !p.removed);
    if (!target) throw new Error('Delegation target is not an active member');
    if (depth > MAX_DEPTH) throw new Error('Delegation chain exceeds the maximum depth of 4');
    return { targetParticipantId: target.id, targetName: target.name, task: item.task, depth };
  });
  return {
    text: parsed.text || (tasks.length === 1 ? `已将任务派发给 ${tasks[0].targetName}。` : `已将任务派发给 ${tasks.map(task => task.targetName).join('、')}。`),
    tasks,
  };
}

module.exports = { prepareDelegation, parseDelegation, MAX_DEPTH, MAX_TASKS };
