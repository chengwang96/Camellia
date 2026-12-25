'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { validSessionId } = require('../engines/claude-history');
const { ConversationHistory } = require('../engines/conversation-history');
const { referenceMatcher } = require('./reference-matcher');
const { readSources, normalize, sourceKey } = require('./storage-reference-reader');
const { readDiscussionRecord } = require('../engines/discussions/store');
const { DiscussionPayloads } = require('../engines/discussions/payloads');
const { collectNativeOwners } = require('../engines/discussions/native-ownership');
const { jobRecordIdentity } = require('../engines/discussions/windows-job-journal');
const { backupInventory, MARKER } = require('./backup-retention');
const { logFiles } = require('./rotating-log');
const { inspectInWorker } = require('./storage-cleanup-worker');
const { cleanupCandidates, removeCleanupTombstone,
  tombstoneAssociations, MIRROR_ROOTS, ownedNativeIds, collectTree } = require('./cleanup-ownership');

const PROTECTION_MS = 24 * 60 * 60 * 1000;
const MAX_RECORD_BYTES = 32 * 1024 * 1024;
const MAX_VISITED_ENTRIES = 1000000;
const ATTACHMENT_CATEGORIES = new Set(['Unused remote attachments', 'Unused discussion attachments']);
const DELETION_CATEGORIES = new Set(['Deleted conversation data', 'Unlinked legacy copies']);
const SENSITIVE_CATEGORIES = new Set(['Handoffs and summaries', 'Unused pasted attachments', 'Unused Codex plugin caches',
  'Old import backups', 'Legacy import backups', ...ATTACHMENT_CATEGORIES, ...DELETION_CATEGORIES]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILE_IDS = /[a-f0-9]{64}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gi;
const PREVIEW_TTL_MS = 30 * 60 * 1000;
const candidateKey = entry => entry.id != null ? 'id:' + entry.id : 'path:' + entry.path;
const changed = file => new Error('Reference files changed; scan again', { cause: { file } });

// Saved drafts are arrays of objects whose keys can be rebuilt in any order.
// Compare a canonical form so an equivalent reference snapshot never looks
// changed just because JSON enumeration differed between two renderer reads.
function canonical(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map(item => canonical(item, seen));
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key], seen)]));
}
const referenceIdentity = references => JSON.stringify(canonical(references));
// A restart can restore the review, never a deletion plan. Match the exact
// files, timestamps, links and ownership against a newly enumerated candidate.
function reviewedCandidate(candidate) {
  const { files, directories, links, caches, metadataByEngine, ...row } = candidate;
  return { ...row, fingerprint: createHash('sha256').update(JSON.stringify(candidate)).digest('hex') };
}

// The app atomically rewrites metadata and configuration during a live turn.
const isConversationMetadata = (file, root, dataDir) => root === dataDir
  && (file === path.join(dataDir, 'desktop-config.json')
    || (path.dirname(file) === path.join(dataDir, 'conversations') && file.endsWith('.json')));
// Native engines checkpoint and rotate SQLite databases and their WAL/SHM
// sidecars while the desktop app is open. A manual preview may use the state it
// observed; confirmation always re-runs inventory with strict verification
// before deleting anything.
const isNativeSqliteState = (file, root, dataDir) => {
  if (root !== dataDir) return false;
  const relative = path.relative(dataDir, file).split(path.sep).join('/');
  return /^(?:codex\/api|kimi-code|dsh-chat|grok\/api)\/conversations\/[^/]+\/.*\.sqlite(?:-(?:wal|shm|journal))?$/i.test(relative);
};

class StorageCleanup {
  constructor({ dataDir, histories = [], conversations, references, liveOwners = () => [], isActive = () => false,
    now = Date.now, maxVisited = MAX_VISITED_ENTRIES, signal, offload = false, metadata = null,
    onProgress = null, revision = () => 0 }) {
    Object.assign(this, { dataDir: path.resolve(dataDir), histories, conversations, references, liveOwners, isActive,
      now, maxVisited, signal, offload, metadata, onProgress, revision });
    this.preview = null;
    this.running = false;
  }

  reportProgress(update) {
    try { this.onProgress?.(update); } catch { /* Reporting must not stop verification. */ }
  }

  safeStat(file, root = this.dataDir, parents = null) {
    const resolved = path.resolve(file), base = path.resolve(root);
    const relative = path.relative(base, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Unsafe cleanup path');
    let current = base, stat;
    for (const part of ['', ...relative.split(path.sep).filter(Boolean)]) {
      if (part) current = path.join(current, part);
      if (parents && current !== resolved && parents.has(current)) continue;
      stat = fs.lstatSync(current, { throwIfNoEntry: false });
      if (!stat) return null;
      if (stat.isSymbolicLink()) throw new Error('Linked paths are excluded from space cleanup');
      if (parents && stat.isDirectory()) parents.add(current);
    }
    return stat;
  }


  readReferenceJson(file, root = this.dataDir) {
    const stat = this.safeStat(file, root);
    if (!stat?.isFile()) throw new Error('A reference file is missing or unreadable; cleanup was stopped');
    if (stat.size > MAX_RECORD_BYTES) throw new Error('A reference JSON record is too large to verify safely; no files were deleted');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }

  isLink(file) {
    try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; }
  }

