'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { resolveArtifacts } = require('../turn-artifacts');
const { collector, referencedArtifacts } = require('../../shared/turn-artifacts');
const { fail } = require('./access');

function identity(conversation, canonical, stat) {
  return createHash('sha256').update(JSON.stringify([conversation.id, canonical, stat.size, stat.mtimeMs, stat.dev, stat.ino])).digest('hex');
}

function files(reader, device, conversationId, selection) {
  const conversation = reader.readableConversation(device, conversationId);
  const rows = reader.manager.rows ? reader.manager.rows(conversation) : reader.manager.messages(conversation);
  const result = new Map();
  const turns = [];
  const userTimes = new Map();
  const selectedSeqs = selection
    ? new Set([...(Array.isArray(selection.seqs) ? selection.seqs : []),
      ...(Number.isSafeInteger(selection.seq) ? [selection.seq] : [])])
    : null;
  // A turn's tool events live in their own rows, so replay them to recover the
  // directories its commands ran in; the desktop resolves the same way. A turn
  // starts at its user row and its roots belong to every reply it produced.
  let turn = null;
  for (const row of rows) {
    if (row.role === 'user') { userTimes.set(row.seq, row.at); turn = collector({ deriveOutputs: false }); continue; }
    if (row.role === 'tool') {
      if (turn && !row.internal) { try { turn.capture(JSON.parse(row.text)); } catch {} }
      continue;
    }
    if (row.internal || row.role !== 'assistant') continue;
    turns.push({ row, roots: turn ? [...turn.roots] : [], cwd: conversation.cwd });
  }
  for (const task of reader.manager.subagentView?.(conversationId) || conversation.subagents || []) {
    if (task.managedConversationId && (!reader.manager.items.has(task.managedConversationId)
      || !reader.allowed(device, reader.manager.items.get(task.managedConversationId)))) continue;
    if (task.status === 'completed') turns.push({ row: { seq: task.userSeq, at: task.updatedAt || userTimes.get(task.userSeq), text: task.result,
      artifacts: task.artifacts, subagentId: task.id, source: task.title }, roots: [], cwd: task.cwd || conversation.cwd,
      managedConversationId: task.managedConversationId });
  }
  // A subtask's user sequence marks its start, so use its completion timestamp
  // alongside reply timestamps. Older histories without timestamps retain
  // reverse message order. Resolve and deduplicate in latest-delivery order;
  // editing a file on disk must not move an earlier delivery ahead of a reply.
  turns.sort((first, second) => (second.row.at || 0) - (first.row.at || 0)
    || (second.row.seq || 0) - (first.row.seq || 0));
  for (const { row, roots, cwd, managedConversationId } of turns) {
    if (selectedSeqs && (!selectedSeqs.has(row.seq) || row.subagentId)) continue;
    const text = Array.isArray(row.outputBlocks) ? row.outputBlocks.filter(block => block.phase === 'final_answer').map(block => block.text || '').join('\n') : row.text;
    const artifacts = Array.isArray(row.artifacts) ? row.artifacts : [];
    const named = new Set(referencedArtifacts(artifacts, text, process.platform));
    const modelSearch = (Array.isArray(row.process) ? row.process : [])
      .some(entry => /(?:^|__)camellia_find_files$/.test(entry.title || entry.name || ''));
    const retained = artifacts.filter(file => file?.explicitDelivery !== true || !modelSearch || named.has(file));
    const paths = retained.map(file => file?.path).filter(file => typeof file === 'string');
    const explicitPaths = [...(Array.isArray(row.explicitArtifacts) ? row.explicitArtifacts : []),
      ...retained.filter(file => file?.explicitDelivery === true)]
      .map(file => file?.path).filter(file => typeof file === 'string');
    for (const file of resolveArtifacts({ paths, explicitPaths, text, cwd, roots,
      ...(selection?.reference ? { reference: selection.reference } : {}) })) {
      try {
        const canonical = fs.realpathSync.native(file.path);
        const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
        if (result.has(key)) continue;
        const stat = fs.statSync(canonical);
        if (!stat.isFile()) continue;
        result.set(key, { id: identity(conversation, canonical, stat), name: file.name, kind: file.kind,
          extension: file.extension, size: stat.size, modifiedAt: stat.mtimeMs, seq: row.seq, canonical,
          source: row.source || 'Main conversation', managedConversationId, ...(row.subagentId ? { subagentId: row.subagentId } : {}) });
      } catch {}
    }
  }
  return [...result.values()];
}

function listArtifacts(reader, device, conversationId, offset = 0, selection, limit = 100) {
  const entries = files(reader, device, conversationId, selection);
  const size = Number.isSafeInteger(limit) && limit > 0 ? limit : 100;
  return { artifacts: entries.slice(offset, offset + size).map(({ canonical, managedConversationId, ...file }) => file),
    nextOffset: entries.length > offset + size ? offset + size : null };
}

async function openArtifact(reader, device, conversationId, id) {
  const file = files(reader, device, conversationId).find(entry => entry.id === id);
  if (!file) fail(404, 'Artifact not found; refresh the list');
  let handle;
  try {
    handle = await fs.promises.open(file.canonical, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = await handle.stat();
    const canonical = await fs.promises.realpath(file.canonical);
    const conversation = reader.readableConversation(device, conversationId);
    if (file.managedConversationId) reader.readableConversation(device, file.managedConversationId);
    if (!stat.isFile() || identity(conversation, canonical, stat) !== id) fail(404, 'Artifact changed; refresh the list');
    return { ...file, handle };
  } catch (error) {
    await handle?.close();
    if (error.status) throw error;
    fail(404, 'Artifact unavailable; refresh the list');
  }
}

module.exports = { listArtifacts, openArtifact };
