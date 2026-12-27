'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const LINK_VERSION = 2;
const STATE_VERSION = 2;
const PLAN_TTL_MS = 5 * 60 * 1000;
const CONFLICT_ERROR = 'Both Codex and Camellia have new messages since the last sync. Sync stopped; no history was overwritten.';
const CHANGED_ERROR = 'The saved sync prefix no longer matches. Review the conversation before syncing.';

const messageHash = message => createHash('sha256').update(JSON.stringify([message.role, message.text])).digest('hex');
const prefixHash = hashes => createHash('sha256').update(hashes.map(hash => hash + '\n').join('')).digest('hex');
const legacyExportThreadId = conversationId => createHash('sha256')
  .update(['camellia-codex-sessions', conversationId].join('\n')).digest('hex').slice(0, 32);

function profileKey(stateFile) {
  const resolved = path.resolve(stateFile);
  return createHash('sha256').update(process.platform === 'win32' ? resolved.toLowerCase() : resolved).digest('hex');
}

function conversationThreadIds(conversation) {
  return new Set([
    conversation.importThreadId,
    conversation.codexSyncLink?.threadId,
    ...(conversation.codexSyncLink?.aliases || []),
    conversation.codexExportSync?.threadId,
    conversation.codexPush?.threadId,
  ].filter(Boolean));
}

function linkedConversation(shared, threadId, stateFile) {
  const key = profileKey(stateFile);
  const matches = [...shared.items.values()].filter(conversation => {
    if (!conversationThreadIds(conversation).has(threadId)) return false;
    return !conversation.codexSyncLink?.profileKey || conversation.codexSyncLink.profileKey === key;
  });
  if (matches.length > 1) throw new Error('More than one Camellia conversation claims this Codex thread. Review the links before syncing.');
  return matches[0] || null;
}

function ensureLink(conversation, stateFile, threadId, { createdBy = 'sync', evidence = 'verified-history', accountKey = null } = {}) {
  const existing = conversation.codexSyncLink;
  if (existing?.threadId && existing.threadId !== threadId && !existing.aliases?.includes(threadId))
    throw new Error('This conversation is linked to a different Codex thread. Unlink it before reconnecting.');
  const aliases = [...new Set([...(existing?.aliases || []), ...conversationThreadIds(conversation)])].filter(id => id !== threadId);
  conversation.codexSyncLink = {
    version: LINK_VERSION,
    linkId: existing?.linkId || randomUUID(),
    conversationId: conversation.id,
    profileKey: profileKey(stateFile),
    threadId,
    aliases,
    createdBy: existing?.createdBy || createdBy,
    accountKey: accountKey || existing?.accountKey || null,
    evidence: [...new Set([...(existing?.evidence || []), evidence])],
    lastVerifiedAt: Date.now(),
  };
  conversation.importThreadId = threadId;
  return conversation.codexSyncLink;
}

function validBaseline(count, hash, hashes, label) {
  if (!Number.isSafeInteger(count) || count < 0 || count > hashes.length || typeof hash !== 'string'
      || prefixHash(hashes.slice(0, count)) !== hash)
    throw new Error(label === 'codex'
      ? 'Codex history changed before the last import. Incremental sync stopped; Camellia history was kept.'
      : CHANGED_ERROR);
}

function legacyBaseline(conversation, localEntries, remoteHashes, threadId) {
  const localHashes = localEntries.map(messageHash);
  const exportSync = conversation.codexExportSync?.version === 1
    && conversation.codexExportSync.threadId === threadId ? conversation.codexExportSync : null;
  if (exportSync) {
    validBaseline(exportSync.codexMessageCount, exportSync.codexPrefixHash, remoteHashes, 'codex');
    validBaseline(exportSync.localMessageCount, exportSync.localPrefixHash, localHashes, 'local');
    return { codexBase: exportSync.codexMessageCount, localBase: exportSync.localMessageCount };
  }
  const desktop = conversation.codexDesktopSync?.version === 1 ? conversation.codexDesktopSync : null;
  if (desktop) {
    validBaseline(desktop.messageCount, desktop.prefixHash, remoteHashes, 'codex');
    if (Number.isSafeInteger(desktop.localMessageCount) && typeof desktop.localPrefixHash === 'string') {
      const localOnly = localEntries.filter(entry => entry.source?.threadId !== threadId);
      validBaseline(desktop.localMessageCount, desktop.localPrefixHash, localOnly.map(messageHash), 'local');
      let localSeen = 0, localBase = 0;
      for (const [index, entry] of localEntries.entries()) {
        const delivered = entry.source?.threadId === threadId && entry.source.index < desktop.messageCount;
        const local = entry.source?.threadId !== threadId && localSeen++ < desktop.localMessageCount;
        if (!delivered && !local) break;
        localBase = index + 1;
      }
      return { codexBase: desktop.messageCount, localBase };
    }
    if (desktop.messageCount > localHashes.length
        || prefixHash(localHashes.slice(0, desktop.messageCount)) !== desktop.prefixHash) throw new Error(CHANGED_ERROR);
    return { codexBase: desktop.messageCount, localBase: desktop.messageCount };
  }
  let common = 0;
  while (common < localHashes.length && common < remoteHashes.length && localHashes[common] === remoteHashes[common]) common++;
  return { codexBase: common, localBase: common, inferred: true };
}