  async inventory(extraReferences, { attachmentsOnly = false, tolerateChanges = false, referenceCache = null, reviewed = null } = {}) {
    const startedAt = performance.now(), progress = { files: 0, scannedFiles: 0, scannedBytes: 0, reusedBytes: 0, totalFiles: 0, totalBytes: 0 };
    let lastReportAt = 0;
    let phaseDetail = '';
    const detail = value => { phaseDetail = String(value || ''); };
    const report = (phase, force = false) => {
      const at = performance.now();
      if (!force && at - lastReportAt < 100) return;
      lastReportAt = at;
      this.reportProgress({ phase, elapsedMs: Math.max(0, Math.round(at - startedAt)), ...progress, ...(phaseDetail ? { detail: phaseDetail } : {}) });
    };
    report('references', true);

    const yieldScan = async () => {
      await new Promise(resolve => setImmediate(resolve));
      this.signal?.throwIfAborted();
    };
    await yieldScan();
    let visited = 0, skipped = 0;
    const active = this.isActive() || Boolean(extraReferences?.active);
    // Even an idle scan shares the app-data folder with native engines that
    // append rollouts and SQLite WALs. Appends never invalidate references
    // already read, and deletion still runs a strict confirmation pass below.
    const tolerant = tolerateChanges === true;
    const verifyReferences = records => tolerant ? this.verifyAppends(records) : this.verify(records);
    const sources = [];
    const listedDirectories = new Map();
    const conversationRecords = new Map();
    const ownershipChecks = [];
    // The saved record may lag a switch between models. Preserve ownership
    // from both the live segments and the last committed version on disk.
    const owners = new Set([...this.conversations.items.keys(), ...this.liveOwners(),
      ...ownedNativeIds(this.conversations.items.values())]);
    const candidates = [];
    const read = (file, root = this.dataDir, json = false, lines = false, stat = this.safeStat(file, root)) => {
      if (!stat?.isFile()) throw new Error('A reference file is missing or unreadable; cleanup was stopped');
      const volatile = tolerant && (json ? isConversationMetadata(file, root, this.dataDir)
        : file.includes('.sqlite') && isNativeSqliteState(file, root, this.dataDir));
      sources.push({ file, root, json, lines, stat, volatile });
    };
    const readJson = (file, root = this.dataDir) => this.readReferenceJson(file, root);
    const entries = (directory, root = this.dataDir, checked = null) => {
      if (listedDirectories.has(directory)) return listedDirectories.get(directory).names;
      const stat = checked || this.safeStat(directory, root);
      if (!stat) {
        // A new discussion or journal directory appearing during the async
        // scan invalidates the empty inventory just like a changed file does.
        listedDirectories.set(directory, { file: directory, root, stat: null, names: [] });
        return [];
      }
      if (!stat.isDirectory()) throw new Error('Unexpected storage layout; cleanup was stopped');
      const names = fs.readdirSync(directory);
      listedDirectories.set(directory, { file: directory, root, stat, names });
      visited += names.length;
      progress.files = visited;
      report(phaseDetail || 'references');
      if (visited > this.maxVisited) throw new Error('Too many files to verify safely; cleanup was stopped');
      return names;
    };
    const managed = [], wantedIds = new Set(), decodedIds = new Set();
    let nextSweepAt = null;
    const rememberAge = stat => {
      const expires = stat.mtimeMs + PROTECTION_MS + 1;
      if (expires > this.now()) nextSweepAt = Math.min(nextSweepAt ?? Infinity, expires);
    };
    const remoteDir = path.join(this.dataDir, 'remote');
    entries(remoteDir); // Also protects a queue file appearing during the scan.
    for (const folder of ['device-attachments', 'mobile-images']) {
      const directory = path.join(remoteDir, folder);
      try {
        for (const name of entries(directory)) if (/^[a-f0-9]{64}\.[a-z0-9]{1,12}$/i.test(name)
          && (folder !== 'mobile-images' || name.endsWith('.jpg'))) {
          const file = path.join(directory, name), stat = this.safeStat(file);
          if (!stat?.isFile() || stat.nlink !== 1) { skipped++; continue; }
          const id = name.slice(0, 64).toLowerCase(); wantedIds.add(id); rememberAge(stat);
          managed.push({ file, stat, category: 'Unused remote attachments', id, recursive: false });
        }
      } catch { skipped++; }
    }
    const assetRoot = path.join(this.dataDir, 'discussions', 'assets');
    try {
      for (const group of entries(assetRoot)) if (UUID.test(group)) {
        const directory = path.join(assetRoot, group);
        try {
          for (const id of entries(directory)) if (UUID.test(id)) {
            const file = path.join(directory, id), stat = this.safeStat(file);
            if (!stat?.isDirectory()) { skipped++; continue; }
            wantedIds.add(id.toLowerCase()); rememberAge(stat);
            managed.push({ file, stat, category: 'Unused discussion attachments', id, recursive: true });
          }
        } catch { skipped++; }
      }
    } catch { skipped++; }
    const pastedDir = path.join(this.dataDir, 'clipboard-attachments');
    for (const name of entries(pastedDir)) for (const match of name.matchAll(FILE_IDS)) wantedIds.add(match[0].toLowerCase());
    if (attachmentsOnly && (active || !managed.some(entry => entry.stat.mtimeMs <= this.now() - PROTECTION_MS)))
      return { candidates: [], skipped, active, verification: [], nextSweepAt };
    // Inspect decoded leaves without retaining or serializing every discussion.
    // Referenced payload text can contain a native prompt's only file reference.
    const inspectDecoded = value => {
      if (typeof value === 'string') {
        for (const match of value.matchAll(FILE_IDS)) {
          const id = match[0].toLowerCase(); if (wantedIds.has(id)) decodedIds.add(id);
        }
      } else if (Array.isArray(value)) for (const item of value) inspectDecoded(item);
      else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) { inspectDecoded(key); inspectDecoded(item); }
    };
    const retained = await backupInventory({ dataDir: this.dataDir, safeStat: file => this.safeStat(file), entries, now: this.now(), signal: this.signal });
    skipped += retained.skipped;
    if (retained.referenceErrors.length) throw new Error('An import backup could not be verified; its retained files may contain references. Cleanup was stopped');
    // Backups remain owners until their files have actually been removed. This
    // includes pending recovery, legacy backups and backups in this preview.
    for (const backup of retained.backups) for (const entry of backup.files) {
      const relative = path.relative(backup.directory, entry.path).split(path.sep).join('/');
      if ([MARKER, 'transaction.jsonl'].includes(relative)) continue;
      const shared = relative.match(/^app\/conversations\/([a-zA-Z0-9_-]+)\.(?:json|jsonl)(?:\.|$)/);
      const engine = relative.match(/^app\/(?:codex\/api|kimi-code|dsh-chat)\/conversations\/([a-zA-Z0-9_-]+)\//);
      const native = relative.match(/^home\/.*\/([a-zA-Z0-9_-]+)\.jsonl(?:\.|$)/);
      if (shared || engine || native) owners.add((shared || engine || native)[1]);
      const group = relative.match(/^app\/discussions\/([a-f0-9-]{36})\.json$/i);
      if (group) {
        const payloads = new DiscussionPayloads(path.dirname(entry.path), { cacheBytes: 0 });
        const livePayloads = new DiscussionPayloads(path.join(this.dataDir, 'discussions'), { cacheBytes: 0 });
        const get = payloads.get.bind(payloads);
        payloads.get = (id, ref) => {
          const file = path.join(path.dirname(entry.path), id + '.payloads', ref.$text + '.text');
          if (this.safeStat(file)) { read(file, this.dataDir, true); return get(id, ref); }
          // Imports only copy overwritten files. An unchanged immutable text
          // payload can still live in the active discussion's private folder.
          const live = path.join(this.dataDir, 'discussions', id + '.payloads', ref.$text + '.text');
          read(live, this.dataDir, true); return livePayloads.get(id, ref);
        };
        const record = readDiscussionRecord(entry.path, group[1], { payloads });
        inspectDecoded(record);
        for (const owner of collectNativeOwners({ discussions: [record] })) {
          owners.add(owner.runtimeId);
          if (owner.nativeId) owners.add(owner.nativeId);
          if (owner.nativeStorage) owners.add(owner.nativeStorage.conversationId);
        }
      }
      // Stream text/native databases, never copied images or other binaries.
      // Decode JSON escapes in retained metadata and transcript records too.
      const sourceName = relative.split('.invalid-')[0];
      if (/\.(?:json|jsonl|md|txt|text|sqlite|db)(?:-(?:wal|shm|journal)|\.torn-\d+)?$/i.test(sourceName))
        read(entry.path, this.dataDir, /\.(?:json|text)$/i.test(sourceName), /\.jsonl$/i.test(sourceName));
    }
    const queueFile = path.join(remoteDir, 'message-queue.json');
    if (this.safeStat(queueFile)) read(queueFile, this.dataDir, true);
    const sharedDir = path.join(this.dataDir, 'conversations');
    const names = entries(sharedDir);
    if (!attachmentsOnly) {
      const receipts = path.join(sharedDir, 'cleanup-tombstones');
      for (const name of entries(receipts)) if (name.endsWith('.json')) {
        const file = path.join(receipts, name);
        ownershipChecks.push({ file, stat: this.safeStat(file) });
      }
    }
    const assertNoQuarantine = names => {
      if (names.some(name => name.includes('.invalid-'))) throw new Error('Saved data requires recovery; its retained files may contain references. Cleanup was stopped');
    };
    assertNoQuarantine(names);
    assertNoQuarantine(entries(path.join(sharedDir, 'tasks')));
    for (const name of names.filter(name => name.endsWith('.json'))) {
      const file = path.join(sharedDir, name);
      read(file, this.dataDir, true);
      const record = readJson(file);
      if (!validSessionId(record.id) || name !== record.id + '.json') throw new Error('A conversation index is damaged; cleanup was stopped');
      conversationRecords.set(record.id, record);
      owners.add(record.id);
      if (record.seq > 0 && !this.safeStat(path.join(sharedDir, record.id + '.jsonl')))
        throw new Error('A reference file is missing or unreadable; cleanup was stopped');
    }
    for (const name of names) {
      const match = name.match(/^([a-zA-Z0-9_-]+)\.jsonl(?:\.torn-\d+)?$/);
      if (match) read(path.join(sharedDir, name), this.dataDir, false, owners.has(match[1]) && !name.includes('.torn-'));
    }
    // Discussion snapshots are retained references even for archived groups,
    // removed members and retired native generations. Never offer these files,
    // launch locks or permanent seals as cleanup candidates.
    const discussionDir = path.join(this.dataDir, 'discussions');
    for (const name of entries(discussionDir).filter(name => /\.json$/i.test(name))) {
      const id = name.slice(0, -5), file = path.join(discussionDir, name);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error('Invalid discussion record name; cleanup was stopped');
      read(file, this.dataDir, true);
      const payloads = new DiscussionPayloads(discussionDir, { cacheBytes: 0 }), get = payloads.get.bind(payloads), seen = new Set();
      payloads.get = (owner, ref) => {
        const payloadFile = path.join(payloads.directory(owner), ref.$text + '.text');
        if (!seen.has(payloadFile)) { seen.add(payloadFile); read(payloadFile); }
        return get(owner, ref);
      };
      const record = readDiscussionRecord(file, id, { payloads });
      inspectDecoded(record);
      for (const owner of collectNativeOwners({ discussions: [record] })) {
        owners.add(owner.runtimeId);
        if (owner.nativeId) owners.add(owner.nativeId);
        if (owner.nativeStorage) owners.add(owner.nativeStorage.conversationId);
      }
    }
    for (const journalKind of ['windows-jobs', 'unix-jobs']) {
      const journalDir = path.join(discussionDir, journalKind);
      for (const name of entries(journalDir)) {
        const dir = path.join(journalDir, name), file = path.join(dir, 'record.json');
        entries(dir);
        const info = this.safeStat(file);
        if (!info?.isFile() || info.size < 1 || info.size > 4096) throw new Error('Job launch record is missing or invalid; cleanup was stopped');
        const identity = jobRecordIdentity(readJson(file));
        if (name !== identity.deliveryId || !this.safeStat(path.join(dir, 'launch.lock'))?.isFile()) throw new Error('Invalid job journal; cleanup was stopped');
        owners.add(identity.runtimeId);
        read(file, this.dataDir, true);
      }
    }
    for (const history of this.histories) {
      for (const directory of entries(history.root, history.root)) {
        const dir = path.join(history.root, directory);
        const stat = this.safeStat(dir, history.root);
        if (!stat?.isDirectory()) continue;
        for (const name of entries(dir, history.root)) {
          if (name.endsWith('.jsonl')) read(path.join(dir, name), history.root, false, true);
        }
      }
    }
    // Large tool previews point to complete records outside the JSONL. Those
    // records still own any attachments mentioned only in an omitted middle.
    // Scan them as streams rather than parsing a potentially huge JSON object.
    for (const root of new Set([this.dataDir, ...this.histories.map(history => history.root)])) {
      const outputs = path.join(root === this.dataDir ? sharedDir : root, 'tool-output');
      for (const owner of entries(outputs, root)) {
        if (!validSessionId(owner)) continue;
        const directory = path.join(outputs, owner);
        if (!this.safeStat(directory, root)?.isDirectory()) continue;
        for (const name of entries(directory, root)) if (/^[a-f0-9]{64}\.jsonl$/.test(name))
          read(path.join(directory, name), root, false, true);
      }
    }
    for (const relative of ['desktop-config.json', 'conversations/tasks/state.json']) {
      const file = path.join(this.dataDir, relative);
      if (this.safeStat(file)) read(file, this.dataDir, true);
      else ownershipChecks.push({ file, stat: null });
    }
    const goalDir = path.join(sharedDir, 'goals');
    const goals = entries(goalDir);
    assertNoQuarantine(goals);
    for (const name of goals) if (name.endsWith('.json')) read(path.join(goalDir, name), this.dataDir, true);
    const engineRoots = ['codex/api/conversations', 'kimi-code/conversations', 'dsh-chat/conversations', 'grok/api/conversations'];
    const cachePath = file => /^codex\/api\/conversations\/[a-zA-Z0-9_-]+\/\.tmp$/.test(path.relative(this.dataDir, file).split(path.sep).join('/'));
    const dependencyPath = file => /^dsh-chat\/conversations\/[a-zA-Z0-9_-]+\/profiles\/node_modules(?:\/[^/]+(?:\/[^/]+)?)?$/.test(path.relative(this.dataDir, file).split(path.sep).join('/'));
    const managedLink = file => (cachePath(file) || dependencyPath(file)) && this.isLink(file);
    // A directory containing an unexpected link cannot be verified. A link in
    // a live or retained home still stops the whole scan, but an unused engine
    // home is protected individually: one foreign link there (for example a
    // plugin cache junction created by the native engine) must not hide every
    // other cleanup candidate.
    const blockedEngineHomes = new Set(), engineStats = new Map();
    let engineDirectories = 0;
    const readEngine = async (directory, home, directoryStat) => {
      const owned = owners.has(path.basename(home));
      if (++engineDirectories % 32 === 0) {
        await yieldScan();
        directoryStat = this.safeStat(directory);
      }
      for (const name of entries(directory, this.dataDir, directoryStat)) {
        const file = path.join(directory, name);
        if (name === '.tmp' && cachePath(file)) continue;
        let stat;
        try {
          stat = fs.lstatSync(file, { throwIfNoEntry: false });
          if (stat?.isSymbolicLink()) {
            if (dependencyPath(file)) continue;
            throw new Error('Linked paths are excluded from space cleanup');
          }
        }
        catch (error) {
          if (error.message !== 'Linked paths are excluded from space cleanup') throw error;
          if (owned) throw error;
          blockedEngineHomes.add(home);
          continue;
        }
        if (!owned && !attachmentsOnly) engineStats.set(file, stat);
        if (stat?.isDirectory()) await readEngine(file, home, stat);
        else read(file, this.dataDir, false, false, stat);
      }
    };
    detail('sessions');
    report('sessions', true);
    for (const relative of engineRoots) {
      const root = path.join(this.dataDir, relative);
      for (const name of entries(root)) {
        const home = path.join(root, name);
        let stat;
        try { stat = this.safeStat(home); }
        catch (error) {
          if (error.message !== 'Linked paths are excluded from space cleanup') throw error;
          if (owners.has(name)) {
            if (reviewed) throw error;
            return { candidates: [], skipped: 1 };
          }
          blockedEngineHomes.add(home);
          continue;
        }
        if (!stat?.isDirectory()) { read(home); continue; }
        try { await readEngine(home, home, stat); }
        catch (error) {
          if (error.message !== 'Linked paths are excluded from space cleanup') throw error;
          if (owners.has(name)) {
            if (reviewed) throw error;
            return { candidates: [], skipped: 1 };
          }
          blockedEngineHomes.add(home);
        }
      }
    }
    skipped += blockedEngineHomes.size;
    const handoffDir = path.join(sharedDir, 'handoffs');
    const handoffs = entries(handoffDir).filter(name => /^[a-f0-9-]{36}\.md$|^conversation-[a-f0-9-]{36}\.(?:md|jsonl)$/i.test(name));
    for (const name of handoffs) read(path.join(handoffDir, name), this.dataDir, false, name.toLowerCase().endsWith('.jsonl'));
    const guards = new Map();
    const add = async (file, category, recursive = false, identity = '') => {
      if (attachmentsOnly && !ATTACHMENT_CATEGORIES.has(category)) return;
      if (active && SENSITIVE_CATEGORIES.has(category)) {
        skipped += 1;
        return;
      }
      const roots = Array.isArray(file) ? file : [file];
      try {
        const files = [], directories = [], links = [];
        const references = (Array.isArray(identity) ? identity : [identity]).map(normalize);
        // The candidate root itself is never a link: a linked path must not be
        // followed, so it stays protected instead of becoming removable.
        for (const root of roots) if (this.isLink(root)) throw new Error('Linked paths are excluded from space cleanup');
        let walked = 0;
        const walk = async target => {
          if (++walked % 32 === 0) await yieldScan();
          if (path.basename(target) === '.tmp' && cachePath(target) && !this.isLink(target)) throw new Error('Legacy cache requires offline maintenance');
          let stat;
          try { stat = engineStats.get(target) || this.safeStat(target); }
          catch (error) {
            if (!managedLink(target)) throw error;
            const link = fs.lstatSync(target);
            if (link.mtimeMs > this.now() - PROTECTION_MS) throw new Error('Recent file');
            links.push({ path: target, target: fs.readlinkSync(target), mtimeMs: link.mtimeMs, ctimeMs: link.ctimeMs, ino: link.ino });
            return;
          }
          if (!stat) return;
          if (stat.mtimeMs > this.now() - PROTECTION_MS) {
            if (ATTACHMENT_CATEGORIES.has(category)) rememberAge(stat);
            throw new Error('Recent file');
          }
          if (stat.isDirectory() && recursive) {
            if (!listedDirectories.has(target)) await yieldScan();
            for (const name of entries(target)) await walk(path.join(target, name));
            directories.push(target);
          } else if (stat.isFile()) {
            if (stat.nlink !== 1) throw new Error('Linked file');
            files.push({ path: target, bytes: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino });
          } else throw new Error('Unsupported file');
        };
        for (const root of roots) await walk(root);
        if (!files.length && !links.length) return;
        const candidate = { path: path.relative(this.dataDir, roots[0]), category, bytes: files.reduce((sum, entry) => sum + entry.bytes, 0), count: files.length, files, directories, links };
        // Every descendant path already contains the root identity. Matching
        // thousands of longer paths again cannot protect any additional item.
        if (!identity) for (const root of roots) references.push(normalize(path.relative(this.dataDir, root)));
        candidates.push(candidate);
        guards.set(candidate, references.filter(Boolean));
      } catch { skipped += 1; }
    };
    for (const name of names) {
      const match = name.match(/^([a-zA-Z0-9_-]+)\.jsonl(?:\.torn-\d+)?$/);
      if (match && !owners.has(match[1])) await add(path.join(sharedDir, name), 'Conversation remnants', false, match[1]);
    }
    const indexDir = path.join(sharedDir, '.history-index');
    if (!attachmentsOnly) for (const name of entries(indexDir)) {
      const match = name.match(/^([a-zA-Z0-9_-]+)\.idx(?:\.[a-f0-9-]{36}\.(?:tmp|\d+\.tool))?$/);
      if (match && !owners.has(match[1])) await add(path.join(indexDir, name), 'History indexes', false, match[1]);
    }
    for (const name of goals) {
      const id = name.endsWith('.json') ? name.slice(0, -5) : '';
      if (validSessionId(id) && !owners.has(id)) await add(path.join(goalDir, name), 'Conversation remnants', false, id);
    }
    const handoffNames = new Set(handoffs);
    for (const name of handoffs) {
      const fullName = name.replace(/\.jsonl$/i, '.md');
      if (name.toLowerCase().endsWith('.jsonl') && handoffNames.has(fullName)) continue;
      const pair = [path.join(handoffDir, name)], identities = [name];
      if (name.toLowerCase().endsWith('.md')) {
        const transcript = name.replace(/\.md$/i, '.jsonl');
        if (name.startsWith('conversation-') && handoffNames.has(transcript)) {
          pair.push(path.join(handoffDir, transcript)); identities.push(transcript);
        }
      }
      await add(pair, 'Handoffs and summaries', false, identities);
    }
    // Any API home can still own a shared snapshot, including an archived or
    // unused home scheduled for removal in this same scan. Inspect links without
    // following them, and recheck their identity before accepting a cleanup.
    const pluginSnapshots = path.join(this.dataDir, 'codex', 'plugin-caches');
    const pluginLinks = new Set(), pluginLinkRecords = [];
    const apiHomes = path.join(this.dataDir, 'codex', 'api', 'conversations');
    for (const id of entries(apiHomes)) {
      if (!validSessionId(id)) continue;
      const directory = path.join(apiHomes, id);
      let directoryStat;
      try { directoryStat = this.safeStat(directory); }
      catch (error) {
        if (error.message !== 'Linked paths are excluded from space cleanup') throw error;
        continue;
      }
      if (!directoryStat?.isDirectory()) continue;
      entries(directory);
      const file = path.join(directory, '.tmp');
      let stat;
      try { stat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!stat.isSymbolicLink()) continue;
      const target = fs.readlinkSync(file), resolved = path.resolve(directory, target);
      const relative = path.relative(pluginSnapshots, resolved).split(path.sep);
      if (/^[a-f0-9]{64}$/.test(relative[0]) && !path.isAbsolute(path.relative(pluginSnapshots, resolved))) pluginLinks.add(relative[0]);
      pluginLinkRecords.push({ file, root: this.dataDir, stat, target });
    }
    if (!active && !fs.existsSync(path.join(this.dataDir, 'codex', '.plugin-cache-operation.json'))) {
      for (const digest of entries(pluginSnapshots)) if (/^[a-f0-9]{64}$/.test(digest) && !pluginLinks.has(digest)) {
        await add(path.join(pluginSnapshots, digest), 'Unused Codex plugin caches', true, digest);
      }
    }
    const attachmentDir = path.join(this.dataDir, 'clipboard-attachments');
    for (const name of entries(attachmentDir)) {
      if (/^pasted-(?:image|text)-\d+-[a-f0-9-]{36}\.(?:png|jpg|gif|webp|bmp|svg|txt)$/i.test(name)) await add(path.join(attachmentDir, name), 'Unused pasted attachments', false, name);
    }
    for (const entry of managed) await add(entry.file, entry.category, entry.recursive, entry.id);
    detail('candidates');
    report('candidates', true);
    const protectedGroups = new Map(), reservedHomes = new Set();
    const deletionCandidates = attachmentsOnly ? [] : cleanupCandidates({ dataDir: this.dataDir, conversations: conversationRecords,
      now: this.now, protectionMs: PROTECTION_MS, config: this.metadata?.() || null, protectedGroups, owners, reservedHomes });
    for (const relative of engineRoots) {
      const directory = path.join(this.dataDir, relative);
      for (const id of entries(directory)) {
        const home = path.join(directory, id);
        if (validSessionId(id) && !owners.has(id) && !blockedEngineHomes.has(home) && !reservedHomes.has(home))
          await add(home, 'Unused engine directories', true, id);
      }
    }
    if (!attachmentsOnly) {
      if (active) skipped += retained.candidates.length + retained.legacyCandidates.length;
      else candidates.push(...retained.candidates, ...retained.legacyCandidates);
      const logs = path.join(this.dataDir, 'logs');
      entries(logs);
      for (const { file, stat } of logFiles(logs, { now: this.now() })) {
        this.safeStat(file);
        const entry = { path: file, bytes: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino };
        candidates.push({ path: path.relative(this.dataDir, file), category: 'Old diagnostic logs', bytes: stat.size,
          count: 1, files: [entry], directories: [], links: [] });
      }
    }
    // A candidate's own contents cannot protect it. A reference from any other
    // candidate or retained record still protects the complete candidate.
    const unchanged = candidate => !reviewed || reviewed.get(candidateKey(candidate)) === reviewedCandidate(candidate).fingerprint;
    const reviewedGroups = deletionCandidates.filter(unchanged);
    const groupSourceFiles = new Set(), sourceOwners = new Map(), termOwners = new Map();
    const own = (map, key, owner) => {
      if (!map.has(key)) map.set(key, new Set());
      map.get(key).add(owner);
    };
    for (const candidate of reviewedGroups) for (const { path: file } of candidate.files)
      groupSourceFiles.add(normalize(file));
    const pending = new Set();
    for (const candidate of reviewedGroups) {
      for (const { path: file } of candidate.files) {
        own(sourceOwners, normalize(file), candidate);
        const relative = normalize(path.relative(this.dataDir, file));
        const root = relative.match(/^(.+?\/(?:tool-output|conversations)\/[^/]+)/)?.[1] || relative;
        pending.add(root); own(termOwners, root, candidate);
      }
    }
    for (const [candidate, terms] of guards) if (unchanged(candidate)) {
      if (!candidate.files.some(file => groupSourceFiles.has(normalize(file.path))))
        for (const { path: file } of candidate.files) own(sourceOwners, normalize(file), candidate);
      for (const term of terms) { pending.add(term); own(termOwners, term, candidate); }
    }
    if (attachmentsOnly && !pending.size) return { candidates: [], skipped, active, verification: [], nextSweepAt };
    const matcher = referenceMatcher(pending);
    const externallyReferenced = new Set();
    const retain = (matches, file = null) => {
      const origins = file ? sourceOwners.get(normalize(file)) : null;
      for (const term of matches) for (const candidate of termOwners.get(term) || []) {
        if (!origins?.size || [...origins].some(owner => owner !== candidate)) externallyReferenced.add(candidate);
      }
    };
    const inspect = text => matcher.inspect(normalize(text));
    inspect(JSON.stringify(extraReferences ?? []));
    for (const record of this.conversations.items.values()) inspect(JSON.stringify(record));
    for (const backup of retained.backups) for (const entry of backup.files)
      inspect(path.relative(backup.directory, entry.path).replace(/^(?:app|home)[\\/]/, ''));
    retain(matcher.found);
    // Reuse only exact per-file matches for a subset of the same search.
    // Never cache renderer inputs or give a disk preview authority to skip reads.
    const previous = referenceCache && [...pending].every(term => referenceCache.terms.has(term))
      ? referenceCache.sources : null;
    const cache = { terms: pending, sources: new Map() };
    const unread = [];
    progress.files = 0;
    progress.totalFiles = sources.length;
    progress.totalBytes = sources.reduce((sum, source) => sum + source.stat.size, 0);
    detail('references');
    report('verify', true);
    let sharedReferences;
    try {
      for (const source of sources) {
        const { file, root, lines, stat } = source;
        const saved = previous?.get(file);
        if (saved?.signature === sourceKey(stat, lines)) {
          cache.sources.set(file, saved);
          retain(saved.hits, file);
        } else if (attachmentsOnly && lines && root === this.dataDir && path.dirname(file) === sharedDir) {
          sharedReferences ||= new ConversationHistory(sharedDir);
          const ids = sharedReferences.cachedReferenceIds(path.basename(file, '.jsonl'));
          if (!ids) { unread.push(source); continue; }
          for (const id of ids) decodedIds.add(id);
        } else { unread.push(source); continue; }
        progress.reusedBytes += stat.size;
      }
    } finally { sharedReferences?.close(); }
    const results = await readSources(this, unread, pending, update => {
      progress.files = progress.scannedFiles = sources.length - unread.length + update.scannedFiles;
      progress.scannedBytes = progress.reusedBytes + update.scannedBytes;
      detail(update.file ? path.relative(this.dataDir, update.file) : '');
      report('verify');
    });
    for (const { file, signature, hits } of results) {
      retain(hits, file);
      if (!attachmentsOnly && signature) cache.sources.set(file, { signature, hits });
    }
    progress.files = sources.length;
    progress.scannedFiles = sources.length;
    report('verify', true);
    const verification = [...sources, ...listedDirectories.values(), ...pluginLinkRecords, ...retained.verification, ...ownershipChecks];
    // Manual approval always verifies after collecting the final draft
    // snapshot. Avoid a third, identical pass over every stat before that.
    if (!reviewed) verifyReferences(verification);
    const filtered = candidates.filter(candidate => {
      if (!unchanged(candidate) || externallyReferenced.has(candidate)) return false;
      if (candidate.files?.some(file => groupSourceFiles.has(normalize(file.path)))) return false;
      return !guards.get(candidate)?.some(term => [...term.matchAll(FILE_IDS)].some(match => decodedIds.has(match[0].toLowerCase())));
    });
    // Existing non-native categories remain opt-in through the renderer's
    // candidate list; deletion groups are the only grouped category here.
    const eligible = reviewedGroups.filter(candidate => {
      if (externallyReferenced.has(candidate)) {
        const group = protectedGroups.get(candidate.id) || { id: candidate.id, reasons: new Set(), protected: true };
        group.reasons.add('A path in this group appears in another record or draft');
        group.bytes = candidate.bytes;
        group.count = candidate.count;
        group.title = candidate.title;
        protectedGroups.set(candidate.id, group);
        return false;
      }
      return true;
    });
    return { candidates: [...filtered, ...eligible], referenceCache: cache,
      skipped, active, verification, nextSweepAt, backups: retained.summary,
      protectedGroups: [...protectedGroups.values()].map(value => ({ ...value,
        reasons: [...value.reasons] })),
      cleanupGroups: eligible.map(candidate => ({
        id: candidate.id, group: candidate.group,
        category: candidate.category, owned: candidate.owned, count: candidate.count, bytes: candidate.bytes,
        defaultSelected: candidate.category === 'Deleted conversation data',
        selectable: true, tombstone: Boolean(candidate.tombstone), title: candidate.title || null,
        origin: candidate.origin || candidate.engine || null, deletedAt: candidate.deletedAt || null })) };
  }

