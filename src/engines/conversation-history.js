'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID, createHash } = require('node:crypto');
const { writeText } = require('../shared/json-store');
const { openSync, appendText, retryOpen } = require('../shared/file-open');
const { INLINE_CHARS, projectRow, isStreamingToolRow } = require('./tool-history');
const { addReply } = require('../shared/composer-usage');

// The JSONL remains authoritative. This disposable index contains offsets and
// cumulative statistics, never message bodies. Fixed-size records allow paging
// without loading an entire conversation's index into the heap.
const HEADER = 4096, RECORD = 80, BLOCK = RECORD * 512, READ = 128 * 1024;
const VERSION = 7;
const REFERENCE_IDS = /[a-f0-9]{64}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gi;
const FLAGS = { public: 1, visible: 2, remote: 4, user: 8, summary: 16, preview: 32, sequence: 64, tool: 128, file: 256, metrics: 512 };
const signature = stat => stat ? [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':') : 'missing';
const tokens = text => {
  const value = String(text || '');
  let dense = 0;
  for (const char of value) if (char.codePointAt(0) > 127) dense++;
  return (value.length - dense) / 3 + dense;
};
const contextRow = row => !(row.role === 'assistant' && !row.runResult && /^Context recovery failed: /u.test(String(row.text || '')))
  && !(row.runResult && (!row.text || row.text === row.runResult.result)) && !isStreamingToolRow(row);
