'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { nativeHistoryModule } = require('./native-history-module');
const { patchKimiHistory, supportsKimiAcp } = require('./kimi-native-history');
const { patchKimiBackground } = require('./kimi-background');
const { patchKimiAcpTurns } = require('./kimi-acp-turns');
const { patchKimiToolsInline } = require('./kimi-tools-inline');

const handlers = `
function camelliaSteerParams(params) {
  if (!params || typeof params.sessionId !== "string" || params.sessionId.length === 0 || !Array.isArray(params.prompt))
    throw RequestError$1.invalidParams(params, "sessionId and prompt content are required");
  return params;
}
async function camelliaSteer(server, params) {
  await server.ensureAuthed?.();
  const acpSession = server.getSession(params.sessionId);
  if (!acpSession) throw RequestError$1.invalidParams(params, "Session must be loaded");
  const driver = acpSession.driver, expectedTurnId = driver?.turnId;
  if (!driver || driver.settled || !Number.isSafeInteger(expectedTurnId))
    throw RequestError$1.invalidParams(params, "The active turn is not ready or has already finished");
  const input = await acpSession.preparePromptContent(params.prompt);
  if (input === void 0) throw RequestError$1.invalidParams(params, "The active turn was cancelled");
  if (acpSession.driver !== driver || driver.settled || driver.turnId !== expectedTurnId)
    throw RequestError$1.invalidParams(params, "The active turn changed before the instruction was accepted");
  return server.camelliaSteer(params.sessionId, input, expectedTurnId);
}
`;

function patchKimiSteer(source) {
  const anchor = 'function createAcpAgentApp(getServer) {';
  const chain = 'return agent({ name: "kimi-code-acp" })';
  const owner = '\tlet closePromise;\n\tconst close = async () => {';
  const legacyContracts = [
    'IAgentPromptChannel = createDecorator("agentPromptService")',
    'async submitSteer(payload)',
    'activeTurnId: this.active?.id',
  ];
  const modernContracts = [
    'activeTurnId: loop?.state.turn?.id ?? active?.id',
  ];
  const modernAdmit = [
    'const { id, entry: admitted } = this.admit(entry);',
    'const { id, entry: admitted } = this.admit(entry, running);',
  ].filter(marker => source.split(marker).length === 2);
  const modernSend = [
    'this.sendNotification(admitted, true);',
    'this.loop.sendNow(admitted);',
  ].filter(marker => source.split(marker).length === 2);
  const promptStateMethods = [
    ['promptHandle(id) {', 'promptHandle'],
    ['promptSnapshot(id) {', 'promptSnapshot'],
  ].filter(([marker]) => source.split(marker).length === 2);
  // 2.6 moved immediate input to sendNow and can finish the current native
  // turn before starting the correction. Keep the ACP response attached to
  // that continuation, rather than reporting an empty completed response.
  const matches = contracts => contracts.every(marker => source.split(marker).length === 2);
  const modern = matches(modernContracts) && modernAdmit.length === 1 && modernSend.length === 1, legacy = matches(legacyContracts);
  if (source.includes('session/camellia_steer')
      || modern === legacy
      || promptStateMethods.length !== 1
      || [anchor, chain, owner, 'async preparePromptContent(blocks)'].some(marker => source.split(marker).length !== 2)) return null;
  if (modern && !source.includes('camelliaPromptEnded(event, aborted) {')) {
    source = patchKimiAcpTurns(source);
    if (!source) return null;
  }
  // Kimi 2.8 accepts a normalized content entry in sendNow; earlier 2.6/2.7
  // builds expect the { message, meta } notification envelope.
  const contentEntrySteer = source.split('this.sendNowEntries(input)').length === 2;
  return source.replace(owner, `
  server.camelliaSteer = async (sessionId, input, expectedTurnId) => {
    const native = getLiveSessionById(core.accessor, sessionId);
    const agent = native?.accessor.get(IAgentLifecycleService).handleOf("main");
    const loop = agent?.accessor.get(IAgentLoopService);
    const status = loop?.snapshot();
    if (status?.state !== "running" || status.activeTurnId !== expectedTurnId || status.activePromptId === void 0)
      throw RequestError$1.invalidParams({ sessionId }, "The active turn changed or is unavailable");
    const instruction = ${contentEntrySteer
    ? `{ role: "user", content: [...input], attributes: { origin: { kind: "user" } } }`
    : `{
      message: { role: "user", content: [...input] },
      meta: { origin: { kind: "user" }, tracked: true }
    }`};
    const { id } = loop.${modern ? 'sendNow' : 'submit'}(instruction${modern ? '' : ', { steerIfActive: true }'});
    const handle = loop.${promptStateMethods[0][1]}(id);
    if (!handle || ["blocked", "failed", "cancelled"].includes(handle.state))
      throw new Error("Kimi did not accept the instruction for the expected turn. Check the conversation before retrying.");
    ${modern ? `const driver = server.getSession(sessionId)?.driver;
    if (driver && !driver.settled) (driver.camelliaSteers ||= new Set()).add(id);` : ''}
    return { turnId: expectedTurnId, promptId: id };
  };
` + owner).replace(anchor, handlers + '\n' + anchor).replace(chain, chain
    + '.onRequest("session/camellia_steer", camelliaSteerParams, async ctx => camelliaSteer(await getServer(), ctx.params))');
}

const cache = new Map();
const unsupported = { nativeHistory: false, nativeSteer: false, nativeToolsInline: false };
function patchKimiRuntime(source) {
  const history = patchKimiHistory(source);
  // A runtime that misses the history contract may still support steering;
  // distinguish "not attempted" from a rejected steer patch.
  const steered = patchKimiSteer(history || source);
  if (!history && steered === null) return { patched: null, ...unsupported };
  const background = history && patchKimiBackground(steered || history);
  const inline = patchKimiToolsInline(background || steered || history || source);
  return { patched: inline || background || steered || history, nativeHistory: Boolean(history), nativeSteer: Boolean(steered),
    ...(background ? { nativeBackgroundTasks: true } : {}),
    nativeToolsInline: Boolean(inline),
    ...(history?.includes('session/camellia_stats') ? { nativeComposerStats: true } : {}) };
}
function prepareKimiRuntime(runtime) {
  try {
    const metadata = JSON.parse(fs.readFileSync(path.resolve(path.dirname(runtime), '../package.json'), 'utf8'));
    const stat = fs.statSync(runtime), key = runtime + ':' + metadata.version + ':' + stat.size + ':' + stat.mtimeMs;
    if (cache.has(key) && fs.existsSync(cache.get(key).file)) return cache.get(key);
    const source = fs.readFileSync(runtime, 'utf8');
    if (!supportsKimiAcp(metadata, runtime, source)) return { file: runtime, ...unsupported };
    const { patched, ...capabilities } = patchKimiRuntime(source);
    if (!capabilities.nativeToolsInline)
      throw new Error('Kimi cannot inline the Camellia Goal server. The Goal, scheduled-task and native task tools could not be exposed without changing native behavior. Update the runtime or report that Camellia tools are unavailable.');
    const result = { file: patched ? nativeHistoryModule(runtime, patched) : runtime, ...capabilities };
    cache.set(key, result);
    return result;
  } catch (error) {
    if (['ENOENT', 'EACCES', 'EPERM', 'EROFS'].includes(error.code) || error instanceof SyntaxError)
      return { file: runtime, ...unsupported };
    throw error;
  }
}

module.exports = { patchKimiSteer, patchKimiRuntime, prepareKimiRuntime };
