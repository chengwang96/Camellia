'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { nativeHistoryModule } = require('./native-history-module');
const { patchKimiAcpTurns } = require('./kimi-acp-turns');
const { patchKimiComposerStats } = require('./kimi-composer-stats');

const kimiAcpVersions = new Set(['2.4.0', '2.4.1', '2.5.1', '2.5.2', '2.6.2', '2.6.3', '2.7.0', '2.8.1', '2.9.0', '2.9.1', '2.10.0', '2.10.1', '2.11.0', '2.11.1']);
function kimiAcpVerificationFile(runtime) {
  return path.join(path.dirname(runtime), '.camellia-acp-verified');
}
function kimiAcpFingerprint(metadata, source) {
  return createHash('sha256').update(metadata.version + '\n').update(source).digest('hex');
}
function supportsKimiAcp(metadata, runtime, source) {
  if (metadata.name !== '@moonshot-ai/kimi-code') return false;
  if (kimiAcpVersions.has(metadata.version)) return true;
  try {
    return fs.readFileSync(kimiAcpVerificationFile(runtime), 'utf8') === kimiAcpFingerprint(metadata, source);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// The official engine owns undo, including checkpoint/compaction validation
// and derived-state reconciliation. Only expose that engine operation over
// ACP; do not splice its event log or reproduce its state machine here.
const handlers = `
function camelliaHistoryParams(params) {
  if (!params || typeof params.sessionId !== "string")
    throw RequestError$1.invalidParams(params, "sessionId is required");
  return params;
}
async function camelliaHistoryState(server, params) {
  await server.ensureAuthed?.();
  if (!server.getSession(params.sessionId)) throw RequestError$1.invalidParams(params, "Session must be loaded");
  const history = (await server.klient.session(params.sessionId).agent("main").getContext()).history;
  const check = precheckUndo(history, 1);
  if (!check.ok) return { unavailable: check.reason };
  const anchor = history.findLast(isUndoAnchor);
  const text = anchor?.content?.filter(part => part.type === "text").map(part => part.text).join("\\n") || "";
  const { createHash } = await import("node:crypto");
  return { undoCount: 1, undoDigest: createHash("sha256").update(JSON.stringify(history)).digest("hex"), text };
}
async function camelliaForkUndo(server, params) {
  if (params.undoCount !== 1 || !/^[a-f0-9]{64}$/.test(params.undoDigest || ""))
    throw RequestError$1.invalidParams(params, "An exact undo boundary is required");
  const boundary = await camelliaHistoryState(server, params);
  if (boundary.unavailable || boundary.undoDigest !== params.undoDigest)
    throw RequestError$1.invalidParams(undefined, "Native history changed or crossed a compaction boundary");
  let child;
  try {
    child = await server.unstable_forkSession({ sessionId: params.sessionId });
    await server.camelliaUndo(child.sessionId);
    await server.closeSession({ sessionId: child.sessionId });
    const rebound = await server.resumeSession({ sessionId: child.sessionId, mcpServers: params.mcpServers || [] });
    return { ...child, ...rebound };
  } catch (error) {
    if (child) await server.closeSession({ sessionId: child.sessionId }).catch(() => {});
    throw error;
  }
}
function camelliaTitleParams(params) {
  if (!params || typeof params.sessionId !== "string" || params.sessionId.length === 0)
    throw RequestError$1.invalidParams(params, "sessionId is required");
  return { sessionId: params.sessionId, force: params.force === true,
    prompt: typeof params.prompt === "string" ? params.prompt.trim().slice(0, 400) : "" };
}
async function camelliaGenerateTitle(server, params) {
  await server.ensureAuthed?.();
  if (!server.getSession(params.sessionId)) throw RequestError$1.invalidParams(params, "Session must be loaded");
  const session = server.klient.session(params.sessionId);
  let title;
  if (params.prompt) {
    title = await server.camelliaTitle(params.sessionId, params.prompt, params.force);
  } else {
    title = await session.generateTitle({
      force: params.force,
      source: "first_turn"
    });
  }
  if (typeof title === "string" && title.length > 0) return { title };
  const metadata = await session.get();
  return { title: metadata?.titleKind === "generated" && typeof metadata.title === "string" ? metadata.title : "" };
}
`;

function patchKimiHistory(source) {
  const anchor = 'function createAcpAgentApp(getServer) {';
  const chain = 'return agent({ name: "kimi-code-acp" })';
  const owner = '\tlet closePromise;\n\tconst close = async () => {';
  // Pin the integration to the verified engine/ACP contracts. A changed
  // runtime retains portable editing instead of guessing at private APIs.
  const modernContracts = ['activeUndoChain() {', 'undoResult(turns) {', 'return cutTurnUndo(chain, pairedLegacyUndoLines, turns);'];
  // 2.6 derives undo boundaries from the active journal branch. Ask the
  // native undo service for its cut and hash that branch, including turns
  // that do not survive in the projected conversation context.
  const modern = modernContracts.every(marker => source.split(marker).length === 2);
  const legacy = source.split('function precheckUndo(history, count)').length === 2;
  if (modern === legacy || source.split(anchor).length !== 2 || source.split(chain).length !== 2 || source.split(owner).length !== 2
      || !source.includes('async undoHistory(count = 1)')
      || !source.includes('async unstable_forkSession(params)')) return null;
  source = patchKimiAcpTurns(source);
  if (!source) return null;
  const bridgeHandlers = modern ? handlers.replace(
    /  const history = \(await server\.klient[\s\S]*?return \{ undoCount: 1,[^\n]+\n/,
    '  return server.camelliaHistoryState(params.sessionId);\n') : handlers;
  const patched = source.replace(owner, `
  ${modern ? `server.camelliaHistoryState = async sessionId => {
    const native = getLiveSessionById(core.accessor, sessionId);
    const agent = native?.accessor.get(IAgentLifecycleService).handleOf("main");
    if (!agent) throw new Error("Main agent is not live");
    const undo = agent.accessor.get(IAgentConversationUndoService);
    await undo.wire.drainPersisted();
    const boundary = undo.undoResult(1);
    if (!boundary.cut) return { unavailable: boundary.stoppedAtCompaction ? "compaction_boundary" : "empty" };
    const { chain } = undo.activeUndoChain();
    const { createHash } = await import("node:crypto");
    const text = boundary.cut.anchor.input.filter(part => part.type === "text").map(part => part.text).join("\\n");
    return { undoCount: 1, undoDigest: createHash("sha256").update(JSON.stringify(chain)).digest("hex"), text };
  };` : ''}
  server.camelliaUndo = async sessionId => {
    const session = getLiveSessionById(core.accessor, sessionId);
    const agent = session?.accessor.get(IAgentLifecycleService).handleOf("main");
    if (!agent) throw new Error("Forked main agent is not live");
    await agent.accessor.get(IAgentConversationUndoService).undo(1);
  };
  server.camelliaTitle = async (sessionId, prompt, force) => {
    const native = getLiveSessionById(core.accessor, sessionId);
    const titles = native?.accessor.get(ISessionTitleService);
    if (!titles) throw new Error("Kimi native title service is unavailable");
    return titles.generateAndApply("user: " + prompt, force);
  };
` + owner).replace(anchor, bridgeHandlers + '\n' + anchor).replace(chain, chain
    + '.onRequest("session/camellia_history_boundary", camelliaHistoryParams, async ctx => camelliaHistoryState(await getServer(), ctx.params))'
    + '.onRequest("session/camellia_fork_undo", camelliaHistoryParams, async ctx => camelliaForkUndo(await getServer(), ctx.params))'
    + '.onRequest("session/camellia_generate_title", camelliaTitleParams, async ctx => camelliaGenerateTitle(await getServer(), ctx.params))');
  return patchKimiComposerStats(patched);
}

const cache = new Map();
function prepareKimiHistory(runtime) {
  try {
    const metadata = JSON.parse(fs.readFileSync(path.resolve(path.dirname(runtime), '../package.json'), 'utf8'));
    const stat = fs.statSync(runtime), key = runtime + ':' + metadata.version + ':' + stat.size + ':' + stat.mtimeMs;
    if (cache.has(key) && fs.existsSync(cache.get(key))) return cache.get(key);
    const source = fs.readFileSync(runtime, 'utf8');
    if (!supportsKimiAcp(metadata, runtime, source)) return null;
    const patched = patchKimiHistory(source);
    if (!patched) return null;
    const file = nativeHistoryModule(runtime, patched);
    cache.set(key, file);
    return file;
  } catch (error) {
    if (['ENOENT', 'EACCES', 'EPERM', 'EROFS'].includes(error.code) || error instanceof SyntaxError) return null;
    throw error;
  }
}

module.exports = { prepareKimiHistory, patchKimiHistory, supportsKimiAcp, kimiAcpVerificationFile, kimiAcpFingerprint };