  verify(records, preview = false, progress = null) {
    // This pass is synchronous. Check each ancestor once per pass, and check
    // every leaf. No cached stat is reused across a yield or a deletion.
    const parents = new Set();
    const started = progress?.started ?? performance.now();
    const report = this.onProgress && records.length >= 2048 ? checked => {
      const scannedFiles = checked + (progress?.offset || 0);
      this.reportProgress({ phase: preview ? 'finalizing' : 'confirming', scannedFiles,
        totalFiles: progress?.total || records.length, elapsedMs: Math.round(performance.now() - started) });
    } : null;
    let checked = 0;
    for (const { file, root, stat, target, names, volatile } of records) {
      if (report && checked % 1024 === 0) report(checked);
      checked++;
      const current = target === undefined ? this.safeStat(file, root, parents)
        : fs.lstatSync(file, { throwIfNoEntry: false });
      if (target !== undefined && (!current?.isSymbolicLink() || fs.readlinkSync(file) !== target))
        throw new Error('Cache links changed; scan again');
      if (!stat && !current) continue;
      // Only a read-only preview may outlive a database checkpoint or a
      // conversation metadata save. A cleanup always verifies exact sources.
      if (preview && (volatile || (names && !stat && current?.isDirectory()))) continue;
      if (!stat || !current || current.dev !== stat.dev || current.ino !== stat.ino
        || current.isFile() !== stat.isFile() || current.isDirectory() !== stat.isDirectory()) throw changed(file);
      if (current.size === stat.size && current.ctimeMs === stat.ctimeMs && current.mtimeMs === stat.mtimeMs) continue;
      if (preview && stat.isFile() && current.size > stat.size && /\.jsonl$/i.test(file)) continue;
      // An atomic rewrite can touch the parent without changing its children.
      // Directory identity alone misses new histories, queues and links.
      if (names && current.isDirectory()) {
        // New tool output is normal while reviewing a live session. The
        // preview authorizes nothing. Approval enumerates it from scratch
        // and rejects additions during the final check.
        if (preview) continue;
        if (file === path.join(this.dataDir, 'conversations', '.history-index')) continue;
        const latest = fs.readdirSync(file);
        if (names.length === latest.length && names.every((name, index) => name === latest[index])) continue;
      }
      throw changed(file);
    }
    report?.(checked);
  }

