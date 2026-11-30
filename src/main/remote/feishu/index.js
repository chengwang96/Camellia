'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const lark = require('@larksuiteoapi/node-sdk');
const { FeishuCredentials } = require('./credentials');
const { FeishuBindings } = require('./bindings');
const { FeishuConversationMap } = require('./conversation-map');
const { messageEvent, cardEvent, menuEvent, FeishuEventLedger } = require('./events');
const { splitText, messageContent, richContent, safeError } = require('./format');
const { FeishuCommandPort } = require('./command-port');
const { FeishuPreferences } = require('./preferences');
const { RemoteReadModel } = require('../read-model');
const { settingsView } = require('../settings');
const { approval } = require('../approvals');
const { FeishuStreamCard, FeishuNativeStreamCard } = require('./streaming');
const { FeishuMediaStore, imageForAttachment, outgoing: outgoingMedia, artifactIndex, downloadMany } = require('./media');
const { PAGE_SIZE, displayName, page: artifactPage, summaryText: artifactSummary, listLines: artifactLines } = require('./artifacts');
const { FeishuOutbox } = require('./outbox');
const { FeishuActionStore } = require('./action-store');
const { classifyError } = require('./connection');
const { botMenuPayload: buildBotMenu, menuSelection } = require('./menu');
const { listArtifacts, openArtifact } = require('../artifacts');

const ENGINE_NAMES = { claude: 'Claude Code', codex: 'Codex CLI', dsh: 'DeepSeek Harness',
  kimi: 'Kimi Code', antigravity: 'Antigravity', grok: 'Grok Build' };
const ENGINE_ALIASES = { claude: 'claude', codex: 'codex', dsh: 'dsh', deepseek: 'dsh',
  kimi: 'kimi', antigravity: 'antigravity', grok: 'grok' };

// Feishu's message `uuid` (deduplication key) accepts at most 50 characters
// and only letters/digits/hyphens. Local outbox ids embed a conversation id,
// chat id and sequence, so they routinely exceed that. Map any long stable key
// to a short, deterministic hash; the same input still maps to the same uuid.
function dedupeUuid(key, suffix = '') {
  const input = suffix ? `${String(key)}:${suffix}` : String(key);
  const hash = createHash('sha1').update(input).digest('hex').slice(0, 18);
  const prefix = String(key).replace(/[^a-z0-9-]/gi, '').slice(0, 10).toLowerCase();
  return (prefix ? `${prefix}-${hash}` : hash).slice(0, 50);
}

function shortModelName(value, limit = 48) {
  const text = String(value || '');
  return text.length > limit ? text.slice(0, Math.max(1, limit - 1)) + '…' : text;
}

function cleanText(value, limit = 20_000) {
  return String(value || '').replace(/\r\n?/g, '\n').slice(0, limit);
}

class FeishuChannel {
  constructor({ dataDir, manager, access, commands, safeStorage, preferences = () => ({}), log = () => {} }) {
    Object.assign(this, { dataDir, manager, access, commands, safeStorage, preferences, log });
    this.directory = path.join(dataDir, 'remote', 'feishu');
    this.credentials = new FeishuCredentials({ file: path.join(this.directory, 'credentials.json'), safeStorage });
    this.bindings = new FeishuBindings({ file: path.join(this.directory, 'bindings.json') });
    this.maps = new FeishuConversationMap({ file: path.join(this.directory, 'conversations.json') });
    this.media = new FeishuMediaStore({ directory: path.join(this.directory, 'media') });
    this.prefs = new FeishuPreferences({ file: path.join(this.directory, 'preferences.json') });
    // The ledger is durable so a Feishu retry after a Camellia restart cannot
    // start the same engine turn twice. It stores hashed identities, never
    // message bodies.
    this.ledger = new FeishuEventLedger({ file: path.join(this.directory, 'events.json'),
      onError: error => this.log('Feishu event ledger: ' + safeError(error)) });
    this.outbox = new FeishuOutbox({ file: path.join(this.directory, 'outbox.json'),
      onError: error => this.log('Feishu outbox: ' + safeError(error)) });
    this.actions = new FeishuActionStore({ file: path.join(this.directory, 'actions.json'),
      onError: error => this.log('Feishu action store: ' + safeError(error)) });
    this.reader = new RemoteReadModel(manager);
    this.port = new FeishuCommandPort({ commands, reader: this.reader, access,
      resolvePrincipal: openId => this.bindings.get(openId) });
    this.removeResolver = this.port.install();
    // Journaled commands resolve through a stable per-user channel ID. A later
    // queue drain still reaches the live binding, and unbinding revokes it.
    this.deviceId = openId => 'feishu:' + openId;
    this.state = 'disabled';
    this.error = '';
    this.started = false;
    this.client = null;
    this.ws = null;
    this.enabled = this.prefs.view().enabled;
    this.closed = false;
    this.watchers = new Map();
    this.listEntries = new Map();
    this.modelEntries = new Map();
    this.approvalActions = new Map();
    this.approvalCards = new Map();
    this.questionRequests = new Map();
    this.streamCards = new Map();
    this.nativeStreaming = true;
    this.queueLists = new Map();
    // Artifact pickers are short-lived lists scoped to one direct chat. The
    // entry stores the verified artifact id, never a filesystem path.
    this.artifactLists = new Map();
    this.artifactViews = new Map();
    this.artifactPickers = new Map();
    this.lastEventAt = 0;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.diagnostics = [];
  }

  view() {
    const credential = this.credentials.status();
    return { enabled: this.enabled, state: this.state, error: this.error, appId: credential.appId,
      configured: credential.configured, credentialError: credential.error,
      connected: this.state === 'connected', lastEventAt: this.lastEventAt,
      diagnostics: this.diagnostics.slice(-10),
      bindings: this.bindings.view(), mappings: this.maps.view(), preferences: this.prefs.view(),
      workspaces: this.reader.workspaces() };
  }

  async configure({ appId, appSecret }) {
    if (this.state === 'connecting' || this.state === 'connected') await this.disconnect();
    const saved = this.credentials.save({ appId, appSecret });
    this.error = '';
    this.state = 'configured';
    return { ...saved, ...this.view() };
  }

  async remove() {
    await this.disconnect();
    this.credentials.remove();
    this.enabled = false;
    this.prefs.save({ enabled: false });
    this.state = 'disabled';
    return this.view();
  }

  async enable() {
    if (this.enabled && this.state === 'connected') return this.view();
    this.credentials.read();
    this.enabled = true;
    this.started = true;
    this.prefs.save({ enabled: true });
    await this.connect();
    return this.view();
  }

  async startIfEnabled() {
    try {
      const credentials = this.credentials.read();
      if (!credentials || !this.enabled) return this.view();
      this.started = true;
      await this.connect();
      this.recoverMappings();
    } catch (error) {
      this.state = 'error';
      this.error = safeError(error);
    }
    return this.view();
  }

  async verify({ probeDirectChat = false } = {}) {
    if (!this.client) throw new Error('Feishu is not connected');
    const started = Date.now();
    const response = await this.client.request({ url: '/open-apis/bot/v3/info', method: 'GET' });
    const botOpenId = response?.bot?.open_id;
    if (typeof botOpenId !== 'string' || !botOpenId) throw new Error('Feishu bot identity is unavailable');
    const checks = { bot: true, directChat: null };
    if (!probeDirectChat) return checks;
    const bindings = this.bindings.view().users;
    if (!bindings.length) throw new Error('尚未绑定飞书账号');
    for (const binding of bindings) {
      try {
        await this.client.im.message.create({ params: { receive_id_type: 'chat_id' },
          data: { receive_id: binding.chatId, msg_type: 'text', content: messageContent('Camellia 连接自检：通道可用。') } });
        checks.directChat = true;
      } catch (error) {
        throw new Error('无法向已绑定单聊发送消息：' + safeError(error));
      }
    }
    checks.elapsedMs = Date.now() - started;
    return checks;
  }

  // Feishu's per-user bot menu is writable through the OpenAPI endpoint. Use
  // "send_message" behaviors so the entries issue ordinary slash commands and
  // need no extra event subscription. The static console menu is limited to
  // one layout per app; this per-user form gives each bound account its menu.
  botMenuPayload() {
    return buildBotMenu();
  }

  async configureBotMenu({ openId } = {}) {
    if (!this.client) throw new Error('Feishu is not connected');
    const bindings = this.bindings.view().users;
    const binding = openId ? bindings.find(user => user.openId === openId) : bindings[0];
    if (!binding) throw new Error('尚未绑定飞书账号');
    const response = await this.client.request({ url: '/open-apis/bot/v3/bot_menu', method: 'POST',
      params: { user_id_type: 'open_id' },
      data: { user_id: binding.openId, ...this.botMenuPayload() } });
    if (response?.code !== undefined && response.code !== 0)
      throw new Error('写入飞书菜单失败：' + safeError(new Error(response.msg || String(response.code))));
    const configuredAt = Date.now();
    const items = this.botMenuPayload().bot_menu.bot_menu_items
      .reduce((sum, group) => sum + group.children.length, 0);
    this.log('Feishu bot menu configured for ' + binding.openId);
    return { openId: binding.openId, items, configuredAt };
  }

  // A restart must not replay a completed answer. Resume only conversations
  // that still exist and have rows after the last delivered sequence; the
  // durable marker is updated only after the final answer is sent.
  recoverMappings() {
    const pending = this.maps.pending();
    const recoveredChats = new Set();
    for (const [chatId, conversationId] of Object.entries(pending)) {
      recoveredChats.add(chatId);
      const conversation = this.manager.items.get(conversationId);
      if (!conversation) {
        this.maps.clearPending(chatId);
        if (this.maps.get(chatId) === conversationId) this.maps.delete(chatId);
        continue;
      }
      const delivered = this.maps.pendingSeq(chatId);
      if (conversation.seq <= delivered) continue;
      this.watch(conversationId, chatId, delivered);
    }
    for (const [chatId, conversationId] of Object.entries(this.maps.view())) {
      if (recoveredChats.has(chatId)) continue;
      const conversation = this.manager.items.get(conversationId);
      if (!conversation) { this.maps.delete(chatId); continue; }
      const delivered = this.maps.deliveredSeq(chatId);
      if (conversation.seq <= delivered) continue;
      this.watch(conversationId, chatId, delivered);
    }
  }

  async disable() {
    this.enabled = false;
    this.prefs.save({ enabled: false });
    await this.disconnect();
    this.state = 'disabled';
    this.error = '';
    return this.view();
  }

