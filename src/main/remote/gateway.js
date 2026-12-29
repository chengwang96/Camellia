'use strict';

const http = require('node:http');
const https = require('node:https');
const { createHash, randomUUID, timingSafeEqual } = require('node:crypto');
const { fail } = require('./access');
const { isTailscaleIPv4 } = require('./tailscale');
const { isPrivateIPv4 } = require('./lan');
const { listArtifacts, openArtifact } = require('./artifacts');
const { visualizationDocument } = require('./visualizations');
const { readWorkspaceDirectory } = require('./workspace-browse');
const { pipeline } = require('node:stream/promises');
const { MAX_REQUEST } = require('./attachments');
const { withJsonReadSnapshot } = require('../../shared/json-store');
const { snapshotDelta } = require('./stream-delta');
const DOWNLOAD_GLOBAL_LIMIT = 32;
const DOWNLOAD_DEVICE_LIMIT = 8;

function number(value, fallback) {
  if (value === null) return fallback;
  if (!/^\d{1,12}$/.test(value) || !Number.isSafeInteger(Number(value))) fail(400, 'Invalid pagination cursor');
  return Number(value);
}
async function body(request, limit = 4096) {
  if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] || '')) fail(415, 'JSON body required');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) fail(413, 'Request too large');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail(400, 'Invalid JSON'); }
}