  verifyAppends(records) {
    this.verify(records, true);
  }
  async inspect(operation, references, options, use) {
    this.signal?.throwIfAborted();
    if (this.offload) {
      return inspectInWorker({
        operation, references, options, dataDir: this.dataDir, histories: this.histories.map(({ root }) => ({ root })),
        conversations: [...this.conversations.items], liveOwners: this.liveOwners(), active: Boolean(this.isActive()),
        now: this.now(), maxVisited: this.maxVisited, metadata: this.metadata?.() || null,
      }, this.signal, use, update => this.reportProgress(update));
    }
    const { verification, ...result } = operation === 'retention'
      ? await this.retentionInventory() : await this.inventory(references, options);
    const tolerant = options?.tolerateChanges === true;
    return use(result, () => tolerant ? this.verifyAppends(verification || []) : this.verify(verification || []));
  }

  async confirmReferences(identity, verify) {
    const confirm = async () => {
      if (referenceIdentity(await this.references()) !== identity)
        throw new Error('Reference files changed; scan again');
    };
    await confirm();
    await verify();
    // Draft text can acquire a path while the worker is checking files.
    if (this.offload) {
      await confirm();
      // The renderer round trip above can overlap a persisted history write.
      const revision = this.revision();
      await verify();
      // A notification alone is not a new attachment. Re-read the actual
      // references if a draft or an upload changed during final verification.
      if (revision !== this.revision()) await confirm();
    }
    this.signal?.throwIfAborted();
  }