  async connect() {
    if (this.closed || !this.enabled) return;
    const credentials = this.credentials.read();
    await this.disconnectClient();
    this.state = 'connecting'; this.error = '';
    try {
      const client = new lark.Client({ appId: credentials.appId, appSecret: credentials.appSecret,
        loggerLevel: lark.LoggerLevel.error });
      // Acknowledge to Feishu immediately. Model work can take minutes, while
      // the platform retries an unacknowledged event after about three seconds.
      const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error }).register({
        'im.message.receive_v1': data => {
          void this.handleMessage(data).catch(error => this.log('Feishu message failed: ' + safeError(error)));
          return undefined;
        },
      });
      // WSClient routes both events and callbacks through one EventDispatcher.
      // Register the card key on that dispatcher; a separate CardActionHandler
      // is only for an HTTP adapter and would never see this connection.
      dispatcher.register({ 'card.action.trigger': data => {
        void this.handleCard(data).catch(error => this.log('Feishu card action failed: ' + safeError(error)));
        return undefined;
      } });
      // Custom bot menu items are a separate event family. Route them through
      // the same bound-user and allowlist checks as a card button.
      dispatcher.register({ 'application.bot.menu_v6': data => {
        void this.handleMenu(data).catch(error => this.log('Feishu menu action failed: ' + safeError(error)));
        return undefined;
      } });
      const ws = new lark.WSClient({ appId: credentials.appId, appSecret: credentials.appSecret,
        loggerLevel: lark.LoggerLevel.error,
        autoReconnect: true, handshakeTimeoutMs: 20_000, wsConfig: { pingTimeout: 90 },
        onReady: () => {
          this.state = 'connected'; this.error = '';
          this.reconnectAttempt = 0;
          void this.flushOutbox().catch(error => this.log('Feishu outbox flush failed: ' + safeError(error)));
        },
        onReconnecting: () => { this.state = 'reconnecting'; },
        onReconnected: () => {
          this.state = 'connected'; this.error = '';
          this.reconnectAttempt = 0;
          void this.flushOutbox().catch(error => this.log('Feishu outbox flush failed: ' + safeError(error)));
        },
        onError: error => {
          const classified = classifyError(error);
          this.state = classified.kind === 'network' ? 'degraded' : 'error';
          this.error = classified.message;
          this.diagnostics.push({ at: Date.now(), kind: classified.kind, message: classified.message });
          if (this.diagnostics.length > 20) this.diagnostics.splice(0, this.diagnostics.length - 20);
        } });
      this.client = client; this.ws = ws;
      this.state = 'connecting';
      void ws.start({ eventDispatcher: dispatcher }).catch(error => {
        if (this.closed) return;
        this.state = 'error'; this.error = safeError(error);
      });
    } catch (error) {
      this.state = 'error'; this.error = safeError(error);
      throw error;
    }
  }

  async disconnectClient() {
    const ws = this.ws;
    this.ws = null; this.client = null;
    if (ws) { try { ws.close({ force: true }); } catch {} }
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  async disconnect() {
    await this.disconnectClient();
    this.state = 'disabled';
  }

  async sendText(chatId, text, { idempotencyKey = '' } = {}) {
    if (!this.client) throw new Error('Feishu is not connected');
    const chunks = splitText(text);
    for (const [index, chunk] of chunks.entries()) {
      const uuid = idempotencyKey ? dedupeUuid(idempotencyKey, String(index)) : undefined;
      try {
        await this.client.im.message.create({ params: { receive_id_type: 'chat_id' },
          data: { receive_id: chatId, msg_type: 'post', content: richContent(chunk),
            ...(uuid ? { uuid } : {}) } });
      } catch (error) {
        // Rich posts can be rejected by an older client or permission set. The
        // same text must still arrive; do not duplicate a successfully sent chunk.
        await this.client.im.message.create({ params: { receive_id_type: 'chat_id' },
          data: { receive_id: chatId, msg_type: 'text', content: messageContent(chunk),
            ...(uuid ? { uuid: dedupeUuid(idempotencyKey, `${index}t`) } : {}) } });
      }
    }
  }

  async sendCard(chatId, card, { idempotencyKey = '' } = {}) {
    if (!this.client) throw new Error('Feishu is not connected');
    return this.client.im.message.create({ params: { receive_id_type: 'chat_id' },
      data: { receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(card),
        ...(idempotencyKey ? { uuid: dedupeUuid(idempotencyKey) } : {}) } });
  }

  async sendMediaFile(chatId, text, file, { idempotencyKey = '', asFile = false } = {}) {
    if (!this.client) throw new Error('Feishu is not connected');
    const stat = await fs.promises.stat(file);
    if (!stat.isFile() || stat.size > 20 * 1024 * 1024) throw new Error('附件超过 20 MB');
    const name = path.basename(file);
    const caption = String(text || '').trim().slice(0, 200);
    const isImage = !asFile && /\.(?:png|jpe?g|gif|webp|bmp|tiff?)$/i.test(name) && stat.size <= 10 * 1024 * 1024;
    const isVideo = !asFile && /\.mp4$/i.test(name) && stat.size <= 20 * 1024 * 1024;
    const unsupportedVideo = !asFile && /\.(?:mov|m4v|webm|avi|mkv)$/i.test(name);
    if (isImage) {
      const uploaded = await this.client.im.image.create({ data: { image_type: 'message',
        image: fs.createReadStream(file) } });
      const imageKey = uploaded?.image_key;
      if (!imageKey) throw new Error('图片上传未返回 key');
      await this.client.im.message.create({ params: { receive_id_type: 'chat_id' },
        data: { receive_id: chatId, msg_type: 'image', content: JSON.stringify({ image_key: imageKey }),
          ...(idempotencyKey ? { uuid: dedupeUuid(idempotencyKey, 'img') } : {}) } });
      if (caption) await this.sendText(chatId, caption, { idempotencyKey: idempotencyKey + '_caption' });
      return;
    }
    if (unsupportedVideo) await this.sendText(chatId, this.mediaFallbackLabel(name),
      { idempotencyKey: idempotencyKey + '_note' });
    const uploaded = await this.client.im.file.create({ data: { file_type: isVideo ? 'mp4' : 'stream',
      file_name: name, ...(isVideo ? { duration: 0 } : {}), file: fs.createReadStream(file) } });
    const fileKey = uploaded?.file_key;
    if (!fileKey) throw new Error('文件上传未返回 key');
    await this.client.im.message.create({ params: { receive_id_type: 'chat_id' },
      data: { receive_id: chatId, msg_type: isVideo ? 'media' : 'file', content: JSON.stringify({ file_key: fileKey }),
        ...(idempotencyKey ? { uuid: dedupeUuid(idempotencyKey, 'file') } : {}) } });
  }

  // Artifact delivery is deliberately pull-based. A list sends only names,
  // kinds and sizes; a selected file is revalidated through openArtifact()
  // immediately before upload, so a changed or removed file is reported as
  // stale instead of silently sending different content.
  artifactDevice(event) {
    return { id: 'feishu:' + event.senderOpenId, permission: 'read', auth: 'feishu',
      workspaceIds: [], allWorkspaces: true, includeUnassigned: true };
  }

  artifactList(event, conversation, offset = 0, turnSeq = null) {
    if (Number.isSafeInteger(turnSeq) && turnSeq > 0) {
      return listArtifacts(this.reader, this.artifactDevice(event), conversation.id, offset,
        { seq: turnSeq }, Number.MAX_SAFE_INTEGER);
    }
    return listArtifacts(this.reader, this.artifactDevice(event), conversation.id, offset,
      undefined, Number.MAX_SAFE_INTEGER);
  }

  artifactCache(event, conversation, offset = 0, turnSeq = null, base = 0) {
    const key = event.chatId + ':' + (turnSeq || 'all');
    const current = this.artifactLists.get(key);
    if (current && current.conversationId === conversation.id && current.offset === offset
      && current.turnSeq === turnSeq
      && current.expiresAt > Date.now()) return current;
    const result = this.artifactList(event, conversation, Math.max(0, offset - base), turnSeq);
    const ids = result.artifacts.map(file => file.id).join(',');
    const entry = { conversationId: conversation.id, offset, turnSeq, base, artifacts: result.artifacts,
      nextOffset: result.nextOffset, artifactIds: ids, expiresAt: Date.now() + 30 * 60_000 };
    this.artifactLists.set(key, entry);
    while (this.artifactLists.size > 30) this.artifactLists.delete(this.artifactLists.keys().next().value);
    return entry;
  }

  artifactPicker(event, conversation, turnSeq = null) {
    const all = this.artifactList(event, conversation, 0, turnSeq).artifacts;
    const picker = {
      conversationId: conversation.id,
      turnSeq,
      ids: all.map(file => file.id),
      expiresAt: Date.now() + 30 * 60_000,
    };
    this.artifactPickers.set(event.chatId, picker);
    while (this.artifactPickers.size > 30) this.artifactPickers.delete(this.artifactPickers.keys().next().value);
    return picker;
  }

  artifactCard(event, conversation, offset = 0, turnSeq = null) {
    const picker = this.artifactPicker(event, conversation, turnSeq);
    const cached = this.artifactCache(event, conversation, offset, turnSeq, 0);
    const rows = artifactPage(picker.ids.map(id => cached.artifacts.find(file => file.id === id) || { id }),
      offset, PAGE_SIZE);
    const elements = [];
    if (!rows.total) {
      return { config: { wide_screen_mode: true },
        header: { template: 'blue', title: { tag: 'plain_text', content: turnSeq ? '本轮产物' : '全部产物' } },
        elements: [{ tag: 'div', text: { tag: 'lark_md',
          content: turnSeq ? '本轮没有可下载的产物。' : '当前会话没有可下载的产物。' } }] };
    }
    elements.push({ tag: 'div', text: { tag: 'lark_md',
      content: `${turnSeq ? '本轮' : '全部'}共 ${picker.ids.length} 个${offset ? '（从第 ' + (offset + 1) + ' 个开始）' : ''}：\n${artifactLines(rows.entries)}` } });
    const buttons = rows.entries.map(entry => ({ tag: 'button', type: 'default',
      text: { tag: 'plain_text', content: `${entry.number}. ${displayName(entry.name, 28)}`.slice(0, 60) },
      value: { camelliaArtifact: entry.id } }));
    for (let index = 0; index < buttons.length; index += 4)
      elements.push({ tag: 'action', actions: buttons.slice(index, index + 4) });
    const navigation = [];
    if (offset + PAGE_SIZE < picker.ids.length) navigation.push({ tag: 'button', type: 'primary',
      text: { tag: 'plain_text', content: '下一页' },
      value: { camelliaMenu: `${turnSeq ? 'turnfiles:' + turnSeq : 'files'}:${offset + PAGE_SIZE}` } });
    if (offset > 0) navigation.push({ tag: 'button', type: 'default',
      text: { tag: 'plain_text', content: '上一页' },
      value: { camelliaMenu: `${turnSeq ? 'turnfiles:' + turnSeq : 'files'}:0` } });
    if (navigation.length) elements.push({ tag: 'action', actions: navigation });
    elements.push({ tag: 'note', elements: [{ tag: 'plain_text',
      content: '点按钮下载；也可发送 /file 序号。文件会作为飞书文件消息发送。' }] });
    return { config: { wide_screen_mode: true },
      header: { template: 'blue', title: { tag: 'plain_text', content: turnSeq ? '本轮产物' : '全部产物' } }, elements };
  }

  artifactSummaryCard(conversation, artifacts, cached, turnSeq = null) {
    const rows = artifactPage(cached.artifacts, cached.offset, PAGE_SIZE);
    const elements = [{ tag: 'div', text: { tag: 'lark_md', content: artifactSummary(artifacts) } }];
    if (rows.total) {
      elements.push({ tag: 'div', text: { tag: 'lark_md', content: artifactLines(rows.entries) } });
      const buttons = rows.entries.map(entry => ({ tag: 'button', type: 'default',
        text: { tag: 'plain_text', content: `${entry.number}. ${displayName(entry.name, 28)}`.slice(0, 60) },
        value: { camelliaArtifact: entry.id } }));
      for (let index = 0; index < buttons.length; index += 4)
        elements.push({ tag: 'action', actions: buttons.slice(index, index + 4) });
    }
    elements.push({ tag: 'action', actions: [
      ...(turnSeq ? [{ tag: 'button', type: 'primary',
        text: { tag: 'plain_text', content: '查看本轮全部' },
        value: { camelliaMenu: `turnfiles:${turnSeq}:0` } }] : []),
      { tag: 'button', type: turnSeq ? 'default' : 'primary',
        text: { tag: 'plain_text', content: '全部产物' },
        value: { camelliaMenu: 'files:0' } },
    ] });
    elements.push({ tag: 'note', elements: [{ tag: 'plain_text',
      content: '点按钮或发送 /file 序号获取；文件会作为飞书文件消息发送。' }] });
    return { config: { wide_screen_mode: true },
      header: { template: 'blue', title: { tag: 'plain_text', content: '本轮产物' } }, elements };
  }

  turnArtifacts(conversation, seq) {
    const row = (this.manager.rows ? this.manager.rows(conversation) : this.manager.messages(conversation))
      .find(item => item?.seq === seq && item.role === 'assistant');
    if (!row) return [];
    try {
      return artifactIndex(listArtifacts(this.reader,
        { id: 'feishu:system', permission: 'read', allWorkspaces: true, includeUnassigned: true },
        conversation.id, 0, { seq }, Number.MAX_SAFE_INTEGER).artifacts);
    } catch { return []; }
  }

  lastArtifactTurn(event) {
    const view = this.artifactViews.get(event.chatId);
    const conversation = this.conversationSync(event);
    return view && conversation && view.conversationId === conversation.id ? view.turnSeq : null;
  }

  async sendArtifactList(event, offset = 0, turnSeq = null) {
    const conversation = await this.conversation(event);
    if (!conversation) return this.answer(event.chatId, 'No active conversation. Send /new first.');
    // The number the user sees is the global index in this view, not the
    // position inside the current page. Remember it for /file NUMBER.
    this.artifactViews.set(event.chatId, { conversationId: conversation.id, turnSeq });
    this.artifactPicker(event, conversation, turnSeq);
    try { await this.sendCard(event.chatId, this.artifactCard(event, conversation, offset, turnSeq)); }
    catch (error) {
      this.log('Feishu artifact card failed: ' + safeError(error));
      const cached = this.artifactCache(event, conversation, offset, turnSeq);
      if (!cached.artifacts.length) return this.answer(event.chatId,
        turnSeq ? '本轮没有可下载的产物。' : '当前会话没有可下载的产物。');
      await this.answer(event.chatId, `${turnSeq ? '本轮' : '全部'}共 ${cached.artifacts.length} 个产物：\n`
        + artifactLines(artifactPage(cached.artifacts, 0, PAGE_SIZE).entries)
        + '\n\n发送 /file 序号 获取文件。');
    }
  }

  async sendArtifactNumber(event, value) {
    const conversation = await this.conversation(event);
    if (!conversation) return this.answer(event.chatId, 'No active conversation. Send /new first.');
    const numbers = [...new Set(String(value || '').match(/\d{1,4}/g) || [])].map(Number);
    if (!numbers.length || numbers.some(number => number < 1 || number > 1000))
      return this.answer(event.chatId, '格式：/file 序号，或 /file 3 5 一次获取多个。');
    const picker = this.artifactPickers.get(event.chatId);
    if (!picker || picker.conversationId !== conversation.id || picker.expiresAt <= Date.now())
      return this.answer(event.chatId, '产物列表已过期，请先发送 /files。');
    const selected = [];
    for (const number of numbers) {
      const id = picker.ids[number - 1];
      const file = id ? this.artifactById(event, conversation, id) : null;
      if (!file) return this.answer(event.chatId, `第 ${number} 个产物已不可用，请重新发送 /files。`);
      if (!selected.some(item => item.id === file.id)) selected.push(file);
    }
    await this.answer(event.chatId, selected.length === 1 ? `正在准备：${displayName(selected[0].name)}`
      : `正在准备 ${selected.length} 个文件。`);
    await this.queueArtifacts(event, conversation, selected);
  }

  async queueArtifacts(event, conversation, files) {
    for (const file of files) {
      let opened;
      try {
        opened = await openArtifact(this.reader, this.artifactDevice(event), conversation.id, file.id);
        const source = opened.canonical || opened.path;
        if (!source) throw new Error('文件不可用，请重新发送 /files。');
        this.outbox.enqueue({ chatId: event.chatId, kind: 'media', conversationId: conversation.id,
          id: 'artifact-' + createHash('sha1').update(`${event.chatId}:${file.id}:${opened.modifiedAt || ''}`).digest('hex').slice(0, 24),
          payload: { path: source, text: displayName(file.name, 100), asFile: true } });
      } catch (error) {
        await this.answer(event.chatId, `${displayName(file.name)}：${safeError(error)}`);
      } finally {
        await opened?.handle?.close?.();
      }
    }
    await this.flushOutbox(conversation.id);
  }

  async sendArtifactChoice(event) {
    const conversation = await this.conversation(event);
    if (!conversation) return this.answer(event.chatId, 'No active conversation. Send /new first.');
    const id = String(event.artifactChoice || '');
    const picker = this.artifactPickers.get(event.chatId);
    if (!picker || picker.conversationId !== conversation.id || picker.expiresAt <= Date.now())
      return this.answer(event.chatId, '这个产物列表已过期，请重新发送 /files。');
    const file = this.artifactById(event, conversation, id);
    if (!file) return this.answer(event.chatId, '这个产物已变化或不可用，请重新发送 /files。');
    await this.answer(event.chatId, `正在准备：${displayName(file.name)}`);
    await this.queueArtifacts(event, conversation, [file]);
  }

  artifactById(event, conversation, id) {
    const picker = this.artifactPickers.get(event.chatId);
    if (picker?.conversationId === conversation.id && picker.ids.includes(id)) {
      const turnSeq = picker.turnSeq;
      return listArtifacts(this.reader, this.artifactDevice(event), conversation.id, 0,
        turnSeq ? { seq: turnSeq } : undefined, Number.MAX_SAFE_INTEGER)
        .artifacts.find(entry => entry.id === id) || null;
    }
    return listArtifacts(this.reader, this.artifactDevice(event), conversation.id, 0,
      undefined, Number.MAX_SAFE_INTEGER)
      .artifacts.find(entry => entry.id === id) || null;
  }

  async updateCard(messageId, card) {
    if (!this.client) throw new Error('Feishu is not connected');
    return this.client.im.message.patch({ path: { message_id: messageId },
      data: { content: JSON.stringify(card) } });
  }

  async createStreamingCard(card) {
    if (!this.client) throw new Error('Feishu is not connected');
    const result = await this.client.cardkit.v1.card.create({
      data: { type: 'card_json', data: JSON.stringify(card) } });
    const cardId = result?.data?.card_id;
    if (!cardId) throw new Error('Feishu CardKit did not return card_id');
    return cardId;
  }

  async sendStreamingCard(chatId, cardId) {
    if (!this.client) throw new Error('Feishu is not connected');
    const result = await this.client.im.message.create({ params: { receive_id_type: 'chat_id' },
      data: { receive_id: chatId, msg_type: 'interactive',
        content: JSON.stringify({ type: 'card', data: { card_id: cardId } }) } });
    return result?.data?.message_id || result?.message_id || '';
  }

  async updateStreamingContent(cardId, elementId, content, sequence) {
    if (!this.client) throw new Error('Feishu is not connected');
    return this.client.cardkit.v1.cardElement.content({ path: { card_id: cardId, element_id: elementId },
      data: { content, sequence, uuid: dedupeUuid('c' + cardId, String(sequence)) } });
  }

  async finishStreamingCard(cardId, sequence, summary) {
    if (!this.client) throw new Error('Feishu is not connected');
    return this.client.cardkit.v1.card.settings({ path: { card_id: cardId },
      data: { settings: JSON.stringify({ config: { streaming_mode: false,
        summary: { content: summary } } }), sequence, uuid: dedupeUuid('s' + cardId, String(sequence)) } });
  }

  // Opaque callback values keep run/request/fingerprint out of the card payload
  // that the client can edit. An action is consumed once and expires with the
  // approval it represents.
  approvalToken(approvalId, allow, request) {
    const { token, action } = this.actions.create({ group: request.group, approvalId, allow,
      conversationId: request.conversationId, chatId: request.chatId, runId: request.runId,
      fingerprint: request.fingerprint, toolName: request.toolName || '' });
    this.approvalActions.set(token, action);
    return token;
  }

  approvalCard(request) {
    const details = String(request.details || '').replace(/```/g, '` ` `').slice(0, 1800);
    const allow = this.approvalToken(request.approvalId, true, request);
    const deny = this.approvalToken(request.approvalId, false, request);
    return {
      config: { wide_screen_mode: true },
      header: { template: 'orange', title: { tag: 'plain_text', content: 'Camellia 审批请求' } },
      elements: [
        { tag: 'div', text: { tag: 'lark_md',
          content: `**${request.toolName}**\n${request.reason || ''}\n\n\`\`\`json\n${details}\n\`\`\`` } },
        { tag: 'action', actions: [
          { tag: 'button', type: 'primary', text: { tag: 'plain_text', content: '允许一次' },
            value: { camelliaApproval: allow } },
          { tag: 'button', type: 'danger', text: { tag: 'plain_text', content: '拒绝' },
            value: { camelliaApproval: deny } },
        ] },
        { tag: 'note', elements: [{ tag: 'plain_text', content: '该操作只授权当前一次请求，不会自动批准后续工具调用。' }] },
      ],
    };
  }

  // A question is not an approval. Its buttons carry a short-lived opaque ID
  // and submit the same structured `input` map as the desktop and phone.
  questionCard(request) {
    const questions = Array.isArray(request.questions) ? request.questions : [];
    const elements = [];
    questions.slice(0, 12).forEach((question, index) => {
      const options = Array.isArray(question.options) ? question.options.slice(0, 10) : [];
      elements.push({
        tag: 'div',
        text: { tag: 'lark_md',
          content: `**${index + 1}. ${String(question.header || question.question || '').slice(0, 300)}**`
            + (question.multiSelect ? '\n（可多选，请用 /answer 提交）' : '') },
      });
      // A button submits one answer immediately. Only a single-choice,
      // single-question card can be answered that way; every other shape must
      // use /answer so a partial answer cannot be sent to the engine.
      if (questions.length === 1 && !question.multiSelect && options.length) {
        const key = this.questionToken(request, question.id);
        elements.push({
          tag: 'action',
          actions: options.map(option => ({
            tag: 'button', type: 'default',
            text: { tag: 'plain_text', content: String(option.label || '').slice(0, 80) },
            value: { camelliaQuestion: key, questionId: question.id, answer: String(option.label || '') },
          })),
        });
      }
    });
    const hint = questions.length === 1 && questions[0]?.options?.length && !questions[0].multiSelect
      ? '点击选项提交，或发送 /answer 自定义答案。'
      : '请在此卡片所在单聊中发送 /answer 内容。多个问题请发送 JSON，例如 {"mode":"Fast"}。';
    return {
      config: { wide_screen_mode: true },
      header: { template: 'blue', title: { tag: 'plain_text', content: 'Camellia 需要你的选择' } },
      elements: [
        ...elements,
        { tag: 'note', elements: [{ tag: 'plain_text', content: hint }] },
      ],
    };
  }

  questionToken(request, questionId) {
    const { token, action } = this.actions.create({
      group: request.group, conversationId: request.conversationId, chatId: request.chatId,
      runId: request.runId, approvalId: request.approvalId, fingerprint: request.fingerprint, questionId,
    });
    this.approvalActions.set(token, action);
    return token;
  }

  pickerButton(event, picker, value, label, description = '') {
    const { token } = this.actions.create({ kind: 'picker', picker, value,
      chatId: event.chatId, senderOpenId: event.senderOpenId, group: 'picker:' + event.chatId });
    return {
      tag: 'button', type: 'default',
      text: { tag: 'plain_text', content: `${label}${description ? ' · ' + description : ''}`.slice(0, 60) },
      value: { camelliaAction: token },
    };
  }

  pickerCard(event, picker) {
    const elements = [];
    let title = '请选择';
    let detail = '';
    const rows = [];
    if (picker === 'conversation') {
      title = '打开会话';
      const list = this.reader.list(this.principalFor(event), 0, 20);
      for (const item of list.conversations.slice(0, 20)) {
        rows.push({ title: item.title || item.id.slice(0, 8),
          detail: `${item.workspaceName || '独立会话'} · ${item.engine || ''}`.replace(/ · $/, ''),
          value: '/open ' + item.id });
      }
      detail = rows.length ? '选择一个会话继续。' : '还没有可打开的会话。';
    } else if (picker === 'model') {
      title = '选择模型';
      const conversation = this.conversationSync(event);
      if (conversation) {
        const view = settingsView(this.manager, conversation);
        const entries = view.models.slice(0, 20).map((model, index) => ({ ...model, number: index + 1 }));
        this.modelEntries = this.modelEntries || new Map();
        this.modelEntries.set(event.chatId, entries);
        for (const model of entries) {
          rows.push({ title: model.name || model.id,
            detail: (model.connection === 'subscription' ? '订阅' : 'API')
              + (model.id === view.model && model.connection === view.connection ? ' · 当前' : ''),
            value: '/model ' + model.number });
        }
      }
      detail = rows.length ? '选择一个模型。' : '当前引擎没有可用模型。';
    } else if (picker === 'harness') {
      title = '切换引擎';
      const conversation = this.conversationSync(event);
      const available = this.manager.remoteEngines || Object.keys(ENGINE_NAMES);
      for (const engine of available.slice(0, 20)) {
        rows.push({ title: ENGINE_NAMES[engine] || engine,
          detail: engine === conversation?.currentEngine ? '当前' : '',
          value: '/harness ' + engine });
      }
      detail = '切换引擎前需先停止当前回复。';
    } else if (picker === 'queue-remove') {
      title = '移除排队消息';
      const conversation = this.conversationSync(event);
      const entries = conversation ? (this.manager.remoteQueue?.view?.(conversation.id) || []) : [];
      this.queueLists = this.queueLists || new Map();
      this.queueLists.set(event.chatId, entries);
      for (const [index, entry] of entries.slice(0, 20).entries()) {
        rows.push({ title: shortModelName(entry.text || '排队消息', 40),
          detail: entry.state === 'paused' ? '已暂停' : '等待中',
          value: '/queue-remove ' + (index + 1) });
      }
      detail = rows.length ? '选择要移除的排队消息。' : '队列为空。';
    } else if (picker === 'queue-edit') {
      title = '编辑排队消息';
      const conversation = this.conversationSync(event);
      const entries = conversation ? (this.manager.remoteQueue?.view?.(conversation.id) || []) : [];
      this.queueLists = this.queueLists || new Map();
      this.queueLists.set(event.chatId, entries);
      for (const [index, entry] of entries.slice(0, 20).entries()) {
        rows.push({ title: shortModelName(entry.text || '排队消息', 40),
          detail: entry.state === 'paused' ? '已暂停' : '等待中',
          value: '/queue-edit ' + (index + 1) });
      }
      detail = rows.length ? '选择要编辑的消息，然后发送新内容。' : '队列为空。';
    } else if (picker === 'question') {
      title = '回答问题';
      const pending = this.questionRequests.get(event.chatId);
      const question = pending?.questions?.[0];
      const options = Array.isArray(question?.options) ? question.options.slice(0, 20) : [];
      for (const option of options) {
        rows.push({ title: String(option.label || ''), detail: '',
          value: '/answer ' + String(option.label || '') });
      }
      detail = rows.length ? '选择一个回答。' : '当前没有等待回答的问题。';
    }
    if (rows.length) {
      elements.push({ tag: 'div', text: { tag: 'lark_md', content: detail } });
      for (let index = 0; index < rows.length; index += 4) {
        elements.push({ tag: 'action', actions: rows.slice(index, index + 4).map(row =>
          this.pickerButton(event, picker, row.value, row.title, row.detail)) });
      }
    } else {
      elements.push({ tag: 'div', text: { tag: 'lark_md', content: detail } });
    }
    return {
      config: { wide_screen_mode: true },
      header: { template: 'blue', title: { tag: 'plain_text', content: title } },
      elements,
    };
  }

  async openPicker(event, picker) {
    try { await this.sendCard(event.chatId, this.pickerCard(event, picker)); }
    catch (error) { this.log('Feishu picker card failed: ' + safeError(error)); }
  }

  async sendQuestion(request, chatId) {
    if (!chatId) return;
    this.questionRequests.set(chatId, {
      approvalId: request.approvalId, runId: request.runId, conversationId: request.conversationId,
      fingerprint: request.fingerprint, questions: request.questions,
      expiresAt: Date.now() + 30 * 60_000,
    });
    while (this.questionRequests.size > 100) this.questionRequests.delete(this.questionRequests.keys().next().value);
    try { await this.sendCard(chatId, this.questionCard(request)); }
    catch (error) {
      this.log('Feishu question card failed: ' + safeError(error));
      await this.answer(chatId, '需要你的回答，请打开 Camellia 桌面端处理。');
    }
  }

  // The control card is the discoverable surface: users should not need to
  // remember a slash command for routine actions.
  controlCard() {
    const button = (label, action, type = 'default') => ({
      tag: 'button', type,
      text: { tag: 'plain_text', content: label },
      value: { camelliaMenu: action },
    });
    return {
      config: { wide_screen_mode: true },
      header: { template: 'blue', title: { tag: 'plain_text', content: 'Camellia 操作' } },
      elements: [
        { tag: 'div', text: { tag: 'lark_md',
          content: '点按钮即可操作，不需要记指令。\n直接发送文字就是向当前会话提问。' } },
        { tag: 'action', actions: [
          button('新建会话', 'new', 'primary'), button('会话列表', 'list'),
          button('加载历史消息', 'history'),
        ] },
        { tag: 'action', actions: [
          button('当前状态', 'status'), button('停止当前', 'stop', 'danger'),
        ] },
        { tag: 'action', actions: [
          button('查看队列', 'queue'), button('查看模型', 'models'),
          button('选择 harness', 'harness'), button('全部指令', 'help'),
        ] },
        { tag: 'note', elements: [{ tag: 'plain_text',
          content: '审批和选择题也会以按钮卡片出现；点按钮即可，无需输入命令。' }] },
      ],
    };
  }

  async sendControlCard(chatId) {
    try { await this.sendCard(chatId, this.controlCard()); }
    catch (error) { this.log('Feishu control card failed: ' + safeError(error)); }
  }

  async runControlAction(event) {
    const actions = {
      new: '/new', list: '/list', history: '/history', status: '/status', stop: '/stop',
      queue: '/queue', models: '/models', harness: '/harness', help: '/help', files: '/files',
    };
    if (event.menuAction.startsWith('files:')) {
      const offset = Number(event.menuAction.slice('files:'.length));
      return this.sendArtifactList(event, Number.isSafeInteger(offset) && offset > 0 ? offset : 0);
    }
    if (event.menuAction.startsWith('turnfiles:')) {
      const [seq, offset] = event.menuAction.slice('turnfiles:'.length).split(':').map(Number);
      return this.sendArtifactList(event, Number.isSafeInteger(offset) && offset > 0 ? offset : 0,
        Number.isSafeInteger(seq) && seq > 0 ? seq : null);
    }
    const command = actions[event.menuAction];
    if (!command) return this.answer(event.chatId, '未知操作。发送 /menu 重新打开操作卡。');
    const synthetic = {
      ...event, kind: 'message', text: command, media: [],
    };
    await this.dispatch(synthetic);
  }

  async handleMenu(data) {
    const event = menuEvent(data);
    if (!event) return;
    // Feishu menu clicks do not carry a chat id. Resolve the bound direct chat
    // from the operator instead of guessing or opening a new conversation.
    const binding = this.bindings.get(event.senderOpenId);
    if (!binding) return;
    const chatId = binding.chatId;
    event.chatId = chatId;
    if (!this.bindings.permitted({ openId: event.senderOpenId, chatId })) return;
    if (!this.ledger.claim(event.eventId)) return;
    await this.runControlAction(event);
  }

  async sendApproval(request, chatId) {
    if (!chatId) return;
    try {
      const result = await this.sendCard(chatId, this.approvalCard(request));
      const messageId = result?.data?.message_id || result?.message_id;
      if (messageId) this.approvalCards.set('message:' + request.group, messageId);
    }
    catch (error) {
      this.log('Feishu approval card failed: ' + safeError(error));
      await this.answer(chatId, `需要审批：${request.toolName}\n请打开 Camellia 桌面端处理，或稍后重试审批卡片。`);
    }
  }

  approvalResult(request, allow, state = allow ? 'allowed' : 'denied') {
    const label = state === 'allowed' ? '已允许' : state === 'denied' ? '已拒绝'
      : state === 'expired' ? '已过期' : '已失效';
    const template = state === 'allowed' ? 'green' : state === 'denied' ? 'red' : 'grey';
    return {
      config: { wide_screen_mode: true },
      header: { template, title: { tag: 'plain_text', content: 'Camellia 审批请求' } },
      elements: [
        { tag: 'div', text: { tag: 'lark_md', content: `**${String(request.toolName || '工具').slice(0, 200)}**\n${label}` } },
        { tag: 'note', elements: [{ tag: 'plain_text', content: '该操作只授权当前一次请求。' }] },
      ],
    };
  }

  async finishApprovalCard(group, request, allow, state) {
    const messageId = this.approvalCards.get('message:' + group);
    if (!messageId || !this.client) return;
    this.approvalCards.delete('message:' + group);
    try { await this.updateCard(messageId, this.approvalResult(request, allow, state)); }
    catch (error) { this.log('Feishu approval card update failed: ' + safeError(error)); }
  }

  async answer(chatId, text) {
    try { await this.sendText(chatId, cleanText(text)); }
    catch (error) { this.log('Feishu reply failed: ' + safeError(error)); }
  }

  async handleMessage(data) {
    const event = messageEvent(data);
    if (!event) return;
    this.lastEventAt = Date.now();
    // Feishu delivers the bot's own messages and other bots' messages on the
    // same event stream. They are not user input and must never trigger a turn.
    if (data?.sender?.sender_type && data.sender.sender_type !== 'user') return;
    // This channel is deliberately direct-chat only. Group messages are
    // ignored before any conversation, approval, or command path is reached.
    if (event.chatType !== 'p2p') return;
    if (!this.ledger.claim(event.messageId)) return;
    const binding = this.bindings.get(event.senderOpenId);
    if (!binding) {
      // Do not reveal whether a conversation exists or whether the code is
      // valid. A direct chat is the only surface for first binding.
      if (event.chatType === 'p2p' && event.text.startsWith('/bind ')) return this.bind(event);
      if (event.chatType === 'p2p') await this.answer(event.chatId, 'Send /bind CODE from the code shown in Camellia Settings → Connections.');
      return;
    }
    if (!this.bindings.permitted({ openId: event.senderOpenId, chatId: event.chatId })) return;
    if (binding.chatId !== event.chatId) return;
    try {
      if (event.media?.length) await this.mediaMessage(event);
      else await this.dispatch(event);
    }
    catch (error) { await this.answer(event.chatId, 'Feishu command failed: ' + safeError(error)); }
  }

  async mediaMessage(event) {
    const files = await downloadMany({ client: this.client, store: this.media,
      media: event.media, chatId: event.chatId, messageId: event.messageId });
    await this.send(event, event.text || '', files);
  }

  async bind(event) {
    const code = event.text.slice('/bind '.length).trim();
    try {
      const binding = this.bindings.bind({ code, openId: event.senderOpenId, chatId: event.chatId });
      await this.answer(event.chatId, 'Camellia is connected. Send a message, or use /new, /status, /stop or /help.');
      await this.sendControlCard(event.chatId);
      this.log('Feishu binding created for ' + binding.openId);
    } catch (error) { await this.answer(event.chatId, safeError(error)); }
  }

  channelAttachments(files) {
    return files.map(file => this.channelAttachment(file));
  }

  channelAttachment(file) {
      let isImage = Boolean(file.isImage);
      const maximum = isImage ? 4 * 1024 * 1024 : 10 * 1024 * 1024;
      let bytes = fs.readFileSync(file.path);
      let name = file.name || path.basename(file.path);
      if (isImage && (bytes.length > maximum || !/\.jpe?g$/i.test(file.path))) {
        let nativeImage;
        try { nativeImage = require('electron').nativeImage; } catch {}
        if (nativeImage) {
          for (const quality of [92, 82, 72, 60]) {
            let converted;
            try { converted = imageForAttachment(file, { nativeImage, quality }); }
            catch (error) { this.log('Feishu image conversion skipped: ' + safeError(error)); break; }
            if (converted.converted?.length && converted.converted.length <= maximum) {
              bytes = converted.converted;
              name = name.replace(/\.[^.]+$/, '') + '.jpg';
              break;
            }
          }
        }
      }
      // An image that cannot be decoded or compressed is sent as a file; it
      // still reaches the engine as a validated on-disk attachment.
      if (isImage && bytes.length > maximum) isImage = false;
      if (bytes.length > 10 * 1024 * 1024) throw new Error(isImage ? '图片超过 4 MB' : '文件超过 10 MB');
      if (isImage && bytes.length > maximum) throw new Error('图片超过 4 MB');
      return { name, data: bytes.toString('base64'), isImage };
  }

  async dispatch(event) {
    let command = event.text.trim();
    if (!command) return;
    // Feishu's "send_message" menu action sends the visible name verbatim.
    // The two-level menu is generated from one source of truth; older flat
    // labels ("新建会话 /new") are still accepted. Selection entries open a
    // card, so the user never has to remember a number or ID.
    const selection = menuSelection(command);
    if (selection) {
      if (selection.picker) return this.openPicker(event, selection.picker);
      command = selection.command;
    }
    const pendingEdit = this.pendingQueueEdit?.get(event.chatId);
    if (pendingEdit && pendingEdit.expiresAt > Date.now() && /^(?:取消|cancel)$/i.test(command)) {
      this.pendingQueueEdit.delete(event.chatId);
      return this.answer(event.chatId, '已取消编辑排队消息。');
    }
    if (pendingEdit && pendingEdit.expiresAt > Date.now() && !command.startsWith('/')) {
      this.pendingQueueEdit.delete(event.chatId);
      return this.queueEdit(event, `${pendingEdit.number} ${command}`);
    }
    if (command === '/menu') return this.sendControlCard(event.chatId);
    if (command === '/help') return this.sendHelp(event);
    if (command === '/files') return this.sendArtifactList(event, 0, this.lastArtifactTurn(event));
    if (command === '/files all') return this.sendArtifactList(event, 0, null);
    if (command === '/files turn') return this.sendArtifactList(event, 0, this.lastArtifactTurn(event));
    if (/^\/files \d+$/.test(command)) return this.sendArtifactList(event, Number(command.slice('/files '.length).trim()), null);
    if (command.startsWith('/file ')) return this.sendArtifactNumber(event, command.slice('/file '.length).trim());
    // Natural-language help is the discoverability path for people who have
    // not learned the slash commands yet. Only an exact short intent is
    // matched; ordinary prompts still go to the engine.
    if (/^(?:帮助|怎么用|如何使用|有哪些(?:指令|命令)|help|menu)$/i.test(command))
      return this.sendHelp(event);
    if (command === '/new') return this.newConversation(event);
    if (command === '/status') return this.status(event);
    if (command === '/stop') return this.stop(event);
    if (command === '/list') return this.list(event);
    if (command === '/history') return this.history(event);
    if (command.startsWith('/open ')) return this.resume(event, command.slice('/open '.length).trim());
    if (command.startsWith('/resume ')) return this.resume(event, command.slice('/resume '.length).trim());
    if (command === '/models') return this.models(event);
    if (command === '/harness') return this.harnesses(event);
    if (command.startsWith('/model ')) return this.chooseModel(event, command.slice('/model '.length).trim());
    if (command.startsWith('/harness ')) return this.switchHarness(event, command.slice('/harness '.length).trim());
    if (command === '/queue') return this.queueView(event);
    if (command.startsWith('/queue-remove ')) return this.queueRemove(event, command.slice('/queue-remove '.length).trim());
    if (command.startsWith('/queue-edit ')) return this.queueEdit(event, command.slice('/queue-edit '.length).trim());
    if (command === '/queue-pause') return this.queuePause(event);
    if (command === '/queue-resume') return this.queueResume(event);
    if (command.startsWith('/answer ')) return this.answerQuestion(event, command.slice('/answer '.length).trim());
    return this.send(event, command);
  }

  async sendHelp(event) {
    await this.answer(event.chatId, [
      'Send text to the active Camellia conversation.',
      '/menu — 点击常用操作卡片，不需要记指令',
      '/list — workspaces and recent conversations',
      '/history — recent messages in the active conversation',
      '/files — list this turn\'s artifacts and download them on demand',
      '/file NUMBER — send one artifact by number; multiple numbers are allowed',
      '/open NUMBER — continue a conversation from /list',
      '/resume ID — switch by the first 8 characters of an ID',
      '/new — create a conversation',
      '/status — active conversation and workspace',
      '/stop — stop the current run',
      '/models — list engines and their available models',
      '/model NUMBER — choose a model from /models',
      '/harness NAME — switch harness (or /harness to list)',
      '/queue — show queued messages',
      '/queue-remove NUMBER — remove one queued message',
      '/queue-edit NUMBER TEXT — edit one queued message',
      '/queue-pause / /queue-resume — pause or resume the queue',
      '/answer TEXT — answer a pending question',
    ].join('\n'));
    await this.sendControlCard(event.chatId);
  }

  async newConversation(event) {
    const result = await this.port.execute({ openId: event.senderOpenId, deviceId: this.deviceId(event.senderOpenId), action: 'create', instanceId: this.instanceId,
      payload: { workspaceId: this.prefs.view().workspaceId, engine: this.prefs.view().engine } });
    if (!result.ok) throw new Error(result.error || 'Could not create conversation');
    this.maps.set(event.chatId, result.conversation.id);
    await this.answer(event.chatId, 'New conversation: ' + result.conversation.title + '\nID: ' + result.conversation.id.slice(0, 8));
  }

  async conversation(event) {
    const id = this.maps.get(event.chatId);
    return id && this.manager.items.get(id) ? this.manager.items.get(id) : null;
  }

  forgetConversation(chatId, id) {
    if (id && this.maps.get(chatId) === id) this.maps.delete(chatId);
    if (id) this.maps.clearPending(chatId);
  }

  staleConversation(error) {
    return error?.status === 404
      || /Conversation not found/i.test(String(error?.message || error?.error || ''));
  }

  principalFor(event) {
    return { id: 'feishu:' + event.senderOpenId, permission: 'control', workspaceIds: [],
      allWorkspaces: true, includeUnassigned: true };
  }

  async status(event) {
    const conversation = await this.conversation(event);
    if (!conversation) return this.answer(event.chatId, 'No active conversation. Send /new first.');
    const snapshot = this.reader.snapshot({ id: 'feishu:' + event.senderOpenId, permission: 'control', allWorkspaces: true, includeUnassigned: true }, conversation.id);
    const summary = this.reader.summary(conversation);
    const lines = ['**' + conversation.title + '**', 'Workspace: ' + (summary.workspaceName || 'Independent conversation'),
      'Engine: ' + conversation.currentEngine,
      'ID: ' + conversation.id.slice(0, 8),
      'State: ' + (snapshot.live ? 'running' : 'idle'), 'Queued: ' + (snapshot.queue?.entries?.length || 0),
      'Pending approvals: ' + (snapshot.live?.pendingApprovals || 0)];
    await this.answer(event.chatId, lines.join('\n'));
  }

  // Settings come from the same projection as the desktop and phone, so this
  // list respects enabled routes, signed-in subscriptions and hidden models.
  async models(event) {
    const conversation = await this.conversation(event);
    if (!conversation) return this.answer(event.chatId, 'No active conversation. Send /new first.');
    const view = settingsView(this.manager, conversation);
    this.modelEntries = this.modelEntries || new Map();
    const entries = view.models.map((model, index) => ({ ...model, number: index + 1 }));
    this.modelEntries.set(event.chatId, entries);
    const current = view.models.find(model => model.id === view.model && model.connection === view.connection);
    const rows = entries.map(model => `${model.number}. ${shortModelName(model.name)}`
      + `\n   ${model.connection === 'subscription' ? '订阅' : 'API'}`
      + `${model.id === view.model && model.connection === view.connection ? ' · 当前' : ''}`);
    const text = [`**${ENGINE_NAMES[view.engine] || view.engine}**`,
      `当前模型：${shortModelName(current?.name || view.modelName || view.model)}`,
      ...(rows.length ? rows : ['该 harness 当前没有可用模型。']), '',
      '用 /model 序号 切换。harness 本身用 /harness 名称 切换。'].join('\n');
    await this.answer(event.chatId, text);
  }

  async harnesses(event) {
    const conversation = await this.conversation(event);
    if (!conversation) return this.answer(event.chatId, 'No active conversation. Send /new first.');
    const available = this.manager.remoteEngines || Object.keys(ENGINE_NAMES);
    const text = ['可切换的 harness：',
      ...available.map(engine => `${ENGINE_NAMES[engine] || engine}${engine === conversation.currentEngine ? ' · 当前' : ''}`),
      '', '发送 /harness codex 切换（需先停止当前回复）。'].join('\n');
    await this.answer(event.chatId, text);
  }

  async switchHarness(event, value) {
    const conversation = await this.conversation(event);
    if (!conversation) return this.answer(event.chatId, 'No active conversation. Send /new first.');
    const engine = ENGINE_ALIASES[String(value).toLowerCase()];
    if (!engine) return this.answer(event.chatId, '未知 harness。发送 /harness 查看可用名称。');
    if (this.manager.busy(conversation.id)) return this.answer(event.chatId, '请先 /stop，等待当前回复结束后再切换 harness。');
    const result = await this.port.execute({ openId: event.senderOpenId, deviceId: this.deviceId(event.senderOpenId),
      conversationId: conversation.id, action: 'switch-engine', instanceId: this.instanceId,
      payload: { expectedSeq: conversation.seq, engine } });
    if (!result.ok) throw new Error(result.error || '切换失败');
    await this.answer(event.chatId, `已切换到 ${ENGINE_NAMES[engine]}。发送 /models 查看可用模型。`);
  }

  async chooseModel(event, value) {
    const conversation = await this.conversation(event);
    if (!conversation) return this.answer(event.chatId, 'No active conversation. Send /new first.');
    const entry = (this.modelEntries?.get(event.chatId) || []).find(model => model.number === Number(value));
    if (!entry) return this.answer(event.chatId, '先发送 /models，再用 /model 序号 选择。');
    const view = settingsView(this.manager, conversation);
    const payload = { settings: { model: entry.id, connection: entry.connection }, expectedSettings: view.version };
    const result = await this.port.execute({ openId: event.senderOpenId, deviceId: this.deviceId(event.senderOpenId),
      conversationId: conversation.id, action: 'configure', instanceId: this.instanceId, payload });
    if (!result.ok) throw new Error(result.error || '切换模型失败');
    await this.answer(event.chatId, `已切换到 ${shortModelName(entry.name)}（${entry.connection === 'subscription' ? '订阅' : 'API'}）。${result.appliesNextTurn ? '将从下一轮开始。' : ''}`);
  }

  queueEntries(event) {
    const conversation = this.conversationSync(event);
    if (!conversation) return null;
    const entries = this.manager.remoteQueue?.view?.(conversation.id) || [];
    this.queueLists = this.queueLists || new Map();
    this.queueLists.set(event.chatId, entries);
    return { conversation, entries };
  }

  conversationSync(event) {
    const id = this.maps.get(event.chatId);
    return id && this.manager.items.get(id) ? this.manager.items.get(id) : null;
  }

  async queueView(event) {
    const found = this.queueEntries(event);
    if (!found) return this.answer(event.chatId, 'No active conversation. Send /new first.');
    if (!found.entries.length) return this.answer(event.chatId, '队列为空。');
    const lines = found.entries.map((entry, index) => `${index + 1}. ${entry.state === 'paused' ? '已暂停' : entry.state === 'failed' ? '失败' : '等待中'} · ${entry.source === 'desktop' ? '桌面' : '手机'} · ${shortModelName(entry.text, 100)}`);
    await this.answer(event.chatId, lines.join('\n') + '\n\n可从底部菜单移除或编辑排队消息。');
  }

  queueIndex(event, value) {
    const entries = this.queueLists?.get(event.chatId) || [];
    const index = Number(value) - 1;
    return Number.isInteger(index) && index >= 0 && index < entries.length ? entries[index] : null;
  }

  async queueRemove(event, value) {
    const found = { conversation: this.conversationSync(event), entries: this.queueLists?.get(event.chatId) || [] };
    if (!found.conversation) return this.answer(event.chatId, 'No active conversation. Send /new first.');
    const entry = this.queueIndex(event, value);
    if (!entry) return this.answer(event.chatId, '先发送 /queue，再用 /queue-remove 序号。');
    if (!this.manager.remoteQueue.entries.some(item => item.id === entry.id && item.conversationId === found.conversation.id))
      return this.answer(event.chatId, '这条消息已被处理，重新发送 /queue 查看队列。');
    const result = this.manager.remoteQueue.remove(found.conversation.id, entry.id);
    await this.answer(event.chatId, result.ok ? '已移除排队消息。' : (result.error || '移除失败。'));
  }

  async queueEdit(event, value) {
    const match = /^(\d+)\s+([\s\S]+)$/.exec(value);
    if (!match) return this.answer(event.chatId, '格式：/queue-edit 序号 新内容');
    const found = { conversation: this.conversationSync(event), entries: this.queueLists?.get(event.chatId) || [] };
    if (!found.conversation) return this.answer(event.chatId, 'No active conversation. Send /new first.');
    const entry = this.queueIndex(event, match[1]);
    if (!entry) return this.answer(event.chatId, '先发送 /queue，再用 /queue-edit 序号 新内容。');
    if (!this.manager.remoteQueue.entries.some(item => item.id === entry.id && item.conversationId === found.conversation.id))
      return this.answer(event.chatId, '这条消息已被处理，重新发送 /queue 查看队列。');
    const result = this.manager.remoteQueue.edit(found.conversation.id, entry.id, match[2].trim(), entry.text);
    await this.answer(event.chatId, result.ok ? '已修改排队消息。' : (result.error || '修改失败。'));
  }

  async beginQueueEdit(event, value) {
    const number = /^\/queue-edit\s+(\d{1,3})$/.exec(String(value || ''))?.[1];
    const entry = number ? this.queueIndex(event, number) : null;
    if (!entry) return this.answer(event.chatId, '队列已变化，请重新选择“编辑排队消息”。');
    this.pendingQueueEdit = this.pendingQueueEdit || new Map();
    this.pendingQueueEdit.set(event.chatId, { number, expiresAt: Date.now() + 10 * 60_000 });
    await this.answer(event.chatId, '请直接发送这条排队消息的新内容；发送“取消”可放弃。');
  }

  async queuePause(event) {
    const found = this.queueEntries(event);
    if (!found) return this.answer(event.chatId, 'No active conversation. Send /new first.');
    this.manager.remoteQueue.pause(found.conversation.id, 'Paused from Feishu.');
    await this.answer(event.chatId, '队列已暂停。');
  }

  async queueResume(event) {
    const found = this.queueEntries(event);
    if (!found) return this.answer(event.chatId, 'No active conversation. Send /new first.');
    this.manager.remoteQueue.resume(found.conversation.id);
    await this.answer(event.chatId, '队列已继续。');
  }

  async answerQuestion(event, value) {
    if (event.chatType !== 'p2p') return this.answer(event.chatId, '请在机器人单聊中回答这个问题。');
    const pending = this.questionRequests.get(event.chatId);
    if (!pending || pending.expiresAt <= Date.now()) {
      this.questionRequests.delete(event.chatId);
      return this.answer(event.chatId, '当前没有等待回答的问题。');
    }
    const questions = pending.questions || [];
    if (!questions.length || !value) return this.answer(event.chatId, '格式：/answer 回答内容');
    // A single-question form takes the whole text. For multiple questions,
    // accept JSON keyed by question ID so the channel does not guess.
    let input;
    if (questions.length === 1) input = { [questions[0].id]: value };
    else {
      try { input = JSON.parse(value); }
      catch { return this.answer(event.chatId, '多个问题请发送 JSON，例如 {"mode":"Fast"}。'); }
      if (!input || typeof input !== 'object' || Array.isArray(input))
        return this.answer(event.chatId, '多个问题请发送 JSON 对象。');
    }
    const result = await this.port.execute({ openId: event.senderOpenId, deviceId: this.deviceId(event.senderOpenId),
      conversationId: pending.conversationId, action: 'approve', instanceId: this.instanceId,
      payload: { runId: pending.runId, approvalId: pending.approvalId, fingerprint: pending.fingerprint,
        allow: true, input } });
    this.setStreamsPaused(pending.conversationId, false);
    this.streamUpdate(pending.conversationId);
    if (!result.ok) return this.answer(event.chatId, result.error || '提交失败。');
    this.questionRequests.delete(event.chatId);
    await this.answer(event.chatId, '已提交回答。');
  }

  async stop(event) {
    const conversation = await this.conversation(event);
    if (!conversation) return this.answer(event.chatId, 'No active conversation. Send /new first.');
    const active = this.manager.active.get(conversation.id) || this.manager.recovering.get(conversation.id);
    if (!active) return this.answer(event.chatId, 'Nothing is running.');
    const result = await this.port.execute({ openId: event.senderOpenId, deviceId: this.deviceId(event.senderOpenId), conversationId: conversation.id,
      action: 'stop', instanceId: this.instanceId, payload: { runId: active.facade.gen } });
    await this.answer(event.chatId, result.ok ? 'Stop requested.' : (result.error || 'Could not stop the run.'));
  }

  async list(event) {
    const device = this.principalFor(event);
    const list = this.reader.list(device, 0, 60);
    if (!list.conversations.length) return this.answer(event.chatId, 'No conversations yet. Send /new first.');
    this.listEntries = this.listEntries || new Map();
    const groups = new Map();
    const entries = [];
    for (const item of list.conversations) {
      const key = item.workspaceId || '';
      const name = item.workspaceName || 'Independent conversation';
      if (!groups.has(key)) groups.set(key, { name, items: [] });
      const number = entries.length + 1;
      entries.push(item);
      groups.get(key).items.push(`${number}. ${item.title}  (${item.engine}${item.activity === 'running' ? ', running' : ''})`);
    }
    this.listEntries.set(event.chatId, entries);
    const text = [...groups.values()].map(group => '**' + group.name + '**\n' + group.items.join('\n')).join('\n\n')
      + '\n\nContinue with /open NUMBER, or /resume ID.';
    await this.answer(event.chatId, text);
  }

  // A conversation switch is useless if the user cannot see where the new
  // conversation left off. Return only recent user/assistant text, in order,
  // with bounded size so a long transcript cannot flood or time out the chat.
  async history(event) {
    const conversation = await this.conversation(event);
    if (!conversation) return this.answer(event.chatId, '当前没有进行中的会话。请先新建会话。');
    let snapshot;
    try {
      snapshot = this.reader.snapshot(this.principalFor(event), conversation.id);
    } catch (error) {
      if (this.staleConversation(error)) {
        this.forgetConversation(event.chatId, conversation.id);
        return this.answer(event.chatId, '原会话已不存在，请从“打开会话”重新选择。');
      }
      throw error;
    }
    const rows = (snapshot.messages || [])
      .filter(row => row.role === 'user' || row.role === 'assistant')
      .slice(-20);
    if (!rows.length && !snapshot.live?.text) {
      return this.answer(event.chatId, `「${conversation.title}」还没有可显示的消息。`);
    }
    const lines = [];
    for (const row of rows) {
      const body = String(row.text || '').trim();
      if (!body) continue;
      const limited = body.length > 1200 ? body.slice(0, 1199) + '…' : body;
      lines.push(`${row.role === 'user' ? '你' : 'Camellia'}：\n${limited}`);
    }
    if (snapshot.live?.text) {
      const live = String(snapshot.live.text).trim();
      if (live) lines.push('Camellia（当前回复）：\n' + (live.length > 1200 ? live.slice(0, 1199) + '…' : live));
    }
    const note = (snapshot.messages || []).length > rows.length ? '（仅显示最近 20 条）' : '';
    const header = `**${conversation.title}** · 最近 ${lines.length} 条消息${note}`;
    await this.answer(event.chatId, header + '\n\n' + lines.join('\n\n'));
  }

  async resume(event, prefix) {
    if (/^\d{1,3}$/.test(prefix)) {
      const entry = (this.listEntries?.get(event.chatId) || [])[Number(prefix) - 1];
      if (!entry) return this.answer(event.chatId, 'Send /list first, then /open its number.');
      try { this.reader.conversation(this.principalFor(event), entry.id); }
      catch { return this.answer(event.chatId, 'Conversation not found.'); }
      this.maps.set(event.chatId, entry.id);
      await this.answer(event.chatId, `已切换到「${entry.title}」。发送“加载历史消息”查看最近对话。`);
      return;
    }
    if (!/^[a-f0-9-]{8,36}$/i.test(prefix)) return this.answer(event.chatId, 'Send the first 8 characters of a conversation ID.');
    const device = this.principalFor(event);
    const matches = [...this.manager.items.values()].filter(item => {
      if (!item.id.startsWith(prefix.toLowerCase()) && !item.id.startsWith(prefix)) return false;
      try { this.reader.conversation(device, item.id); return true; }
      catch { return false; }
    });
    if (matches.length !== 1) return this.answer(event.chatId, matches.length ? 'That ID is ambiguous.' : 'Conversation not found.');
    this.maps.set(event.chatId, matches[0].id);
    await this.answer(event.chatId, `已切换到「${matches[0].title}」。发送“加载历史消息”查看最近对话。`);
  }

  async send(event, prompt, attachments = []) {
    if (!attachments.length) return this.sendMedia(event, prompt, []);
    const converted = [];
    const rejected = [];
    for (const file of attachments) {
      try { converted.push(this.channelAttachment(file)); }
      catch (error) {
        rejected.push(`${file.name || path.basename(file.path)}：${safeError(error)}`);
        this.log('Feishu attachment skipped: ' + safeError(error));
      }
    }
    if (!converted.length) throw new Error('附件均无法发送：' + rejected.join('；'));
    if (rejected.length) await this.answer(event.chatId, '以下附件未能发送：\n' + rejected.join('\n'));
    return this.sendMedia(event, prompt, converted);
  }

  async sendMedia(event, prompt, attachments = []) {
    const text = String(prompt || '').trim() || '请查看附件';
    let conversation = await this.conversation(event);
    if (!conversation) {
      const created = await this.port.execute({ openId: event.senderOpenId, deviceId: this.deviceId(event.senderOpenId), action: 'create', instanceId: this.instanceId,
        payload: { workspaceId: this.prefs.view().workspaceId, engine: this.prefs.view().engine } });
      if (!created.ok) throw new Error(created.error || 'Could not create conversation');
      conversation = this.reader.manager.items.get(created.conversation.id);
      this.maps.set(event.chatId, conversation.id);
    }
    const expectedSeq = conversation.seq;
    const queued = this.manager.busy(conversation.id) || (this.manager.remoteQueue?.view?.(conversation.id)?.length || 0) > 0;
    const payload = { prompt: text, expectedSeq, queue: queued, ...(attachments.length ? { attachments } : {}) };
    const result = await this.port.execute({ openId: event.senderOpenId, deviceId: this.deviceId(event.senderOpenId), conversationId: conversation.id,
      action: 'send', instanceId: this.instanceId, payload });
    if (!result.ok && this.staleConversation(result)) {
      this.forgetConversation(event.chatId, conversation.id);
      const created = await this.port.execute({ openId: event.senderOpenId,
        deviceId: this.deviceId(event.senderOpenId), action: 'create', instanceId: this.instanceId,
        payload: { workspaceId: this.prefs.view().workspaceId, engine: this.prefs.view().engine } });
      if (!created.ok) throw new Error(created.error || 'Could not create conversation');
      this.maps.set(event.chatId, created.conversation.id);
      return this.sendMedia(event, prompt, attachments);
    }
    if (!result.ok) throw new Error(result.error || 'Send failed');
    this.maps.markDelivered(event.chatId, expectedSeq);
    // Remember which conversation this chat asked into. The chat may switch
    // away before the turn ends; recovery must still resume the answer for the
    // original conversation instead of the newly selected one.
    this.maps.setPending(event.chatId, conversation.id, expectedSeq);
    this.watch(conversation.id, event.chatId, expectedSeq);
    if (queued) await this.answer(event.chatId, '已加入队列，当前任务结束后继续。');
  }

  // One watcher per conversation reports every new assistant row to every
  // Feishu chat that sent into that turn. Comparing sequence numbers avoids
  // repeating an older answer when a turn ends without new text.
  watch(conversationId, chatId, afterSeq) {
    const existing = this.watchers.get(conversationId);
    if (existing) {
      existing.chats.add(chatId);
      this.maps.setPending(chatId, conversationId, afterSeq);
      return;
    }
    const watcher = { chats: new Set([chatId]), lastSeq: afterSeq, idleTicks: 0, startedAt: Date.now(),
      streams: new Map(), timer: null };
    this.watchers.set(conversationId, watcher);
    const finish = async () => {
      if (this.closed || this.watchers.get(conversationId) !== watcher) return;
      watcher.timer = null;
      const conversation = this.manager.items.get(conversationId);
      if (!conversation) { this.watchers.delete(conversationId); return; }
      if (Date.now() - watcher.startedAt > 60 * 60_000) { this.watchers.delete(conversationId); return; }
      const busy = this.manager.busy(conversationId);
      const queued = (this.manager.remoteQueue?.view?.(conversationId) || []).length;
      const active = this.manager.active.get(conversationId) || this.manager.recovering.get(conversationId);
      if (busy && active) {
        const text = this.reader.activeOutput(active)?.text || active.text || active.assistant?.join('\n\n') || '';
        for (const target of watcher.chats) {
          if (!watcher.streams.has(target) && this.client) {
            const legacy = () => new FeishuStreamCard({ sendCard: (id, card) => this.sendCard(id, card),
              updateCard: (id, card) => this.updateCard(id, card) });
            const stream = this.nativeStreaming ? new FeishuNativeStreamCard({
              createCard: card => this.createStreamingCard(card),
              sendCard: (id, cardId) => this.sendStreamingCard(id, cardId),
              updateContent: (cardId, elementId, content, sequence) =>
                this.updateStreamingContent(cardId, elementId, content, sequence),
              finishCard: (cardId, sequence, summary) => this.finishStreamingCard(cardId, sequence, summary),
              onFallback: error => {
                this.nativeStreaming = false;
                this.log('Feishu native streaming unavailable; using legacy cards: ' + safeError(error));
              },
            }) : legacy();
            watcher.streams.set(target, stream);
            try {
              const messageId = await stream.start(target, text);
              // A native stream that could not create its card has already
              // recorded the fallback; retry with the legacy card so this turn
              // still shows progress in place.
              if (!messageId && stream.failed) {
                watcher.streams.delete(target);
                const fallback = legacy();
                watcher.streams.set(target, fallback);
                await fallback.start(target, text);
              }
            } catch (error) {
              watcher.streams.delete(target);
              this.log('Feishu stream start failed: ' + safeError(error));
            }
          } else watcher.streams.get(target)?.update(text);
        }
      }
      const rows = busy ? [] : this.manager.messages(conversation)
        .filter(row => row.seq > watcher.lastSeq && !row.internal && row.role === 'assistant' && row.text);
      if (!busy) {
        if (rows.length) {
          const text = rows.map(row => row.text).join('\n\n');
          // Without a client, nothing was delivered. Do not advance the
          // durable cursor; a reconnect or restart must retry this answer.
          if (!this.client) {
            this.scheduleWatch(conversationId, watcher);
            return;
          }
          for (const target of watcher.chats) {
            const stream = watcher.streams.get(target);
            let overflow = stream ? await stream.finish(text) : '';
            // Native streaming returns the complete answer when its final
            // update failed, so the text still arrives instead of a frozen card.
            const streamed = Boolean(stream) && !stream.failed;
            const finalText = streamed ? overflow : (stream?.failed ? overflow || text : text);
            if (finalText) {
              this.outbox.enqueue({ chatId: target, kind: 'text', conversationId,
                id: this.outboxId(conversationId, target, watcher.lastSeq, rows.at(-1).seq),
                payload: { text: finalText } });
            }
          }
          const last = rows.at(-1);
          const files = outgoingMedia(last.artifacts, last.text);
          for (const file of files) {
            for (const target of watcher.chats) {
              const alt = this.mediaCaption(file, last.text);
              this.outbox.enqueue({ chatId: target, kind: 'media', conversationId,
                id: this.outboxId(conversationId, target, watcher.lastSeq, rows.at(-1).seq) + ':media:' + path.basename(file),
                payload: { path: file, text: alt } });
            }
          }
          // A turn can produce many files. Send its compact artifact index
          // instead of every artifact; previews above remain explicit, while
          // other files are fetched through /files or a card button.
          {
            const artifacts = this.turnArtifacts(conversation, rows.at(-1).seq);
            if (artifacts.length) {
              for (const target of watcher.chats)
                this.artifactViews.set(target, { conversationId, turnSeq: rows.at(-1).seq });
              for (const target of watcher.chats) {
                this.artifactPickers.set(target, { conversationId,
                  turnSeq: rows.at(-1).seq, ids: artifacts.map(file => file.id),
                  expiresAt: Date.now() + 30 * 60_000 });
              }
              const cached = this.artifactCache({ chatId: [...watcher.chats][0],
                senderOpenId: 'system', conversationId }, conversation, 0, rows.at(-1).seq);
              for (const target of watcher.chats) {
                const id = this.artifactOutboxId(conversationId, target, watcher.lastSeq, rows.at(-1).seq);
                this.outbox.enqueue({ chatId: target, kind: 'card', conversationId, id,
                  payload: { card: this.artifactSummaryCard(conversation, artifacts, cached, rows.at(-1).seq) } });
              }
            }
          }
          const delivered = await this.flushOutbox(conversationId);
          if (!delivered) {
            // Keep the durable cursor where it was. The queued answer is sent
            // after the next reconnect or restart instead of being lost.
            this.scheduleWatch(conversationId, watcher);
            return;
          }
          watcher.streams.clear();
          watcher.lastSeq = rows.at(-1).seq;
          for (const target of watcher.chats) {
            this.maps.markDelivered(target, watcher.lastSeq);
            this.maps.clearPending(target);
          }
          watcher.idleTicks = 0;
        } else if (!queued && ++watcher.idleTicks >= 2) {
          for (const stream of watcher.streams.values()) await stream.finish('已完成，但本轮没有可显示的文本。', 'completed');
          watcher.streams.clear();
          for (const target of watcher.chats) this.maps.clearPending(target);
          this.watchers.delete(conversationId);
          return;
        }
      } else watcher.idleTicks = 0;
      this.scheduleWatch(conversationId, watcher);
    };
    watcher.finish = finish;
    this.scheduleWatch(conversationId, watcher);
  }

  scheduleWatch(conversationId, watcher, delay = 1200) {
    if (this.closed || this.watchers.get(conversationId) !== watcher || watcher.timer) return;
    watcher.timer = setTimeout(() => { void watcher.finish?.(); }, delay);
    watcher.timer.unref?.();
  }

  outboxId(conversationId, chatId, fromSeq, toSeq) {
    return `final-${conversationId}-${chatId}-${fromSeq}-${toSeq}`.replace(/[^A-Za-z0-9_-]/g, '_');
  }

  // Outbox ids are capped at 160 characters. A conversation id plus chat id
  // already approaches that for the final text, so the separate artifact card
  // uses a stable short hash instead of appending another suffix.
  artifactOutboxId(conversationId, chatId, fromSeq, toSeq) {
    return 'artifacts-' + createHash('sha1')
      .update(`${conversationId}:${chatId}:${fromSeq}:${toSeq}`).digest('hex').slice(0, 32);
  }

  mediaCaption(file, text) {
    const name = path.basename(file);
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`!\\[([^\\]\\n]*)\\]\\([^)\\n]*${escaped}[^)\\n]*\\)`, 'i').exec(String(text || ''));
    return match?.[1]?.trim().slice(0, 200) || '';
  }

  mediaFallbackLabel(name) {
    return `视频 ${path.basename(String(name || 'video'))} 当前按文件发送（仅 MP4 支持内嵌播放）。`;
  }

  // Send every pending item for this conversation in order. A failed item
  // remains durable and blocks delivery markers so a restart can retry it.
  async flushOutbox(conversationId = '') {
    if (!this.client) return false;
    const entries = this.outbox.pending().filter(entry => !conversationId || entry.conversationId === conversationId);
    let ok = true;
    for (const entry of entries) {
      const claimed = this.outbox.claim(entry.id);
      if (!claimed) continue;
      try {
        if (claimed.kind === 'text') {
          await this.sendText(claimed.chatId, claimed.payload.text, { idempotencyKey: claimed.id });
        } else if (claimed.kind === 'media') {
          await this.sendMediaFile(claimed.chatId, claimed.payload.text || '', claimed.payload.path,
            { idempotencyKey: claimed.id, asFile: claimed.payload.asFile === true });
        } else if (claimed.kind === 'card') {
          await this.sendCard(claimed.chatId, claimed.payload.card, { idempotencyKey: claimed.id });
        }
        this.outbox.complete(claimed.id);
      } catch (error) {
        const state = this.outbox.fail(claimed.id, error);
        ok = false;
        if (state === 'dead') {
          this.log(`Feishu outbox giving up after ${claimed.attempts} attempts: ` + safeError(error));
        } else {
          this.log('Feishu outbox send failed: ' + safeError(error));
        }
      }
    }
    return ok;
  }

  // New model output should reach Feishu immediately, not on the next polling
  // tick. Keep the timer as a safety net for engines that do not publish every
  // delta.
  streamUpdate(conversationId) {
    const watcher = this.watchers.get(conversationId);
    if (!watcher) return;
    clearTimeout(watcher.timer);
    watcher.timer = null;
    this.scheduleWatch(conversationId, watcher, 0);
  }

  async handleCard(data) {
    const event = cardEvent(data);
    if (!event) return;
    // Card callbacks can be retried after a slow acknowledgement and the user
    // can click twice. Claim the event before consuming the one-shot action.
    if (!this.ledger.claim(event.eventId)) return;
    const binding = this.bindings.get(event.senderOpenId);
    if (!binding || !this.bindings.permitted({ openId: event.senderOpenId, chatId: event.chatId })) return;
    if (binding.openId !== event.senderOpenId) return;
    if (event.menuAction) {
      await this.runControlAction(event);
      return;
    }
    if (event.artifactChoice) {
      await this.sendArtifactChoice(event);
      return;
    }
    const token = event.actionId;
    const action = this.actions.consume(token);
    if (!action) {
      this.approvalActions.delete(token);
      if (action) await this.finishApprovalCard(action.group, action, false, 'expired');
      await this.answer(event.chatId, '这个审批已过期或已处理。');
      return;
    }
    if (action.kind === 'picker') {
      if (action.chatId !== event.chatId || action.senderOpenId !== event.senderOpenId) {
        await this.answer(event.chatId, '这个选项不属于当前账号。');
        return;
      }
      if (action.picker === 'queue-edit') {
        await this.beginQueueEdit(event, action.value);
        return;
      }
      const synthetic = { ...event, kind: 'message', text: action.value, media: [] };
      await this.dispatch(synthetic);
      return;
    }
    this.approvalActions.delete(token);
    this.actions.removeGroup(action.group);
    for (const [other, value] of this.approvalActions) {
      if (value.group === action.group) this.approvalActions.delete(other);
    }
    if (action.questionId) {
      const questionAction = {
        ...action,
        approvalId: action.approvalId || event.requestId,
        input: { [action.questionId]: String(data?.action?.value?.answer
          || data?.action_value?.answer || '').slice(0, 4000) },
      };
      if (!questionAction.input[action.questionId]) {
        await this.answer(event.chatId, '请选择一个有效选项，或发送 /answer 内容。');
        return;
      }
      const result = await this.port.execute({ openId: event.senderOpenId, deviceId: this.deviceId(event.senderOpenId),
        conversationId: action.conversationId, action: 'approve', instanceId: this.instanceId,
        payload: { runId: action.runId, approvalId: action.approvalId || '', fingerprint: action.fingerprint,
          allow: true, input: questionAction.input } });
      this.setStreamsPaused(action.conversationId, false);
      this.streamUpdate(action.conversationId);
      await this.answer(event.chatId, result.ok ? '已提交选择。' : (result.error || '提交失败。'));
      return;
    }
    if (action.chatId && action.chatId !== event.chatId) {
      await this.answer(event.chatId, '这个审批不属于当前会话。');
      return;
    }
    const conversation = this.manager.items.get(action.conversationId);
    if (!conversation) { await this.answer(event.chatId, '会话已不存在。'); return; }
    const result = await this.port.execute({ openId: event.senderOpenId, deviceId: this.deviceId(event.senderOpenId),
      conversationId: action.conversationId, action: 'approve', instanceId: this.instanceId,
      payload: { runId: action.runId, approvalId: action.approvalId, fingerprint: action.fingerprint, allow: action.allow } });
    if (!result.ok) { await this.answer(event.chatId, result.error || '审批提交失败。'); return; }
    this.setStreamsPaused(action.conversationId, false);
    this.streamUpdate(action.conversationId);
    await this.finishApprovalCard(action.group, action, action.allow);
    await this.answer(event.chatId, action.allow ? '已允许本次操作。' : '已拒绝本次操作。');
  }

  // The service calls this for every live conversation event. Only approval
  // requests need a new outbound message; other progress is delivered by the
  // final-answer watcher.
  onEvent(update) {
    if (!update || typeof update !== 'object') return;
    const conversationId = update.sessionId || update.session_id;
    if (conversationId && update?.type !== 'gui:permission') this.streamUpdate(conversationId);
    if (update?.type !== 'gui:permission') return;
    const chatId = this.maps.chatFor(conversationId);
    const conversation = this.manager.items.get(conversationId);
    if (!chatId || !conversation) return;
    const active = this.manager.active.get(conversationId) || this.manager.recovering.get(conversationId);
    if (!active || !Number.isSafeInteger(active.facade?.gen)) return;
    // Feishu can reject a card update while the user is interacting with it.
    // Pause this turn's stream until the approval/question is submitted.
    this.setStreamsPaused(conversationId, true);
    const view = approval(update);
    if (update.questions?.length) {
      const key = `${conversationId}:${update.requestId}:question`;
      if (this.approvalCards.get(key) === view.fingerprint) return;
      this.approvalCards.set(key, view.fingerprint);
      if (this.approvalCards.size > 200) this.approvalCards.delete(this.approvalCards.keys().next().value);
      void this.sendQuestion({ approvalId: update.requestId, runId: active.facade.gen, chatId,
        conversationId, group: key, fingerprint: view.fingerprint,
        questions: view.questions }, chatId);
      return;
    }
    if (!view.actionable) return;
    const key = `${conversationId}:${update.requestId}`;
    if (this.approvalCards.get(key) === view.fingerprint) return;
    this.approvalCards.set(key, view.fingerprint);
    if (this.approvalCards.size > 200) this.approvalCards.delete(this.approvalCards.keys().next().value);
    void this.sendApproval({ approvalId: update.requestId, runId: active.facade.gen, chatId,
      conversationId, group: key, fingerprint: view.fingerprint, toolName: view.toolName,
      reason: view.reason, details: view.details }, chatId);
  }

  setStreamsPaused(conversationId, paused) {
    const watcher = this.watchers.get(conversationId);
    if (!watcher) return;
    for (const stream of watcher.streams.values()) {
      if (paused) stream.pause();
      else stream.resume();
    }
  }

  instance() { return this.instanceId; }
  setInstance(id) { this.instanceId = id; }
  savePreferences(value) { return this.prefs.save(value || {}); }

  async close() {
    this.closed = true;
    // Do not finalize a card here. The turn is still running and its rows are
    // not delivered yet. Writing a terminal card would then make the restart
    // recovery think this answer was already handled. Just stop writing and
    // let the next process resume from the durable delivered sequence.
    for (const watcher of this.watchers.values()) {
      clearTimeout(watcher.timer);
      watcher.timer = null;
      for (const stream of watcher.streams?.values?.() || []) {
        stream.closed = true;
        clearTimeout(stream.timer);
        stream.timer = null;
      }
    }
    this.watchers.clear();
    this.removeResolver?.();
    await this.disconnectClient();
  }
}

module.exports = { FeishuChannel, cleanText };
