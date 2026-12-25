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

function* ownedNativeIds(records) {
  for (const record of records) for (const segment of segments(record)) {
    if (validSessionId(segment.nativeId)) yield segment.nativeId;
  }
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
  for (const engine of Object.keys(MIRROR_ROOTS)) {
    const ids = new Map();
    for (const [id, record] of conversations) for (const native of nativeIds(record, engine)) ids.set(normalize(native), id);
    if (!ids.size) continue;
    for (const entry of listMirrors(dataDir, engine)) {
      const conversationId = ids.get(normalize(entry.id));
      if (conversationId) result.set(normalize(entry.file), { conversationId, engine, nativeId: entry.id });
    }
  }
  return result;
}

function tombstoneAssociations(dataDir) {
  const root = path.join(dataDir, 'conversations', 'cleanup-tombstones'), result = new Map();
  for (const directory of [dataDir, path.dirname(root), root]) {
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!stat) return result;
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Linked paths are excluded from space cleanup');
  }
  let names;
  try { names = fs.readdirSync(root).sort((a, b) => Number(a.endsWith('.pending.json')) - Number(b.endsWith('.pending.json'))); }
  catch (error) { if (error.code === 'ENOENT') return result; throw error; }
  for (const name of names.filter(name => name.endsWith('.json'))) {
    const pending = name.endsWith('.pending.json');
    const id = pending ? name.slice(0, -'.pending.json'.length) : name.slice(0, -'.json'.length);
    let saved;
    const file = path.join(root, name), stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1) continue;
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); }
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
    result.set(saved.id, { ...saved, version: 2, segments,
      title: typeof saved.title === 'string' && saved.title.trim() ? saved.title.trim().slice(0, 500) : null });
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
    currentEngine: record.currentEngine || null,
    title: typeof record.title === 'string' ? record.title.slice(0, 500) : null,
    reason, state: 'committed', at: Date.now() };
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

function collectTree(dataDir, root, cutoff = Infinity) {
  const files = [], directories = [], links = [];
  let blocked = false;
  const relative = path.relative(dataDir, root);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Unsafe cleanup path');
  let parent = dataDir;
  for (const segment of relative.split(path.sep)) {
    parent = path.join(parent, segment);
    const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (!stat) return { files, directories, links, blocked };
    if (!stat.isDirectory() || stat.isSymbolicLink()) return { files, directories, links, blocked: true };
  }
  const walk = directory => {
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      const file = path.join(directory, entry.name), stat = fs.lstatSync(file);
      if (stat.mtimeMs > cutoff && !stat.isDirectory()) { blocked = true; continue; }
      if (stat.isSymbolicLink()) {
        if (!managedLink(dataDir, file)) { blocked = true; continue; }
        links.push({ path: file, target: fs.readlinkSync(file), mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs, ino: stat.ino });
        continue;
      }
      if (stat.isDirectory()) {
        if (entry.name === '.tmp' && managedLink(dataDir, file)) { blocked = true; continue; }
        walk(file); directories.push(file);
      }
      else if (stat.isFile() && stat.nlink === 1) files.push({ path: file, bytes: stat.size,
        mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino });
      else blocked = true;
    }
  };
  walk(root);
  return { files, directories, links, blocked };
}

function group({ id, category, files, directories = [], links = [], metadataIds = [], known = false, generation,
  engine = null, conversationId = null, tombstone = false, title = null, origin = null, deletedAt = null }) {
  return { id, group: id, known, generation: generation || `${files.length}:${files.reduce((sum, file) => sum + file.bytes, 0)}`,
    owned: true, category, files, count: files.length, directories, links,
    path: files[0] ? path.dirname(files[0].path) : '', bytes: files.reduce((sum, file) => sum + file.bytes, 0),
    metadataIds: [...new Set(metadataIds.filter(Boolean))], engine, conversationId, tombstone, title, origin, deletedAt,
    protected: false };
}