  setPreview(preview) {
    clearTimeout(this.previewTimer);
    this.preview = preview;
    const remaining = PREVIEW_TTL_MS - (this.now() - (preview?.createdAt ?? this.now()));
    this.previewTimer = setTimeout(() => {
      this.preview = null;
      this.referenceCache = null;
    }, Math.max(1, remaining));
    this.previewTimer.unref?.();
    return preview;
  }

  async scan({ tolerateAppends = null } = {}) {
    if (this.running) throw new Error('Space cleanup is already running');
    this.running = true;
    this.setPreview(null);
    try {
      const references = await this.references();
      return await this.inspect('inventory', references, {
        tolerateChanges: tolerateAppends !== false, referenceCache: this.referenceCache,
      }, ({ referenceCache, candidates, skipped, active, backups, cleanupGroups, protectedGroups }) => {
        this.referenceCache = referenceCache;
        return this.setPreview({ token: randomUUID(), createdAt: this.now(), skipped, active, backups,
          cleanupGroups: cleanupGroups || [], protectedGroups: protectedGroups || [],
          candidates: candidates.map(reviewedCandidate) });
      });
    } finally { this.running = false; }
  }

  async clean(token, selectedGroups = [], restored = null, selectedCategories = null) {
    if (this.running) throw new Error('Space cleanup is already running');
    const now = this.now();
    const fresh = candidate => candidate && token === candidate.token
      && Number.isFinite(candidate.createdAt) && candidate.createdAt <= now && now - candidate.createdAt <= PREVIEW_TTL_MS;
    const preview = fresh(this.preview) ? this.preview : (fresh(restored) ? restored : null);
    if (!preview || !preview.candidates?.every(row => typeof row.fingerprint === 'string'))
      throw new Error('Scan again before cleaning space');
    this.running = true;
    let removalStarted = false;
    try {
      const selected = new Set(Array.isArray(selectedGroups) ? selectedGroups : []);
      const categories = Array.isArray(selectedCategories) ? new Set(selectedCategories) : null;
      const isSelected = entry => entry.id != null ? selected.has(entry.id) : !categories || categories.has(entry.category);
      const requested = preview.candidates.filter(isSelected);
      const reviewed = new Map(preview.candidates.map(entry => [candidateKey(entry), entry.fingerprint]));
      const references = await this.references();
      if ((this.isActive() || references?.active) && requested.length
        && (requested.some(entry => DELETION_CATEGORIES.has(entry.category))
          || requested.every(entry => SENSITIVE_CATEGORIES.has(entry.category))))
        throw new Error('Wait for running conversations to finish, then retry cleanup.');
      const identity = referenceIdentity(references);
      return await this.inspect('inventory', references, {
        tolerateChanges: false, referenceCache: this.referenceCache, reviewed,
      }, async (current, verify) => {
        this.referenceCache = current.referenceCache;
        const approved = current.candidates.filter(candidate => isSelected(candidate)
          && (!current.active || !SENSITIVE_CATEGORIES.has(candidate.category))
          && reviewed.get(candidateKey(candidate)) === reviewedCandidate(candidate).fingerprint);
        this.reportProgress({ phase: 'confirming' });
        await this.confirmReferences(identity, verify);
        removalStarted = true;
        this.setPreview(null);
        const removalStartedAt = performance.now();
        const removed = await this.removeCandidates(current.candidates, approved, requested.length, update => {
          this.reportProgress({ phase: 'cleaning', elapsedMs: Math.max(0, Math.round(performance.now() - removalStartedAt)),
            files: update.processed, scannedFiles: update.processed, scannedBytes: update.bytes,
            totalFiles: update.total, totalBytes: update.totalBytes });
        });
        const failed = new Set(removed.errors.map(entry => entry.key));
        const metadataIds = new Set(), metadata = [], retired = [], retry = [];
        const receipts = this.tombstoneState();
        const byId = new Map(approved.filter(entry => entry.id).map(entry => [entry.id, entry]));
        for (const group of preview.cleanupGroups || []) {
          if (!selected.has(group.id)) continue;
          const entry = byId.get(group.id);
          try {
            const saved = group.tombstone && receipts.get(group.id);
            if (!entry || failed.has(candidateKey(entry)) || (group.tombstone && !saved)
              || entry.files.some(file => fs.existsSync(file.path)) || (saved && this.receiptRemaining(saved).length)) {
              retry.push({ id: group.id, reason: 'Files changed or remain protected' });
              continue;
            }
            if (saved) {
              removeCleanupTombstone(this.dataDir, group.id);
              retired.push(group.id);
            }
            if (entry.conversationId) {
              for (const id of entry.metadataIds) metadataIds.add(id);
              for (const binding of entry.metadataByEngine) metadata.push({ ...binding, conversationId: entry.conversationId });
            }
          } catch (error) {
            removed.errors.push({ path: group.id, error: error.message });
          }
        }
        // Unchecked items that passed the recheck can still be reviewed. Never
        // silently add new items, or reuse a token for partially deleted files.
        const remaining = current.candidates.filter(entry => !isSelected(entry));
        let nextPreview = null;
        if (remaining.length) {
          const ids = new Set(remaining.map(entry => entry.id));
          nextPreview = this.setPreview({ token: randomUUID(), createdAt: this.now(), active: current.active,
            skipped: current.skipped, protectedGroups: current.protectedGroups, remaining: true,
            cleanupGroups: current.cleanupGroups.filter(group => ids.has(group.id)),
            candidates: remaining.map(reviewedCandidate) });
        }
        return { ...removed, metadataIds: [...metadataIds], metadata, retired, retry, metadataOnly: retired, nextPreview };
      });
    } catch (error) {
      // A changed reference or a busy renderer invalidates the current pass,
      // not the review. Retrying must still repeat all verification.
      if (!removalStarted && !(error instanceof SyntaxError)) {
        this.setPreview(preview);
        error.retryable = true;
      } else this.setPreview(null);
      throw error;
    } finally { this.running = false; }
  }

