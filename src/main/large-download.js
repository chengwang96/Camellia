'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { createDownloadConnection } = require('./download-network');

const MIB = 1024 * 1024;
const DEFAULT_THRESHOLD = 16 * MIB;
const DEFAULT_SEGMENT_SIZE = 32 * MIB;
const DEFAULT_DOWNLOAD_TIMEOUT = 2 * 60 * 60 * 1000;
const DEFAULT_SEGMENT_TIMEOUT = 20 * 60 * 1000;
const DEFAULT_ATTEMPTS = 3;

async function artifactInfo(connection, url) {
  try {
    const response = await connection.fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(30000) });
    const length = Number(response.headers.get('content-length'));
    const ranges = /\bbytes\b/i.test(response.headers.get('accept-ranges') || '');
    await response.body?.cancel();
    return { size: response.ok && Number.isSafeInteger(length) && length > 0 ? length : 0, ranges };
  } catch {
    return { size: 0, ranges: false };
  }
}

function ranges(size, segmentSize) {
  const out = [];
  for (let start = 0; start < size; start += segmentSize)
    out.push({ start, end: Math.min(size, start + segmentSize) - 1 });
  return out;
}

async function sha512File(file) {
  const hash = createHash('sha512');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function progress(report, label, total) {
  let lastReport = 0;
  return (bytes, force = false) => {
    const now = Date.now();
    if (!force && now - lastReport < 1000) return;
    lastReport = now;
    const suffix = total > 0 ? ` / ${Math.round(total / MIB)} MB` : '';
    report(`${label}… ${Math.round(bytes / MIB)} MB${suffix}`);
  };
}

async function downloadSingle({ connection, url, file, report, label, signal, attempts }) {
  const showProgress = progress(report, label, 0);
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await connection.fetch(url, { signal });
      if (!response.ok) {
        await response.body?.cancel();
        const error = new Error(`Download failed (HTTP ${response.status})`);
        error.retryable = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
        throw error;
      }
      const hash = createHash('sha512');
      let bytes = 0;
      await pipeline(Readable.fromWeb(response.body), new Transform({
        transform(chunk, _encoding, callback) {
          hash.update(chunk);
          bytes += chunk.length;
          showProgress(bytes);
          callback(null, chunk);
        },
      }), fs.createWriteStream(file));
      showProgress(bytes, true);
      return hash.digest('hex');
    } catch (error) {
      lastError = error;
      if (signal.aborted || error.retryable === false || attempt + 1 >= attempts) break;
      try { await delay(250 * (attempt + 1), null, { signal }); }
      catch { break; }
    }
  }
  throw lastError;
}

async function downloadSegments({ url, file, size, report, label,
  segmentSize, segmentTimeout, downloadTimeout, attempts, createSegmentConnection }) {
  const segments = ranges(size, segmentSize);
  const handle = await fs.promises.open(file, 'w');
  const fatal = new AbortController();
  const overall = AbortSignal.any([fatal.signal, AbortSignal.timeout(downloadTimeout)]);
  const written = new Map();
  let downloaded = 0;
  const showProgress = progress(report, label, size);
  try {
    await handle.truncate(size);
    const settled = await Promise.allSettled(segments.map(async (segment, index) => {
      let lastError;
      for (let attempt = 0; attempt < attempts; attempt++) {
        let segmentConnection;
        try {
          segmentConnection = createSegmentConnection();
          const signal = AbortSignal.any([overall, AbortSignal.timeout(segmentTimeout)]);
          const response = await segmentConnection.fetch(url, {
            headers: { range: `bytes=${segment.start}-${segment.end}`, 'accept-encoding': 'identity' },
            signal,
          });
          if (response.status !== 206) {
            await response.body?.cancel();
            const error = new Error(`Parallel download range failed (HTTP ${response.status})`);
            error.rangeUnsupported = response.status === 200;
            throw error;
          }
          const previous = written.get(index) || 0;
          if (previous) {
            written.set(index, 0);
            downloaded -= previous;
          }
          let position = segment.start;
          const reader = response.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value?.byteLength) continue;
            if (position + value.byteLength > segment.end + 1) throw new Error('Parallel download returned an oversized range');
            await handle.write(value, 0, value.byteLength, position);
            position += value.byteLength;
            written.set(index, (written.get(index) || 0) + value.byteLength);
            downloaded += value.byteLength;
            showProgress(downloaded);
          }
          if (position !== segment.end + 1) throw new Error('Parallel download returned an incomplete range');
          return;
        } catch (error) {
          lastError = error;
          if (error.rangeUnsupported || overall.aborted || attempt + 1 >= attempts) break;
          try { await delay(250 * (attempt + 1), null, { signal: overall }); }
          catch { break; }
        } finally {
          await segmentConnection?.close();
        }
      }
      fatal.abort(lastError);
      throw lastError;
    }));
    const failure = settled.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    await handle.sync();
    showProgress(downloaded, true);
  } finally {
    await handle.close();
  }
}

async function downloadLargeFile({ connection, url, file, expectedSha512, report = () => {},
  label = 'Downloading file', threshold = DEFAULT_THRESHOLD, segmentSize = DEFAULT_SEGMENT_SIZE,
  downloadTimeout = DEFAULT_DOWNLOAD_TIMEOUT, segmentTimeout = DEFAULT_SEGMENT_TIMEOUT,
  attempts = DEFAULT_ATTEMPTS, createSegmentConnection = () =>
    createDownloadConnection(undefined, connection.env || process.env) }) {
  const { size, ranges: rangeSupport } = await artifactInfo(connection, url);
  const signal = AbortSignal.timeout(downloadTimeout);
  let digest;
  if (size >= threshold && rangeSupport) {
    try {
      await downloadSegments({ url, file, size, report, label,
        segmentSize, segmentTimeout, downloadTimeout, attempts, createSegmentConnection });
      digest = await sha512File(file);
    } catch (error) {
      if (signal.aborted) throw error;
      report(`${label}: parallel download failed (${error.message}); retrying with one connection`);
    }
  }
  if (!digest) digest = await downloadSingle({ connection, url, file, report, label, signal, attempts });
  const actual = fs.statSync(file).size;
  if (size && actual !== size) throw new Error(`Downloaded file size changed (${actual} instead of ${size})`);
  if (digest !== expectedSha512.toLowerCase()) throw new Error('Antigravity CLI checksum mismatch');
  return { size: actual };
}

module.exports = { downloadLargeFile, sha512File };
