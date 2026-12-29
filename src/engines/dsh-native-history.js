'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { nativeHistoryModule } = require('./native-history-module');

// DSH's ACP bridge reports only context occupancy, while its Web client shows
// whole-session decode throughput. Mirror the official `sessionStats` unit in
// the patched ACP plugin so Camellia can read the same facts without a guessed
// wall-clock denominator. `assistant/attempt` streams carry per-token times;
// `assistant/message` carries the provider output-token count.
const composerStatsHandlers = `
  function camelliaTokenDelta(chunk) {
    if (!chunk || typeof chunk !== "object") return false;
    if (chunk.type === "text-delta" || chunk.type === "reasoning-delta") return typeof chunk.text === "string" && chunk.text !== "";
    if (chunk.type === "tool-call-delta") return Boolean(chunk.argumentsDelta) || chunk.name !== undefined;
    return false;
  }
  function camelliaFirstToken(stream) {
    // The upstream sessionStats unit rejects non-array streams, so a malformed
    // attempt cannot turn a valid later assistant/message into an exception.
    if (!Array.isArray(stream)) return null;
    for (const record of stream || []) {
      if (!record || typeof record !== "object") continue;
      if (record.type === "chunk") {
        if (camelliaTokenDelta(record.chunk)) return record.time;
        continue;
      }
      if (record.type === "tool-call-chunks" && record.name !== undefined && Number.isFinite(record.time0))
        return record.time0;
      const fragments = record.type === "tool-call-chunks" ? record.args : record.texts;
      if (!Array.isArray(fragments)) continue;
      let time = record.time0;
      for (let index = 0; index < fragments.length; index++) {
        if (index > 0) time += record.dt?.[index - 1];
        const fragment = fragments[index];
        const accepts = record.type === "tool-call-chunks"
          ? fragment !== "" || (index === 0 && record.name !== undefined)
          : typeof fragment === "string" && fragment !== "";
        if (accepts && Number.isFinite(time)) return time;
      }
    }
    return null;
  }
  function camelliaOutputTokens(usage) {
    if (!usage || typeof usage !== "object") return null;
    const value = usage.outputTokens;
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  }
  function camelliaEmptyStats() {
    return {
      turns: 0, steps: 0, llmMs: 0, toolMs: 0, ttftMs: 0, ttftSteps: 0,
      decodeMs: 0, decodeTokens: 0, lastTurn: null, open: null, pendingCalls: {},
    };
  }
  function camelliaStatsView(state) {
    return {
      turns: state.turns || 0, steps: state.steps || 0, llmMs: state.llmMs || 0,
      toolMs: state.toolMs || 0, ttftMs: state.ttftMs || 0, ttftSteps: state.ttftSteps || 0,
      decodeMs: state.decodeMs || 0, decodeTokens: state.decodeTokens || 0,
    };
  }
  function camelliaHasStats(stats) {
    return stats.turns > 0 || stats.steps > 0 || stats.llmMs > 0 || stats.toolMs > 0
      || stats.ttftMs > 0 || stats.ttftSteps > 0 || stats.decodeMs > 0 || stats.decodeTokens > 0;
  }
  function camelliaStatsFold(state, event) {
    if (!event || typeof event !== "object") return state;
    const data = event.data || {};
    switch (event.type) {
      case "step/start":
        return { ...state, open: { turn: data.turn, step: data.step, startTime: event.time, first: null } };
      case "assistant/attempt": {
        const open = state.open;
        if (!open || open.turn !== data.turn || open.step !== data.step || open.first !== null) return state;
        const first = camelliaFirstToken(data.stream);
        return first === null ? state : { ...state, open: { ...open, first } };
      }
      case "assistant/message": {
        const open = state.open;
        if (!open || open.turn !== data.turn || open.step !== data.step) return state;
        const first = open.first ?? camelliaFirstToken(data.stream);
        const next = { ...state, open: null };
        if (!Number.isFinite(event.time) || !Number.isFinite(open.startTime)) return next;
        next.llmMs = (state.llmMs || 0) + Math.max(0, event.time - open.startTime);
        if (first !== null && Number.isFinite(first)) {
          next.ttftMs = (state.ttftMs || 0) + Math.max(0, first - open.startTime);
          next.ttftSteps = (state.ttftSteps || 0) + 1;
          const tokens = camelliaOutputTokens(data.usage);
          if (tokens !== null) {
            next.decodeMs = (state.decodeMs || 0) + Math.max(0, event.time - first);
            next.decodeTokens = (state.decodeTokens || 0) + tokens;
          }
        }
        return next;
      }
      case "tool/call":
        return { ...state, pendingCalls: { ...(state.pendingCalls || {}), [data.callId]: event.time } };
      case "tool/result": {
        const pendingCalls = state.pendingCalls || {};
        const callId = data.message?.source?.callId;
        const dispatched = Object.hasOwn(pendingCalls, callId) ? pendingCalls[callId] : undefined;
        if (dispatched === undefined) return state;
        const remaining = Object.fromEntries(Object.entries(pendingCalls).filter(([id]) => id !== callId));
        return { ...state, toolMs: (state.toolMs || 0) + Math.max(0, event.time - dispatched), pendingCalls: remaining };
      }
      case "step/end":
        return {
          ...state,
          turns: state.lastTurn === data.turn ? state.turns : (state.turns || 0) + 1,
          steps: (state.steps || 0) + 1,
          lastTurn: data.turn,
          open: null,
        };
      case "turn/end":
        return Object.keys(state.pendingCalls || {}).length === 0 ? state : { ...state, pendingCalls: {} };
      default:
        return state;
    }
  }
  function camelliaStats(events) {
    return camelliaStatsView((events || []).reduce(camelliaStatsFold, camelliaEmptyStats()));
  }
  const camelliaProjections = new WeakMap();
  function camelliaEmitStats(session, event) {
    try {
      if (!event || !Number.isFinite(event.seq) || event.seq < 0) return;
      // The log is append-only. Replay the prefix once on reattachment,
      // then read only events since the preceding session event.
      const view = session.readonlyView?.() || session;
      const cached = camelliaProjections.get(session);
      const from = cached?.offset ?? 0;
      if (event.seq < from) return;
      const prefix = view.snapshotEvents(from, event.seq);
      const before = cached ? (prefix || []).reduce(camelliaStatsFold, cached.stats)
        : (prefix || []).reduce(camelliaStatsFold, camelliaEmptyStats());
      const stats = camelliaStatsFold(before, event);
      camelliaProjections.set(session, { offset: event.seq + 1, stats });
      const beforeView = camelliaStatsView(before), afterView = camelliaStatsView(stats);
      const changed = Object.keys(afterView).some(key => afterView[key] !== beforeView[key]);
      const usage = event.type === "assistant/message" ? event.data?.usage : undefined;
      if (!changed && !usage) return;
      const meta = {};
      if (camelliaHasStats(afterView)) meta.camelliaStats = afterView;
      if (usage) {
        meta.camelliaUsage = { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens };
        meta.camelliaStep = {
          decodeMs: afterView.decodeMs - beforeView.decodeMs,
          decodeTokens: afterView.decodeTokens - beforeView.decodeTokens,
        };
      }
      if (usage || meta.camelliaStats) notify({ sessionId: session.header.id, update: {
        sessionUpdate: "usage_update", used: 0, size: 1,
        _meta: meta } })
        .catch(() => {});
    } catch {}
  }
`;