  tombstoneState() {
    return tombstoneAssociations(this.dataDir);
  }

  receiptRemaining(saved) {
    const remaining = [];
    for (const [engine, root] of Object.entries(MIRROR_ROOTS)) {
      for (const segment of Object.values(saved.segments || {})) {
        if (segment?.engine !== engine || !validSessionId(segment?.nativeId)) continue;
        const file = path.join(this.dataDir, root, segment.nativeId + '.jsonl');
        if (fs.existsSync(file)) remaining.push(file);
      }
    }
    for (const segment of Object.values(saved.segments || {})) {
      if (!validSessionId(segment?.nativeId) || !Object.hasOwn(MIRROR_ROOTS, segment.engine)) continue;
      const tool = path.join(this.dataDir, path.dirname(MIRROR_ROOTS[segment.engine]), 'tool-output', segment.nativeId);
      if (!fs.existsSync(tool)) continue;
      const tree = collectTree(this.dataDir, tool);
      if (tree.files.length || tree.links.length || tree.blocked) remaining.push(tool);
    }
    for (const relative of ['codex/api/conversations', 'kimi-code/conversations',
      'dsh-chat/conversations', 'grok/api/conversations']) {
      const directory = path.join(this.dataDir, relative, saved.id);
      if (!fs.existsSync(directory)) continue;
      const tree = collectTree(this.dataDir, directory);
      if (tree.files.length || tree.links.length || tree.blocked) remaining.push(directory);
    }
    return [...new Set(remaining.map(normalize))];
  }