function textPreview(entry) {
  return entry ? { role: entry.role, text: String(entry.text || '').slice(0, 500), at: entry.at || null } : null;
}

function transferSignature({ conversation, session, action, pullStart, pushStart, localHashes, codexHashes }) {
  return prefixHash([
    messageHash({ role: 'plan', text: [conversation.id, session.id, conversation.seq || 0, action, pullStart, pushStart,
      session.rolloutPath, session.rolloutBytes, session.rolloutModifiedAt].join(':') }),
    ...localHashes, ...codexHashes,
  ]);
}

function buildTransferPlan({ conversation, localEntries, codexMessages, session, stateFile }) {
  const threadId = conversation.codexSyncLink?.threadId || conversation.importThreadId || session.id;
  if (threadId !== session.id && !conversationThreadIds(conversation).has(session.id))
    throw new Error('The linked Codex thread ID does not match this history. Review the link before syncing.');
  const localHashes = localEntries.map(messageHash);
  const codexHashes = codexMessages.map(messageHash);
  const saved = conversation.codexSyncState?.version === STATE_VERSION ? conversation.codexSyncState : null;
  let baseline;
  if (saved) {
    validBaseline(saved.localMessageCount, saved.localPrefixHash, localHashes, 'local');
    validBaseline(saved.codexMessageCount, saved.codexPrefixHash, codexHashes, 'codex');
    baseline = { localBase: saved.localMessageCount, codexBase: saved.codexMessageCount };
  } else baseline = legacyBaseline(conversation, localEntries, codexHashes, session.id);
  const { localBase, codexBase } = baseline;
  const localTail = localHashes.slice(localBase), codexTail = codexHashes.slice(codexBase);
  let delivered = 0;
  while (delivered < localTail.length && delivered < codexTail.length && localTail[delivered] === codexTail[delivered]) delivered++;
  const localRemaining = localTail.length - delivered, codexRemaining = codexTail.length - delivered;
  // Count only divergent messages, even when a previous transfer delivered a
  // common prefix before its checkpoint was saved. Preview text is capped.
  const pullStart = codexBase + delivered, pushStart = localBase + delivered;
  const preview = {
    localBase, codexBase, delivered, localCount: localHashes.length, codexCount: codexHashes.length,
    outgoing: localRemaining, incoming: codexRemaining,
    localTail: localEntries.slice(pushStart, pushStart + 6).map(textPreview),
    codexTail: codexMessages.slice(pullStart, pullStart + 6).map(textPreview),
    lastShared: textPreview(localEntries[pushStart - 1] || codexMessages[pullStart - 1]),
  };
  if (localRemaining > 0 && codexRemaining > 0) {
    return {
      id: conversation.id, threadId: session.id, title: conversation.title, action: 'conflict', direction: 'conflict',
      addedMessages: 0, pushedMessages: 0, ...preview, pullStart, pushStart, error: CONFLICT_ERROR,
      signature: transferSignature({ conversation, session, action: 'conflict', pullStart, pushStart, localHashes, codexHashes }),
      sourceLocalPrefixHash: prefixHash(localHashes), sourceCodexPrefixHash: prefixHash(codexHashes),
      session: { rolloutPath: session.rolloutPath, rolloutBytes: session.rolloutBytes, rolloutModifiedAt: session.rolloutModifiedAt },
    };
  }
  const action = codexRemaining > 0 ? 'pull' : localRemaining > 0 ? 'push' : 'reconcile';
  const pullMessages = action === 'pull' ? codexMessages.slice(pullStart) : [];
  const pushMessages = action === 'push' ? localEntries.slice(pushStart) : [];
  const finalLocalHashes = action === 'pull' ? [...localHashes, ...pullMessages.map(messageHash)] : localHashes;
  const finalCodexHashes = action === 'push' ? [...codexHashes, ...pushMessages.map(messageHash)] : codexHashes;
  const signature = transferSignature({ conversation, session, action, pullStart, pushStart, localHashes, codexHashes });
  return {
    id: conversation.id, threadId: session.id, title: conversation.title, action, direction: action === 'reconcile' ? 'sync' : action,
    addedMessages: pullMessages.length, pushedMessages: pushMessages.length,
    ...preview,
    pullStart, pushStart, pullMessages, pushMessages, finalLocalHashes, finalCodexHashes,
    inferred: baseline.inferred === true, signature,
    sourceLocalPrefixHash: prefixHash(localHashes), sourceCodexPrefixHash: prefixHash(codexHashes),
    session: { rolloutPath: session.rolloutPath, rolloutBytes: session.rolloutBytes, rolloutModifiedAt: session.rolloutModifiedAt },
  };
}

