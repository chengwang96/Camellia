'use strict';

// Kimi reports per-step provider usage together with the same first-token
// window its CLI uses for TPS. Forward that native unit over ACP so Camellia
// never has to guess decode speed from tool gaps or wall-clock time.
function camelliaKimiStepStats(event) {
  if (!event || typeof event !== 'object') return null;
  const usage = event.usage;
  if (!usage || typeof usage !== 'object') return null;
  const count = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
  const outputTokens = count(usage.output);
  if (outputTokens === undefined) return null;
  const inputTokens = count(usage.inputOther);
  const cacheReadTokens = count(usage.inputCacheRead);
  const cacheWriteTokens = count(usage.inputCacheCreation);
  // Kimi's own TPS divides output tokens by the stream window from the first
  // token to the settled end. Server decode time is only a fallback for
  // runtimes that omit the client-observed window.
  const duration = [event.llmStreamDurationMs, event.llmServerDecodeMs]
    .find(value => typeof value === 'number' && Number.isFinite(value) && value > 0);
  return {
    usage: {
      outputTokens,
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    },
    step: { decodeMs: duration || 0, decodeTokens: outputTokens },
  };
}

async function camelliaKimiWireStats(home, sessionId) {
  const stats = { decodeMs: 0, decodeTokens: 0 };
  if (typeof home !== 'string' || !home || typeof sessionId !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(sessionId)) return stats;
  let fs, path;
  try {
    fs = await import('node:fs/promises');
    path = await import('node:path');
  } catch {
    return stats;
  }
  const root = path.join(home, 'sessions');
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return stats;
  }
  const candidates = [path.join(root, sessionId),
    ...entries.filter(entry => entry.isDirectory()).map(entry => path.join(root, entry.name, sessionId))];
  const readWire = async file => {
    try {
      return await fs.readFile(file, 'utf8');
    } catch {
      return null;
    }
  };
  let text = null;
  for (const dir of candidates) {
    text = await readWire(path.join(dir, 'agents', 'main', 'wire.jsonl'));
    if (text !== null) break;
  }
  if (text === null) {
    const found = [];
    const walk = async (dir, depth) => {
      let list;
      try {
        list = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of list) {
        if (entry.isSymbolicLink()) continue;
        const next = path.join(dir, entry.name);
        if (entry.isFile() && entry.name === 'wire.jsonl') {
          if (['main', 'root', sessionId].includes(path.basename(dir))) found.push(next);
        } else if (entry.isDirectory() && depth < 4 && found.length < 4) {
          await walk(next, depth + 1);
        }
      }
    };
    for (const dir of candidates) await walk(dir, 0);
    for (const file of found) {
      text = await readWire(file);
      if (text !== null) break;
    }
  }
  if (text === null) return stats;
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('"step.end"')) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record?.type !== 'context.append_loop_event' || record.event?.type !== 'step.end') continue;
    const parsed = camelliaKimiStepStats(record.event);
    if (!parsed || !(parsed.step.decodeMs > 0) || !(parsed.step.decodeTokens > 0)) continue;
    stats.decodeMs += parsed.step.decodeMs;
    stats.decodeTokens += parsed.step.decodeTokens;
  }
  return stats;
}

function patchKimiComposerStats(source) {
  const anchor = 'function createAcpAgentApp(getServer) {';
  const chain = 'return agent({ name: "kimi-code-acp" })';
  const initAnchor = '\t\tasync init(readMode) {';
  const initEnd = '\t\t\tawait this.refreshSkills();\n\t\t}';
  const owner = '\tlet closePromise;\n\tconst close = async () => {';
  if (source.includes('session/camellia_stats')) return source;
  const contracts = [anchor, chain, initAnchor, initEnd, owner,
    '"turn.step.completed": { kind: "stream"',
    'llmStreamDurationMs: step.timing?.streamDurationMs'];
  if (contracts.some(marker => source.split(marker).length !== 2)) return source;

  const helpers = `
function camelliaStatsParams(params) {
  if (!params || typeof params.sessionId !== "string" || params.sessionId.length === 0)
    throw RequestError$1.invalidParams(params, "sessionId is required");
  return params;
}
${camelliaKimiStepStats.toString()}
${camelliaKimiWireStats.toString()}
`;
  const methods = `
		async camelliaSeedStats() {
			this.camelliaStats = { decodeMs: 0, decodeTokens: 0 };
			try {
				if (typeof process !== "object" || typeof process?.env?.KIMI_CODE_HOME !== "string") return;
				if (typeof camelliaKimiWireStats !== "function") return;
				const stats = await camelliaKimiWireStats(process.env.KIMI_CODE_HOME, this.sessionId);
				if (stats && Number.isFinite(stats.decodeMs) && Number.isFinite(stats.decodeTokens)
					&& stats.decodeMs >= 0 && stats.decodeTokens >= 0)
					this.camelliaStats = { decodeMs: stats.decodeMs, decodeTokens: stats.decodeTokens };
			} catch {}
		}
		camelliaRecordStep(event) {
			try {
				if (typeof camelliaKimiStepStats !== "function") return;
				const parsed = camelliaKimiStepStats(event);
				if (!parsed) return;
				const current = this.camelliaStats || { decodeMs: 0, decodeTokens: 0 };
				const stats = parsed.step.decodeMs > 0 && parsed.step.decodeTokens > 0
					? { decodeMs: current.decodeMs + parsed.step.decodeMs, decodeTokens: current.decodeTokens + parsed.step.decodeTokens }
					: current;
				this.camelliaStats = stats;
				this.emit({
					sessionId: this.sessionId,
					update: {
						sessionUpdate: "usage_update",
						used: 0,
						size: 1,
						_meta: {
							camelliaUsage: parsed.usage,
							...(stats.decodeMs > 0 ? { camelliaStats: { decodeMs: stats.decodeMs, decodeTokens: stats.decodeTokens } } : {}),
							camelliaStep: parsed.step
						}
					}
				});
			} catch {}
		}
`;
  const hook = `\t\t\tawait this.camelliaSeedStats();
			this.subscriptions.push(events.on("turn.step.completed", event => {
				this.camelliaRecordStep(event);
			}));
			await this.refreshSkills();`;
  const serverStats = `\tserver.camelliaStats = async sessionId => {
		const live = server.getSession(sessionId);
		if (live?.camelliaStats) return { decodeMs: live.camelliaStats.decodeMs, decodeTokens: live.camelliaStats.decodeTokens };
		if (typeof camelliaKimiWireStats !== "function") return { decodeMs: 0, decodeTokens: 0 };
		return camelliaKimiWireStats(typeof process === "object" ? process.env?.KIMI_CODE_HOME : void 0, sessionId);
	};
`;
  return source
    .replace(anchor, helpers + anchor)
    .replace(initAnchor, methods + initAnchor)
    .replace(initEnd, hook + '\n\t\t}')
    .replace(owner, serverStats + owner)
    .replace(chain, chain + '.onRequest("session/camellia_stats", camelliaStatsParams, async ctx => (await getServer()).camelliaStats(ctx.params.sessionId))');
}

module.exports = { camelliaKimiStepStats, camelliaKimiWireStats, patchKimiComposerStats };
