'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { validSessionId } = require('../engines/claude-history');

const MIRROR_ROOTS = Object.freeze({
  codex: 'codex-history/sessions',
  kimi: 'kimi-history/sessions',
  antigravity: 'antigravity-history/sessions',
  dsh: 'dsh-chat-history/sessions',
  grok: 'grok-history/sessions',
});
const RUNTIME_ROOTS = Object.freeze({
  codex: 'codex/api/conversations',
  kimi: 'kimi-code/conversations',
  dsh: 'dsh-chat/conversations',
  grok: 'grok/api/conversations',
});
const normalize = value => {
  const text = String(value).replace(/\\+/g, '/');
  return process.platform === 'win32' ? text.toLowerCase() : text;
};
const stored = (a, b) => typeof a === 'string' && typeof b === 'string' && Boolean(a && b)
  && (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function segments(record) {
  const result = [];
  if (!object(record)) return result;
  for (const [engine, segment] of Object.entries(record.segments || {})) result.push({ ...segment, engine });
  for (const [key, segment] of Object.entries(record.modelSessions || {})) if (object(segment)) {
    // Old parked records omitted engine; their binding key starts with it.
    const parked = segment.engine ? segment : { ...segment, engine: boundEngine(segment.bindingKey || key) };
    result.push(parked);
  }
  for (const segment of record.retiredSegments || []) if (object(segment)) result.push(segment);
  return result;
}

function boundEngine(bindingKey) {
  try { const [engine] = JSON.parse(bindingKey); return engine; }
  catch { return undefined; }
}

// A native ID is owned by the engine that wrote the segment. This is positive
// evidence, never a guess based on a filename alone.
function nativeIds(record, engine) {
  return new Set(segments(record).filter(segment => segment.engine === engine && validSessionId(segment.nativeId))
    .map(segment => segment.nativeId));
}

function settingsShape(record) {
  return object(record) && validSessionId(record.id) && object(record.segments)
    && record.currentEngine !== undefined;
}

function readConversationIndex(dataDir) {
  const directory = path.join(dataDir, 'conversations'), records = new Map();
  let names;
  try { names = fs.readdirSync(directory); }
  catch (error) { if (error.code === 'ENOENT') return records; throw error; }
  for (const name of names.filter(name => name.endsWith('.json')).sort((a, b) => Number(a.endsWith('.pending.json')) - Number(b.endsWith('.pending.json')))) {
    const file = path.join(directory, name);
    let stat;
    try { stat = fs.lstatSync(file); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    let record;
    try { record = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
    catch { continue; }
    if (settingsShape(record) && name === record.id + '.json') records.set(record.id, record);
  }
  return records;
}

function listMirrors(dataDir, engine) {
  const relative = MIRROR_ROOTS[engine];
  if (!relative) return [];
  const root = path.join(dataDir, relative);
  let names;
  try { names = fs.readdirSync(root); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return names.filter(name => name.endsWith('.jsonl') && validSessionId(name.slice(0, -6)))
    .map(name => ({ engine, id: name.slice(0, -6), file: path.join(root, name) }));
}

// Import backups can prove that a logical conversation once existed, but they
// do not prove which native file belonged to it. They are a recovery source,
// never a deletion authority.
function historicalConversations(dataDir) {
  const root = path.join(dataDir, 'migration-backups'), result = new Map();
  let backups;
  try { backups = fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => path.join(root, entry.name)); }
  catch (error) { if (error.code === 'ENOENT') return result; throw error; }
  for (const directory of backups) {
    const original = path.join(directory, 'original');
    let names;
    try { names = fs.readdirSync(original, { withFileTypes: true }); }
    catch { continue; }
    for (const entry of names.filter(entry => entry.isFile() && entry.name.endsWith('.json'))) {
      let record;
      try { record = JSON.parse(fs.readFileSync(path.join(original, entry.name), 'utf8').replace(/^\uFEFF/, '')); }
      catch { continue; }
      if (settingsShape(record) && entry.name === record.id + '.json') result.set(record.id, record);
    }
  }
  return result;
}

function nativeAssociation(dataDir, conversations = readConversationIndex(dataDir)) {
  const result = new Map();
  for (const [id, record] of conversations) for (const engine of Object.keys(MIRROR_ROOTS)) {
    const ids = nativeIds(record, engine);
    if (!ids.size) continue;
    for (const entry of listMirrors(dataDir, engine)) if (ids.has(entry.id)) {
      result.set(normalize(entry.file), { conversationId: id, engine, nativeId: entry.id });
    }
  }
  return result;
}

function tombstoneAssociations(dataDir) {
  const root = path.join(dataDir, 'conversations', 'cleanup-tombstones'), result = new Map();
  let names;
  try { names = fs.readdirSync(root).sort((a, b) => Number(a.endsWith('.pending.json')) - Number(b.endsWith('.pending.json'))); }
  catch (error) { if (error.code === 'ENOENT') return result; throw error; }
  for (const name of names.filter(name => name.endsWith('.json'))) {
    const pending = name.endsWith('.pending.json');
    const id = pending ? name.slice(0, -'.pending.json'.length) : name.slice(0, -'.json'.length);
    let saved;
    try { saved = JSON.parse(fs.readFileSync(path.join(root, name), 'utf8')); }
    catch { continue; }
    if (![1, 2].includes(saved?.version) || !validSessionId(saved.id) || id !== saved.id
      || !object(saved.segments)) continue;
    const segments = Object.fromEntries(Object.entries(saved.segments).filter(([, segment]) =>
      object(segment) && validSessionId(segment.nativeId)
      && (!segment.engine || Object.prototype.hasOwnProperty.call(MIRROR_ROOTS, segment.engine))));
    // A completed tombstone supersedes a pending marker left by an interrupted
    // delete. The scanner never treats a pending marker as a second owner; it
    // only promotes its exact identity when there is no completed record.
    if (pending && result.has(saved.id)) continue;
    result.set(saved.id, { ...saved, version: 2, segments });
  }
  return result;
}

function cleanupTombstonePath(dataDir, id) {
  return path.join(dataDir, 'conversations', 'cleanup-tombstones', id + '.json');
}

function cleanupTombstone(dataDir, record, reason) {
  if (!object(record) || !validSessionId(record.id)) throw new Error('Invalid conversation cleanup identity');
  const nativeSegments = new Map();
  for (const segment of segments(record)) {
    if (!segment || !validSessionId(segment.nativeId)
      || !Object.prototype.hasOwnProperty.call(MIRROR_ROOTS, segment.engine)) continue;
    const key = JSON.stringify([segment.engine, process.platform === 'win32' ? segment.nativeId.toLowerCase() : segment.nativeId]);
    if (!nativeSegments.has(key)) nativeSegments.set(key, { engine: segment.engine, nativeId: segment.nativeId });
  }
  const segmentsById = Object.fromEntries([...nativeSegments.values()].map((segment, index) =>
    ['saved-' + index, segment]));
  const ids = [...new Set([record.id, ...[...nativeSegments.values()].map(segment => segment.nativeId)])];
  return { version: 2, id: record.id, ids, segments: segmentsById, origin: record.origin || null,
    currentEngine: record.currentEngine || null, reason, state: 'committed', at: Date.now() };
}

function removeCleanupTombstone(dataDir, id) {
  if (!validSessionId(id)) throw new Error('Invalid conversation cleanup identity');
  for (const file of [cleanupTombstonePath(dataDir, id),
    path.join(dataDir, 'conversations', 'cleanup-tombstones', id + '.pending.json')]) {
    try { fs.unlinkSync(file); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function historicalAssociations(historical, activeIds) {
  const result = Object.fromEntries(Object.keys(MIRROR_ROOTS).map(engine => [engine, new Map()]));
  for (const [conversationId, record] of historical) {
    if (activeIds.has(conversationId)) continue;
    for (const engine of Object.keys(MIRROR_ROOTS)) {
      for (const nativeId of nativeIds(record, engine)) result[engine].set(normalize(nativeId), conversationId);
    }
  }
  return result;
}

function managedLink(root, file) {
  const parts = path.relative(root, file).split(path.sep);
  const relative = parts.join('/');
  return /^codex\/api\/conversations\/[a-zA-Z0-9_-]+\/\.tmp$/.test(relative)
    || /^dsh-chat\/conversations\/[a-zA-Z0-9_-]+\/profiles\/node_modules(?:\/[^/]+(?:\/[^/]+)?)?$/.test(relative);
}

function collectTree(dataDir, root) {
  const files = [], directories = [], links = [];
  let blocked = false;
  const walk = directory => {
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      const file = path.join(directory, entry.name), stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) {
        if (!managedLink(dataDir, file)) { blocked = true; continue; }
        links.push({ path: file, target: fs.readlinkSync(file), mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs, ino: stat.ino });
        continue;
      }
      if (stat.isDirectory()) { walk(file); directories.push(file); }
      else if (stat.isFile() && stat.nlink === 1) files.push({ path: file, bytes: stat.size,
        mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino });
    }
  };
  walk(root);
  return { files, directories, links, blocked };
}

function group({ id, category, files, directories = [], links = [], metadataIds = [], known = false, generation, engine = null, conversationId = null, tombstone = false }) {
  return { id, group: id, known, generation: generation || `${files.length}:${files.reduce((sum, file) => sum + file.bytes, 0)}`,
    owned: true, category, files, count: files.length, directories, links,
    path: files[0] ? path.dirname(files[0].path) : '', bytes: files.reduce((sum, file) => sum + file.bytes, 0),
    metadataIds: [...new Set(metadataIds.filter(Boolean))], engine, conversationId, tombstone, protected: false };
}

function cleanupCandidates({ dataDir, conversations = readConversationIndex(dataDir),
  historical = historicalConversations(dataDir), now = Date.now, protectionMs = 24 * 60 * 60 * 1000,
  config = null, protectedGroups = new Map() }) {
  const activeIds = new Set(conversations.keys()), associations = nativeAssociation(dataDir, conversations);
  const tombstones = tombstoneAssociations(dataDir);
  const historicalByEngine = historicalAssociations(new Map([...historical].filter(([id]) =>
    !tombstones.has(id))), activeIds);
  const liveNativeIds = new Set(), liveNativeOwners = new Map(), groups = new Map();
  for (const record of conversations.values()) for (const engine of Object.keys(MIRROR_ROOTS)) {
    for (const nativeId of nativeIds(record, engine)) {
      liveNativeIds.add(normalize(nativeId));
      liveNativeOwners.set(normalize(nativeId), { engine, conversationId: record.id });
    }
  }
  for (const engine of Object.keys(MIRROR_ROOTS)) for (const entry of listMirrors(dataDir, engine)) {
    let stat;
    try { stat = fs.lstatSync(entry.file); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (!stat.isFile() || stat.nlink !== 1 || stat.isSymbolicLink() || stat.mtimeMs > now() - protectionMs) continue;
    const association = associations.get(normalize(entry.file));
    const liveConversation = association?.conversationId;
    const liveOwner = liveNativeOwners.get(normalize(entry.id));
    if (liveConversation && activeIds.has(liveConversation) || liveOwner) continue;
    const historicalConversation = historicalByEngine[engine].get(normalize(entry.id));
    const known = Boolean(liveConversation || historicalConversation);
    const conversationId = historicalConversation || liveConversation || null;
    const id = conversationId ? conversationId : 'native:' + engine + ':' + entry.id.toLowerCase();
    if (!groups.has(id)) groups.set(id, { id, known, engine, conversationId, files: [], metadataIds: new Set() });
    const value = groups.get(id);
    value.files.push({ path: entry.file, bytes: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino });
    value.metadataIds.add(entry.id);
  }
  // Historical conversations also own their dedicated runtime home. The live
  // shared list remains authoritative, while per-engine ownership maps keep
  // their exact legacy runtime homes tied to the same conversation ID.
  for (const [engine, relative] of Object.entries(RUNTIME_ROOTS)) {
    const root = path.join(dataDir, relative);
    let entries;
    try { entries = fs.readdirSync(root, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const entry of entries.filter(entry => entry.isDirectory() && validSessionId(entry.name))) {
      const id = entry.name;
      if (activeIds.has(id) || liveNativeIds.has(normalize(id)) || !historical.has(id)) continue;
      const ownershipMaps = {
        codex: ['codexMeta', 'codexSessionConnections', 'codexSessionAccounts'],
        kimi: ['kimiMeta', 'kimiSessionConnections', 'kimiSessionAccounts'],
        dsh: ['sharedMeta', 'sharedChat'],
        grok: ['grokSessionConnections', 'grokSessionAccounts'],
      }[engine] || [];
      const bound = config && ownershipMaps.some(key => {
        const value = config[key];
        if (!object(value)) return false;
        if (Object.prototype.hasOwnProperty.call(value, id)) return true;
        return Object.values(value).some(row => object(row) && Object.prototype.hasOwnProperty.call(row, id));
      });
      if (bound) continue;
      if (!groups.has(id)) groups.set(id, { id, known: true, engine, conversationId: id,
        files: [], metadataIds: new Set([id]) });
      const value = groups.get(id), tree = collectTree(dataDir, path.join(root, id));
      if (tree.blocked) continue;
      value.files.push(...tree.files);
      value.directories = (value.directories || []).concat(tree.directories);
      value.links = (value.links || []).concat(tree.links);
      value.metadataIds.add(id);
    }
  }
  // Complete tool records belong to the native mirror with the same ID. Only
  // include them when no live conversation still claims that native identity.
  const toolRoot = path.join(dataDir, 'codex-history', 'tool-output');
  for (const value of groups.values()) {
    const natives = value.files.filter(file => file.path.endsWith('.jsonl')).map(file => path.basename(file.path, '.jsonl'));
    for (const nativeId of natives) {
      if (liveNativeIds.has(normalize(nativeId))) continue;
      const directory = path.join(toolRoot, nativeId);
      if (!fs.existsSync(directory)) continue;
      const tree = collectTree(dataDir, directory);
      if (tree.blocked) continue;
      value.files.push(...tree.files);
      value.directories = (value.directories || []).concat(tree.directories);
      value.links = (value.links || []).concat(tree.links);
    }
  }
  const runtimeRoots = Object.values(RUNTIME_ROOTS);
  const selectedNative = new Set();
  const protect = group => {
    if (!protectedGroups) return;
    const key = group.id || group.conversationId || group.engine + ':' + group.nativeId;
    const previous = protectedGroups.get(key) || { id: key, group: key, category: 'Protected',
      engine: group.engine || null, conversationId: group.conversationId || null, count: 0, bytes: 0,
      reasons: new Set(), protected: true };
    for (const reason of [].concat(group.reasons || [group.reason]).filter(Boolean)) previous.reasons.add(reason);
    previous.count += Number(group.count) || 1;
    previous.bytes += Number(group.bytes) || 0;
    protectedGroups.set(key, previous);
  };
  for (const [conversationId, saved] of tombstones) {
    if (activeIds.has(conversationId)) { protect({ id: conversationId, conversationId,
      reason: 'A conversation with this saved ID is active again' }); continue; }
    const owned = groups.get(conversationId) || { id: conversationId, known: true, engine: saved.currentEngine || 'codex',
      conversationId, files: [], directories: [], metadataIds: new Set([conversationId]) };
    for (const engine of Object.keys(MIRROR_ROOTS)) {
      for (const nativeId of Object.values(saved.segments || {}).filter(segment =>
        segment?.engine === engine).map(segment => segment.nativeId)) {
        if (!validSessionId(nativeId)) { protect({ id: conversationId, engine, nativeId,
          reason: 'The saved native ID is invalid' }); continue; }
        if (liveNativeIds.has(normalize(nativeId))) { protect({ id: conversationId, engine, conversationId,
          reason: 'A surviving conversation still owns this native session' }); continue; }
        selectedNative.add(engine + ':' + normalize(nativeId));
        const file = path.join(dataDir, MIRROR_ROOTS[engine], nativeId + '.jsonl');
        if (owned.files.some(row => normalize(row.path) === normalize(file))) {
          owned.metadataIds.add(nativeId);
          continue;
        }
        let stat;
        try { stat = fs.lstatSync(file); }
        catch (error) { if (error.code === 'ENOENT') stat = null; else throw error; }
        if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.isSymbolicLink()
          || stat.mtimeMs > now() - protectionMs)) {
          protect({ id: conversationId, engine, count: 1, bytes: stat.size,
            reason: stat.isSymbolicLink() ? 'A linked path is never removed'
              : stat.nlink !== 1 ? 'A hard-linked file remains protected'
                : 'Changed within the 24-hour protection window' });
          continue;
        }
        if (!stat) continue;
        if (!owned.files.some(row => normalize(row.path) === normalize(file))) owned.files.push({ path: file,
          bytes: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino });
        owned.metadataIds.add(nativeId);
      }
    }
    for (const relative of runtimeRoots) {
      const directory = path.join(dataDir, relative, conversationId);
      if (!fs.existsSync(directory)) continue;
      const tree = collectTree(dataDir, directory);
      if (tree.blocked) {
        protect({ id: conversationId, engine: saved.currentEngine || null,
          reason: 'The runtime home contains a link Camellia cannot verify' });
        continue;
      }
      owned.files.push(...tree.files);
      owned.directories = (owned.directories || []).concat(tree.directories);
      owned.links = (owned.links || []).concat(tree.links);
    }
    if (!owned.files.length) {
      protect({ id: conversationId, conversationId, reason: 'No approved native file remains; metadata can be reviewed' });
      continue;
    }
    // The tombstone owns runtime homes and tool output, but only a mirror in
    // one of its engine-scoped segments is a selected native identity. A
    // same-named mirror under another engine remains a separate legacy copy.
    const mirrorRoots = new Set(Object.values(MIRROR_ROOTS).map(root => normalize(path.join(dataDir, root))));
    owned.files = owned.files.filter(file => {
      if (liveNativeIds.has(normalize(path.basename(file.path, '.jsonl')))) return false;
      const directory = normalize(path.dirname(file.path));
      return !mirrorRoots.has(directory) || selectedNative.has(owned.engine + ':' + normalize(path.basename(file.path, '.jsonl')));
    });
    if (!owned.files.length) continue;
    for (const value of groups.values()) if (value !== owned) {
      value.files = value.files.filter(file => !owned.files.some(row => normalize(row.path) === normalize(file.path)));
    }
    groups.set(conversationId, owned);
  }
  return [...groups.values()].filter(value => value.files.length).map(value => group({ id: value.id,
    category: value.known ? 'Deleted conversation data' : 'Unlinked legacy copies',
    files: value.files, directories: value.directories || [], links: value.links || [],
    metadataIds: [...value.metadataIds], known: value.known,
    // The same receipt ID may already own a group assembled from its mirror,
    // so retirement must follow the combined group rather than only a newly
    // created tombstone object.
    engine: value.engine, conversationId: value.conversationId,
    tombstone: tombstones.has(value.id) }) )
    .filter(value => value.files.length);
}

// A resource survives when it is reachable from an unselected group. This
// handles shared attachments and cyclic records without counting one file
// twice or letting a selected mirror protect its own descendants.
function retainedResources({ nodes, edges, selected, protectedIds = new Set() }) {
  const keep = new Set(protectedIds);
  for (const [id, node] of nodes) if (!node.owned || !node.group || !selected.has(node.group)) keep.add(id);
  const stack = [...keep];
  while (stack.length) {
    const current = stack.pop();
    for (const next of edges.get(current) || []) {
      if (!nodes.has(next)) throw new Error('Cleanup dependency inventory is incomplete');
      if (!keep.has(next)) { keep.add(next); stack.push(next); }
    }
  }
  return keep;
}

module.exports = {
  MIRROR_ROOTS, nativeIds, readConversationIndex, listMirrors, nativeAssociation,
  historicalConversations, cleanupCandidates, retainedResources, collectTree,
  tombstoneAssociations, cleanupTombstone, removeCleanupTombstone,
};