  async sweepAttachments() {
    if (this.running) throw new Error('Space cleanup is already running');
    this.running = true;
    try {
      // Background attachment maintenance only needs attachment and backup
      // categories. Skip the full native/session walk while a turn is live.
      if (this.isActive()) return { files: 0, bytes: 0, deferred: true };
      const references = await this.references();
      if (this.isActive() || references?.active) return { files: 0, bytes: 0, deferred: true };
      const identity = referenceIdentity(references);
      return await this.inspect('inventory', references, { attachmentsOnly: true }, async (current, verify) => {
        if (this.isActive() || current.active) return { files: 0, bytes: 0, deferred: true };
        await this.confirmReferences(identity, verify);
        if (this.isActive()) return { files: 0, bytes: 0, deferred: true };
        const attachments = current.candidates.filter(entry => ATTACHMENT_CATEGORIES.has(entry.category));
        return { ...(await this.removeCandidates(attachments, attachments)), nextSweepAt: current.nextSweepAt };
      });
    } finally { this.running = false; }
  }

  async retentionInventory() {
    const verification = []; let visited = 0;
    const entries = directory => {
      const stat = this.safeStat(directory);
      verification.push({ file: directory, stat });
      if (!stat) return [];
      if (!stat.isDirectory()) throw new Error('Unexpected import backup layout');
      const names = fs.readdirSync(directory);
      if ((visited += names.length) > this.maxVisited) throw new Error('Too many backup files to verify safely');
      return names;
    };
    const retained = await backupInventory({ dataDir: this.dataDir, safeStat: file => this.safeStat(file), entries, now: this.now(), signal: this.signal });
    return { candidates: retained.candidates, nextSweepAt: retained.nextSweepAt,
      verification: [...verification, ...retained.verification] };
  }