function buildOverwritePlan({ plan, direction, localEntries, codexMessages }) {
  if (plan.action !== 'conflict' || !['pull', 'push'].includes(direction))
    throw new Error('Overwrite is available only when the two histories have diverged.');
  const source = direction === 'pull' ? codexMessages : localEntries;
  const hashes = source.map(messageHash);
  const action = 'overwrite-' + direction;
  return {
    ...plan, action, direction: action, error: null,
    addedMessages: direction === 'pull' ? plan.incoming : 0,
    pushedMessages: direction === 'push' ? plan.outgoing : 0,
    replacedMessages: direction === 'pull' ? plan.outgoing : plan.incoming,
    replaceMessages: source, pullMessages: [], pushMessages: [],
    finalLocalHashes: hashes, finalCodexHashes: hashes,
    baseSignature: plan.signature,
    signature: prefixHash([plan.signature, direction]),
  };
}

function syncState(localHashes, codexHashes) {
  return {
    version: STATE_VERSION,
    localMessageCount: localHashes.length, localPrefixHash: prefixHash(localHashes),
    codexMessageCount: codexHashes.length, codexPrefixHash: prefixHash(codexHashes),
  };
}

class SyncPlanTokens {
  constructor() { this.stores = new WeakMap(); }
  issue(shared, plan) {
    let store = this.stores.get(shared);
    if (!store) this.stores.set(shared, store = new Map());
    const now = Date.now();
    for (const [token, saved] of store) if (saved.expires <= now) store.delete(token);
    while (store.size >= 500) store.delete(store.keys().next().value);
    const token = randomUUID();
    store.set(token, { plan, expires: now + PLAN_TTL_MS });
    return token;
  }
  take(shared, id, token) {
    const store = this.stores.get(shared), saved = store?.get(token);
    store?.delete(token);
    if (!saved || saved.expires < Date.now() || saved.plan.id !== id)
      throw new Error('This sync preview has expired or changed. Preview the conversation again.');
    return saved.plan;
  }
}

function operationFile(shared, conversationId) {
  return path.join(shared.dir, 'codex-sync', conversationId + '.json');
}

function readOperation(shared, conversationId) {
  try {
    const value = JSON.parse(fs.readFileSync(operationFile(shared, conversationId), 'utf8'));
    return value?.version === 1 && value.conversationId === conversationId ? value : null;
  } catch { return null; }
}

function writeOperation(shared, intent) {
  const file = operationFile(shared, intent.conversationId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify({ version: 1, ...intent }));
  fs.renameSync(temporary, file);
  return file;
}

function clearOperation(shared, conversationId, operationId) {
  const saved = readOperation(shared, conversationId);
  if (operationId && saved?.operationId !== operationId) return;
  try { fs.rmSync(operationFile(shared, conversationId), { force: true }); } catch {}
}

module.exports = {
  CONFLICT_ERROR, CHANGED_ERROR, messageHash, prefixHash, legacyExportThreadId, profileKey,
  conversationThreadIds, linkedConversation, ensureLink, buildTransferPlan, buildOverwritePlan, syncState,
  SyncPlanTokens, readOperation, writeOperation, clearOperation,
};
