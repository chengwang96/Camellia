'use strict';

const fs = require('node:fs');
const { StringDecoder } = require('node:string_decoder');
const { availableParallelism } = require('node:os');
const { Worker, parentPort, workerData } = require('node:worker_threads');
const { JsonReferenceScanner } = require('./json-reference-scanner');
const { referenceMatcher } = require('./reference-matcher');

const normalize = value => {
  const text = String(value).replace(/\\+/g, '/');
  return process.platform === 'win32' ? text.toLowerCase() : text;
};
const changed = file => new Error('Reference files changed; scan again', { cause: { file } });
const sourceKey = (stat, lines) => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, +lines].join(':');

async function readBatch(cleanup, sources, terms, report) {
  const matcher = referenceMatcher(terms), buffer = Buffer.alloc(64 * 1024), results = [];
  const yieldScan = async () => {
    await new Promise(resolve => setImmediate(resolve));
    cleanup.signal?.throwIfAborted();
  };
  let overlap = 0, scannedBytes = 0;
  for (const term of terms) overlap = Math.max(overlap, term.length - 1);
  for (const { file, root, stat: original, lines, json, volatile } of sources) {
    const current = cleanup.safeStat(file, root);
    if (volatile && !json && !current) {
      results.push({ file, hits: [], signature: null });
      scannedBytes += original.size;
      continue;
    }
    const stat = volatile && current?.isFile() ? current : original;
    if (!current?.isFile() || current.ino !== stat.ino || current.dev !== stat.dev) throw changed(file);
    const hits = new Set(), signature = sourceKey(stat, lines);
    if (json) matcher.inspect(normalize(JSON.stringify(cleanup.readReferenceJson(file, root))), hits);
    const descriptor = fs.openSync(file, 'r');
    try {
      const opened = fs.fstatSync(descriptor);
      if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw changed(file);
      const decoder = new StringDecoder('utf8');
      let tail = '', decodedTail = '', decodedBackslash = false, trailingBackslash = false;
      const scanner = lines && new JsonReferenceScanner((text, first, last) => {
        if (first) { decodedTail = ''; decodedBackslash = false; }
        const raw = decodedBackslash ? text.replace(/^\\+/, '') : text;
        if (text) decodedBackslash = text.endsWith('\\');
        const source = decodedTail + normalize(raw);
        matcher.inspect(source, hits);
        decodedTail = !last && overlap ? source.slice(-overlap) : '';
      });
      const consume = text => {
        const raw = trailingBackslash ? text.replace(/^\\+/, '') : text;
        if (text) trailingBackslash = text.endsWith('\\');
        const source = tail + normalize(raw);
        matcher.inspect(source, hits);
        tail = overlap ? source.slice(-overlap) : '';
        if (scanner) scanner.write(text);
      };
      let remaining = stat.size;
      let processed = 0;
      while (remaining > 0) {
        const bytes = fs.readSync(descriptor, buffer, 0, Math.min(buffer.length, remaining), null);
        if (!bytes) throw changed(file);
        consume(decoder.write(buffer.subarray(0, bytes)));
        remaining -= bytes;
        processed += bytes;
        scannedBytes += bytes;
        if (processed >= 4 * 1024 * 1024) {
          processed = 0;
          report({ scannedBytes, scannedFiles: results.length, file });
          await yieldScan();
        }
      }
      consume(decoder.end());
      if (scanner) scanner.end();
      const stable = !json && (!lines || stat.size >= 4096) && sourceKey(opened, lines) === signature
        && sourceKey(fs.fstatSync(descriptor), lines) === signature;
      results.push({ file, hits: [...hits], signature: stable ? signature : null });
    } finally { fs.closeSync(descriptor); }
    if (results.length % 32 === 0) {
      report({ scannedBytes, scannedFiles: results.length, file });
      await yieldScan();
    }
  }
  report({ scannedBytes, scannedFiles: results.length, file: '' });
  return results;
}

// Use bounded parallelism only inside the inventory worker on large cold
// reads. Never split one stream or its UTF-8, JSON or overlap state.
async function readSources(cleanup, sources, terms, report) {
  const total = sources.reduce((sum, source) => sum + source.stat.size, 0);
  const count = Math.min(4, availableParallelism() - 1, sources.length);
  if (!parentPort || count < 2 || total < 256 * 1024 ** 2 || terms.size > 30000)
    return readBatch(cleanup, sources, terms, report);
  const batches = Array.from({ length: count }, () => ({ bytes: 0, sources: [] }));
  for (const source of sources.sort((a, b) => b.stat.size - a.stat.size)) {
    const batch = batches.reduce((a, b) => a.bytes < b.bytes ? a : b);
    batch.bytes += source.stat.size;
    batch.sources.push(source);
  }
  const workers = [], updates = [];
  try {
    const lists = await Promise.all(batches.map((batch, i) => new Promise((resolve, reject) => {
      const worker = new Worker(__filename, { execArgv: [], workerData: {
        dataDir: cleanup.dataDir, sources: batch.sources, terms,
      } });
      workers.push(worker);
      worker.once('error', reject);
      worker.once('exit', code => reject(new Error('Reference reader exited early (' + code + ')')));
      worker.on('message', ({ progress, results, error }) => {
        if (error) return reject(error);
        if (results) return resolve(results);
        updates[i] = progress;
        report({ file: progress.file,
          scannedFiles: updates.reduce((sum, row) => sum + row.scannedFiles, 0),
          scannedBytes: updates.reduce((sum, row) => sum + row.scannedBytes, 0) });
      });
    })));
    return lists.flat();
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}

module.exports = { readSources, normalize, sourceKey };

if (parentPort && require.main === module) {
  const { StorageCleanup } = require('./storage-cleanup');
  const cleanup = new StorageCleanup({ dataDir: workerData.dataDir });
  readBatch(cleanup, workerData.sources, workerData.terms, progress => parentPort.postMessage({ progress }))
    .then(results => parentPort.postMessage({ results }), error => parentPort.postMessage({ error }));
}
