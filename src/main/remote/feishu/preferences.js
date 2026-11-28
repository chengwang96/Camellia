'use strict';

const { readJson, writeJson } = require('../../../shared/json-store');
const ENGINES = new Set(['claude', 'codex', 'dsh', 'kimi', 'antigravity', 'grok']);

class FeishuPreferences {
  constructor({ file }) {
    this.file = file;
    const stored = readJson(file, { version: 1, engine: 'dsh', workspaceId: null, enabled: false });
    if (!stored || stored.version !== 1) throw new Error('Invalid Feishu preferences');
    this.value = {
      engine: ENGINES.has(stored.engine) ? stored.engine : 'dsh',
      workspaceId: typeof stored.workspaceId === 'string' && stored.workspaceId ? stored.workspaceId : null,
      enabled: stored.enabled === true,
    };
  }

  view() {
    return { ...this.value };
  }

  save({ engine, workspaceId, enabled }) {
    if (engine !== undefined && !ENGINES.has(engine)) throw new Error('Invalid Feishu engine');
    if (workspaceId !== undefined && workspaceId !== null && typeof workspaceId !== 'string')
      throw new Error('Invalid Feishu workspace');
    this.value = { engine: engine === undefined ? this.value.engine : engine,
      workspaceId: workspaceId === undefined ? this.value.workspaceId : workspaceId || null,
      enabled: enabled === undefined ? this.value.enabled : enabled === true };
    writeJson(this.file, { version: 1, ...this.value });
    return this.view();
  }
}

module.exports = { FeishuPreferences, ENGINES };