class RemoteGateway {
  constructor({ access, reader, commands, apiRoutes = null, desktopRestart = null, discussions = null, accountUsage = null, computerUse = null,
    validateHost = isTailscaleIPv4, lanAccess = null, computerId = '', computerName = '', tailnetTrust = null, transportInfo = null }) {
    Object.assign(this, { access, reader, commands, apiRoutes, desktopRestart, discussions, accountUsage, computerUse, validateHost,
      lanAccess, computerId, computerName: typeof computerName === 'function' ? computerName : () => computerName, tailnetTrust, transportInfo });
    this.streams = new Set();
    this.downloads = new Set();
    this.sequence = 0;
    this.rate = new Map();
    this.peerAddresses = new Map();
    // Live subscriptions are separate from persisted pairing credentials. A
    // disconnected device must not accumulate notifications or retry jobs.
    this.onlineDevices = new Map();
    this.server = null;
    this.commands?.onTrim?.(() => {
      this.instanceId = randomUUID();
      for (const stream of this.streams) {
        delete stream.historyVersion; delete stream.listVersion;
        stream.lastSnapshot = null; stream.dirty = true;
      }
      this.scheduleFlush();
    });
  }
  async start(host, port = 43127, transport = null) {
    if (this.server) throw new Error('Remote access is already running');
    if (transport?.mode === 'lan') {
      if (!isPrivateIPv4(host) || !Number.isInteger(port) || port < 0 || port > 65535
          || typeof transport.certificate !== 'string' || typeof transport.privateKey !== 'string') throw new Error('Invalid LAN transport');
    } else if (transport) {
      if (host !== '127.0.0.1' || port !== 0 || !isTailscaleIPv4(transport.address) || !/^[a-f0-9]{64}$/.test(transport.token)) throw new Error('Invalid embedded transport');
    } else if (!this.validateHost(host)) throw new Error('Remote access must bind to the local Tailscale IPv4 address');
    this.transport = transport;
    this.instanceId = randomUUID();
    this.commands?.trimJournal(true);
    this.sequence = 0;
    const handler = (request, response) => {
      void this.handle(request, response).catch(error => {
        if (response.headersSent || response.destroyed) { response.destroy(); return; }
        if (error.status === 429) response.setHeader('Retry-After', '60');
        this.json(response, error.status || 500, { error: error.status ? error.message : 'Remote request failed' });
      });
    };
    const options = { maxHeaderSize: 8192, requestTimeout: 120_000, headersTimeout: 10_000 };
    const server = transport?.mode === 'lan'
      ? https.createServer({ ...options, key: transport.privateKey, cert: transport.certificate, minVersion: 'TLSv1.2' }, handler)
      : http.createServer(options, handler);
    server.maxConnections = 64;
    server.on('connection', socket => socket.setTimeout(30_000, () => socket.destroy()));
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host, port, exclusive: true }, resolve);
    });
    this.server = server;
    this.authority = transport?.mode === 'lan' ? `${host}:${server.address().port}`
      : transport ? `${transport.address}:43127` : `${host}:${server.address().port}`;
    this.url = `${transport?.mode === 'lan' ? 'https' : 'http'}://${this.authority}`;
    this.heartbeat = setInterval(() => this.checkStreams(), 10_000);
    this.heartbeat.unref();
    return this.url;
  }
  json(response, status, payload) {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    response.end(JSON.stringify(payload));
  }
  helloPayload() {
    const transports = this.transportInfo?.() || null;
    const lanAvailable = Boolean(transports?.lan) || Boolean(this.lanAccess);
    const tailnetEnabled = this.tailnetTrust?.view?.().enabled === true;
    const lanJoin = this.lanAccess?.view?.().allowJoin !== false && transports?.lan?.allowJoin !== false;
    return { protocol: 1, app: 'camellia',
      ...(this.computerId ? { computerId: this.computerId } : {}),
      ...(this.computerName() ? { computerName: this.computerName() } : {}),
      auth: { tailnet: tailnetEnabled, lan: lanAvailable, pairing: true },
      join: { tailnet: tailnetEnabled, lan: lanAvailable && lanJoin, pairing: true },
      ...(transports ? { transports } : {}) };
  }
  tailnetIdentity(request) {
    if (!this.transport || this.transport.mode === 'lan') return null;
    const header = name => {
      const value = request.headers[name];
      if (typeof value !== 'string') return '';
      const trimmed = value.trim();
      return trimmed && trimmed.length <= 512 && !/[\x00-\x1f\x7f-\x9f]/.test(trimmed) ? trimmed : '';
    };
    const nodeId = header('x-camellia-tailnet-node');
    const userId = header('x-camellia-tailnet-user');
    if (!nodeId || !userId) return null;
    const tags = header('x-camellia-tailnet-tags').split(',')
      .map(value => value.trim()).filter(value => /^tag:[a-z0-9][a-z0-9-]{0,63}$/.test(value));
    return { nodeId, userId, login: header('x-camellia-tailnet-login'),
      name: header('x-camellia-tailnet-name'), tags };
  }
  stamp() { return { instanceId: this.instanceId, cursor: this.sequence }; }
  commandReply(device, id, result) {
    let current;
    if (id) {
      try { current = withJsonReadSnapshot(() => ({ ...this.reader.snapshot(device, id, undefined, null), ...this.stamp() })); }
      catch (error) { if (![403, 404].includes(error.status)) throw error; }
    }
    return { ...result, ...this.stamp(), ...(current ? { current } : {}) };
  }
  throttle(request, pairing, control = false) {
    const now = Date.now();
    for (const [key, entry] of this.rate) if (entry.until <= now) this.rate.delete(key);
    const key = `${this.transport && this.transport.mode !== 'lan' ? request.headers['x-camellia-peer'] : request.socket.remoteAddress}:${pairing ? 'pair' : control ? 'control' : 'read'}`;
    const entry = this.rate.get(key) || { until: now + 60_000, count: 0 };
    if (!this.rate.has(key) && this.rate.size >= 1024) fail(429, 'Too many clients');
    this.rate.set(key, entry);
    if (++entry.count > (pairing ? 30 : 300)) fail(429, 'Too many requests; retry in one minute');
  }
  async handle(request, response) {
    if (this.transport && this.transport.mode !== 'lan') {
      const token = Buffer.from(request.headers['x-camellia-transport'] || '');
      const expected = Buffer.from(this.transport.token);
      if (request.socket.remoteAddress !== '127.0.0.1' || token.length !== expected.length || !timingSafeEqual(token, expected)) fail(403, 'Embedded transport required');
    }
    if (this.transport?.mode === 'lan' && !isPrivateIPv4(request.socket.remoteAddress)) fail(403, 'LAN clients must use a private address');
    if (request.headers.host !== this.authority || request.headers.origin || request.headers['sec-fetch-site'] === 'cross-site') fail(403, 'Only direct app connections are allowed');
    const url = new URL(request.url, this.url);
    if (url.origin !== this.url) fail(400, 'Invalid request target');
    const pairing = url.pathname === '/v1/pair/request' || url.pathname === '/v1/pair/claim' || url.pathname === '/v1/lan/join';
    const hello = url.pathname === '/v1/hello';
    const tailnetPairing = url.pathname === '/v1/tailnet/request' || url.pathname === '/v1/tailnet/claim';
    this.throttle(request, pairing || hello || tailnetPairing, !pairing && !hello && !tailnetPairing
      && (request.method === 'POST' || /^\/v1\/(?:discussions\/)?commands\//.test(url.pathname)));
    if (hello) {
      if (request.method !== 'GET' || url.search) fail(405, 'GET required');
      this.json(response, 200, this.helloPayload());
      return;
    }
    if (tailnetPairing) {
      if (request.method !== 'POST' || url.search) fail(405, 'POST required');
      if (!this.tailnetTrust) fail(404, 'Tailnet pairing is unavailable');
      const identity = this.tailnetIdentity(request);
      if (!identity) fail(403, 'Tailnet identity is unavailable; update and restart the desktop');
      const payload = await body(request);
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail(400, 'JSON object required');
      const result = url.pathname.endsWith('/request')
        ? this.access.requestTailnet(payload, identity)
        : this.access.claim(payload.id, payload.claim, identity);
      this.json(response, 200, { ...result, protocol: 1,
        ...(this.computerId ? { computerId: this.computerId } : {}),
        ...(this.computerName() ? { computerName: this.computerName() } : {}),
        ...(this.transportInfo?.() || {}) });
      return;
    }
    if (pairing) {
      if (request.method !== 'POST' || url.search) fail(405, 'POST required');
      const payload = await body(request);
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail(400, 'JSON object required');
      let result;
      if (url.pathname === '/v1/lan/join') {
        if (!this.lanAccess) fail(404, 'LAN access is unavailable');
        result = this.lanAccess.join({ ...payload, remoteAddress: request.socket.remoteAddress });
        result = { ...result, protocol: 1, ...(this.computerId ? { computerId: this.computerId } : {}),
          ...(this.computerName() ? { computerName: this.computerName() } : {}),
          ...(this.transportInfo?.() || {}) };
      } else {
        result = url.pathname.endsWith('/request') ? this.access.request(payload) : this.access.claim(payload.id, payload.claim);
        result = { ...result, protocol: 1, ...(this.computerId ? { computerId: this.computerId } : {}),
          ...(this.computerName() ? { computerName: this.computerName() } : {}),
          ...(this.transportInfo?.() || {}) };
      }
      this.json(response, 200, result);
      return;
    }
    const authorization = request.headers.authorization || '';
    if (!/^Bearer [A-Za-z0-9_-]{43}$/.test(authorization)) fail(401, 'Device authentication required');
    const device = this.access.authenticate(authorization.slice(7));
    if (url.pathname === '/v1/device/name') {
      if (request.method !== 'POST' || url.search) fail(405, 'POST without a query required');
      const payload = await body(request);
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail(400, 'JSON object required');
      this.access.renameSelf(device.id, payload.name);
      const current = this.access.authenticate(authorization.slice(7));
      this.json(response, 200, { ok: true, deviceId: device.id, name: current.name, ...this.stamp() });
      return;
    }
    if (this.accountUsage && ['/v1/account-usage', '/v1/account-usage/refresh'].includes(url.pathname)) {
      if (device.permission !== 'control' || device.allWorkspaces !== true) fail(403, 'Full-device control permission required');
      if (url.search) fail(400, 'Unsupported usage query');
      const refresh = url.pathname.endsWith('/refresh');
      if (request.method !== (refresh ? 'POST' : 'GET')) fail(405, 'Unsupported usage method');
      if (refresh) {
        const payload = await body(request);
        if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length) fail(400, 'Empty object required');
        const current = this.access.authenticate(authorization.slice(7));
        if (current.permission !== 'control' || current.allWorkspaces !== true) fail(403, 'Full-device control permission required');
      }
      this.json(response, 200, { ...(refresh ? this.accountUsage.refresh() : this.accountUsage.state()), ...this.stamp() });
      return;
    }
    if (url.pathname === '/v1/desktop/restart' && this.desktopRestart) {
      const validate = () => {
        const current = this.access.authenticate(authorization.slice(7));
        if (current.permission !== 'control' || current.allWorkspaces !== true) fail(403, 'Full-device control permission required');
      };
      validate();
      if (request.method !== 'POST' || url.search) fail(405, 'POST without a query required');
      const payload = await body(request);
      const reply = await this.desktopRestart.submit(device.id, payload, this.instanceId, validate);
      let dispatched = false;
      const dispatch = () => {
        if (dispatched) return;
        dispatched = true;
        this.desktopRestart.afterReply(device.id, payload.requestId);
      };
      response.once('finish', dispatch);
      response.once('close', dispatch);
      if (response.destroyed) dispatch();
      this.json(response, 200, reply);
      return;
    }
    if (url.pathname === '/v1/workspace-folders') {
      if (device.permission !== 'control' || device.allWorkspaces !== true) fail(403, 'Full-device control permission required');
      if (request.method !== 'GET') fail(405, 'GET required');
      for (const key of url.searchParams.keys()) if (key !== 'path' || url.searchParams.getAll(key).length !== 1)
        fail(400, 'Unsupported folder query');
      this.json(response, 200, readWorkspaceDirectory(url.searchParams.get('path')));
      return;
    }
    // Only the authenticated embedded helper can supply the phone's Tailnet IP.
    // Never learn it from forwarded headers on a plain HTTP listener.
    const peer = this.transport && this.transport.mode !== 'lan' ? request.headers['x-camellia-peer'] : request.socket.remoteAddress;
    if (isTailscaleIPv4(peer)) {
      this.peerAddresses.set(device.id, peer);
      const online = this.onlineDevices.get(device.id);
      if (online) online.ip = peer;
    }
    const receipt = /^\/v1\/commands\/([a-f0-9-]{36})$/.exec(url.pathname);
    if (receipt && request.method === 'GET' && !url.search && this.commands) {
      const result = this.commands.receipt(device, receipt[1]);
      const entry = this.commands.entries.find(item => item.key === device.id + ':' + receipt[1]);
      this.json(response, 200, this.commandReply(device, entry.conversationId, result));
      return;
    }
    if (this.discussions && /^\/v1\/discussions(?:\/|$)/.test(url.pathname)) {
      await this.handleDiscussions(request, response, url, device);
      return;
    }
    const read = /^\/v1\/conversations\/([a-f0-9-]{36})\/read$/.exec(url.pathname);
    if (read && request.method === 'POST' && !url.search) {
      this.reader.conversation(device, read[1]);
      const payload = await body(request);
      if (!Number.isSafeInteger(payload?.lastReplyAt) || payload.lastReplyAt < 0) fail(400, 'Invalid reply timestamp');
      this.reader.conversation(device, read[1]);
      this.json(response, 200, this.reader.manager.markReplyRead(read[1], payload.lastReplyAt));
      return;
    }
    if (url.pathname === '/v1/commands' && request.method === 'POST' && !url.search && this.commands) {
      if (device.permission !== 'control') fail(403, 'Control permission required');
      this.json(response, 200, { ...await this.commands.execute(device, null, await body(request, 32 * 1024), this.instanceId), ...this.stamp() });
      return;
    }
    const command = /^\/v1\/conversations\/([a-f0-9-]{36})\/commands$/.exec(url.pathname);
    if (command && request.method === 'POST' && !url.search && this.commands) {
      if (device.permission !== 'control') fail(403, 'Control permission required');
      const payload = await body(request, MAX_REQUEST);
      this.json(response, 200, this.commandReply(device, command[1],
        await this.commands.execute(device, command[1], payload, this.instanceId)));
      return;
    }
    // Reading the desktop API route configuration hands the device every raw
    // provider key, so it stays behind full-device control rather than the
    // per-workspace scope that is enough to read conversations.
    if (this.apiRoutes && url.pathname === '/v1/api-keys') {
      if (request.method !== 'GET') fail(405, 'GET required');
      if (url.search) fail(400, 'Unsupported query parameter');
      if (device.permission !== 'control' || device.allWorkspaces !== true) fail(403, 'Full-device control permission required');
      this.json(response, 200, { ...this.apiRoutes(), ...this.stamp() });
      return;
    }
    // A phone may persist the card's own interaction state. It is a narrow
    // write: one card, one conversation, the same 64KB object the desktop
    // stores, and no card content, revision or network approval. It sits ahead
    // of the read-only guard so the guard keeps rejecting every other write.
    const cardState = /^\/v1\/conversations\/([a-f0-9-]{36})\/visualizations\/([a-f0-9-]{36})\/state$/
      .exec(url.pathname);
    if (cardState && request.method === 'POST') {
      if (url.search) fail(400, 'Unsupported visualization query');
      if (device.permission !== 'control') fail(403, 'Control permission required');
      this.reader.conversation(device, cardState[1]);
      // Android sends the JSON as an opaque string so card fields never
      // enter its attachment resolver. Allow for escaping in the envelope.
      const payload = await body(request, 2 * 64 * 1024 + 256);
      const revision = payload?.revision;
      if ((revision !== undefined || payload?.stateJson !== undefined)
          && (!Number.isSafeInteger(revision) || revision < 1)) fail(400, 'Invalid visualization revision');
      const clear = payload?.clear === true;
      let state = payload?.state;
      if (payload?.stateJson !== undefined) {
        if (typeof payload.stateJson !== 'string' || clear || state !== undefined) fail(400, 'Invalid state');
        try { state = JSON.parse(payload.stateJson); } catch { fail(400, 'Invalid state'); }
      }
      if (!clear && (!state || typeof state !== 'object' || Array.isArray(state))) fail(400, 'Invalid state');
      this.reader.conversation(device, cardState[1]);
      // setState checks the metadata without loading a potentially 20 MB document.
      try {
        this.json(response, 200, { ok: true,
          ...this.reader.manager.visualize.setState(cardState[1], cardState[2], clear ? null : state, { clear, revision }) });
      } catch (error) {
        if (error.message === 'Visualization card not found') fail(404, 'Visualization not found');
        fail(400, error.message);
      }
      return;
    }
    if (request.method !== 'GET') fail(405, 'Remote access is read-only');
    const artifact = /^\/v1\/conversations\/([a-f0-9-]{36})\/artifacts(?:\/([a-f0-9]{64}))?$/.exec(url.pathname);
    if (artifact) {
      for (const key of url.searchParams.keys()) {
        if (!['offset', 'seq', 'reference'].includes(key) || artifact[2] || url.searchParams.getAll(key).length !== 1) fail(400, 'Unsupported query parameter');
      }
      let selection;
      if (url.searchParams.has('seq') || url.searchParams.has('reference')) {
        const seq = number(url.searchParams.get('seq'), 0);
        const reference = url.searchParams.get('reference');
        if (seq < 1 || !reference || reference.length > 4096 || /[\x00-\x1f\x7f]/.test(reference)) fail(400, 'Invalid artifact reference');
        selection = { seq, reference };
      }
      if (!artifact[2]) this.json(response, 200, listArtifacts(this.reader, device, artifact[1], number(url.searchParams.get('offset'), 0), selection));
      else await this.download(response, device, artifact[1], artifact[2], false, request);
      return;
    }
    const attachment = /^\/v1\/conversations\/([a-f0-9-]{36})\/attachments\/(\d{1,12})\/(\d{1,2})$/.exec(url.pathname);
    if (attachment && this.commands) {
      if (url.search) fail(400, 'Unsupported attachment query');
      const seq = number(attachment[2], 0), index = number(attachment[3], 0);
      if (seq < 1 || index < 0 || index >= 20) fail(400, 'Invalid attachment location');
      await this.sendFile(response, device, await this.commands.messageAttachment(device, attachment[1], seq, index), request);
      return;
    }
    const visualization = /^\/v1\/conversations\/([a-f0-9-]{36})\/visualizations\/([a-f0-9-]{36})$/.exec(url.pathname);
    if (visualization) {
      for (const key of url.searchParams.keys()) {
        if (!['theme', 'revision'].includes(key) || url.searchParams.getAll(key).length !== 1)
          fail(400, 'Unsupported visualization query');
      }
      const theme = url.searchParams.get('theme') || 'light';
      if (!['light', 'dark'].includes(theme)) fail(400, 'Invalid visualization theme');
      let revision;
      const revisionParam = url.searchParams.get('revision');
      if (revisionParam !== null) {
        if (!/^[1-9][0-9]{0,11}$/.test(revisionParam)) fail(400, 'Invalid visualization revision');
        revision = Number(revisionParam);
      }
      this.reader.readableConversation(device, visualization[1]);
      let card;
      try { card = this.reader.manager.visualize?.getAt(visualization[1], visualization[2], revision); }
      catch { fail(404, 'Visualization not found'); }
      if (!card) fail(404, 'Visualization not found');
      this.json(response, 200, { ok: true, card: {
        cardId: card.cardId,
        title: card.title,
        summary: card.summary,
        mode: card.mode,
        style: card.style,
        revision: card.revision,
        ...(card.historical ? { historical: true } : {}),
        ...(!card.historical && device.permission === 'control' && { stateWritable: true }),
        html: visualizationDocument(card, theme),
      } });
      return;
    }
    const incremental = /\/events$/.test(url.pathname) && url.searchParams.get('incremental') === '1';
    const conversationPath = /^\/v1\/conversations\/([a-f0-9-]{36})(\/events)?$/.exec(url.pathname);
    const conversationEvents = Boolean(conversationPath?.[2]);
    const historyVersion = conversationEvents && incremental ? url.searchParams.get('historyVersion') : null;
    if (historyVersion !== null && (!/^[a-f0-9]{64}$/.test(historyVersion) || url.searchParams.getAll('historyVersion').length !== 1)) fail(400, 'Invalid history version');
    const liveDelta = conversationEvents && incremental && url.searchParams.get('delta') === 'live-v1';
    if (liveDelta && url.searchParams.getAll('delta').length !== 1) fail(400, 'Invalid live delta option');
    const resume = url.searchParams.get('resume');
    if (resume !== null && (!conversationPath || url.searchParams.getAll('resume').length !== 1 || url.searchParams.has('before')
        || (conversationEvents ? !incremental || !/^(?:latest|[a-f0-9-]{36}\.\d{1,16})$/.test(resume) : resume !== 'latest')))
      fail(400, 'Invalid history resume option');
    for (const key of url.searchParams.keys()) if (!['before', 'offset'].includes(key) && !(key === 'incremental' && incremental)
      && !(key === 'historyVersion' && historyVersion !== null) && !(key === 'delta' && liveDelta)
      && !(key === 'resume' && resume !== null)
      && !(url.pathname === '/v1/conversations' && ['limit', 'query'].includes(key))) fail(400, 'Unsupported query parameter');
    if (url.pathname === '/v1/workbench' || url.pathname === '/v1/workbench/events') {
      if (url.search) fail(400, 'Unsupported workbench query');
      if (url.pathname.endsWith('/events')) this.subscribe(response, device, null, 'workbench');
      else this.json(response, 200, withJsonReadSnapshot(() => ({ ...this.reader.workbench(device), ...this.stamp() })));
    } else if (url.pathname === '/v1/status') {
      this.json(response, 200, { ...this.connectionInfo(device), ...this.stamp() });
    } else if (url.pathname === '/v1/archived') {
      this.json(response, 200, withJsonReadSnapshot(() => ({ ...this.reader.archived(device, number(url.searchParams.get('offset'), 0)), ...this.stamp() })));
    } else if (url.pathname === '/v1/conversations') {
      const limit = number(url.searchParams.get('limit'), 100), query = (url.searchParams.get('query') || '').trim().toLowerCase();
      if (limit < 1 || limit > 1000 || query.length > 200) fail(400, 'Invalid list range or query');
      this.json(response, 200, withJsonReadSnapshot(() => ({ ...this.connectionInfo(device), ...this.reader.list(device, number(url.searchParams.get('offset'), 0), limit, query), ...this.discussionNavigation(device), ...this.stamp() })));
    } else if (url.pathname === '/v1/conversations/events') {
      this.subscribe(response, device, null, 'conversations', incremental);
    } else {
      if (!conversationPath) fail(404, 'Endpoint not found');
      const id = conversationPath[1];
      if (conversationEvents) this.subscribe(response, device, id, 'conversations', incremental, historyVersion || undefined, liveDelta, resume);
      else this.json(response, 200, withJsonReadSnapshot(() => ({
        ...this.reader.snapshot(device, id, number(url.searchParams.get('before'), undefined), undefined, resume), ...this.stamp(),
      })));
    }
  }
  connectionInfo(device) {
    const fullControl = device.permission === 'control' && device.allWorkspaces === true;
    const canSsh = Boolean(fullControl && this.commands && this.reader.manager.sshWorkspaces);
    const capabilities = this.commands ? ['artifacts', 'attachments', 'expanded-attachments', 'conversation-attachments', 'send', 'stop', 'approve', 'create', 'image', 'multi-image', 'configure', 'move', 'archive', 'restore', 'conversation-actions',
      ...(fullControl ? ['create-workspace', 'delete-workspace', 'rename-workspace'] : [])] : ['artifacts'];
    if (this.apiRoutes && fullControl) capabilities.push('api-keys');
    if (this.accountUsage && fullControl) capabilities.push('account-usage');
    if (this.desktopRestart && fullControl) capabilities.push('desktop-restart');
    if (this.discussions && fullControl) capabilities.push('discussions', 'discussion-rich');
    if (this.commands) capabilities.push('interactive-approvals', 'next-turn-settings', 'subagents');
    if (this.commands && this.computerUse) capabilities.push('computer-use');
    if (this.commands) capabilities.push('fork', 'switch-engine', 'compact', 'find', 'resend', 'automation-control', 'message-queue');
    if (this.commands) capabilities.push('command-receipts', 'stop-start', 'incremental-snapshots', 'live-deltas');
    if (this.commands && this.reader.manager.stopBackgroundWork) capabilities.push('stop-background-work');
    if (this.reader.manager?.visualize) capabilities.push('visualizations');
    if (this.commands && fullControl && this.reader.manager.drivers?.codex?.resetCredits) capabilities.push('codex-reset-credits');
    capabilities.push('list-query', 'workbench-summary', 'history-resume');
    if (fullControl) capabilities.push('workspace-folder-browse');
    if (canSsh) capabilities.push('ssh-workspaces');
    const transports = this.transportInfo?.() || null;
    return { protocol: 1, permission: device.permission, capabilities,
      ...(this.computerId ? { computerId: this.computerId } : {}),
      ...(this.computerName() ? { computerName: this.computerName() } : {}),
      ...(transports ? { transports } : {}),
      engines: (this.reader.manager.remoteEngines || ['claude', 'codex', 'dsh', 'kimi', 'antigravity', 'grok']).filter(engine => ['claude', 'codex', 'dsh', 'kimi', 'antigravity', 'grok'].includes(engine)),
      workspaces: this.reader.workspaces().filter(item => device.allWorkspaces || device.workspaceIds.includes(item.id)),
      includeUnassigned: Boolean(device.allWorkspaces || device.includeUnassigned) };
  }
  async handleDiscussions(request, response, url, device) {
    this.discussions.authorize(device);
    const route = url.pathname.slice('/v1/discussions'.length);
    if (route === '/commands' && request.method === 'POST' && !url.search) {
      this.json(response, 200, { ...this.discussions.submit(device, await body(request, MAX_REQUEST), this.instanceId), ...this.stamp() });
      return;
    }
    if (request.method !== 'GET') fail(405, 'Unsupported discussion method');
    const artifact = /^\/([a-f0-9-]{36})\/artifacts(?:\/([a-f0-9]{64}))?$/.exec(route);
    if (artifact) {
      for (const key of url.searchParams.keys()) if (key !== 'offset' || artifact[2]) fail(400, 'Unsupported artifact query');
      if (artifact[2]) await this.download(response, device, artifact[1], artifact[2], true, request);
      else this.json(response, 200, this.discussions.artifacts(device, artifact[1], number(url.searchParams.get('offset'), 0)));
      return;
    }
    let result;
    if (route === '') {
      for (const key of url.searchParams.keys()) if (key !== 'offset') fail(400, 'Unsupported discussion query');
      result = this.discussions.list(device, number(url.searchParams.get('offset'), 0));
    } else if (route === '/catalog' && !url.search) result = await this.discussions.catalog(device);
    else if (route === '/events' && !url.search) { this.subscribe(response, device, null, 'discussions'); return; }
    else {
      const receipt = /^\/commands\/([a-f0-9-]{36})$/.exec(route);
      const group = /^\/([a-f0-9-]{36})(\/events)?$/.exec(route);
      if (receipt && !url.search) result = this.discussions.receipt(device, receipt[1]);
      else if (group) {
        for (const key of url.searchParams.keys()) if (group[2] || key !== 'before') fail(400, 'Unsupported discussion query');
        if (group[2]) { this.subscribe(response, device, group[1], 'discussions'); return; }
        result = this.discussions.snapshot(device, group[1], number(url.searchParams.get('before'), undefined));
      } else fail(404, 'Discussion endpoint not found');
    }
    this.json(response, 200, { ...result, ...this.stamp() });
  }
  async download(response, device, conversationId, id, discussion = false, request = null) {
    const file = discussion ? await this.discussions.openArtifact(device, conversationId, id) : await openArtifact(this.reader, device, conversationId, id);
    await this.sendFile(response, device, file, request);
  }
  async sendFile(response, device, file, request = null) {
    if (this.downloads.size >= DOWNLOAD_GLOBAL_LIMIT || [...this.downloads].filter(entry => entry.device.id === device.id).length >= DOWNLOAD_DEVICE_LIMIT) {
      await file?.handle?.close();
      fail(429, 'Too many downloads');
    }
    const entry = { response, device };
    this.downloads.add(entry);
    response.once('close', () => {
      this.downloads.delete(entry);
      if (file?.handle) file.handle.close().catch(() => {});
    });
    try {
      if (response.destroyed) return;
      let start = 0;
      const range = request?.headers?.range;
      if (range !== undefined) {
        const match = /^bytes=(\d+)-$/.exec(range);
        start = match ? Number(match[1]) : NaN;
        if (!Number.isSafeInteger(start) || start < 0 || start >= file.size) {
          response.setHeader('Content-Range', `bytes */${file.size}`);
          fail(416, 'Invalid download range');
        }
      }
      // The artifact URL already binds the canonical file identity and size;
      // openArtifact revalidates it before every resumed request.
      response.writeHead(range === undefined ? 200 : 206, { 'Content-Type': 'application/octet-stream', 'Content-Length': file.size - start,
        'Accept-Ranges': 'bytes', ...(range === undefined ? {} : { 'Content-Range': `bytes ${start}-${file.size - 1}/${file.size}` }),
        'Content-Disposition': `attachment; filename="artifact"; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, value => '%' + value.charCodeAt(0).toString(16))}`,
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      if (!file.size) response.end();
      else await pipeline(file.handle.createReadStream({ autoClose: false, start, end: file.size - 1 }), response);
    } finally {
      await file?.handle.close();
      this.downloads.delete(entry);
    }
  }
  discussionNavigation(device) {
    if (!this.discussions || device.permission !== 'control' || device.allWorkspaces !== true) return {};
    const snapshot = this.discussions.list(device);
    return { discussionGroups: snapshot.groups, discussionsNextOffset: snapshot.nextOffset, discussionVersion: snapshot.listVersion };
  }
  streamSnapshot(stream) {
    return withJsonReadSnapshot(() => this.readStreamSnapshot(stream));
  }
  readStreamSnapshot({ device, id, kind, incremental, historyVersion, listVersion, resume }) {
    if (kind === 'workbench') {
      const workbench = this.reader.workbench(device);
      return workbench.listVersion === listVersion ? { listVersion } : { listVersion: workbench.listVersion, workbench };
    }
    if (kind === 'discussions') {
      if (!id) return this.discussions.list(device);
      try { return this.discussions.snapshot(device, id); }
      catch (error) { if (error.status === 404) return { deleted: true, id }; throw error; }
    }
    if (id) return this.reader.snapshot(device, id, undefined, incremental ? historyVersion : undefined, resume);
    if (incremental) {
      // This subscription covers the first page. Search and expanded lists
      // use the all-rows invalidation stream, whose scope predates pushed pages.
      const conversationList = { ...this.connectionInfo(device), ...this.reader.list(device), ...this.discussionNavigation(device) };
      const version = createHash('sha256').update(JSON.stringify(conversationList)).digest('hex');
      return version === listVersion ? { listVersion: version } : { conversationList, listVersion: version };
    }
    const snapshot = this.reader.listSnapshot(device), discussions = this.discussionNavigation(device);
    const version = snapshot.listVersion + (discussions.discussionVersion ? ':' + discussions.discussionVersion : '');
    if (version === listVersion) return { listVersion: version };
    // Carry the first page with the invalidation, avoiding a second network
    // round trip for Home and the conversation sidebar. Older clients can
    // continue treating this as an invalidation and fetching their own range.
    const conversationList = { ...this.connectionInfo(device), ...this.reader.list(device), ...discussions };
    return { ...snapshot, conversationList, listVersion: version };
  }
  subscribe(response, device, id, kind = 'conversations', incremental = false, historyVersion, liveDelta = false, resume) {
    if (this.streams.size >= 16 || [...this.streams].filter(stream => stream.device.id === device.id).length >= 4) fail(429, 'Too many event streams');
    const stream = { response, device, id, kind, incremental, historyVersion, resume, delta: liveDelta, lastSnapshot: null, dirty: false, blocked: false };
    const snapshot = this.streamSnapshot(stream);
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    this.streams.add(stream);
    const ip = this.peerAddresses.get(device.id) || (this.transport ? null : response.socket?.remoteAddress) || null;
    let online = this.onlineDevices.get(device.id);
    if (!online) {
      online = { id: device.id, ip, connectedAt: Date.now(), streams: new Set() };
      this.onlineDevices.set(device.id, online);
    }
    online.ip = ip;
    online.streams.add(stream);
    stream.online = online;
    response.socket?.setKeepAlive(true, 10_000);
    response.once('close', () => this.forgetStream(stream));
    response.once('error', () => this.closeStream(stream));
    response.on('drain', () => {
      stream.blocked = false;
      stream.blockedAt = null;
      if (stream.dirty) this.scheduleFlush();
    });
    this.writeSnapshot(stream, snapshot);
  }
  forgetStream(stream) {
    this.streams.delete(stream);
    if (!this.streams.size) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    const online = stream.online;
    online?.streams.delete(stream);
    // A late close from an old connection cannot remove its replacement.
    if (online && !online.streams.size && this.onlineDevices.get(stream.device.id) === online) this.onlineDevices.delete(stream.device.id);
  }
  closeStream(stream, graceful = false) {
    this.forgetStream(stream);
    if (graceful) stream.response.end();
    else stream.response.destroy();
  }
  writeFrame(stream, frame) {
    if (stream.response.destroyed || stream.response.writableEnded) { this.closeStream(stream); return; }
    stream.blocked = !stream.response.write(frame);
    stream.blockedAt = stream.blocked ? Date.now() : null;
  }
  checkStreams(now = Date.now()) {
    for (const stream of this.streams) {
      try {
        if (stream.response.destroyed || stream.response.writableEnded || stream.blocked && now - stream.blockedAt >= 30_000) {
          this.closeStream(stream); continue;
        }
        if (stream.kind === 'discussions') this.discussions.authorize(stream.device);
        else if (stream.id) {
          const conversation = this.reader.manager.items.get(stream.id);
          if (!conversation || !this.reader.readable(stream.device, conversation)) fail(404, 'Conversation not found');
        }
        if (!stream.blocked) this.writeFrame(stream, ': heartbeat\n\n');
      } catch { this.closeStream(stream, true); }
    }
  }
  writeSnapshot(stream, snapshot) {
    if (!stream.id && stream.listVersion === snapshot.listVersion) return;
    stream.listVersion = snapshot.listVersion;
    if (snapshot.historyVersion) stream.historyVersion = snapshot.historyVersion;
    if (snapshot.historyResume) stream.resume = snapshot.historyResume;
    const payload = { ...snapshot, ...this.stamp(),
      ...(snapshot.conversationList ? { conversationList: { ...snapshot.conversationList, ...this.stamp() } } : {}) };
    const frame = stream.delta ? snapshotDelta(stream.lastSnapshot, payload) : payload;
    stream.lastSnapshot = payload;
    this.writeFrame(stream, `id: ${this.instanceId}:${this.sequence}\nevent: snapshot\ndata: ${JSON.stringify(frame)}\n\n`);
  }
  publish(update) {
    this.sequence++;
    const id = update?.session_id || update?.sessionId || update?.discussionId;
    // A computer-use task revision is itself a conversation snapshot change,
    // even when no transcript event accompanies it. Without this dirty flag a
    // phone would keep showing the old step until the next reply event.
    if (update?.type === 'conversation:computer-use') {
      for (const stream of this.streams) if (!stream.id || stream.id === id) stream.dirty = true;
      this.scheduleFlush();
      return;
    }
    const listChanged = !update || !update.type || update.type === 'result' || update.type === 'gui:background-work' || update.type.startsWith('conversation:');
    for (const stream of this.streams) if (!id || stream.id === id || !stream.id && listChanged) stream.dirty = true;
    this.scheduleFlush();
  }
  scheduleFlush() {
    if (this.flushTimer || !this.streams.size) return;
    this.flushTimer = setTimeout(() => withJsonReadSnapshot(() => {
      this.flushTimer = null;
      const snapshots = new Map();
      for (const stream of this.streams) {
        if (!stream.dirty || stream.blocked) continue;
        stream.dirty = false;
        try {
          const key = JSON.stringify([stream.device.id, stream.kind, stream.id, stream.incremental, stream.historyVersion, stream.resume, stream.listVersion]);
          if (!snapshots.has(key)) snapshots.set(key, this.streamSnapshot(stream));
          this.writeSnapshot(stream, snapshots.get(key));
        }
        catch { this.closeStream(stream, true); }
      }
    }), 250);
    this.flushTimer.unref();
  }
  revoke(id) {
    this.peerAddresses.delete(id);
    this.commands?.cancelPending(id);
    for (const stream of this.streams) if (stream.device.id === id) { this.forgetStream(stream); stream.response.end(); }
    for (const entry of this.downloads) if (entry.device.id === id) entry.response.destroy();
  }
  async stop({ shared = false } = {}) {
    clearInterval(this.heartbeat);
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (!shared) {
      this.access.clearPairing();
      this.commands?.cancelPending();
      this.commands?.close?.();
      this.discussions?.cancelPending();
    }
    for (const entry of this.downloads) entry.response.destroy();
    for (const stream of this.streams) stream.response.destroy();
    this.streams.clear();
    this.onlineDevices.clear();
    const server = this.server;
    this.server = null;
    this.url = null;
    this.transport = null;
    this.rate.clear();
    this.peerAddresses.clear();
    if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
}

module.exports = { RemoteGateway };