// Adapt ACP's per-session model/MCP composition to the installed Host's real
// fork command. Host owns event cuts, inherited counts and synthetic closers.
const handlers = `
  async function camelliaBoundary(params) {
    assertOpen();
    const source = await ctx.sessionQuery.observeSession(params.sessionId);
    try {
      const user = source.events.findLast(event => event.type === "user/message" && event.data.source.kind === "user");
      return { atSeq: user ? user.seq - 1 : -1,
        text: user?.data.content?.filter(part => part.type === "text").map(part => part.text).join("\\n") || "" };
    } finally { source[Symbol.dispose](); }
  }
  async function camelliaFork(params, signal) {
    assertOpen();
    validateWorkspaceParams(params);
    if (params.atSeq !== undefined && (!Number.isSafeInteger(params.atSeq) || params.atSeq < 0))
      throw invalidParams("atSeq must be a non-negative safe integer");
    const source = await ctx.sessionQuery.observeSession(params.sessionId);
    try {
      if (source.header.origin === "subagent" || !await sameDirectory(source.header.cwd, params.cwd))
        throw invalidParams("Fork source must be an ordinary session in the same workspace");
    } finally { source[Symbol.dispose](); }
    let handle, record, id;
    const modelControl = new AcpModelControl(ctx.llm, initialSelection(config));
    const setup = async agentCtx => {
      modelControl.install(agentCtx);
      await mountAcpMcpServers(agentCtx, params.mcpServers || [], params.cwd);
    };
    // SharedConversations owns the workspace mapping. ACP does not mount the
    // Host UI's workspace registry; keep the native cwd and fork lineage.
    const controller = new CamelliaHostFork({
      sessionQuery: ctx.sessionQuery,
      workspaceRegistry: { list: () => [] },
      agentDefaultModel: { currentSelection: () => ({ provider: config.provider, model: config.model }) },
      agents: { create: async options => {
        handle = await ctx.agents.create({ ...options, signal });
        return handle;
      } }
    }, { presetForObservation: () => undefined, composeAgent: async () => ({ setup }) }, params.cwd);
    try {
      const result = await controller.fork({ sessionId: params.sessionId, ...(params.atSeq === undefined ? {} : { atSeq: params.atSeq }) });
      id = result.sessionId;
      record = new AcpSession(ctx, handle, modelControl, notify);
      if (closed || signal?.aborted) throw internalError("Fork canceled");
      sessions.set(id, record);
      await ctx.sessions.flush(record.agent.session);
      return { sessionId: id, configOptions: await record.configOptions(signal) };
    } catch (error) {
      if (id) sessions.delete(id);
      if (record) await record.close("fork activation failed");
      else if (handle) await handle.dispose();
      throw internalError(error.message);
    }
  }
`;

