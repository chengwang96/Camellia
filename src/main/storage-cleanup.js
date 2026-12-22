'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const { validSessionId } = require('../engines/claude-history');
const { ConversationHistory } = require('../engines/conversation-history');
const { referenceMatcher } = require('./reference-matcher');
const { JsonReferenceScanner } = require('./json-reference-scanner');
const { readDiscussionRecord } = require('../engines/discussions/store');
const { DiscussionPayloads } = require('../engines/discussions/payloads');
const { collectNativeOwners } = require('../engines/discussions/native-ownership');
const { jobRecordIdentity } = require('../engines/discussions/windows-job-journal');
const { backupInventory, MARKER } = require('./backup-retention');
const { logFiles } = require('./rotating-log');
const { inspectInWorker } = require('./storage-cleanup-worker');
const { readConversationIndex, cleanupCandidates, removeCleanupTombstone,
  tombstoneAssociations, MIRROR_ROOTS, collectTree } = require('./cleanup-ownership');

const PROTECTION_MS = 24 * 60 * 60 * 1000;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_RECORD_BYTES = 32 * 1024 * 1024;
const MAX_VISITED_ENTRIES = 1000000;
const ATTACHMENT_CATEGORIES = new Set(['Unused remote attachments', 'Unused discussion attachments']);
const DELETION_CATEGORIES = new Set(['Deleted conversation data', 'Unlinked legacy copies']);
const SENSITIVE_CATEGORIES = new Set(['Handoffs and summaries', 'Unused pasted attachments', 'Unused Codex plugin caches',
  'Old import backups', 'Legacy import backups', ...ATTACHMENT_CATEGORIES, ...DELETION_CATEGORIES]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILE_IDS = /[a-f0-9]{64}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gi;
const normalize = value => {
  const text = String(value).replace(/\\+/g, '/');
  return process.platform === 'win32' ? text.toLowerCase() : text;
};

class StorageCleanup {
  constructor({ dataDir, histories = [], conversations, references, liveOwners = () => [], isActive = () => false,
    now = Date.now, maxVisited = MAX_VISITED_ENTRIES, signal, offload = false, revision = () => 0, metadata = null }) {
    Object.assign(this, { dataDir: path.resolve(dataDir), histories, conversations, references, liveOwners, isActive, now, maxVisited, signal, offload, revision, metadata });
    this.preview = null;
    this.running = false;
  }

  safeStat(file, root = this.dataDir) {
    const resolved = path.resolve(file), base = path.resolve(root);
    const relative = path.relative(base, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Unsafe cleanup path');
    let current = base, stat;
    for (const part of ['', ...relative.split(path.sep).filter(Boolean)]) {
      if (part) current = path.join(current, part);
      try { stat = fs.lstatSync(current); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      if (stat.isSymbolicLink()) throw new Error('Linked paths are excluded from space cleanup');
    }
    return stat;
  }

  isLink(file) {
    try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; }
  }

  async inventory(extraReferences, { attachmentsOnly = false } = {}) {
    const yieldScan = async () => {
      await new Promise(resolve => setImmediate(resolve));
      this.signal?.throwIfAborted();
    };
    let visited = 0, skipped = 0;
    const active = this.isActive() || Boolean(extraReferences?.active);
    const sources = [];
    const listedDirectories = new Map();
    const owners = new Set([...this.conversations.items.keys(), ...this.liveOwners()]);
    const candidates = [];
    const candidateIds = new Map();
    const read = (file, root = this.dataDir, json = false, lines = false) => {
      const stat = this.safeStat(file, root);
      if (!stat?.isFile()) throw new Error('A reference file is missing or unreadable; cleanup was stopped');
      sources.push({ file, root, json, lines, stat });
    };
    const readJson = (file, root = this.dataDir) => {
      const stat = this.safeStat(file, root);
      if (!stat?.isFile()) throw new Error('A reference file is missing or unreadable; cleanup was stopped');
      if (stat.size > MAX_RECORD_BYTES) throw new Error('A reference JSON record is too large to verify safely; no files were deleted');
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    };
    const entries = (directory, root = this.dataDir) => {
      const stat = this.safeStat(directory, root);
      if (!stat) {
        // A new discussion or journal directory appearing during the async
        // scan invalidates the empty inventory just like a changed file does.
        listedDirectories.set(directory, { file: directory, root, stat: null });
        return [];
      }
      if (!stat.isDirectory()) throw new Error('Unexpected storage layout; cleanup was stopped');
      const names = fs.readdirSync(directory);
      listedDirectories.set(directory, { file: directory, root, stat });
      visited += names.length;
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
    }
    const goalDir = path.join(sharedDir, 'goals');
    const goals = entries(goalDir);
    assertNoQuarantine(goals);
    for (const name of goals) if (name.endsWith('.json')) read(path.join(goalDir, name), this.dataDir, true);
    const engineRoots = ['codex/api/conversations', 'kimi-code/conversations', 'dsh-chat/conversations'];
    const cachePath = file => /^codex\/api\/conversations\/[a-zA-Z0-9_-]+\/\.tmp$/.test(path.relative(this.dataDir, file).split(path.sep).join('/'));
    const dependencyPath = file => /^dsh-chat\/conversations\/[a-zA-Z0-9_-]+\/profiles\/node_modules(?:\/[^/]+(?:\/[^/]+)?)?$/.test(path.relative(this.dataDir, file).split(path.sep).join('/'));
    const managedLink = file => this.isLink(file) && (cachePath(file) || dependencyPath(file));
    // A directory containing an unexpected link cannot be verified. A link in
    // a live or retained home still stops the whole scan, but an unused engine
    // home is protected individually: one foreign link there (for example a
    // plugin cache junction created by the native engine) must not hide every
    // other cleanup candidate.
    const blockedEngineHomes = new Set();
    const readEngine = async (directory, home) => {
      const owned = owners.has(path.basename(home));
      await yieldScan();
      for (const name of entries(directory)) {
        const file = path.join(directory, name);
        if (cachePath(file) || managedLink(file)) continue;
        let stat;
        try { stat = this.safeStat(file); }
        catch (error) {
          if (error.message !== 'Linked paths are excluded from space cleanup') throw error;
          if (owned) throw error;
          blockedEngineHomes.add(home);
          continue;
        }
        if (stat?.isDirectory()) await readEngine(file, home);
        else {
          try { read(file); }
          catch (error) {
            if (error.message !== 'Linked paths are excluded from space cleanup') throw error;
            if (owned) throw error;
            blockedEngineHomes.add(home);
          }
        }
      }
    };
    for (const relative of engineRoots) {
      const root = path.join(this.dataDir, relative);
      for (const name of entries(root)) {
        const home = path.join(root, name);
        let stat;
        try { stat = this.safeStat(home); }
        catch (error) {
          if (error.message !== 'Linked paths are excluded from space cleanup') throw error;
          if (owners.has(name)) return { candidates: [], skipped: 1 };
          blockedEngineHomes.add(home);
          continue;
        }
        if (!stat?.isDirectory()) { read(home); continue; }
        try { await readEngine(home, home); }
        catch (error) {
          if (error.message !== 'Linked paths are excluded from space cleanup') throw error;
          if (owners.has(name)) return { candidates: [], skipped: 1 };
          blockedEngineHomes.add(home);
        }
      }
    }
    skipped += blockedEngineHomes.size;
    const handoffDir = path.join(sharedDir, 'handoffs');
    const handoffs = entries(handoffDir).filter(name => /^[a-f0-9-]{36}\.md$|^conversation-[a-f0-9-]{36}\.(?:md|jsonl)$/i.test(name));
    for (const name of handoffs) if (/^[a-f0-9-]{36}\.md$/i.test(name)) read(path.join(handoffDir, name));
    const guards = new Map();
    const add = async (file, category, recursive = false, identity = '') => {
      if (attachmentsOnly && !ATTACHMENT_CATEGORIES.has(category)) return;
      if (active && SENSITIVE_CATEGORIES.has(category)) {
        skipped += 1;
        return;
      }
      try {
        const files = [], directories = [], links = [];
        const references = [normalize(identity)];
        // The candidate root itself is never a link: a linked path must not be
        // followed, so it stays protected instead of becoming removable.
        if (this.isLink(file)) throw new Error('Linked paths are excluded from space cleanup');
        let walked = 0;
        const walk = async target => {
          if (++walked % 32 === 0) await yieldScan();
          if (cachePath(target) && !this.isLink(target)) throw new Error('Legacy cache requires offline maintenance');
          let stat;
          try { stat = this.safeStat(target); }
          catch (error) {
            if (!managedLink(target)) throw error;
            const link = fs.lstatSync(target);
            if (link.mtimeMs > this.now() - PROTECTION_MS) throw new Error('Recent file');
            references.push(normalize(target), normalize(path.relative(this.dataDir, target)));
            links.push({ path: target, target: fs.readlinkSync(target), mtimeMs: link.mtimeMs, ctimeMs: link.ctimeMs, ino: link.ino });
            return;
          }
          if (!stat) return;
          if (stat.mtimeMs > this.now() - PROTECTION_MS) {
            if (ATTACHMENT_CATEGORIES.has(category)) rememberAge(stat);
            throw new Error('Recent file');
          }
          references.push(normalize(target), normalize(path.relative(this.dataDir, target)));
          if (stat.isDirectory() && recursive) {
            await yieldScan();
            for (const name of entries(target)) await walk(path.join(target, name));
            directories.push(target);
          } else if (stat.isFile()) {
            if (stat.nlink !== 1) throw new Error('Linked file');
            files.push({ path: target, bytes: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino });
          } else throw new Error('Unsupported file');
        };
        await walk(file);
        if (!files.length && !directories.length && !links.length) return;
        const candidate = { path: path.relative(this.dataDir, file), category, bytes: files.reduce((sum, entry) => sum + entry.bytes, 0), count: files.length, files, directories, links };
        candidates.push(candidate); candidateIds.set(candidate, identity || candidate.path);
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
    for (const name of handoffs) await add(path.join(handoffDir, name), 'Handoffs and summaries', false, name);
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
    for (const relative of engineRoots) {
      const directory = path.join(this.dataDir, relative);
      for (const id of entries(directory)) if (validSessionId(id) && !owners.has(id) && !blockedEngineHomes.has(path.join(directory, id))) await add(path.join(directory, id), 'Unused engine directories', true, id);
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
    const protectedGroups = new Map();
    const deletionCandidates = cleanupCandidates({ dataDir: this.dataDir, conversations: readConversationIndex(this.dataDir),
      now: this.now, protectionMs: PROTECTION_MS, config: this.metadata?.() || null, protectedGroups });
    const selectedGroups = new Set(extraReferences?.cleanup?.selectedGroups || []);
    const selectedNative = deletionCandidates.filter(candidate => selectedGroups.has(candidate.id));
    const selectedPaths = new Set(selectedNative.flatMap(candidate => candidate.files.map(file => normalize(file.path))));
    const selectedMetadata = new Set(selectedNative.flatMap(candidate => candidate.metadataIds || []));
    const selectedToolOutput = new Set(selectedNative.flatMap(candidate => candidate.directories || []).map(normalize));
    const pending = new Set([...guards.values()].flat());
    // The selected mirrors must not protect their own tool output or metadata
    // merely by still existing on disk. Remove references originating from
    // the exact approved deletion groups before the final reference match.
    for (const candidate of selectedNative) {
      for (const file of candidate.files) {
        const stat = this.safeStat(file.path);
        if (stat?.isFile() && stat.size === file.bytes && stat.mtimeMs === file.mtimeMs
          && stat.ctimeMs === file.ctimeMs && stat.ino === file.ino) pending.add(normalize(path.basename(file.path, '.jsonl')));
      }
      for (const id of candidate.metadataIds || []) pending.add(normalize(id));
    }
    if (attachmentsOnly && !pending.size) return { candidates: [], skipped, active, verification: [], nextSweepAt };
    const matcher = referenceMatcher(pending), found = matcher.found;
    let overlap = 0;
    for (const term of pending) overlap = Math.max(overlap, term.length - 1);
    const inspect = text => {
      const source = normalize(text);
      matcher.inspect(source);
    };
    inspect(JSON.stringify({ ...extraReferences, cleanup: null }));
    for (const record of this.conversations.items.values()) {
      if (selectedMetadata.has(record.id)) continue;
      inspect(JSON.stringify(record));
    }
    for (const backup of retained.backups) {
      if (selectedNative.length) continue;
      for (const entry of backup.files)
        inspect(path.relative(backup.directory, entry.path).replace(/^(?:app|home)[\\/]/, ''));
    }
    const buffer = Buffer.alloc(READ_CHUNK_BYTES);
    const verifiedSources = [];
    let sharedReferences;
    try {
      for (const { file, root, json, lines, stat: original } of sources) {
        await yieldScan();
        this.verify([{ file, root, stat: original }]);
        const stat = this.safeStat(file, root);
        if (!stat?.isFile()) throw new Error('A reference file is missing or unreadable; cleanup was stopped');
        if (selectedPaths.has(normalize(file))) continue;
        if (json) {
          inspect(JSON.stringify(readJson(file, root)));
        }
        if ([...selectedToolOutput].some(directory => normalize(file).startsWith(directory + '/') || normalize(file) === directory)) continue;
        const sharedId = attachmentsOnly && lines && root === this.dataDir && path.dirname(file) === sharedDir
          ? path.basename(file, '.jsonl') : '';
        if (sharedId && owners.has(sharedId)) {
          sharedReferences ||= new ConversationHistory(sharedDir);
          const ids = sharedReferences.referenceIds(sharedId, { existingOnly: true });
          if (ids) {
            for (const id of ids) { decodedIds.add(id); inspect(id); }
            verifiedSources.push({ file, root, stat });
            continue;
          }
        }
        const descriptor = fs.openSync(file, 'r');
        try {
          const decoder = new StringDecoder('utf8');
          let tail = '', decodedTail = '', decodedBackslash = false, trailingBackslash = false;
          const scanner = lines && new JsonReferenceScanner((text, first, last) => {
            if (first) { decodedTail = ''; decodedBackslash = false; }
            const raw = decodedBackslash ? text.replace(/^\\+/, '') : text;
            if (text) decodedBackslash = text.endsWith('\\');
            const source = decodedTail + normalize(raw);
            inspect(source);
            decodedTail = !last && overlap ? source.slice(-overlap) : '';
          });
          const consume = text => {
            const raw = trailingBackslash ? text.replace(/^\\+/, '') : text;
            if (text) trailingBackslash = text.endsWith('\\');
            const source = tail + normalize(raw);
            inspect(source);
            tail = overlap ? source.slice(-overlap) : '';
            if (scanner) scanner.write(text);
          };
          let remaining = stat.size;
          let processed = 0;
          while (remaining > 0) {
            const bytes = fs.readSync(descriptor, buffer, 0, Math.min(buffer.length, remaining), null);
            if (!bytes) throw new Error('Reference files changed; scan again');
            consume(decoder.write(buffer.subarray(0, bytes)));
            remaining -= bytes;
            processed += bytes;
            if (processed >= 4 * 1024 * 1024) {
              processed = 0;
              await yieldScan();
            }
          }
          consume(decoder.end());
          if (scanner) scanner.end();
          verifiedSources.push({ file, root, stat });
        } finally { fs.closeSync(descriptor); }
      }
    } finally { sharedReferences?.close(); }
    const verification = [...verifiedSources, ...listedDirectories.values(), ...pluginLinkRecords, ...retained.verification];
    this.verify(verification);
    const nativeCandidatePaths = new Set(deletionCandidates.flatMap(candidate => candidate.files.map(file => normalize(file.path))));
    const filtered = candidates.filter(candidate => {
      if (candidate.files?.some(file => nativeCandidatePaths.has(normalize(file.path)))) return false;
      return !guards.get(candidate)?.some(term => found.has(term)
        || [...term.matchAll(FILE_IDS)].some(match => decodedIds.has(match[0].toLowerCase())));
    });
    // Existing non-native categories remain opt-in through the renderer's
    // candidate list; deletion groups are the only grouped category here.
    return { candidates: [...filtered, ...deletionCandidates],
      skipped, active, verification, nextSweepAt, backups: retained.summary,
      candidateIds: Object.fromEntries([...candidateIds].map(([candidate, id]) => [candidate.path, id])),
      protectedGroups: [...protectedGroups.values()].map(value => ({ ...value,
        reasons: [...value.reasons] })),
      cleanupGroups: deletionCandidates.map(candidate => ({ id: candidate.id, group: candidate.group,
        category: candidate.category, owned: candidate.owned, count: candidate.count, bytes: candidate.bytes,
        defaultSelected: candidate.category === 'Deleted conversation data',
        selectable: true, tombstone: Boolean(candidate.tombstone) })) };
  }

  verify(records) {
    for (const { file, root, stat, target } of records) {
      const current = target === undefined ? this.safeStat(file, root) : fs.lstatSync(file);
      if (target !== undefined && (!current.isSymbolicLink() || fs.readlinkSync(file) !== target)) throw new Error('Cache links changed; scan again');
      if (!stat && !current) continue;
      if (!stat || !current || current.isFile() !== stat.isFile() || current.size !== stat.size || current.mtimeMs !== stat.mtimeMs || current.ctimeMs !== stat.ctimeMs || current.ino !== stat.ino)
        throw new Error('Reference files changed; scan again');
    }
  }

  async inspect(operation, references, options, use) {
    this.signal?.throwIfAborted();
    if (this.offload) {
      return inspectInWorker({
        operation, references, options, dataDir: this.dataDir, histories: this.histories.map(({ root }) => ({ root })),
        conversations: [...this.conversations.items], liveOwners: this.liveOwners(), active: Boolean(this.isActive()),
        now: this.now(), maxVisited: this.maxVisited, metadata: this.metadata?.() || null,
      }, this.signal, use);
    }
    const { verification, ...result } = operation === 'retention'
      ? await this.retentionInventory() : await this.inventory(references, options);
    return use(result, () => this.verify(verification || []));
  }

  async confirmReferences(identity, revision, verify) {
    const confirm = async () => {
      if (JSON.stringify(await this.references()) !== identity || revision !== this.revision())
        throw new Error('Reference files changed; scan again');
    };
    await confirm();
    await verify();
    // Draft text can acquire a path while the worker is checking files.
    if (this.offload) {
      await confirm();
      // The renderer round trip above can overlap a persisted history write.
      await verify();
    }
    this.signal?.throwIfAborted();
    if (revision !== this.revision()) throw new Error('Reference files changed; scan again');
  }

  async scan() {
    if (this.running) throw new Error('Space cleanup is already running');
    this.running = true;
    this.preview = null;
    clearTimeout(this.previewTimer);
    try {
      const references = await this.references();
      return await this.inspect('inventory', references, {}, ({ nextSweepAt, ...inventory }) => {
        const token = randomUUID();
        this.preview = { ...inventory, token, createdAt: this.now() };
        this.previewTimer = setTimeout(() => { this.preview = null; }, 30 * 60 * 1000);
        this.previewTimer.unref?.();
        return { token, skipped: inventory.skipped, active: inventory.active, backups: inventory.backups,
          cleanupGroups: inventory.cleanupGroups || [], candidateIds: inventory.candidateIds || {},
          protectedGroups: inventory.protectedGroups || [],
          candidates: inventory.candidates.map(({ files, directories, links, caches, ...entry }) => entry) };
      });
    } finally { this.running = false; }
  }

  async clean(token, selectedGroups = []) {
    if (this.running) throw new Error('Space cleanup is already running');
    const preview = this.preview;
    this.preview = null;
    clearTimeout(this.previewTimer);
    if (!preview || token !== preview.token || this.now() - preview.createdAt > 30 * 60 * 1000) throw new Error('Scan again before cleaning space');
    this.running = true;
    try {
      const revision = this.revision(), references = await this.references();
      const referenceIdentity = JSON.stringify(references);
      const selected = new Set(Array.isArray(selectedGroups) ? selectedGroups : []);
      // Accept the legacy `group` alias during an upgraded renderer hand-off,
      // but normalize it to the canonical group ID before approval.
      for (const value of [...selected]) {
        if (selected.has(value) && preview.cleanupGroups?.some(group => group.id === value)) continue;
        const group = preview.cleanupGroups?.find(entry => entry.group === value);
        if (!group) { selected.delete(value); continue; }
        selected.delete(value); selected.add(group.id);
      }
      return await this.inspect('inventory', references, {}, async (current, verify) => {
        await this.confirmReferences(referenceIdentity, revision, verify);
        const grouped = new Set((preview.cleanupGroups || []).map(group => group.id));
        const candidateIds = preview.candidateIds || {};
        const approved = preview.candidates.filter(candidate => {
          const id = grouped.has(candidate.id) ? candidate.id : candidateIds[candidate.path];
          return !id || !grouped.has(id) || selected.has(id);
        });
        const removed = this.removeCandidates(current.candidates, approved);
        const errors = new Map(removed.errors.map(entry => [entry.path, entry]));
        // Metadata must follow the same receipt-level completion rule as
        // retirement. Re-scanning only the eligible candidate would drop a
        // binding while a recently modified or now-shared mirror still exists.
        const tombstoneState = this.tombstoneState();
        const receiptRemaining = new Map();
        for (const group of preview.cleanupGroups || []) {
          if (!group.tombstone || !selected.has(group.id)) continue;
          const saved = tombstoneState.get(group.id);
          if (saved) receiptRemaining.set(group.id, this.receiptRemaining(saved));
        }
        const metadataIds = new Set();
        for (const candidate of approved) {
          if (errors.has(candidate.path)) continue;
          if (receiptRemaining.get(candidate.id)?.length) continue;
          if (candidate.files.some(file => fs.existsSync(file.path))) continue;
          for (const id of candidate.metadataIds || []) metadataIds.add(id);
        }
        const metadata = [];
        for (const candidate of approved) {
          if (errors.has(candidate.path) || !candidate.conversationId) continue;
          if (receiptRemaining.get(candidate.id)?.length) continue;
          if (candidate.files.some(file => fs.existsSync(file.path))) continue;
          metadata.push({ engine: candidate.engine, conversationId: candidate.conversationId,
            ids: candidate.metadataIds || [candidate.conversationId] });
        }
        // A receipt is complete only when every identity it names is absent:
        // not merely absent from the rescan candidate. A mirror that became
        // recent or shared between preview and confirmation is still a file
        // under the receipt and must keep both its receipt and metadata.
        const retired = [], retry = [], metadataOnly = [];
        const currentTombstones = this.tombstoneState();
        for (const group of preview.cleanupGroups || []) {
          if (!group.tombstone || !selected.has(group.id)) continue;
          const saved = currentTombstones.get(group.id);
          if (!saved) continue;
          const remaining = this.receiptRemaining(saved);
          if (remaining.length) {
            retry.push({ id: group.id, reason: remaining.length + ' receipt-owned files remain protected' });
            continue;
          }
          removeCleanupTombstone(this.dataDir, group.id);
          retired.push(group.id);
          metadataOnly.push(group.id);
        }
        return { ...removed, metadataIds: [...metadataIds], metadata, retired, retry, metadataOnly };
      });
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
      if (!validSessionId(segment?.nativeId)) continue;
      const tool = path.join(this.dataDir, 'codex-history', 'tool-output', segment.nativeId);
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
      if (this.isActive()) return { files: 0, bytes: 0, deferred: true };
      const revision = this.revision(), references = await this.references();
      if (this.isActive() || references?.active) return { files: 0, bytes: 0, deferred: true };
      const referenceIdentity = JSON.stringify(references);
      return await this.inspect('inventory', references, { attachmentsOnly: true }, async (current, verify) => {
        if (this.isActive() || current.active) return { files: 0, bytes: 0, deferred: true };
        await this.confirmReferences(referenceIdentity, revision, verify);
        if (this.isActive()) return { files: 0, bytes: 0, deferred: true };
        return { ...this.removeCandidates(current.candidates, current.candidates), nextSweepAt: current.nextSweepAt };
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
      const revision = this.revision();
      if (this.isActive() || (await this.references())?.active) return { files: 0, bytes: 0, deferred: true };
      const result = await this.inspect('retention', undefined, undefined, async (retained, verify) => {
        if (this.isActive() || (await this.references())?.active) return null;
        await verify();
        if (this.offload && retained.candidates.length) {
          if ((await this.references())?.active) return null;
          await verify();
        }
        this.signal?.throwIfAborted();
        if (this.isActive() || revision !== this.revision()) return null;
        return { removed: this.removeCandidates(retained.candidates, retained.candidates), nextSweepAt: retained.nextSweepAt };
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

  removeCandidates(candidates, approvedCandidates) {
    const approved = new Map(approvedCandidates.map(entry => [entry.path, entry]));
    let bytes = 0, files = 0, skipped = approvedCandidates.length;
    const errors = [];
    for (const entry of candidates) {
      if (entry.category === 'Unused engine directories' && (this.conversations.items.has(path.basename(entry.path)) || this.liveOwners().includes(path.basename(entry.path)))) continue;
      if (this.isActive() && SENSITIVE_CATEGORIES.has(entry.category)) continue;
      const previous = approved.get(entry.path);
      if (!previous || JSON.stringify(previous) !== JSON.stringify(entry)) continue;
      skipped -= 1;
      try {
        for (const file of entry.files) {
          const stat = this.safeStat(file.path);
          if (!stat?.isFile() || stat.nlink !== 1 || stat.size !== file.bytes || stat.mtimeMs !== file.mtimeMs || stat.ctimeMs !== file.ctimeMs || stat.ino !== file.ino) throw new Error('File changed; scan again');
          fs.unlinkSync(file.path); bytes += file.bytes; files += 1;
        }
        // Unlink cached plugin mounts before their parent directory is removed.
        // Unlinking a link never touches the shared cache it points at.
        for (const link of entry.links || []) {
          this.safeStat(path.dirname(link.path));
          const stat = fs.lstatSync(link.path);
          if (!stat.isSymbolicLink() || stat.mtimeMs !== link.mtimeMs || stat.ctimeMs !== link.ctimeMs || stat.ino !== link.ino || fs.readlinkSync(link.path) !== link.target) throw new Error('Directory changed; scan again');
          fs.unlinkSync(link.path);
        }
        for (const directory of entry.directories) {
          if (!this.safeStat(directory)?.isDirectory()) throw new Error('Directory changed; scan again');
          fs.rmdirSync(directory);
        }
      } catch (error) { errors.push({ path: entry.path, error: error.message }); }
    }
    return { bytes, files, skipped, errors };
  }
}

module.exports = { StorageCleanup, PROTECTION_MS };
