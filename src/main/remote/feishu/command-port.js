'use strict';

const { randomUUID } = require('node:crypto');

// A Feishu chat is an internal control surface, not a paired phone. Give the
// existing command implementation the same validation and receipts without
// inserting a token-bearing device into the Mobile access store.
function principal(openId) {
  return { id: 'feishu:' + openId, name: 'Feishu', permission: 'control',
    auth: 'feishu', workspaceIds: [], allWorkspaces: true, includeUnassigned: true };
}

class FeishuCommandPort {
  constructor({ commands, reader, access, requestId = randomUUID, resolvePrincipal = null,
    workspaceId = null }) {
    Object.assign(this, { commands, reader, access, requestId, resolvePrincipal, workspaceId });
    if (access && !Array.isArray(access.devices)) throw new Error('Feishu command port requires the remote access store');
  }

  // The command journal and the message queue resolve a caller later, so the
  // principal must stay resolvable after this call returns. Install one
  // channel-lifetime resolver that checks the live binding store.
  install() {
    if (!this.commands) return () => {};
    const previous = this.commands.resolveDevice;
    this.commands.resolveDevice = id => {
      if (typeof id !== 'string' || !id.startsWith('feishu:')) return previous ? previous(id) : null;
      const subject = id.slice('feishu:'.length);
      const binding = this.resolvePrincipal ? this.resolvePrincipal(subject) : null;
      return binding ? principal(binding.openId) : null;
    };
    return () => { this.commands.resolveDevice = previous; };
  }

  async execute({ openId, deviceId = null, conversationId = null, action, payload = {}, instanceId }) {
    // A stable channel device ID lets a later queue drain resolve the same
    // principal after the originating HTTP-like call has returned. The resolver
    // checks the current binding, so unbinding still invalidates it at once.
    const device = { ...principal(openId), id: deviceId || 'feishu:' + openId };
    const body = { ...payload, requestId: payload.requestId || this.requestId(), action, instanceId };
    return this.commands.execute(device, conversationId, body, instanceId);
  }
}

module.exports = { FeishuCommandPort, principal };