function stat(file) { try { return fs.statSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function checksum(buffer, offset = 0) {
  let hash = 2166136261;
  for (let i = 0; i < RECORD; i += 4) if (i !== 60) hash = Math.imul(hash ^ buffer.readUInt32LE(offset + i), 16777619);
  return hash >>> 0;
}
function collectReferenceIds(value, found) {
  const pending = [value];
  while (pending.length) {
    const current = pending.pop();
    if (typeof current === 'string') {
      for (const match of current.matchAll(REFERENCE_IDS)) found.add(match[0].toLowerCase());
    } else if (Array.isArray(current)) for (const item of current) pending.push(item);
    else if (current && typeof current === 'object') {
      for (const [key, item] of Object.entries(current)) pending.push(key, item);
    }
  }
}
function readAt(fd, size, offset) {
  const buffer = Buffer.alloc(size);
  for (let used = 0; used < size;) {
    const n = fs.readSync(fd, buffer, used, size - used, offset + used);
    if (!n) throw new Error('Conversation history changed while reading');
    used += n;
  }
  return buffer;
}
function writeAt(fd, buffer, offset) {
  for (let used = 0; used < buffer.length;) {
    const n = fs.writeSync(fd, buffer, used, buffer.length - used, offset + used);
    if (!n) throw new Error('Could not write the conversation history index');
    used += n;
  }
}
function unpack(buffer, offset = 0) {
  return { offset: buffer.readDoubleLE(offset), length: buffer.readDoubleLE(offset + 8), seq: buffer.readDoubleLE(offset + 16),
    total: buffer.readDoubleLE(offset + 24), userSeq: buffer.readDoubleLE(offset + 32), userAt: buffer.readDoubleLE(offset + 40),
    maxSeq: buffer.readDoubleLE(offset + 48), flags: buffer.readUInt32LE(offset + 56), cost: buffer.readDoubleLE(offset + 64), summaryIndex: buffer.readDoubleLE(offset + 72) };
}

class ConversationHistory {
  constructor(dir, { cacheBytes = 16 * 1024 * 1024, onCacheError = () => {} } = {}) {
    this.dir = path.resolve(dir); this.indexDir = path.join(this.dir, '.history-index');
    this.limit = cacheBytes; this.used = 0; this.cache = new Map(); this.temporary = new Set(); this.tempById = new Map(); this.onCacheError = onCacheError;
    this.metrics = { historyBytes: 0, indexBytes: 0, parsedRows: 0, rebuilds: 0, appends: 0 };
  }
  // Space cleanup only needs a committed index whose header, size and source
  // identity are valid. It must not build an index or parse a transcript merely
  // to prove that no attachment reference exists.
  cachedReferenceIds(id) {
    const state = this.cachedReferenceState(id);
    return state?.ids || null;
  }
  cachedReferenceState(id) {
    let value;
    try { value = this.readIndex(id); }
    catch { return null; }
    try { if (value.source !== signature(stat(this.file(id)))) return null; }
    catch { return null; }
    const file = value.index + '.refs.json';
    let saved;
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { return null; }
    if (saved?.version !== 1 || saved.id !== id || saved.generation !== value.generation
      || !Number.isSafeInteger(saved.count) || saved.count < 0 || saved.count > value.count
      || !Array.isArray(saved.ids) || !saved.ids.every(entry => typeof entry === 'string')) return null;
    const ids = new Set(saved.ids);
    if (saved.count !== value.count) {
      const sourceFd = openSync(this.file(id), 'r');
      let indexFd;
      try {
        indexFd = openSync(value.index, 'r');
        for (let index = saved.count; index < value.count; index++) {
          const indexed = readAt(indexFd, RECORD, HEADER + index * RECORD);
          if (checksum(indexed) !== indexed.readUInt32LE(60)) throw new Error('Invalid conversation index record');
          const record = unpack(indexed), data = readAt(sourceFd, record.length, record.offset);
          this.metrics.historyBytes += data.length; this.metrics.parsedRows++;
          collectReferenceIds(JSON.parse(data.toString('utf8')), ids);
        }
      } finally {
        if (indexFd !== undefined) fs.closeSync(indexFd);
        fs.closeSync(sourceFd);
      }
    }
    let current;
    try { current = this.readIndex(id); }
    catch { return null; }
    if (current.generation !== value.generation || current.count !== value.count || current.source !== value.source) return null;
    return { ids };
  }
  file(id) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid conversation ID');
    return path.join(this.dir, id + '.jsonl');
  }
  index(id) { this.file(id); return path.join(this.indexDir, id + '.idx'); }
  checkIndex(file, parentOnly = false) {
    const parent = fs.lstatSync(path.dirname(file));
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw Object.assign(new Error('History cache directory is unavailable'), { code: 'EACCES' });
    if (!parentOnly) {
      const entry = fs.lstatSync(file);
      if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1)
        throw Object.assign(new Error('History cache file is unavailable'), { code: 'EACCES' });
    }
  }
  get(key) {
    const entry = this.cache.get(key);
    if (!entry) return;
    this.cache.delete(key); this.cache.set(key, entry); return entry.value;
  }
  put(key, value, bytes) {
    this.drop(key);
    if (bytes > this.limit) return value;
    this.cache.set(key, { value, bytes }); this.used += bytes;
    while (this.used > this.limit) this.drop(this.cache.keys().next().value);
    return value;
  }
  drop(key) { const entry = this.cache.get(key); if (entry) { this.used -= entry.bytes; this.cache.delete(key); } }
  forget(id) {
    for (const key of this.cache.keys()) if (key.startsWith(id + ':')) this.drop(key);
  }
  empty(id, source) {
    return { version: VERSION, id, generation: randomUUID(), source: signature(source), size: source?.size || 0, count: 0, total: 0,
      userSeq: 0, userAt: 0, maxSeq: 0, lastSeq: 0, lastSummary: -1, hasFiles: false, ordered: true, tail: null, repaired: false,
      composer: {} };
  }
  header(fd, value) {
    const { index, indexStamp, ...saved } = value;
    const text = Buffer.from(JSON.stringify({ ...saved, checksum: digest(saved) }));
    if (text.length >= HEADER) throw new Error('Conversation index header is too large');
    const buffer = Buffer.alloc(HEADER); text.copy(buffer); writeAt(fd, buffer, 0);
  }
  readIndex(id) {
    const index = this.index(id);
    this.checkIndex(index);
    const fd = openSync(index, 'r');
    try {
      const buffer = readAt(fd, HEADER, 0); this.metrics.indexBytes += HEADER;
      const { checksum: expected, ...value } = JSON.parse(buffer.subarray(0, buffer.indexOf(0)).toString('utf8'));
      if (expected !== digest(value)) throw new Error('Invalid index header checksum');
      const info = fs.fstatSync(fd);
      if (info.size !== HEADER + value.count * RECORD) throw new Error('Invalid index size');
      if (value.version !== VERSION || value.id !== id || !Number.isSafeInteger(value.count) || value.count < 0
        || !/^[a-f0-9-]{36}$/.test(value.generation)) throw new Error('Invalid index header');
      return { ...value, index, indexStamp: signature(info) };
    } finally { fs.closeSync(fd); }
  }
  pruneToolProjections(value, previousGeneration) {
    let dir;
    try {
      // A committed index invalidates prior readers before their next row.
      // Unknown recent generations may belong to an in-progress writer.
      this.checkIndex(value.index);
      if (signature(stat(value.index)) !== value.indexStamp) return;
      dir = fs.opendirSync(this.indexDir);
      for (let entry; (entry = dir.readSync());) {
        const prefix = value.id + '.idx.';
        if (!entry.name.startsWith(prefix)) continue;
        const match = /^([a-f0-9-]{36})\.(\d+)\.tool$/.exec(entry.name.slice(prefix.length));
        if (!match || match[1] === value.generation) continue;
        const file = path.join(this.indexDir, entry.name), info = fs.lstatSync(file);
        if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) continue;
        if (match[1] !== previousGeneration && info.mtimeMs > Date.now() - 86400000) continue;
        if (signature(stat(value.index)) !== value.indexStamp) break;
        fs.unlinkSync(file);
      }
    } catch (error) { if (error.code !== 'ENOENT') this.report(error); }
    finally { dir?.closeSync(); }
  }
  ensure(id) {
    const source = stat(this.file(id)), stamp = signature(source);
    const cached = this.get(id + ':meta');
    if (cached?.source === stamp && (!cached.count || signature(stat(cached.index)) === cached.indexStamp)) return cached;
    if (cached) this.forget(id);
    if (!source?.size) return this.put(id + ':meta', { ...this.empty(id, source), index: this.index(id) }, HEADER);
    try {
      const value = this.readIndex(id);
      if (value.source === stamp) {
        this.pruneToolProjections(value);
        return this.put(id + ':meta', value, HEADER);
      }
    } catch (error) { if (!['ENOENT'].includes(error.code)) this.report(error); }
    return this.rebuild(id);
  }
  report(error) { try { this.onCacheError(error); } catch {} }
  // Only an unterminated invalid tail is repairable. An invalid complete line
  // remains an error, and the original torn file is retained before truncation.
  scan(id, consume, start = 0, repair = true) {
    const file = this.file(id), before = stat(file);
    if (!before) return { source: null, tail: null, repaired: false };
    const fd = openSync(file, 'r'), chunk = Buffer.alloc(READ);
    let position = start, lineStart = start, parts = [], length = 0, tail = null, repaired = false;
    const line = (end, complete) => {
      if (!length) { parts = []; return; }
      const buffer = parts.length === 1 ? parts[0] : Buffer.concat(parts, length);
      let row;
      try { row = JSON.parse(buffer.toString('utf8')); this.metrics.parsedRows++; }
      catch (error) {
        if (complete || !repair) throw Object.assign(new Error('Conversation history is damaged: ' + id), { historyDamage: true });
        // Check the opened file and pathname still describe the same source.
        if (signature(fs.fstatSync(fd)) !== signature(before) || signature(stat(file)) !== signature(before))
          throw new Error('Conversation history changed while reading');
        fs.copyFileSync(file, file + '.torn-' + Date.now()); fs.truncateSync(file, lineStart); repaired = true;
        return;
      }
      consume(row, lineStart, end - lineStart, buffer);
      if (!complete) tail = lineStart;
      parts = []; length = 0;
    };
    try {
      while (position < before.size) {
        const n = fs.readSync(fd, chunk, 0, Math.min(READ, before.size - position), position);
        if (!n) throw new Error('Conversation history changed while reading');
        this.metrics.historyBytes += n;
        let from = 0, end;
        while ((end = chunk.indexOf(10, from)) !== -1 && end < n) {
          if (end > from) { parts.push(Buffer.from(chunk.subarray(from, end))); length += end - from; }
          line(position + end, true); lineStart = position + end + 1; from = end + 1;
        }
        if (from < n) { parts.push(Buffer.from(chunk.subarray(from, n))); length += n - from; }
        position += n;
      }
      if (length) line(position, false);
      const after = stat(file);
      if (!repaired && signature(after) !== signature(before)) throw new Error('Conversation history changed while reading');
      return { source: after, tail, repaired };
    } finally { fs.closeSync(fd); }
  }
  add(fd, value, original, offset, length) {
    if (original == null) throw Object.assign(new Error('Conversation history is damaged: ' + value.id), { historyDamage: true });
    const row = { ...original }; delete row.previousAttempt;
    if (row.role === 'revision') {
      let found = -1;
      const read = i => {
        const buffer = readAt(fd, RECORD, HEADER + i * RECORD);
        if (checksum(buffer) !== buffer.readUInt32LE(60)) throw new Error('Invalid conversation index record');
        return unpack(buffer);
      };
      if (value.ordered && Number.isFinite(row.replacesSeq)) {
        let left = 0, right = value.count;
        while (left < right) { const mid = (left + right) >>> 1;
          if (read(mid).seq < row.replacesSeq) left = mid + 1; else right = mid; }
        if (left < value.count) { const record = read(left); if (record.flags & FLAGS.user && record.seq === row.replacesSeq) found = left; }
      } else for (let i = 0; i < value.count; i++) {
        const record = read(i);
        if (record.flags & FLAGS.user && record.seq === row.replacesSeq) { found = i; break; }
      }
      if (found < 0) throw Object.assign(new Error('Conversation revision target is missing: ' + value.id), { historyDamage: true });
      // Camellia edits the last public user message. Imported journals can
      // replace an older one; for those use the surviving index records.
      value.composer = row.replacesSeq === value.userSeq ? value.beforeUser ?? null : null;
      value.count = found; row.role = 'user';
      const previous = found ? read(found - 1) : null;
      Object.assign(value, { total: previous?.total || 0, userSeq: previous?.userSeq || 0, userAt: previous?.userAt || 0,
        maxSeq: previous?.maxSeq || 0, lastSeq: previous?.seq || 0, lastSummary: previous?.summaryIndex ?? -1 });
    }
    const seq = Number.isFinite(row.seq) ? row.seq : 0;
    if (!Number.isFinite(row.seq) || value.count && seq <= value.lastSeq) value.ordered = false;
    let flags = Number.isFinite(row.seq) ? FLAGS.sequence : 0;
    if (row.role === 'user') flags |= FLAGS.user;
    if (row.role === 'tool') flags |= FLAGS.tool;
    const streamingTool = isStreamingToolRow(row);
    if (!row.internal) {
      if (row.role === 'user') value.beforeUser = value.composer;
      if (row.role === 'assistant' && (row.usage || row.lastCallUsage || row.turnMetrics?.speedStats)) {
        flags |= FLAGS.metrics;
        if (value.composer) value.composer = addReply(value.composer, row);
      }
      if (!streamingTool) flags |= FLAGS.public;
      if (['user', 'assistant', 'notice'].includes(row.role)) flags |= FLAGS.visible;
      if (!streamingTool && ['user', 'assistant', 'notice', 'tool'].includes(row.role)) flags |= FLAGS.remote;
      if (row.role === 'user') { value.userSeq = Math.max(value.userSeq, seq); value.userAt = Math.max(value.userAt, Number(row.at) || 0); }
      if (row.role === 'notice' && (row.file || row.compaction || /^(?:Context compacted|Markdown handoff:)\b/i.test(String(row.text || '')))) {
        flags |= FLAGS.summary; value.lastSummary = value.count;
      }
      if (row.role === 'user' && row.attachments?.length || row.role === 'assistant' && row.artifacts?.length) flags |= FLAGS.preview;
      if (row.file || row.attachments?.some(file => file.path || file.fullPath)) { flags |= FLAGS.file; value.hasFiles = true; }
    }
    const projected = this.projectToolRow(value, { offset, length }, row);
    const cost = seq > 0 && !row.internal && contextRow(row) ? tokens(projected.text) + 200 / 3 : 0;
    value.total += cost; value.maxSeq = Math.max(value.maxSeq, seq); value.lastSeq = seq;
    const buffer = Buffer.alloc(RECORD);
    [offset, length, seq, value.total, value.userSeq, value.userAt, value.maxSeq].forEach((n, i) => buffer.writeDoubleLE(n, i * 8));
    buffer.writeUInt32LE(flags, 56); buffer.writeDoubleLE(cost, 64);
    buffer.writeDoubleLE(value.lastSummary, 72);
    buffer.writeUInt32LE(checksum(buffer), 60);
    writeAt(fd, buffer, HEADER + value.count++ * RECORD);
  }
  rebuild(id, temporary = false) {
    let previousGeneration;
    try { previousGeneration = this.readIndex(id).generation; } catch {}
    this.forget(id); this.metrics.rebuilds++;
    const target = temporary ? path.join(os.tmpdir(), 'camellia-history-index-' + randomUUID()) : this.index(id);
    const pending = target + '.' + randomUUID() + '.tmp';
    let fd;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true }); this.checkIndex(target, true); fd = openSync(pending, 'wx+', 0o600);
      const value = this.empty(id, stat(this.file(id)));
      const scanned = this.scan(id, (row, offset, length) => this.add(fd, value, row, offset, length));
      value.source = signature(scanned.source); value.size = scanned.source?.size || 0;
      value.tail = scanned.tail; value.repaired = scanned.repaired;
      fs.ftruncateSync(fd, HEADER + value.count * RECORD); this.header(fd, value); fs.closeSync(fd); fd = undefined;
      fs.renameSync(pending, target);
      const old = this.tempById.get(id);
      if (old) { try { fs.unlinkSync(old); } catch {} this.temporary.delete(old); this.tempById.delete(id); }
      if (temporary) { this.temporary.add(target); this.tempById.set(id, target); }
      const committed = { ...value, index: target, indexStamp: signature(stat(target)) };
      this.pruneToolProjections(committed, previousGeneration);
      return this.put(id + ':meta', committed, HEADER);
    } catch (error) {
      if (fd !== undefined) fs.closeSync(fd);
      try { fs.unlinkSync(pending); } catch {}
      if (!temporary && !error.historyDamage && ['EACCES', 'EPERM', 'EROFS', 'ENOSPC'].includes(error.code)) {
        this.report(error); return this.rebuild(id, true);
      }
      throw error;
    }
  }
  compactStreaming(id) {
    const source = this.file(id), before = stat(source);
    if (!before?.size) return { changed: false, removedRows: 0, removedBytes: 0, sizeBefore: before?.size || 0, sizeAfter: before?.size || 0 };
    fs.mkdirSync(this.indexDir, { recursive: true });
    const index = this.index(id); this.checkIndex(index, true);
    const token = randomUUID(), pendingSource = source + '.stream-' + token + '.tmp', pendingIndex = index + '.' + token + '.tmp';
    let sourceFd, indexFd, committed = false;
    let previousGeneration;
    try { previousGeneration = this.readIndex(id).generation; } catch {}
    const value = this.empty(id, before), newline = Buffer.from('\n');
    let removedRows = 0, removedBytes = 0, offset = 0;
    try {
      sourceFd = openSync(pendingSource, 'wx+', 0o600); indexFd = openSync(pendingIndex, 'wx+', 0o600);
      const scanned = this.scan(id, (row, originalOffset, length, buffer) => {
        if (isStreamingToolRow(row)) { removedRows++; removedBytes += length + 1; return; }
        writeAt(sourceFd, buffer, offset); writeAt(sourceFd, newline, offset + length);
        this.add(indexFd, value, row, offset, length);
        offset += length + 1;
      }, 0, false);
      if (!removedRows) return { changed: false, removedRows: 0, removedBytes: 0, sizeBefore: before.size, sizeAfter: before.size };
      if (signature(stat(source)) !== signature(before)) throw new Error('Conversation history changed while compacting');
      fs.ftruncateSync(sourceFd, offset); fs.fsyncSync(sourceFd); fs.closeSync(sourceFd); sourceFd = undefined;
      fs.ftruncateSync(indexFd, HEADER + value.count * RECORD);
      const backup = source + '.pre-stream-compact-' + Date.now() + '-' + token;
      fs.copyFileSync(source, backup, fs.constants.COPYFILE_EXCL);
      if (signature(stat(source)) !== signature(before)) throw new Error('Conversation history changed while compacting');
      fs.renameSync(pendingSource, source);
      const after = stat(source);
      value.source = signature(after); value.size = after.size; value.tail = null; value.repaired = scanned.repaired;
      this.header(indexFd, value); fs.fsyncSync(indexFd); fs.closeSync(indexFd); indexFd = undefined;
      fs.renameSync(pendingIndex, index);
      const result = { ...value, index, indexStamp: signature(stat(index)) };
      this.forget(id); this.put(id + ':meta', result, HEADER);
      this.pruneToolProjections(result, previousGeneration);
      committed = true;
      return { changed: true, removedRows, removedBytes, sizeBefore: before.size, sizeAfter: after.size, backup };
    } finally {
      if (sourceFd !== undefined) fs.closeSync(sourceFd);
      if (indexFd !== undefined) fs.closeSync(indexFd);
      if (!committed) {
        try { fs.unlinkSync(pendingSource); } catch {}
        try { fs.unlinkSync(pendingIndex); } catch {}
      }
    }
  }
  append(id, row) { this.appendAll(id, [row]); }
  appendAll(id, rows) {
    if (!rows.length) return;
    const value = this.ensure(id), file = this.file(id), before = stat(file);
    const serialized = rows.map(row => JSON.stringify(row));
    appendText(file, serialized.join('\n') + '\n');
    this.metrics.appends += rows.length;
    // Index writes are disposable; their failure cannot turn an already saved
    // user message or reply into a failed conversation commit.
    try {
      if (value.tail !== null || signature(before) !== value.source) { this.rebuild(id); return; }
      if (!stat(value.index)) { this.rebuild(id); return; }
      this.checkIndex(value.index);
      const fd = openSync(value.index, 'r+');
      const previousCount = value.count, previousGeneration = value.generation;
      let revised = false;
      try {
        let offset = before?.size || 0;
        for (let i = 0; i < rows.length; i++) {
          const length = Buffer.byteLength(serialized[i]);
          this.add(fd, value, rows[i], offset, length);
          offset += length + 1;
          if (rows[i].role === 'revision') revised = true;
        }
        if (revised) { this.forget(id); value.generation = randomUUID(); }
        const source = stat(file); value.source = signature(source); value.size = source.size;
        fs.ftruncateSync(fd, HEADER + value.count * RECORD); this.header(fd, value);
        value.indexStamp = signature(fs.fstatSync(fd));
      } finally { fs.closeSync(fd); }
      const changedBlock = Math.floor(Math.min(previousCount, value.count - 1) / 512);
      for (const key of this.cache.keys()) if (key.startsWith(id + ':index:') && Number(key.split(':').at(-1)) >= changedBlock) this.drop(key);
      this.put(id + ':meta', value, HEADER);
      if (revised) this.pruneToolProjections(value, previousGeneration);
    } catch (error) { this.forget(id); this.report(error); }
  }
  // Replace the JSONL atomically from a caller-supplied row list. The old
  // conversation and index are never edited in place: an interrupted rewrite
  // leaves the original transcript readable, and readers holding the previous
  // generation fail instead of mixing old and new rows.
  replace(id, rows) {
    if (!Array.isArray(rows)) throw new TypeError('History rows are required');
    const source = this.file(id), index = this.index(id);
    fs.mkdirSync(this.indexDir, { recursive: true });
    this.checkIndex(index, true);
    const token = randomUUID(), pendingSource = source + '.replace-' + token, pendingIndex = index + '.replace-' + token;
    const previousGeneration = this.ensure(id).generation;
    const value = this.empty(id, null), newline = Buffer.from('\n');
    let sourceFd, indexFd, committed = false;
    try {
      sourceFd = openSync(pendingSource, 'wx+', 0o600); indexFd = openSync(pendingIndex, 'wx+', 0o600);
      let offset = 0;
      for (const row of rows) {
        const buffer = Buffer.from(JSON.stringify(row));
        writeAt(sourceFd, buffer, offset); writeAt(sourceFd, newline, offset + buffer.length);
        this.add(indexFd, value, row, offset, buffer.length);
        offset += buffer.length + 1;
      }
      fs.fsyncSync(sourceFd); fs.closeSync(sourceFd); sourceFd = undefined;
      fs.renameSync(pendingSource, source);
      this.forget(id);
      try {
        const after = stat(source);
        value.source = signature(after); value.size = after.size; value.tail = null; value.repaired = false;
        fs.ftruncateSync(indexFd, HEADER + value.count * RECORD);
        this.header(indexFd, value); fs.fsyncSync(indexFd); fs.closeSync(indexFd); indexFd = undefined;
        fs.renameSync(pendingIndex, index);
        const result = { ...value, index, indexStamp: signature(stat(index)) };
        this.put(id + ':meta', result, HEADER);
        this.pruneToolProjections(result, previousGeneration);
        committed = true;
      } catch (error) { this.report(error); }
    } finally {
      if (sourceFd !== undefined) fs.closeSync(sourceFd);
      if (indexFd !== undefined) fs.closeSync(indexFd);
      if (!committed) {
        try { fs.unlinkSync(pendingSource); } catch {}
        try { fs.unlinkSync(pendingIndex); } catch {}
      }
    }
  }
  record(value, i, rebuilt = false) {
    const block = Math.floor(i / 512), key = value.id + ':index:' + value.generation + ':' + block;
    let buffer = this.get(key);
    if (!buffer) {
      const fd = openSync(value.index, 'r');
      try { buffer = readAt(fd, Math.min(BLOCK, (value.count - block * 512) * RECORD), HEADER + block * BLOCK); }
      finally { fs.closeSync(fd); }
      this.metrics.indexBytes += buffer.length; this.put(key, buffer, buffer.length);
    }
    const offset = (i % 512) * RECORD;
    if (checksum(buffer, offset) !== buffer.readUInt32LE(offset + 60)) {
      if (rebuilt) throw new Error('Invalid conversation index record');
      Object.assign(value, this.rebuild(value.id)); return this.record(value, i, true);
    }
    return unpack(buffer, offset);
  }
  row(value, record, readSource) {
    const key = value.id + ':row:' + value.generation + ':' + record.offset;
    let row = this.get(key);
    if (!row) {
      // Legacy JSONL files remain unchanged. Their oversized tool rows have a
      // small disposable projection, generated once while indexing. A restart
      // or cache eviction must not parse the original 70 MB diff again.
      if (record.flags & FLAGS.tool && record.length > INLINE_CHARS) {
        try {
          const file = this.toolProjectionFile(value, record);
          this.checkIndex(file);
          if (stat(file).size > 1024 * 1024) throw new Error('Tool preview cache is too large');
          const text = retryOpen(() => fs.readFileSync(file, 'utf8'));
          const saved = JSON.parse(text);
          if (saved.checksum !== digest(saved.row) || saved.row.role !== 'tool' || saved.row.seq !== record.seq)
            throw new Error('Invalid tool preview cache');
          row = saved.row; this.metrics.indexBytes += Buffer.byteLength(text);
        } catch (error) { if (error.code !== 'ENOENT') this.report(error); }
      }
      if (!row) {
        let buffer;
        if (readSource) buffer = readSource(record);
        else {
          const fd = openSync(this.file(value.id), 'r');
          try {
            if (signature(fs.fstatSync(fd)) !== value.source) throw new Error('Conversation history changed while reading');
            buffer = readAt(fd, record.length, record.offset);
            if (signature(fs.fstatSync(fd)) !== value.source) throw new Error('Conversation history changed while reading');
          } finally { fs.closeSync(fd); }
        }
        this.metrics.historyBytes += buffer.length; this.metrics.parsedRows++;
        row = JSON.parse(buffer.toString('utf8')); delete row.previousAttempt;
        if (row.role === 'revision') row.role = 'user';
        row = this.projectToolRow(value, record, row);
      }
      // Charge conservatively for decoded strings, object overhead and clones
      // retained in the cache. Oversized individual rows are read on demand.
      this.put(key, row, Buffer.byteLength(JSON.stringify(row)) * 3 + 512);
    }
    return structuredClone(row);
  }
  toolProjectionFile(value, record) {
    return this.index(value.id) + '.' + value.generation + '.' + record.offset + '.tool';
  }
  projectToolRow(value, record, row) {
    const projected = projectRow(row, { path: this.file(value.id), offset: record.offset, length: record.length });
    if (projected !== row) {
      delete projected.previousAttempt;
      try {
        const file = this.toolProjectionFile(value, record);
        this.checkIndex(file, true);
        writeText(file, JSON.stringify({ row: projected, checksum: digest(projected) }));
      } catch (error) { this.report(error); }
    }
    return projected;
  }
  *iterate(id, { after = -Infinity, before = Infinity, mask = 0, reverse = false, snapshot = false, raw = false } = {}) {
    let value = this.ensure(id);
    // Deletion needs paths, not message text. Most conversations have no file
    // references at all, so their index records need not be visited either.
    // Revisions may leave hasFiles true; the effective records remain decisive.
    if (mask === FLAGS.file && !value.hasFiles) return;
    let low = 0, high = value.count;
    if (value.ordered) {
      const boundary = (seq, inclusive) => {
        let left = 0, right = value.count;
        while (left < right) { const mid = Math.floor((left + right) / 2), n = this.record(value, mid).seq;
          if (inclusive ? n <= seq : n < seq) left = mid + 1; else right = mid; }
        return left;
      };
      if (Number.isFinite(after)) low = boundary(after, true);
      if (Number.isFinite(before)) high = boundary(before, false);
    }
    const generation = value.generation;
    let fd;
    // Summary readers keep the original record range across awaits. Appending
    // internal replies preserves the generation; edits and replacements do not.
    const unchanged = () => snapshot ? this.ensure(id).generation === generation
      : signature(fs.fstatSync(fd)) === value.source && signature(stat(this.file(id))) === value.source;
    const readSource = record => {
      if (fd === undefined) {
        fd = openSync(this.file(id), 'r');
        if (!unchanged()) throw new Error('Conversation history changed while reading');
      }
      return readAt(fd, record.length, record.offset);
    };
    try {
      for (let i = reverse ? high - 1 : low; reverse ? i >= low : i < high; i += reverse ? -1 : 1) {
        if (snapshot) {
          value = this.ensure(id);
          if (value.generation !== generation) throw new Error('Conversation history changed while reading');
        }
        const record = this.record(value, i);
        if ((!mask || record.flags & mask) && (record.flags & FLAGS.sequence || after === -Infinity && before === Infinity)
          && record.seq > after && record.seq < before) {
          let row;
          if (raw) {
            const buffer = readSource(record);
            this.metrics.historyBytes += buffer.length; this.metrics.parsedRows++;
            row = JSON.parse(buffer.toString('utf8'));
          } else row = this.row(value, record, readSource);
          if (snapshot) Object.defineProperty(row, 'historyIndex', { value: i });
          yield row;
        }
      }
    } finally {
      if (fd !== undefined) {
        let valid;
        try { valid = unchanged(); }
        finally { fs.closeSync(fd); }
        if (!valid) throw new Error('Conversation history changed while reading');
      }
    }
  }
  rows(id, options) { return [...this.iterate(id, options)]; }
  composerMetrics(id) {
    const state = this.ensure(id).composer;
    if (state) return structuredClone(state);
    return this.projection(id, 'composer', () => {
      let summary = {};
      for (const row of this.iterate(id, { mask: FLAGS.metrics })) summary = addReply(summary, row);
      return summary;
    });
  }
  projection(id, key, build) {
    const info = this.ensure(id), name = id + ':projection:' + info.source + ':' + key;
    let result = this.get(name);
    if (result === undefined) {
      result = build(); this.put(name, result, Buffer.byteLength(JSON.stringify(result)) * 3 + 1024);
    }
    return structuredClone(result);
  }
  page(id, { before = Infinity, limit = 200, mask = FLAGS.visible } = {}) {
    const rows = [];
    for (const row of this.iterate(id, { before, mask, reverse: true })) {
      if (rows.length === limit) { const nextBefore = rows[rows.length - 1]?.seq ?? null; return { rows: rows.reverse(), nextBefore }; }
      rows.push(row);
    }
    return { rows: rows.reverse(), nextBefore: null };
  }
  summary(id, before = Infinity, contextOnly = false) {
    const value = this.ensure(id);
    for (let i = value.lastSummary; i >= 0;) {
      const record = this.record(value, i);
      if (record.seq < before && (record.flags & FLAGS.sequence || before === Infinity)) {
        const row = this.row(value, record);
        if (typeof row.file === 'string' && row.file && fs.existsSync(row.file) && (!contextOnly || contextRow(row))) return row;
      }
      i = i ? this.record(value, i - 1).summaryIndex : -1;
    }
    return null;
  }
  summaries(id, { before = Infinity, limit = Infinity } = {}) {
    const value = this.ensure(id), rows = [];
    const max = Math.max(0, Number.isFinite(limit) ? limit : Infinity);
    for (let i = value.lastSummary; i >= 0 && rows.length < max;) {
      const record = this.record(value, i);
      if (record.seq < before && (record.flags & FLAGS.sequence || before === Infinity)) {
        const row = this.row(value, record);
        rows.push(row);
      }
      i = i ? this.record(value, i - 1).summaryIndex : -1;
    }
    return rows;
  }
  estimateRange(id, { after = -Infinity, before = Infinity } = {}) {
    const value = this.ensure(id);
    if (value.ordered) {
      const boundary = (seq, inclusive) => {
        let left = 0, right = value.count;
        while (left < right) { const mid = (left + right) >>> 1, n = this.record(value, mid).seq;
          if (inclusive ? n <= seq : n < seq) left = mid + 1; else right = mid; }
        return left;
      };
      const low = boundary(after, true), high = boundary(before, false);
      const total = index => index ? this.record(value, index - 1).total : 0;
      return Math.max(0, total(high) - total(low));
    }
    let cost = 0;
    for (let i = 0; i < value.count; i++) { const row = this.record(value, i); if (row.seq > after && row.seq < before) cost += row.cost; }
    return cost;
  }
  estimate(id) {
    const value = this.ensure(id), summary = this.summary(id, Infinity, true);
    if (!summary) return value.total;
    const remaining = this.estimateRange(id, { after: summary.seq });
    const source = stat(summary.file), key = id + ':summary:' + summary.file + ':' + signature(source);
    let cost = this.get(key);
    if (cost === undefined) { const text = fs.readFileSync(summary.file, 'utf8'); cost = tokens(text); this.put(key, cost, 256); }
    return cost + remaining;
  }
  referenceIds(id, { existingOnly = false } = {}) {
    let value;
    if (existingOnly) {
      try {
        value = this.readIndex(id);
        if (value.source !== signature(stat(this.file(id)))) return null;
      } catch { return null; }
    } else value = this.ensure(id);
    const file = value.index + '.refs.json';
    let saved;
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') this.report(error); }
    const incremental = saved?.version === 1 && saved.id === id && saved.generation === value.generation
      && Number.isSafeInteger(saved.count) && saved.count >= 0 && saved.count <= value.count
      && Array.isArray(saved.ids) && saved.ids.every(id => typeof id === 'string');
    const ids = new Set(incremental ? saved.ids : []);
    if (incremental) {
      const sourceFd = openSync(this.file(id), 'r');
      let indexFd;
      try {
        indexFd = openSync(value.index, 'r');
        for (let i = saved.count; i < value.count; i++) {
          const indexed = readAt(indexFd, RECORD, HEADER + i * RECORD);
          if (checksum(indexed) !== indexed.readUInt32LE(60)) throw new Error('Invalid conversation index record');
          const record = unpack(indexed), buffer = readAt(sourceFd, record.length, record.offset);
          this.metrics.historyBytes += buffer.length; this.metrics.parsedRows++;
          collectReferenceIds(JSON.parse(buffer.toString('utf8')), ids);
        }
      } finally {
        if (indexFd !== undefined) fs.closeSync(indexFd);
        fs.closeSync(sourceFd);
      }
    } else this.scan(id, row => collectReferenceIds(row, ids), 0, false);
    let current;
    if (existingOnly) {
      try { current = this.readIndex(id); } catch { return null; }
    } else current = this.ensure(id);
    if (current.generation !== value.generation || current.count !== value.count || current.source !== value.source)
      if (existingOnly) return null;
      else throw new Error('Conversation history changed while indexing references');
    writeText(file, JSON.stringify({ version: 1, id, generation: value.generation, count: value.count, ids: [...ids].sort() }));
    return ids;
  }
  remove(id) {
    this.forget(id);
    const temporary = this.tempById.get(id);
    if (temporary) { try { fs.unlinkSync(temporary); } catch {} this.temporary.delete(temporary); this.tempById.delete(id); }
    try { fs.unlinkSync(this.index(id)); } catch (error) { if (error.code !== 'ENOENT') this.report(error); }
    try { fs.unlinkSync(this.index(id) + '.refs.json'); } catch (error) { if (error.code !== 'ENOENT') this.report(error); }
    try {
      for (const name of fs.readdirSync(this.indexDir))
        if (name.startsWith(id + '.idx.') && /^[a-f0-9-]{36}\.\d+\.tool$/.test(name.slice(id.length + 5)))
          fs.unlinkSync(path.join(this.indexDir, name));
    } catch (error) { if (error.code !== 'ENOENT') this.report(error); }
  }
  async removeAsync(id, indexNames) {
    this.forget(id);
    const temporary = this.tempById.get(id);
    if (temporary) {
      try { await fs.promises.unlink(temporary); } catch {}
      this.temporary.delete(temporary); this.tempById.delete(id);
    }
    try { await fs.promises.unlink(this.index(id)); } catch (error) { if (error.code !== 'ENOENT') this.report(error); }
    try { await fs.promises.unlink(this.index(id) + '.refs.json'); } catch (error) { if (error.code !== 'ENOENT') this.report(error); }
    try {
      const prefix = id + '.idx.';
      const names = indexNames || await fs.promises.readdir(this.indexDir);
      for (const name of names)
        if (name.startsWith(prefix) && /^[a-f0-9-]{36}\.\d+\.tool$/.test(name.slice(prefix.length)))
          await fs.promises.unlink(path.join(this.indexDir, name));
    } catch (error) { if (error.code !== 'ENOENT') this.report(error); }
  }
  close() {
    for (const file of this.temporary) { try { fs.unlinkSync(file); } catch {} }
    this.temporary.clear(); this.tempById.clear(); this.cache.clear(); this.used = 0;
  }
}

module.exports = { ConversationHistory, FLAGS, contextRow, tokens };