// 0.3 keeps the same ACP process boundary but no longer loads the API session
// controller service. Fork the observed session data directly and wrap the
// resulting Agent in the same local ACP session class used by session/new.
const hostFork03 = `
  function camelliaLatestBoundary(events) {
    const lastTurnEnd = events.findLast(event => event.type === "turn/end");
    if (lastTurnEnd === undefined) return undefined;
    let boundary = lastTurnEnd.seq;
    for (const next of events.slice(boundary + 1)) {
      if (next.type === "turn/start" || (next.type === "user/message" && next.surfaceOp === "append")
          || next.type === "agent/inbox/spliced") break;
      boundary = next.seq;
    }
    return boundary;
  }
  async function camelliaBoundary(params) {
    assertOpen();
    const source = await ctx.sessionQuery.observeSession(params.sessionId);
    try {
      const user = source.events.findLast(event => event.type === "user/message" && event.data.source.kind === "user");
      return { atSeq: user ? user.seq - 1 : -1,
        text: user?.data.content?.filter(part => part.type === "text").map(part => part.text).join("\\n") || "" };
    } finally { source[Symbol.dispose](); }
  }
  async function camelliaFork(params, signal) {
    assertOpen();
    validateWorkspaceParams(params);
    if (params.atSeq !== undefined && (!Number.isSafeInteger(params.atSeq) || params.atSeq < 0))
      throw invalidParams("atSeq must be a non-negative safe integer");
    const source = await ctx.sessionQuery.observeSession(params.sessionId);
    let handle, record;
    try {
      if (source.header.origin === "subagent" || !await sameDirectory(source.header.cwd, params.cwd))
        throw invalidParams("Fork source must be an ordinary session in the same workspace");
      const boundary = params.atSeq ?? camelliaLatestBoundary(source.events);
      if (boundary === undefined || source.events[boundary]?.seq !== boundary)
        throw invalidParams("The source session has no completed turn to fork from");
      const childId = brandString("session-" + randomUUID());
      const child = await source.data.fork(childId, { at: boundary, meta: {} });
      handle = await ctx.agents.createFromData(child, {
        mode: "create",
        agentOptions: agentOptions(config),
        signal,
        setup: agentCtx => composeAgent(agentCtx, { cwd: params.cwd, mcpServers: params.mcpServers ?? [] }),
      });
      record = new AcpSession(ctx, handle, notify);
      if (closed || signal?.aborted) throw internalError("Fork canceled");
      sessions.set(childId, record);
      await ctx.sessions.flush(record.agent.session);
      return { sessionId: childId, configOptions: await record.configOptions(signal) };
    } catch (error) {
      if (record) await record.close("fork activation failed");
      else if (handle) await handle.dispose();
      throw error;
    } finally {
      source[Symbol.dispose]();
    }
  }
`;

const hostForkVersions = new Set(['0.3.0-rc.2', '0.3.0-rc.3', '0.4.0-rc.2']);
const supportedVersions = new Set(['0.2.1-rc.2', '0.2.2-rc.1', '0.2.2-rc.5', ...hostForkVersions]);