  async sweepRetention() {
    if (this.running) throw new Error('Space cleanup is already running');
    this.running = true;
    let removed, nextSweepAt;
    try {
      if (this.isActive() || (await this.references())?.active) return { files: 0, bytes: 0, deferred: true };
      const result = await this.inspect('retention', undefined, undefined, async (retained, verify) => {
        if (this.isActive() || (await this.references())?.active) return null;
        await verify();
        if (this.offload && retained.candidates.length) {
          if ((await this.references())?.active) return null;
          await verify();
        }
        this.signal?.throwIfAborted();
        if (this.isActive()) return null;
        return { removed: await this.removeCandidates(retained.candidates, retained.candidates), nextSweepAt: retained.nextSweepAt };
      });
      if (!result) return { files: 0, bytes: 0, deferred: true };
      ({ removed, nextSweepAt } = result);
    } finally { this.running = false; }
    // Only a successful deletion releases a backup's references. A second
    // inventory sees what actually remains before considering any attachments.
    let attachments;
    try { attachments = await this.sweepAttachments(); }
    catch (error) {
      if (this.signal?.aborted) throw error;
      return { ...removed, nextSweepAt, errors: [...removed.errors, { path: 'attachments', error: 'Attachments retained: ' + error.message }] };
    }
    const next = Math.min(nextSweepAt ?? Infinity, attachments.nextSweepAt ?? Infinity);
    return { ...attachments, files: removed.files + attachments.files, bytes: removed.bytes + attachments.bytes,
      errors: [...removed.errors, ...(attachments.errors || [])],
      nextSweepAt: next === Infinity ? null : next };
  }

  async removeCandidates(candidates, approvedCandidates, skipped = approvedCandidates.length, onProgress = null) {
    const approved = new Set(approvedCandidates);
    const owners = new Set([...this.liveOwners(), ...this.conversations.items.keys(),
      ...ownedNativeIds(this.conversations.items.values())]);
    const plan = [];
    for (const entry of candidates) {
      if (!approved.has(entry)) continue;
      if (entry.category === 'Unused engine directories' && owners.has(path.basename(entry.path))) continue;
      if (entry.metadataIds?.some(id => owners.has(id))) continue;
      if (this.isActive() && SENSITIVE_CATEGORIES.has(entry.category)) continue;
      plan.push(entry);
    }
    const totalWork = plan.reduce((sum, entry) => sum + entry.files.length + (entry.links?.length || 0) + (entry.directories?.length || 0), 0);
    const totalBytes = plan.reduce((sum, entry) => sum + (entry.bytes || 0), 0);
    let bytes = 0, files = 0, processed = 0;
    const errors = [];
    const report = () => {
      try { onProgress?.({ processed, total: totalWork, bytes, totalBytes }); }
      catch { /* Reporting progress must never stop deletion. */ }
    };
    const revision = this.revision();
    const yieldRemoval = async entry => {
      report();
      await new Promise(resolve => setImmediate(resolve));
      if (processed === totalWork) return;
      if (revision !== this.revision()) throw changed();
      if (this.isActive() && SENSITIVE_CATEGORIES.has(entry.category))
        throw new Error('Wait for running conversations to finish, then retry cleanup.');
    };
    report();
    for (const entry of plan) {
      if (revision !== this.revision() || this.signal?.aborted) break;
      if (this.isActive() && SENSITIVE_CATEGORIES.has(entry.category)) continue;
      skipped -= 1;
      const entryWork = entry.files.length + (entry.links?.length || 0) + (entry.directories?.length || 0);
      let completed = 0;
      try {
        for (const file of entry.files) {
          const stat = this.safeStat(file.path);
          if (!stat?.isFile() || stat.nlink !== 1 || stat.size !== file.bytes || stat.mtimeMs !== file.mtimeMs || stat.ctimeMs !== file.ctimeMs || stat.ino !== file.ino) throw new Error('File changed; scan again');
          fs.unlinkSync(file.path); bytes += file.bytes; files += 1;
          processed += 1; completed += 1;
          if (processed % 64 === 0) await yieldRemoval(entry);
        }
        // Unlink cached plugin mounts before their parent directory is removed.
        // Unlinking a link never touches the shared cache it points at.
        for (const link of entry.links || []) {
          this.safeStat(path.dirname(link.path));
          const stat = fs.lstatSync(link.path);
          if (!stat.isSymbolicLink() || stat.mtimeMs !== link.mtimeMs || stat.ctimeMs !== link.ctimeMs || stat.ino !== link.ino || fs.readlinkSync(link.path) !== link.target) throw new Error('Directory changed; scan again');
          fs.unlinkSync(link.path);
          processed += 1; completed += 1;
          if (processed % 64 === 0) await yieldRemoval(entry);
        }
        for (const directory of entry.directories) {
          if (!this.safeStat(directory)?.isDirectory()) throw new Error('Directory changed; scan again');
          fs.rmdirSync(directory);
          processed += 1; completed += 1;
          if (processed % 64 === 0) await yieldRemoval(entry);
        }
      } catch (error) {
        errors.push({ key: candidateKey(entry), path: entry.path, error: error.message });
        processed += entryWork - completed;
      }
    }
    report();
    return { bytes, files, skipped, errors };
  }
}

module.exports = { StorageCleanup, PROTECTION_MS };
