'use strict';

const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

// Keep the file identities in the worker between the scan and the final
// check. The main process still owns draft snapshots and authorizes removal.
async function inspectInWorker(input, signal, use, onProgress = null) {
  signal?.throwIfAborted();
  const worker = new Worker(__filename, { workerData: input, execArgv: [] });
  let pending, failure;
  const fail = error => {
    failure ||= error;
    pending?.reject(failure);
    pending = null;
  };
  const abort = () => { fail(signal.reason); };
  worker.on('error', fail);
  worker.on('exit', code => fail(new Error('Storage worker exited early (' + code + ')')));
  worker.on('message', message => {
    if (message?.progress) {
      try { onProgress?.(message.progress); } catch { /* Progress is best-effort. */ }
      return;
    }
    const { result, error } = message || {};
    if (error) fail(error);
    else {
      pending?.resolve(result);
      pending = null;
    }
  });
  signal?.addEventListener('abort', abort, { once: true });
  const receive = () => failure ? Promise.reject(failure) : new Promise((resolve, reject) => { pending = { resolve, reject }; });
  try {
    const result = await receive();
    return await use(result, () => {
      const reply = receive();
      if (!failure) worker.postMessage('verify');
      return reply;
    });
  } finally {
    signal?.removeEventListener('abort', abort);
    await worker.terminate();
  }
}

module.exports = { inspectInWorker };

if (!isMainThread && require.main === module) {
  async function prepare() {
    const { StorageCleanup } = require('./storage-cleanup');
    const { operation, references, options, dataDir, histories, conversations, liveOwners, active, now, maxVisited, metadata } = workerData;
    const cleanup = new StorageCleanup({ dataDir, histories, conversations: { items: new Map(conversations) },
      liveOwners: () => liveOwners, isActive: () => active, now: () => now, maxVisited, metadata: () => metadata,
      onProgress: update => parentPort.postMessage({ progress: update }) });
    const { verification = [], ...result } = operation === 'retention'
      ? await cleanup.retentionInventory() : await cleanup.inventory(references, options);
    let confirmation;
    parentPort.on('message', () => {
      try {
        if (options?.reviewed) confirmation ||= { started: performance.now(), offset: 0, total: 2 * verification.length };
        cleanup.verify(verification, false, confirmation);
        if (confirmation) confirmation.offset += verification.length;
        parentPort.postMessage({ result: true });
      } catch (error) { parentPort.postMessage({ error }); }
    });
    parentPort.postMessage({ result });
  }
  prepare().catch(error => parentPort.postMessage({ error }));
}