function cleanupCandidates({ dataDir, conversations = readConversationIndex(dataDir),
  historical = historicalConversations(dataDir), now = Date.now, protectionMs = 24 * 60 * 60 * 1000,
  config = null, protectedGroups = new Map(), owners = [], reservedHomes = new Set() }) {
  const cutoff = now() - protectionMs;
  const active = new Set([...owners, ...conversations.keys()].map(normalize));
  for (const id of ownedNativeIds(conversations.values())) active.add(normalize(id));
  const tombstones = tombstoneAssociations(dataDir), groups = new Map();
  const protect = (id, reason) => {
    const row = protectedGroups.get(id) || { id, conversationId: id, reasons: new Set(), protected: true };
    row.reasons.add(reason);
    protectedGroups.set(id, row);
  };
  // Resolve claims before walking the mirrors. A receipt takes precedence over
  // an import index, but two receipts for one mirror cannot both authorize it.
  const claims = historicalAssociations(new Map([...historical].filter(([id]) =>
    !tombstones.has(id) && !active.has(normalize(id)))), active);
  const receiptClaims = new Map();
  for (const [id, saved] of tombstones) {
    if (active.has(normalize(id))) protect(id, 'A conversation with this saved ID is active again');
    for (const { engine, nativeId } of Object.values(saved.segments)) {
      if (!Object.hasOwn(MIRROR_ROOTS, engine)) continue;
      const key = engine + ':' + normalize(nativeId);
      if (receiptClaims.has(key) && receiptClaims.get(key) !== id) {
        const previous = receiptClaims.get(key);
        if (previous) protect(previous, 'Multiple deletion receipts claim this copy');
        protect(id, 'Multiple deletion receipts claim this copy');
        receiptClaims.set(key, null);
      } else receiptClaims.set(key, id);
      claims[engine].set(normalize(nativeId), receiptClaims.get(key));
    }
  }
  const ensure = (id, engine, known) => {
    if (!groups.has(id)) {
      const saved = tombstones.get(id);
      const record = saved || historical.get(id);
      groups.set(id, { id, known, engine, conversationId: known ? id : null, files: [], directories: [], links: [],
        metadataIds: new Set(known ? [id] : []), metadataByEngine: new Map(),
        tombstone: Boolean(saved), title: record?.title || null, origin: record?.origin || engine,
        deletedAt: Number.isFinite(saved?.at) ? saved.at : null });
    }
    return groups.get(id);
  };
  const addMetadata = (value, engine, nativeId) => {
    if (!value.metadataByEngine.has(engine)) value.metadataByEngine.set(engine, new Set([value.id]));
    value.metadataByEngine.get(engine).add(nativeId);
    value.metadataIds.add(nativeId);
  };
  const appendTree = (value, tree) => {
    value.files.push(...tree.files);
    value.directories.push(...tree.directories);
    value.links.push(...tree.links);
  };
  for (const [engine, relative] of Object.entries(MIRROR_ROOTS)) {
    const mirrors = new Map(listMirrors(dataDir, engine).map(entry => [normalize(entry.id), entry]));
    // A previous partial removal may have removed the mirror but left its
    // complete tool records. Only an explicit receipt can recover that case.
    for (const [id, saved] of tombstones) for (const segment of Object.values(saved.segments)) {
      if (segment.engine !== engine) continue;
      const key = normalize(segment.nativeId);
      if (!mirrors.has(key) && claims[engine].get(key) === id)
        mirrors.set(key, { id: segment.nativeId, file: null });
    }
    for (const [native, entry] of mirrors) {
      const claim = claims[engine].get(native);
      if (claim === null || (claim && active.has(normalize(claim)))) continue;
      if (active.has(native)) {
        if (claim) protect(claim, 'A surviving conversation still owns this native session');
        continue;
      }
      const id = claim || 'native:' + engine + ':' + native;
      const stat = entry.file && fs.lstatSync(entry.file, { throwIfNoEntry: false });
      if (entry.file && (!stat?.isFile() || stat.nlink !== 1 || stat.mtimeMs > cutoff)) {
        if (claim) protect(id, 'Recent, linked or unavailable files are protected');
        continue;
      }
      const directory = path.join(dataDir, path.dirname(relative), 'tool-output', entry.id);
      const tree = fs.existsSync(directory) ? collectTree(dataDir, directory, cutoff) : null;
      if (tree?.blocked) { protect(id, 'Recent, linked or unavailable files are protected'); continue; }
      if (!stat && !tree?.files.length) continue;
      const value = ensure(id, engine, Boolean(claim));
      if (stat) value.files.push({ path: entry.file, bytes: stat.size, mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs, ino: stat.ino });
      if (tree) appendTree(value, tree);
      addMetadata(value, engine, entry.id);
    }
  }
  // Do not let a protected home fall through into the generic directory row.
  const ownershipMaps = {
    codex: ['codexMeta', 'codexSessionConnections', 'codexSessionAccounts'],
    kimi: ['kimiMeta', 'kimiSessionConnections', 'kimiSessionAccounts'],
    dsh: ['sharedMeta', 'sharedChat'],
    grok: ['grokSessionConnections', 'grokSessionAccounts'],
  };
  for (const [engine, relative] of Object.entries(RUNTIME_ROOTS)) {
    const root = path.join(dataDir, relative);
    let entries;
    try { entries = fs.readdirSync(root, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const entry of entries) {
      const id = entry.name;
      if (!entry.isDirectory() || !validSessionId(id)) continue;
      const directory = path.join(root, id);
      const known = tombstones.has(id) || historical.has(id);
      if (active.has(normalize(id))) { reservedHomes.add(directory); continue; }
      if (!known) continue;
      reservedHomes.add(directory);
      if (!tombstones.has(id) && ownershipMaps[engine].some(key => {
        const value = config?.[key];
        return object(value) && (Object.hasOwn(value, id)
          || Object.values(value).some(row => object(row) && Object.hasOwn(row, id)));
      })) { protect(id, 'An engine binding still owns this directory'); continue; }
      const tree = collectTree(dataDir, directory, cutoff);
      if (tree.blocked) { protect(id, 'Recent, linked or unavailable files are protected'); continue; }
      if (!tree.files.length) continue;
      const value = ensure(id, engine, true);
      appendTree(value, tree);
      addMetadata(value, engine, id);
    }
  }
  return [...groups.values()].map(value => ({
    ...group({ ...value, category: value.known ? 'Deleted conversation data' : 'Unlinked legacy copies',
      metadataIds: [...value.metadataIds] }),
    metadataByEngine: [...value.metadataByEngine].map(([engine, ids]) => ({ engine, ids: [...ids] })),
    path: path.relative(dataDir, value.files[0].path),
  }));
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
  MIRROR_ROOTS, nativeIds, ownedNativeIds, readConversationIndex, listMirrors, nativeAssociation,
  historicalConversations, cleanupCandidates, retainedResources, collectTree,
  tombstoneAssociations, cleanupTombstone, removeCleanupTombstone,
};