function patchDshHistory(source, hostFile, version = '0.2.1-rc.2') {
  const apply = '\tconst implementation = {';
  const chain = 'agent({ name: "deepseek-harness-acp" })';
  const parentFilters = !['0.2.2-rc.1', '0.2.2-rc.5'].includes(version);
  const usesHostFork = hostForkVersions.has(version);
  const resume = parentFilters && !usesHostFork ? 'persisted.origin === "subagent" || persisted.parentSession !== void 0'
    : 'persisted.origin === "subagent"';
  const listing = parentFilters && !usesHostFork ? 'header.origin === "subagent" || header.parentSession !== void 0'
    : 'header.origin === "subagent"';
  const capability = '\t\t\t\t\t\tresume: {}';
  const inject = '\t"sessionPersistence",';
  if ([apply, chain, resume, listing, capability, inject].some(marker => source.split(marker).length !== 2)) return null;
  const filtered = parentFilters && !usesHostFork ? source
    .replace(resume, 'persisted.origin === "subagent" || persisted.parentSession !== void 0 && !persisted.isSeeded')
    .replace(listing, 'header.origin === "subagent" || header.parentSession !== void 0 && !header.isSeeded') : source;
  // 0.2.2 moved model state into Agent.model. Its AcpSession creates the
  // controller itself; the older constructor/setup contract no longer exists.
  const forkHandlers = parentFilters ? handlers : handlers
    .replace('    const modelControl = new AcpModelControl(ctx.llm, initialSelection(config));\n', '')
    .replace('modelControl.install(agentCtx);', 'installModelSelection(agentCtx);')
    .replace('new AcpSession(ctx, handle, modelControl, notify)', 'new AcpSession(ctx, handle, notify)');
  const selectedForkHandlers = usesHostFork ? hostFork03 : forkHandlers;
  const hostImport = usesHostFork ? '' : 'import { SessionCommandController as CamelliaHostFork } from ' + JSON.stringify(pathToFileURL(hostFile).href) + ';\n';
  const hostInject = '\t"sessionQuery",';
  return hostImport
    + filtered.replace(inject, inject + '\n' + hostInject)
      .replace(capability, capability + ',\n\t\t\t\t\t\tfork: {}')
      .replace(apply, selectedForkHandlers + '\n' + composerStatsHandlers + '\n' + apply)
      .replace('if (record?.ownsSession(session) === true) record.onSessionEvent(session, event)',
        'if (record?.ownsSession(session) === true) { record.onSessionEvent(session, event); camelliaEmitStats(session, event) }')
      .replace(chain, chain
        + '.onRequest("session/camellia_history_boundary", params => params, ({ params }) => camelliaBoundary(params))'
        + '.onRequest("session/camellia_stats", params => params, async ({ params }) => {'
        + ' if (typeof params.sessionId !== "string" || params.sessionId.length === 0) throw invalidParams("sessionId is required");'
        + ' const source = await ctx.sessionQuery.observeSession(params.sessionId);'
        + ' try { return camelliaStats(source.events); } finally { source[Symbol.dispose](); } })'
        + '.onRequest("session/camellia_fork", params => params, ({ params, signal }) => camelliaFork(params, signal))'
        + '.onRequest(methods.agent.session.fork, ({ params, signal }) => camelliaFork(params, signal))');
}

const cache = new Map();
const patchDigest = createHash('sha256').update(handlers + '/' + hostFork03 + '/' + composerStatsHandlers).digest('hex');
function prepareDshHistory(runtime) {
  try {
    const requireNative = createRequire(path.resolve(runtime.file));
    const acpFile = requireNative.resolve('@deepseek-ai/dsh-acp');
    const hostFile = requireNative.resolve('@deepseek-ai/dsh-api-session-controller');
    const metadata = file => JSON.parse(fs.readFileSync(path.resolve(path.dirname(file), '../package.json'), 'utf8'));
    const version = metadata(acpFile).version;
    if (!supportedVersions.has(version) || metadata(hostFile).version !== version) return null;
    const stats = [patchDigest, ...([acpFile, hostFile].map(file => { const s = fs.statSync(file); return file + ':' + s.size + ':' + s.mtimeMs; }))].join('|');
    if (cache.has(stats) && fs.existsSync(cache.get(stats))) return cache.get(stats);
    const host = fs.readFileSync(hostFile, 'utf8');
    if (!host.includes('var SessionCommandController = class')
      || (!host.includes('const seed = buildForkSeed(source.events, boundary);') && !hostForkVersions.has(version))) return null;
    const derivedHost = hostForkVersions.has(version) ? hostFile
      : nativeHistoryModule(hostFile, host + '\nexport { SessionCommandController };\n');
    const patched = patchDshHistory(fs.readFileSync(acpFile, 'utf8'), derivedHost, version);
    if (!patched) return null;
    const file = nativeHistoryModule(acpFile, patched);
    cache.set(stats, file);
    return file;
  } catch (error) {
    if (['ENOENT', 'MODULE_NOT_FOUND', 'EACCES', 'EPERM', 'EROFS'].includes(error.code) || error instanceof SyntaxError) return null;
    throw error;
  }
}

module.exports = { patchDshHistory, prepareDshHistory };
