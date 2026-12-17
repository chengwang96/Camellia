'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FeishuCredentials } = require('../src/main/remote/feishu/credentials');
const { FeishuBindings } = require('../src/main/remote/feishu/bindings');
const { FeishuConversationMap } = require('../src/main/remote/feishu/conversation-map');
const { FeishuOutbox } = require('../src/main/remote/feishu/outbox');
const { FeishuActionStore } = require('../src/main/remote/feishu/action-store');
const { messageEvent, cardEvent, menuEvent, FeishuEventLedger } = require('../src/main/remote/feishu/events');
const { FeishuPreferences } = require('../src/main/remote/feishu/preferences');
const { FeishuCommandPort, principal } = require('../src/main/remote/feishu/command-port');
const { FeishuChannel } = require('../src/main/remote/feishu');
const { splitBlocks, splitText, richContent, MAX_CHUNK } = require('../src/main/remote/feishu/format');
const { removeTree } = require('./test-fs.cjs');

function temp(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-feishu-'));
  context.after(() => removeTree(root));
  return root;
}

function storage() {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'dpapi',
    encryptString: value => Buffer.from('sealed:' + value),
    decryptString: value => String(value).replace(/^sealed:/, ''),
  };
}

async function waitFor(check, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('Feishu credentials are encrypted, write-only, and fail closed on corruption', context => {
  const root = temp(context);
  const file = path.join(root, 'credentials.json');
  const credentials = new FeishuCredentials({ file, safeStorage: storage() });
  const saved = credentials.save({ appId: 'cli_a1b2c3d4', appSecret: 'secret_value_123456' });
  assert.equal(saved.appId, 'cli_a1b2c3d4');
  assert.equal(credentials.read().appSecret, 'secret_value_123456');
  const raw = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(raw, /secret_value_123456/);
  assert.equal(credentials.status().appId, 'cli_a1b2c3d4');
  fs.writeFileSync(file, JSON.stringify({ version: 1, appId: 'cli_a1b2c3d4', encrypted: 'bad' }));
  assert.throws(() => credentials.read(), /Cannot unlock/);
});

test('Feishu repeated SDK connection failures are summarized instead of logged per retry', context => {
  const fixture = channelFixture(context);
  const ordinary = [], verbose = [];
  const channel = fixture.channel;
  channel.log = message => ordinary.push(message);
  channel.verboseLog = message => verbose.push(message);
  channel.sdkMessage('[ws]', 'connect ECONNREFUSED 127.0.0.1:14342');
  channel.sdkMessage('[ws]', 'connect ECONNREFUSED 127.0.0.1:14342');
  channel.sdkMessage('[ws]', 'connect ECONNREFUSED 127.0.0.1:14342');
  assert.deepEqual(ordinary, [
    'Feishu SDK: [ws] connect ECONNREFUSED 127.0.0.1:14342 (further retries summarized)',
  ]);
  assert.deepEqual(verbose, [
    'Feishu SDK retry 2: [ws] connect ECONNREFUSED 127.0.0.1:14342',
    'Feishu SDK retry 3: [ws] connect ECONNREFUSED 127.0.0.1:14342',
  ]);
});

test('Feishu credentials refuse insecure storage', context => {
  const root = temp(context);
  const credentials = new FeishuCredentials({ file: path.join(root, 'credentials.json'),
    safeStorage: { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0) } });
  assert.throws(() => credentials.save({ appId: 'cli_a1b2c3d4', appSecret: 'secret_value_123456' }), /Secure credential storage/);
});

test('Feishu bindings are one-time, expire, and survive restart', context => {
  const root = temp(context);
  let now = 1000;
  const file = path.join(root, 'bindings.json');
  const bindings = new FeishuBindings({ file, now: () => now });
  const { code } = bindings.generateCode();
  const bound = bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678', name: 'Me' });
  assert.equal(bound.name, 'Me');
  assert.throws(() => bindings.bind({ code, openId: 'ou_otheruser', chatId: 'oc_otherchat' }), /Invalid or expired/);
  assert.equal(bindings.permitted({ openId: 'ou_12345678', chatId: 'oc_12345678' }), true);
  assert.equal(bindings.permitted({ openId: 'ou_12345678', chatId: 'oc_otherchat' }), false);
  const restarted = new FeishuBindings({ file, now: () => now });
  assert.equal(restarted.permitted({ openId: 'ou_12345678', chatId: 'oc_12345678' }), true);

  const second = bindings.generateCode();
  now = second.expiresAt;
  assert.throws(() => bindings.bind({ code: second.code, openId: 'ou_otheruser', chatId: 'oc_otherchat' }), /Invalid or expired/);
});

test('Feishu bindings are direct-chat only and drop stale group grants', context => {
  const root = temp(context);
  const file = path.join(root, 'bindings.json');
  const bindings = new FeishuBindings({ file });
  const { code } = bindings.generateCode();
  bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  assert.equal(bindings.permitted({ openId: 'ou_12345678', chatId: 'oc_group_12345678' }), false);
  // A binding file written by an old build may still contain this field.
  fs.writeFileSync(file, JSON.stringify({ version: 2, users: [{
    openId: 'ou_12345678', chatId: 'oc_12345678', groups: ['oc_group_12345678'], boundAt: Date.now(),
  }] }));
  const restarted = new FeishuBindings({ file });
  assert.equal(restarted.permitted({ openId: 'ou_12345678', chatId: 'oc_12345678' }), true);
  assert.equal(restarted.permitted({ openId: 'ou_12345678', chatId: 'oc_group_12345678' }), false);
  assert.equal('groups' in restarted.view().users[0], false);
});

test('Feishu event normalization strips mentions and rejects incomplete events', () => {
  const data = {
    event_id: 'evt-1',
    sender: { sender_id: { open_id: 'ou_12345678' }, sender_type: 'user' },
    message: { message_id: 'om_1', chat_id: 'oc_12345678', chat_type: 'p2p', message_type: 'text',
      content: JSON.stringify({ text: '@_user_1 hello' }), mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }] },
  };
  const event = messageEvent(data);
  assert.equal(event.text, 'hello');
  assert.equal(event.chatType, 'p2p');
  assert.equal(messageEvent({}), null);
  const card = cardEvent({ token: 't', operator: { open_id: 'ou_12345678' },
    context: { open_message_id: 'om_1', open_chat_id: 'oc_12345678' },
    action: { value: { camelliaAction: 'approval:1' } } });
  assert.equal(card.actionId, 'approval:1');
  const flat = cardEvent({ event_id: 'evt-card', token: 't2', operator_id: 'ou_12345678',
    message_id: 'om_2', chat_id: 'oc_12345678',
    action_value: JSON.stringify({ camelliaApproval: 'approval:2' }) });
  assert.equal(flat.actionId, 'approval:2');
  assert.equal(flat.senderOpenId, 'ou_12345678');
  assert.equal(flat.chatId, 'oc_12345678');
  assert.equal(flat.messageId, 'om_2');
  assert.equal(cardEvent({ action: { value: {} } }), null);
});

test('Feishu menu events accept the SDK shape without a chat id', () => {
  const event = menuEvent({ event_id: 'menu-1', event_key: 'status',
    operator: { operator_id: { open_id: 'ou_12345678' } } });
  assert.equal(event.menuAction, 'status');
  assert.equal(event.senderOpenId, 'ou_12345678');
  assert.equal(event.chatId, '');
  assert.equal(menuEvent({ event_id: 'x', operator: { operator_id: { open_id: 'ou_12345678' } } }), null);
});

test('Feishu control-card buttons dispatch only the allowlisted operations', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  let called = '';
  fixture.channel.dispatch = async event => { called = event.text; };
  await fixture.channel.handleCard({ event_id: 'menu-card-1', operator: { open_id: 'ou_12345678' },
    context: { open_chat_id: 'oc_12345678', open_message_id: 'om_m' },
    action: { value: { camelliaMenu: 'status' } } });
  assert.equal(called, '/status');
  await fixture.channel.handleCard({ event_id: 'menu-card-2', operator: { open_id: 'ou_12345678' },
    context: { open_chat_id: 'oc_12345678', open_message_id: 'om_m' },
    action: { value: { camelliaMenu: 'unknown' } } });
  assert.match(fixture.replies.at(-1).text, /未知操作/);
});

test('Feishu /menu sends the control card and binding does too', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  let cards = 0;
  fixture.channel.sendCard = async () => { cards++; return { data: { message_id: 'om_c' } }; };
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', chatType: 'p2p', text: '/menu' });
  assert.equal(cards, 1);
});

test('Feishu accepts a labelled menu command without sending it as a prompt', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  let prompts = 0;
  let cards = 0;
  fixture.channel.reader.list = () => ({ conversations: [
    { id: 'aaaaaaaa-1111-4111-8111-111111111111', title: 'Fix tests', engine: 'codex', workspaceName: 'Camellia' },
  ] });
  fixture.channel.send = async () => { prompts++; };
  fixture.channel.sendCard = async (chatId, card) => {
    cards++;
    fixture.sentCards.push({ chatId, data: { content: JSON.stringify(card) } });
    return { data: { message_id: 'om_c' } };
  };
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678',
    chatType: 'p2p', text: '新建会话' });
  assert.equal(prompts, 0);
  assert.match(fixture.replies.at(-1).text, /已新建会话/);
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678',
    chatType: 'p2p', text: '操作卡片' });
  assert.equal(prompts, 0);
  assert.equal(cards, 1);
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678',
    chatType: 'p2p', text: '打开会话' });
  assert.equal(prompts, 0);
  const picker = JSON.parse(fixture.sentCards.at(-1).data.content);
  assert.equal(picker.header.title.content, '打开会话');
  assert.ok(picker.elements.some(element => element.tag === 'action'));
  assert.equal(fixture.replies.at(-1).text, '已新建会话「Feishu task」\nID：11111111。直接发送文字即可开始。');
});

test('Feishu pickers open a card and a card choice dispatches the action', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  const cards = [];
  fixture.channel.sendCard = async (chatId, card) => {
    cards.push(card);
    return { data: { message_id: 'om_picker' } };
  };
  fixture.channel.reader.list = () => ({ conversations: [
    { id: 'aaaaaaaa-1111-4111-8111-111111111111', title: 'Fix tests', engine: 'codex', workspaceName: 'Camellia' },
  ] });
  let opened = '';
  fixture.channel.resume = async (event, value) => { opened = value; };
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678',
    chatType: 'p2p', text: '打开会话' });
  const card = cards.at(-1);
  assert.equal(card.header.title.content, '打开会话');
  const button = card.elements.find(element => element.tag === 'action').actions[0];
  assert.match(JSON.stringify(button), /Fix tests/);
  await fixture.channel.handleCard({ event_id: 'picker-1', operator: { open_id: 'ou_12345678' },
    context: { open_chat_id: 'oc_12345678', open_message_id: 'om_picker' },
    action: { value: button.value } });
  assert.equal(opened, 'aaaaaaaa-1111-4111-8111-111111111111');
});

test('Feishu model picker works without opening the model list first', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  const conversation = { id: '11111111-2222-4333-8444-555555555555', title: 'Task', currentEngine: 'dsh', seq: 2 };
  fixture.manager.items.set(conversation.id, conversation);
  fixture.channel.maps.set('oc_12345678', conversation.id);
  fixture.manager.settings = () => ({ connection: 'api', model: 'model-a', thinkingBudget: 'high' });
  fixture.manager.loadConfig = () => ({});
  fixture.manager.conversationModels = () => [
    { id: 'model-a', name: 'Model A', thinking: [], connection: 'api' },
    { id: 'model-b', name: 'Model B', thinking: [], connection: 'api' },
  ];
  fixture.manager.saveSettings = () => {};
  fixture.manager.onEvent = () => {};
  const cards = [];
  fixture.channel.sendCard = async (chatId, card) => { cards.push(card); return { data: { message_id: 'om_p' } }; };
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', text: '选择模型' });
  const card = cards.at(-1);
  const buttons = card.elements.filter(element => element.tag === 'action').flatMap(element => element.actions);
  assert.equal(buttons.length, 2);
  const calls = [];
  fixture.channel.port.execute = async request => { calls.push(request); return { ok: true }; };
  await fixture.channel.handleCard({ event_id: 'model-pick', operator: { open_id: 'ou_12345678' },
    context: { open_chat_id: 'oc_12345678', open_message_id: 'om_p' },
    action: { value: buttons[1].value } });
  assert.equal(calls[0].action, 'configure');
  assert.equal(calls[0].payload.settings.model, 'model-b');
});

test('Feishu loads the active conversation history after a switch', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  const conversation = { id: 'conversation-history', title: 'Research', currentEngine: 'dsh', seq: 4 };
  fixture.manager.items.set(conversation.id, conversation);
  fixture.channel.maps.set('oc_12345678', conversation.id);
  fixture.channel.reader.snapshot = () => ({
    messages: [
      { seq: 1, role: 'user', text: '先看一下测试失败的原因' },
      { seq: 2, role: 'assistant', text: '失败来自旧的 mock。' },
      { seq: 3, role: 'tool', text: 'ignored' },
      { seq: 4, role: 'user', text: '修好它' },
    ], live: null,
  });
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678',
    chatType: 'p2p', text: '加载历史消息' });
  const reply = fixture.replies.at(-1).text;
  assert.match(reply, /Research/);
  assert.match(reply, /先看一下测试失败的原因/);
  assert.match(reply, /失败来自旧的 mock/);
  assert.match(reply, /修好它/);
  assert.doesNotMatch(reply, /ignored/);

  fixture.channel.reader.snapshot = () => ({
    messages: Array.from({ length: 30 }, (_, index) => ({
      seq: index + 1, role: index % 2 ? 'assistant' : 'user', text: 'message ' + (index + 1),
    })), live: null,
  });
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678',
    chatType: 'p2p', text: '加载历史消息' });
  const capped = fixture.replies.at(-1).text;
  assert.match(capped, /仅显示最近 20 条/);
  assert.doesNotMatch(capped, /message 1\b/);
  assert.match(capped, /message 30/);
});

test('Feishu queue edit picker accepts the next plain message as the new text', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  const conversation = { id: '11111111-2222-4333-8444-555555555555', title: 'Task', currentEngine: 'dsh', seq: 2 };
  fixture.manager.items.set(conversation.id, conversation);
  fixture.channel.maps.set('oc_12345678', conversation.id);
  fixture.manager.remoteQueue = { view: () => [{ id: 'q1', text: 'old', state: 'waiting' }],
    entries: [{ id: 'q1', text: 'old', state: 'waiting', conversationId: conversation.id }],
    beginEdit: () => ({ ok: true, editToken: 'lease' }),
    saveEdit: () => ({ ok: true }),
    cancelEdit: () => ({ ok: true }) };
  const cards = [];
  fixture.channel.sendCard = async (chatId, card) => { cards.push(card); return { data: { message_id: 'om_q' } }; };
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', text: '编辑排队消息' });
  const button = cards.at(-1).elements.find(element => element.tag === 'action').actions[0];
  await fixture.channel.handleCard({ event_id: 'q-edit', operator: { open_id: 'ou_12345678' },
    context: { open_chat_id: 'oc_12345678', open_message_id: 'om_q' },
    action: { value: button.value } });
  assert.match(fixture.replies.at(-1).text, /新内容/);
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', text: 'new text' });
  assert.match(fixture.replies.at(-1).text, /已修改排队消息/);

  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', text: '编辑排队消息' });
  await fixture.channel.handleCard({ event_id: 'q-edit-2', operator: { open_id: 'ou_12345678' },
    context: { open_chat_id: 'oc_12345678', open_message_id: 'om_q2' },
    action: { value: cards.at(-1).elements.find(element => element.tag === 'action').actions[0].value } });
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', text: '取消' });
  assert.match(fixture.replies.at(-1).text, /已取消/);
});

test('Feishu natural-language help returns the control card without sending a prompt', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  let cards = 0, prompts = 0;
  fixture.channel.sendCard = async () => { cards++; return { data: { message_id: 'om_c' } }; };
  fixture.channel.send = async () => { prompts++; };
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', chatType: 'p2p', text: '帮助' });
  assert.equal(cards, 1);
  assert.equal(prompts, 0);
  assert.match(fixture.replies.at(-1).text, /\/menu/);
});

test('Feishu writes a per-user bot menu with send_message commands', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  const requests = [];
  fixture.channel.client = { request: async request => { requests.push(request); return { code: 0, msg: 'success' }; } };
  const result = await fixture.channel.configureBotMenu();
  assert.equal(result.openId, 'ou_12345678');
  assert.equal(typeof result.configuredAt, 'number');
  assert.equal(requests[0].url, '/open-apis/bot/v3/bot_menu');
  assert.equal(requests[0].method, 'POST');
  assert.deepEqual(requests[0].params, { user_id_type: 'open_id' });
  assert.equal(requests[0].data.user_id, 'ou_12345678');
  const groups = requests[0].data.bot_menu.bot_menu_items;
  assert.deepEqual(groups.map(item => item.name), ['会话', '模型与队列', '其他操作']);
  assert.deepEqual(groups.map(item => item.i18n_name.en_us), ['Sessions', 'Models & queue', 'More actions']);
  assert.deepEqual(groups.map(item => item.children.length), [7, 9, 2]);
  assert.equal(result.items, 18);
  const leaves = groups.flatMap(group => group.children);
  assert.ok(groups.every(group => !group.behaviors));
  assert.ok(leaves.every(item => item.behaviors[0].type === 'send_message'));
  assert.deepEqual(leaves.slice(0, 6).map(item => item.behaviors[0].event_key),
    ['/new', '/list', '/open', '/history', '/files', '/status']);
  assert.equal(new Set(leaves.map(item => item.behaviors[0].event_key)).size, leaves.length);
  assert.equal(leaves.some(item => /group/i.test(item.behaviors[0].event_key)), false);
  assert.equal(leaves.some(item => /(?:^|\s)\//.test(item.name)), false);
  assert.deepEqual(leaves.slice(0, 5).map(item => item.name),
    ['新建会话', '会话列表', '打开会话', '加载历史消息', '本轮产物']);
  assert.ok(leaves.every(item => item.name.length >= 2 && item.name.length <= 60));
});

test('Feishu surfaces a bot-menu API failure instead of claiming success', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  fixture.channel.client = { request: async () => ({ code: 99991400, msg: 'permission denied' }) };
  await assert.rejects(() => fixture.channel.configureBotMenu(), /permission denied/);
});

test('Feishu rich-text posts flatten text and expose embedded images', () => {
  const event = messageEvent({
    event_id: 'post-1', sender: { sender_id: { open_id: 'ou_12345678' } },
    message: { message_id: 'om_post', chat_id: 'oc_12345678', chat_type: 'p2p', message_type: 'post',
      content: JSON.stringify({ zh_cn: { content: [
        [{ tag: 'text', text: 'Look at ' }, { tag: 'a', text: 'docs', href: 'https://example.com' }],
        [{ tag: 'img', image_key: 'img_v2_post', file_name: 'diagram.png' }],
      ] } }) },
  });
  assert.equal(event.text, 'Look at docs (https://example.com)');
  assert.deepEqual(event.media, [{ kind: 'image', key: 'img_v2_post', name: 'diagram.png' }]);
});

test('Feishu ledger claims an event once and bounds memory', () => {
  const ledger = new FeishuEventLedger({ limit: 2 });
  assert.equal(ledger.claim('a'), true);
  assert.equal(ledger.claim('a'), false);
  assert.equal(ledger.claim('b'), true);
  assert.equal(ledger.claim('c'), true);
  assert.equal(ledger.entries.size, 2);
});

test('Feishu event ledger survives restart and bounds old entries', context => {
  const root = temp(context);
  const file = path.join(root, 'events.json');
  let now = 1_000_000;
  const first = new FeishuEventLedger({ file, now: () => now, maxAge: 1000 });
  assert.equal(first.claim('om_restart'), true);
  now += 500;
  const restarted = new FeishuEventLedger({ file, now: () => now, maxAge: 1000 });
  assert.equal(restarted.claim('om_restart'), false);
  now += 1000;
  const expired = new FeishuEventLedger({ file, now: () => now, maxAge: 1000 });
  assert.equal(expired.claim('om_restart'), true);
});

test('Feishu conversation map persists and rejects invalid records', context => {
  const root = temp(context);
  const file = path.join(root, 'conversations.json');
  const map = new FeishuConversationMap({ file });
  map.set('oc_12345678', 'conversation-1');
  assert.equal(new FeishuConversationMap({ file }).get('oc_12345678'), 'conversation-1');
  map.delete('oc_12345678');
  assert.equal(map.get('oc_12345678'), null);
  fs.writeFileSync(file, JSON.stringify({ version: 1, chats: [] }));
  assert.throws(() => new FeishuConversationMap({ file }), /Invalid Feishu conversation map/);
});

test('Feishu conversation map persists pending turns independently of the selected chat', context => {
  const root = temp(context);
  const file = path.join(root, 'conversations.json');
  const map = new FeishuConversationMap({ file });
  map.set('oc_12345678', 'conversation-current');
  map.setPending('oc_12345678', 'conversation-original', 4);
  const restarted = new FeishuConversationMap({ file });
  assert.equal(restarted.get('oc_12345678'), 'conversation-current');
  assert.equal(restarted.pendingFor('oc_12345678'), 'conversation-original');
  assert.equal(restarted.pendingSeq('oc_12345678'), 4);
  restarted.clearPending('oc_12345678');
  assert.equal(restarted.pendingFor('oc_12345678'), null);
  assert.equal(new FeishuConversationMap({ file }).pendingFor('oc_12345678'), null);
});

test('Feishu preferences persist engine, workspace, and enabled state', context => {
  const root = temp(context);
  const file = path.join(root, 'preferences.json');
  const prefs = new FeishuPreferences({ file });
  assert.equal(prefs.view().engine, 'dsh');
  assert.equal(prefs.view().enabled, false);
  prefs.save({ engine: 'codex', workspaceId: 'workspace-1' });
  prefs.save({ enabled: true });
  assert.deepEqual(new FeishuPreferences({ file }).view(), { engine: 'codex', workspaceId: 'workspace-1', enabled: true });
  assert.throws(() => prefs.save({ engine: 'unknown' }), /Invalid Feishu engine/);
});

test('Feishu command port resolves its principal without mutating the device store', async context => {
  temp(context);
  const phone = { id: 'phone', permission: 'control' };
  const access = { devices: [phone] };
  const calls = [];
  const bound = { openId: 'ou_12345678', chatId: 'oc_12345678' };
  const commands = {
    resolveDevice: null,
    async execute(device, conversationId, payload) {
      calls.push({ device, conversationId, payload, devices: access.devices.slice(),
        resolved: this.resolveDevice?.(device.id) });
      if (payload.action === 'fail') throw new Error('expected failure');
      return { ok: true };
    },
  };
  const port = new FeishuCommandPort({ commands, access, requestId: () => 'request-1',
    resolvePrincipal: openId => openId === bound.openId ? bound : null });
  const removeResolver = port.install();
  const result = await port.execute({ openId: 'ou_12345678', conversationId: 'conversation-1',
    action: 'send', instanceId: 'instance-1', payload: { prompt: 'hello' } });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls[0].payload.requestId, 'request-1');
  assert.equal(calls[0].device.auth, 'feishu');
  assert.equal(calls[0].devices.length, 1);
  assert.equal(calls[0].resolved.id, calls[0].device.id);
  await assert.rejects(() => port.execute({ openId: 'ou_12345678', conversationId: 'conversation-1',
    action: 'fail', instanceId: 'instance-1' }), /expected failure/);
  assert.deepEqual(access.devices, [phone]);
  // The resolver lives for the channel lifetime so a queued send can still
  // resolve after the original command returned.
  assert.equal(commands.resolveDevice('feishu:ou_12345678').id, 'feishu:ou_12345678');
  removeResolver();
  assert.equal(commands.resolveDevice, null);
});

test('Feishu principals are direct-chat full-device principals', () => {
  const direct = principal('ou_12345678');
  assert.equal(direct.allWorkspaces, true);
  assert.equal(direct.includeUnassigned, true);
});

test('Feishu list always uses the direct-chat workspace scope', async context => {
  const fixture = channelFixture(context);
  fixture.channel.prefs.save({ workspaceId: 'w1' });
  const seen = [];
  fixture.channel.reader.list = (device, offset, limit) => {
    seen.push({ device, offset, limit });
    return { conversations: [] };
  };
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', chatType: 'p2p', text: '/list' });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].device.workspaceIds, []);
  assert.equal(seen[0].device.allWorkspaces, true);
});

test('Feishu text split keeps fenced blocks attached to a chunk', () => {
  const source = ['intro', '```js', 'one', 'two', '```', 'tail'].join('\n');
  const blocks = splitBlocks(source, 12);
  assert.ok(blocks.every(block => block.length <= 40));
  assert.equal(blocks.join('\n'), source);
  assert.deepEqual(splitBlocks('', 10), []);
});

test('Feishu rich posts keep Markdown structure', () => {
  const content = JSON.parse(richContent('```js\nconst a = 1;\n```\n\n| a | b |\n| - | - |\n| 1 | 2 |'));
  assert.equal(content.zh_cn.content[0][0].tag, 'md');
  assert.match(content.zh_cn.content[0][0].text, /```js/);
  assert.ok(MAX_CHUNK >= 20_000);
});

test('Feishu text splitting breaks a single overlength line', () => {
  const source = 'x'.repeat(30_000);
  const chunks = splitText(source, 12_000);
  assert.equal(chunks.length, 3);
  assert.equal(chunks.join(''), source);
  assert.ok(chunks.every(chunk => chunk.length <= 12_000));
});

function channelFixture(context) {
  const root = temp(context);
  const replies = [];
  const created = [];
  const access = { devices: [] };
  const conversation = { id: '11111111-2222-4333-8444-555555555555', title: 'Feishu task', currentEngine: 'dsh', seq: 0 };
  const manager = {
    items: new Map(),
    active: new Map(),
    recovering: new Map(),
    busy: () => false,
    messages: () => [{ role: 'assistant', text: 'done' }],
    create(engine) { this.items.set(conversation.id, conversation); created.push(conversation); return conversation; },
    workspaces: { sessionMeta: () => ({ workspaces: [], sessionWorkspace: {}, archived: {}, pinned: {}, titles: {}, sessionOrder: {} }) },
  };
  const reader = {
    manager,
    conversation(device, id) {
      const value = manager.items.get(id);
      if (!value) throw Object.assign(new Error('Conversation not found'), { status: 404 });
      return value;
    },
    summary: value => ({ id: value.id, title: value.title, workspaceId: null }),
    workspaces: () => [],
  };
  const commands = {
    async execute(device, conversationId, payload) {
      if (payload.action === 'create') {
        manager.create(payload.engine);
        return { ok: true, conversation };
      }
      if (payload.action === 'send') return { ok: true, state: 'accepted' };
      if (payload.action === 'stop') return { ok: true };
      return { ok: false, error: 'unexpected action' };
    },
  };
  const channel = new FeishuChannel({ dataDir: root, manager, access, commands,
    safeStorage: storage(), preferences: () => ({}), log: () => {} });
  // The channel resolves conversations through RemoteReadModel, not through a
  // separately constructed manager. Keep both paths on the same fixture.
  channel.reader.manager = manager;
  channel.approvalCalls = [];
  channel.port.execute = async request => {
    channel.approvalCalls.push(request);
    if (request.action === 'create') { manager.create(request.payload.engine); return { ok: true, conversation }; }
    if (request.action === 'send') return { ok: true, state: 'accepted' };
    if (request.action === 'stop') return { ok: true };
    if (request.action === 'approve') return { ok: true };
    return { ok: false, error: 'unexpected action' };
  };
  channel.setInstance('instance-1');
  // Keep the test focused on routing and persistence, not the SDK transport.
  channel.client = {};
  channel.sendText = async (chatId, text) => { replies.push({ chatId, text }); };
  return { channel, access, replies, created, manager, root, sentCards: [] };
}

test('Feishu channel ignores unbound users and duplicate messages', async context => {
  const fixture = channelFixture(context);
  const event = {
    event_id: 'evt-1',
    sender: { sender_id: { open_id: 'ou_12345678' }, sender_type: 'user' },
    message: { message_id: 'om_1', chat_id: 'oc_12345678', chat_type: 'p2p', message_type: 'text',
      content: JSON.stringify({ text: 'hello' }) },
  };
  await fixture.channel.handleMessage(event);
  assert.equal(fixture.created.length, 0);
  assert.match(fixture.replies.at(-1).text, /\/bind/);

  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  const boundEvent = {
    event_id: 'evt-1b',
    sender: { sender_id: { open_id: 'ou_12345678' }, sender_type: 'user' },
    message: { message_id: 'om_1b', chat_id: 'oc_12345678', chat_type: 'p2p', message_type: 'text',
      content: JSON.stringify({ text: 'hello again' }) },
  };
  await fixture.channel.handleMessage(boundEvent);
  await fixture.channel.handleMessage(boundEvent);
  assert.equal(fixture.created.length, 1);
});

test('A new Feishu binding is published to the open settings page', async context => {
  const views = [];
  const fixture = channelFixture(context);
  const { channel } = fixture;
  channel.onChange = view => views.push(view);
  channel.answer = async () => {};
  channel.sendControlCard = async () => {};
  const { code } = channel.bindings.generateCode();
  await channel.bind({ text: '/bind ' + code, senderOpenId: 'ou_12345678', chatId: 'oc_12345678' });
  assert.equal(views.length, 1, 'expected one push for the new binding');
  assert.equal(views[0].bindings.users.length, 1);
  assert.equal(views[0].bindings.users[0].openId, 'ou_12345678');
});

test('Feishu connection states are published once per change', async context => {
  const views = [];
  const fixture = channelFixture(context);
  fixture.channel.onChange = view => views.push(view.state);
  fixture.channel.setState('connecting', '');
  fixture.channel.setState('connecting', '');
  fixture.channel.setState('connected', '');
  assert.deepEqual(views, ['connecting', 'connected']);
});

test('Feishu channel creates one conversation and maps the chat', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  const event = {
    event_id: 'evt-2',
    sender: { sender_id: { open_id: 'ou_12345678' }, sender_type: 'user' },
    message: { message_id: 'om_2', chat_id: 'oc_12345678', chat_type: 'p2p', message_type: 'text',
      content: JSON.stringify({ text: 'hello' }) },
  };
  await fixture.channel.handleMessage(event);
  assert.ok(fixture.created.length, 'expected a conversation; replies=' + JSON.stringify(fixture.replies));
  assert.equal(fixture.created[0].id, fixture.channel.maps.get('oc_12345678'));
});

test('Feishu attachment-only messages use a prompt and pass validated attachments', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  const sent = [];
  fixture.channel.port.execute = async request => {
    if (request.action === 'create') return { ok: true, conversation: { id: '11111111-2222-4333-8444-555555555555' } };
    if (request.action === 'send') { sent.push(request); return { ok: true, state: 'accepted' }; }
    return { ok: false, error: 'unexpected action' };
  };
  const file = path.join(fixture.root, 'notes.txt');
  fs.writeFileSync(file, 'attachment body');
  fixture.channel.maps.set('oc_12345678', '11111111-2222-4333-8444-555555555555');
  fixture.manager.items.set('11111111-2222-4333-8444-555555555555', {
    id: '11111111-2222-4333-8444-555555555555', title: 'Feishu task', currentEngine: 'dsh', seq: 0,
  });
  fixture.channel.media.saveMany = async () => [{ path: file, name: 'notes.txt', isImage: false, size: 15 }];
  fixture.channel.client = { im: { messageResource: { get: async () => ({
    getReadableStream: async function* () { yield Buffer.from('attachment body'); },
  }) } } };
  fixture.channel.watch = () => {};
  const event = {
    event_id: 'file-1', sender: { sender_id: { open_id: 'ou_12345678' }, sender_type: 'user' },
    message: { message_id: 'om_file', chat_id: 'oc_12345678', chat_type: 'p2p', message_type: 'file',
      content: JSON.stringify({ file_key: 'file_v2_1', file_name: 'notes.txt' }) },
  };
  await fixture.channel.handleMessage(event);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.prompt, '请查看附件');
  assert.equal(sent[0].payload.attachments[0].name, 'notes.txt');
  assert.equal(sent[0].payload.attachments[0].isImage, false);
  assert.equal(Buffer.from(sent[0].payload.attachments[0].data, 'base64').toString(), 'attachment body');
});

test('Feishu replaces a stale conversation map instead of failing the next prompt', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  const staleId = '99999999-2222-4333-8444-555555555555';
  fixture.channel.maps.set('oc_12345678', staleId);
  fixture.manager.items.set(staleId, { id: staleId, title: 'Deleted', currentEngine: 'dsh', seq: 0 });
  const requests = [];
  fixture.channel.port.execute = async request => {
    requests.push(request);
    if (request.action === 'create') {
      const replacement = { id: '11111111-2222-4333-8444-555555555555', title: 'New session',
        currentEngine: 'dsh', seq: 0 };
      fixture.manager.items.set(replacement.id, replacement);
      return { ok: true, conversation: replacement };
    }
    if (request.action === 'send' && request.conversationId === staleId)
      return { ok: false, error: 'Conversation not found' };
    if (request.action === 'send') return { ok: true, state: 'accepted' };
    return { ok: false, error: 'unexpected action' };
  };
  fixture.channel.watch = () => {};
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678',
    chatType: 'p2p', text: 'hello after deletion' });
  assert.deepEqual(requests.map(request => request.action), ['send', 'create', 'send']);
  assert.equal(fixture.channel.maps.get('oc_12345678'), '11111111-2222-4333-8444-555555555555');
});

test('Feishu final answers are queued durably before delivery', async context => {
  const fixture = channelFixture(context);
  const conversation = { id: 'conversation-final', title: 'Task', currentEngine: 'dsh', seq: 4 };
  fixture.manager.items.set(conversation.id, conversation);
  fixture.manager.messages = () => [{ seq: 5, role: 'assistant', text: 'final answer', artifacts: [] }];
  fixture.channel.maps.set('oc_12345678', conversation.id);
  fixture.channel.nativeStreaming = false;
  fixture.channel.sendCard = async () => ({ data: { message_id: 'om_card' } });
  fixture.channel.finishStreamingCard = async () => {};
  const sent = [];
  fixture.channel.sendText = async (chatId, text, options) => { sent.push({ chatId, text, options }); };
  fixture.channel.watch(conversation.id, 'oc_12345678', 4);
  fixture.channel.streamUpdate(conversation.id);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'final answer');
  assert.match(sent[0].options.idempotencyKey, /^final-/);
  assert.equal(fixture.channel.maps.deliveredSeq('oc_12345678'), 5);
  clearTimeout(fixture.channel.watchers.get(conversation.id)?.timer);
  fixture.channel.watchers.clear();
});

test('Feishu sends a long answer as one Markdown file instead of repeated chunks', async context => {
  const fixture = channelFixture(context);
  const conversation = { id: 'conversation-long', title: '长回答/检查', currentEngine: 'dsh', seq: 4 };
  fixture.manager.items.set(conversation.id, conversation);
  const answer = '细节'.repeat(4000);
  fixture.manager.messages = () => [{ seq: 5, role: 'assistant', text: answer, artifacts: [] }];
  fixture.channel.maps.set('oc_12345678', conversation.id);
  fixture.channel.nativeStreaming = false;
  const texts = [], files = [];
  fixture.channel.sendText = async (chatId, text) => { texts.push(text); };
  fixture.channel.sendMediaFile = async (chatId, text, file, options) => { files.push({ file, options }); };
  fixture.channel.watch(conversation.id, 'oc_12345678', 4);
  fixture.channel.streamUpdate(conversation.id);
  await waitFor(() => texts.length && files.length);
  assert.equal(texts.length, 1);
  assert.match(texts[0], /全文较长/);
  assert.ok(texts[0].length <= 6100);
  assert.equal(files.length, 1);
  assert.equal(files[0].options.asFile, true);
  assert.match(files[0].file, /\.md$/);
  assert.equal(fs.readFileSync(files[0].file, 'utf8'), answer);
  assert.equal(fixture.channel.maps.deliveredSeq('oc_12345678'), 5);
  clearTimeout(fixture.channel.watchers.get(conversation.id)?.timer);
  fixture.channel.watchers.clear();
});

test('Feishu keeps a short answer in one text message', async context => {
  const fixture = channelFixture(context);
  const conversation = { id: 'conversation-short', title: 'Task', currentEngine: 'dsh', seq: 4 };
  fixture.manager.items.set(conversation.id, conversation);
  fixture.manager.messages = () => [{ seq: 5, role: 'assistant', text: 'short answer', artifacts: [] }];
  fixture.channel.maps.set('oc_12345678', conversation.id);
  fixture.channel.nativeStreaming = false;
  const texts = [], files = [];
  fixture.channel.sendText = async (chatId, text) => { texts.push(text); };
  fixture.channel.sendMediaFile = async (chatId, text, file) => { files.push(file); };
  fixture.channel.watch(conversation.id, 'oc_12345678', 4);
  fixture.channel.streamUpdate(conversation.id);
  await waitFor(() => texts.length);
  assert.deepEqual(texts, ['short answer']);
  assert.equal(files.length, 0);
  clearTimeout(fixture.channel.watchers.get(conversation.id)?.timer);
  fixture.channel.watchers.clear();
});

test('Feishu delivers a queued second answer across the engine start gap', async context => {
  const fixture = channelFixture(context);
  const conversation = { id: 'conversation-queued', title: '连续两条', currentEngine: 'dsh', seq: 0 };
  fixture.manager.items.set(conversation.id, conversation);
  fixture.manager.controlStarts = new Map();
  let busy = false;
  let rows = [];
  fixture.manager.busy = () => busy;
  fixture.manager.messages = () => rows;
  fixture.channel.maps.set('oc_12345678', conversation.id);
  fixture.channel.nativeStreaming = false;

  const cards = [];
  let created = 0;
  fixture.channel.sendCard = async (chatId, card) => {
    created += 1;
    cards.push({ id: 'om_' + created, card });
    return { data: { message_id: 'om_' + created } };
  };
  const patches = [];
  fixture.channel.updateCard = async (messageId, card) => { patches.push({ messageId, card }); };

  const tick = async () => {
    const watcher = fixture.channel.watchers.get(conversation.id);
    if (!watcher) return;
    clearTimeout(watcher.timer);
    watcher.timer = null;
    await watcher.finish();
  };

  // First message starts a turn immediately.
  conversation.seq = 1;
  rows = [{ seq: 1, role: 'user', text: '你好' }];
  fixture.channel.watch(conversation.id, 'oc_12345678', 0, false);
  busy = true;
  fixture.manager.active.set(conversation.id, { startedAt: Date.now(), text: '第一条回答', events: [] });
  await tick();
  assert.equal(cards.length, 1);

  // The second message is accepted while the first turn is still running.
  conversation.seq = 2;
  rows.push({ seq: 2, role: 'user', text: '第二个问题' });
  fixture.channel.watch(conversation.id, 'oc_12345678', 1, true);

  // First turn ends and is delivered.
  rows.push({ seq: 3, role: 'assistant', text: '第一条回答', artifacts: [] });
  busy = false;
  fixture.manager.active.delete(conversation.id);
  await tick();
  assert.equal(patches.filter(patch => patch.messageId === 'om_1').at(-1).card.elements[0].text.content, '第一条回答');

  // Queue entry was popped but the engine has not started yet. Two idle ticks
  // used to delete the watcher here, which silently dropped the second answer.
  await tick();
  await tick();
  assert.ok(fixture.channel.watchers.get(conversation.id), 'watcher survives the queue start gap');

  // The queued turn finally reserves and starts.
  busy = true;
  fixture.manager.controlStarts.set(conversation.id, { startedAt: Date.now() });
  await tick();
  assert.equal(cards.length, 2, 'the queued turn gets its own card');
  fixture.manager.controlStarts.delete(conversation.id);
  fixture.manager.active.set(conversation.id, { startedAt: Date.now(), text: '第二条回答', events: [] });
  await tick();

  rows.push({ seq: 4, role: 'assistant', text: '第二条回答', artifacts: [] });
  busy = false;
  fixture.manager.active.delete(conversation.id);
  await tick();
  assert.equal(patches.filter(patch => patch.messageId === 'om_2').at(-1).card.elements[0].text.content, '第二条回答');
  assert.equal(fixture.channel.maps.deliveredSeq('oc_12345678'), 4);

  // A third message queued during the second turn must not be skipped either:
  // one start consumes one expectation, not all of them.
  conversation.seq = 5;
  rows.push({ seq: 5, role: 'user', text: '第三个问题' });
  fixture.channel.watch(conversation.id, 'oc_12345678', 4, true);
  await tick();
  await tick();
  assert.ok(fixture.channel.watchers.get(conversation.id), 'watcher survives the second queue gap');
  busy = true;
  fixture.manager.controlStarts.set(conversation.id, { startedAt: Date.now() });
  await tick();
  assert.equal(cards.length, 3, 'the third turn gets its own card');
  fixture.manager.controlStarts.delete(conversation.id);
  fixture.manager.active.set(conversation.id, { startedAt: Date.now(), text: '第三条回答', events: [] });
  await tick();
  rows.push({ seq: 6, role: 'assistant', text: '第三条回答', artifacts: [] });
  busy = false;
  fixture.manager.active.delete(conversation.id);
  await tick();
  assert.equal(patches.filter(patch => patch.messageId === 'om_3').at(-1).card.elements[0].text.content, '第三条回答');
  assert.equal(fixture.channel.maps.deliveredSeq('oc_12345678'), 6);
  assert.equal(fixture.channel.watchers.get(conversation.id)?.closed, false);

  clearTimeout(fixture.channel.watchers.get(conversation.id)?.timer);
  fixture.channel.watchers.clear();
});

test('Feishu gives each queued turn its own card when no idle gap is observed', async context => {
  const fixture = channelFixture(context);
  const conversation = { id: 'conversation-handoff', title: '连续两条', currentEngine: 'dsh', seq: 0 };
  fixture.manager.items.set(conversation.id, conversation);
  fixture.manager.controlStarts = new Map();
  let busy = true;
  let rows = [{ seq: 1, role: 'user', text: '你好' }];
  conversation.seq = 1;
  fixture.manager.busy = () => busy;
  fixture.manager.messages = () => rows;
  fixture.channel.maps.set('oc_12345678', conversation.id);
  fixture.channel.nativeStreaming = false;

  const cards = [];
  let created = 0;
  fixture.channel.sendCard = async (chatId, card) => {
    created += 1;
    cards.push({ id: 'om_' + created, card });
    return { data: { message_id: 'om_' + created } };
  };
  const patches = [];
  fixture.channel.updateCard = async (messageId, card) => { patches.push({ messageId, card }); };
  const tick = async () => {
    const watcher = fixture.channel.watchers.get(conversation.id);
    if (!watcher) return;
    clearTimeout(watcher.timer);
    watcher.timer = null;
    await watcher.finish();
  };

  // Turn one starts immediately.
  fixture.channel.watch(conversation.id, 'oc_12345678', 0, false);
  fixture.manager.active.set(conversation.id,
    { startedAt: 1000, facade: { gen: 1 }, text: '第一条回答', events: [] });
  await tick();
  assert.equal(cards.length, 1);

  // The second message is queued while turn one runs.
  conversation.seq = 2;
  rows.push({ seq: 2, role: 'user', text: '第二个问题' });
  fixture.channel.watch(conversation.id, 'oc_12345678', 1, true);

  // Turn one ends and turn two starts in the same busy window: no tick ever
  // observes the conversation as idle. The first card must be closed with the
  // first answer instead of being reused for the second.
  rows.push({ seq: 3, role: 'assistant', text: '第一条回答', artifacts: [] });
  fixture.manager.active.set(conversation.id,
    { startedAt: 2000, facade: { gen: 2 }, text: '', events: [] });
  await tick();
  assert.equal(cards.length, 2, 'the queued turn gets its own card');
  assert.equal(patches.filter(patch => patch.messageId === 'om_1').at(-1).card.elements[0].text.content,
    '第一条回答');

  // Turn two streams and finishes.
  fixture.manager.active.set(conversation.id,
    { startedAt: 2000, facade: { gen: 2 }, text: '第二条回答', events: [] });
  await tick();
  rows.push({ seq: 4, role: 'assistant', text: '第二条回答', artifacts: [] });
  busy = false;
  fixture.manager.active.delete(conversation.id);
  await tick();

  assert.equal(patches.filter(patch => patch.messageId === 'om_2').at(-1).card.elements[0].text.content,
    '第二条回答');
  assert.equal(cards.length, 2);
  assert.equal(fixture.channel.maps.deliveredSeq('oc_12345678'), 4);
  // The two answers were never merged into one card.
  const firstCard = patches.filter(patch => patch.messageId === 'om_1').at(-1).card;
  assert.ok(!JSON.stringify(firstCard).includes('第二条回答'));

  clearTimeout(fixture.channel.watchers.get(conversation.id)?.timer);
  fixture.channel.watchers.clear();
});

test('Feishu releases a watcher when a turn ends without text and nothing is queued', async context => {
  const fixture = channelFixture(context);
  const conversation = { id: 'conversation-silent', title: 'Silent', currentEngine: 'dsh', seq: 1 };
  fixture.manager.items.set(conversation.id, conversation);
  fixture.manager.controlStarts = new Map();
  let busy = true;
  fixture.manager.busy = () => busy;
  fixture.manager.messages = () => [{ seq: 1, role: 'user', text: 'question' }];
  fixture.channel.maps.set('oc_12345678', conversation.id);
  fixture.channel.nativeStreaming = false;
  fixture.channel.sendCard = async () => ({ data: { message_id: 'om_silent' } });
  fixture.channel.updateCard = async () => {};
  fixture.channel.watch(conversation.id, 'oc_12345678', 0, false);
  fixture.manager.active.set(conversation.id, { startedAt: Date.now(), text: 'working', events: [] });
  const tick = async () => {
    const watcher = fixture.channel.watchers.get(conversation.id);
    if (!watcher) return;
    clearTimeout(watcher.timer);
    watcher.timer = null;
    await watcher.finish();
  };
  await tick();
  busy = false;
  fixture.manager.active.delete(conversation.id);
  await tick();
  await tick();
  await tick();
  assert.equal(fixture.channel.watchers.get(conversation.id), undefined);
});

test('Feishu keeps the durable cursor when the outbox cannot send', async context => {
  const fixture = channelFixture(context);
  const conversation = { id: 'conversation-offline-final', title: 'Offline', currentEngine: 'dsh', seq: 4 };
  fixture.manager.items.set(conversation.id, conversation);
  fixture.manager.messages = () => [{ seq: 5, role: 'assistant', text: 'must retry', artifacts: [] }];
  fixture.channel.maps.set('oc_12345678', conversation.id);
  fixture.channel.maps.markDelivered('oc_12345678', 4);
  fixture.channel.maps.setPending('oc_12345678', conversation.id, 4);
  fixture.channel.sendText = async () => { throw new Error('offline'); };
  fixture.channel.watch(conversation.id, 'oc_12345678', 4);
  fixture.channel.streamUpdate(conversation.id);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(fixture.channel.maps.deliveredSeq('oc_12345678'), 4);
  const restarted = new FeishuOutbox({ file: path.join(fixture.root, 'remote', 'feishu', 'outbox.json') });
  assert.equal(restarted.pending().length, 1);
  assert.match(restarted.pending()[0].lastError, /offline/);
  clearTimeout(fixture.channel.watchers.get(conversation.id)?.timer);
  fixture.channel.watchers.clear();
});

test('Feishu retries a persisted answer after the client reconnects', async context => {
  const fixture = channelFixture(context);
  const sent = [];
  fixture.channel.sendText = async (chatId, text, options) => { sent.push({ chatId, text, options }); };
  fixture.channel.outbox.enqueue({ chatId: 'oc_12345678', kind: 'text', id: 'final-restart',
    conversationId: 'conversation-1', payload: { text: 'recovered answer' } });
  assert.equal(await fixture.channel.flushOutbox(), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'recovered answer');
  assert.equal(sent[0].options.idempotencyKey, 'final-restart');
  assert.equal(fixture.channel.outbox.pending().length, 0);
  const restarted = new FeishuOutbox({ file: path.join(fixture.root, 'remote', 'feishu', 'outbox.json') });
  assert.equal(restarted.pending().length, 0);
});

test('Feishu uses image alt text as a caption and labels non-MP4 video fallback', async context => {
  const fixture = channelFixture(context);
  const text = '![Revenue chart](chart.png) and ![Demo](demo.mov)';
  assert.equal(fixture.channel.mediaCaption(path.join(fixture.root, 'chart.png'), text), 'Revenue chart');
  assert.equal(fixture.channel.mediaCaption(path.join(fixture.root, 'other.png'), text), '');
  assert.match(fixture.channel.mediaFallbackLabel('demo.mov'), /按文件发送/);
});

test('Feishu attachment batches skip one bad file but still send the rest', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  const sent = [];
  fixture.channel.port.execute = async request => {
    if (request.action === 'create') return { ok: true, conversation: { id: 'conversation-1' } };
    if (request.action === 'send') { sent.push(request); return { ok: true, state: 'accepted' }; }
    return { ok: false, error: 'unexpected action' };
  };
  fixture.channel.maps.set('oc_12345678', 'conversation-1');
  fixture.manager.items.set('conversation-1', { id: 'conversation-1', title: 'Task', currentEngine: 'dsh', seq: 0 });
  const good = path.join(fixture.root, 'good.txt');
  const missing = path.join(fixture.root, 'missing.txt');
  fs.writeFileSync(good, 'keep me');
  fixture.channel.watch = () => {};
  const event = { event_id: 'file-batch', sender: { sender_id: { open_id: 'ou_12345678' }, sender_type: 'user' },
    message: { message_id: 'om_batch', chat_id: 'oc_12345678', chat_type: 'p2p', message_type: 'file',
      content: JSON.stringify({ file_key: 'file_v2_1', file_name: 'batch' }) } };
  fixture.channel.media.saveMany = async () => [
    { path: missing, name: 'missing.txt', isImage: false },
    { path: good, name: 'good.txt', isImage: false },
  ];
  fixture.channel.client = { im: { messageResource: { get: async () => ({
    getReadableStream: async function* () { yield Buffer.from('ok'); },
  }) } } };
  await fixture.channel.handleMessage(event);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.attachments.length, 1);
  assert.equal(sent[0].payload.attachments[0].name, 'good.txt');
  assert.match(fixture.replies.at(-1).text, /missing\.txt/);
});

test('Feishu delivery markers persist and do not replay completed answers', async context => {
  const fixture = channelFixture(context);
  const conversation = { id: 'conversation-1', title: 'Task', currentEngine: 'dsh', seq: 4 };
  fixture.manager.items.set(conversation.id, conversation);
  fixture.channel.maps.set('oc_12345678', conversation.id);
  fixture.channel.maps.markDelivered('oc_12345678', 4);
  const restarted = new FeishuConversationMap({ file: path.join(fixture.root, 'remote', 'feishu', 'conversations.json') });
  assert.equal(restarted.deliveredSeq('oc_12345678'), 4);
  let watched = 0;
  fixture.channel.watch = () => { watched++; };
  fixture.channel.recoverMappings();
  assert.equal(watched, 0);
});

test('Feishu restart resumes the original running turn after the chat switched conversations', async context => {
  const fixture = channelFixture(context);
  const original = { id: 'conversation-original', title: 'Original', currentEngine: 'dsh', seq: 7 };
  const selected = { id: 'conversation-selected', title: 'Selected', currentEngine: 'dsh', seq: 2 };
  fixture.manager.items.set(original.id, original);
  fixture.manager.items.set(selected.id, selected);
  fixture.channel.maps.set('oc_12345678', selected.id);
  fixture.channel.maps.setPending('oc_12345678', original.id, 4);
  const watched = [];
  fixture.channel.watch = (conversationId, chatId, afterSeq) => { watched.push({ conversationId, chatId, afterSeq }); };
  fixture.channel.recoverMappings();
  assert.deepEqual(watched, [{ conversationId: original.id, chatId: 'oc_12345678', afterSeq: 4 }]);
});

test('Feishu does not mark an answer delivered while disconnected', async context => {
  const fixture = channelFixture(context);
  const conversation = { id: 'conversation-offline', title: 'Offline', currentEngine: 'dsh', seq: 5 };
  fixture.manager.items.set(conversation.id, conversation);
  fixture.manager.messages = () => [
    { seq: 4, role: 'assistant', text: 'delivered before' },
    { seq: 5, role: 'assistant', text: 'must arrive after reconnect' },
  ];
  fixture.channel.client = null;
  fixture.channel.maps.set('oc_12345678', conversation.id);
  fixture.channel.maps.markDelivered('oc_12345678', 4);
  fixture.channel.maps.setPending('oc_12345678', conversation.id, 4);
  fixture.channel.watch(conversation.id, 'oc_12345678', 4);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(fixture.channel.maps.deliveredSeq('oc_12345678'), 4);
  assert.equal(fixture.channel.maps.pendingFor('oc_12345678'), conversation.id);
  const watcher = fixture.channel.watchers.get(conversation.id);
  clearTimeout(watcher?.timer);
  fixture.channel.watchers.clear();
});

test('Feishu binding is accepted only in a direct chat', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  const group = {
    event_id: 'evt-group',
    sender: { sender_id: { open_id: 'ou_12345678' }, sender_type: 'user' },
    message: { message_id: 'om_group', chat_id: 'oc_12345678', chat_type: 'group', message_type: 'text',
      content: JSON.stringify({ text: '/bind ' + code }) },
  };
  await fixture.channel.handleMessage(group);
  assert.equal(fixture.channel.bindings.get('ou_12345678'), null);
  assert.equal(fixture.created.length, 0);
});

test('Feishu list groups workspaces and opens a numbered conversation', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  fixture.channel.reader.list = () => ({ conversations: [
    { id: 'aaaaaaaa-1111-4111-8111-111111111111', title: 'Fix tests', engine: 'codex', workspaceId: 'w1', workspaceName: 'Camellia', activity: 'running' },
    { id: 'bbbbbbbb-2222-4222-8222-222222222222', title: 'Research', engine: 'dsh', workspaceId: null, workspaceName: null, activity: null },
  ] });
  fixture.channel.reader.conversation = () => ({ id: 'bbbbbbbb-2222-4222-8222-222222222222' });
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', text: '/list' });
  assert.match(fixture.replies.at(-1).text, /\*\*Camellia\*\*\n1 · Fix tests/);
  assert.match(fixture.replies.at(-1).text, /\*\*独立会话\*\*\n2 · Research/);
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', text: '/open 2' });
  assert.equal(fixture.channel.maps.get('oc_12345678'), 'bbbbbbbb-2222-4222-8222-222222222222');
  assert.match(fixture.replies.at(-1).text, /Research/);
  assert.match(fixture.replies.at(-1).text, /加载历史消息/);
  fixture.channel.reader.conversation = (device, id) => {
    const value = fixture.manager.items.get(id);
    if (!value) throw Object.assign(new Error('Conversation not found'), { status: 404 });
    return value;
  };
  fixture.manager.items.set('bbbbbbbb-2222-4222-8222-222222222222', {
    id: 'bbbbbbbb-2222-4222-8222-222222222222', title: 'Research', currentEngine: 'dsh', seq: 0,
  });
  fixture.channel.reader.summary = () => ({ workspaceName: 'Camellia' });
  fixture.channel.reader.snapshot = () => ({ live: null, queue: { entries: [] } });
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', text: '/status' });
  assert.match(fixture.replies.at(-1).text, /workspace：Camellia/);
});

test('Feishu numbers conversations after grouping workspaces', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  // The reader interleaves workspaces by recent activity: A1, B1, A2, B2.
  // Numbering before grouping produced `1, 3` for A and `2, 4` for B, which
  // looked shuffled and duplicated in the chat.
  fixture.channel.reader.list = () => ({ conversations: [
    { id: 'a1', title: 'A1', engine: 'codex', workspaceId: 'w1', workspaceName: 'Alpha', activity: null },
    { id: 'b1', title: 'B1', engine: 'dsh', workspaceId: 'w2', workspaceName: 'Beta', activity: null },
    { id: 'a2', title: 'A2', engine: 'codex', workspaceId: 'w1', workspaceName: 'Alpha', activity: 'running' },
    { id: 'b2', title: 'B2', engine: 'dsh', workspaceId: 'w2', workspaceName: 'Beta', activity: null },
  ] });
  fixture.channel.reader.conversation = (device, id) => ({ id });
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', text: '/list' });
  const text = fixture.replies.at(-1).text;
  assert.match(text, /\*\*Alpha\*\*\n1 · A1（codex）\n2 · A2（codex · 运行中）/);
  assert.match(text, /\*\*Beta\*\*\n3 · B1（dsh）\n4 · B2（dsh）/);
  // Per-group blocks stay in ascending order, and /open keeps pointing at the
  // number the user saw.
  assert.ok(text.indexOf('**Alpha**') < text.indexOf('**Beta**'));
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', text: '/open 3' });
  assert.equal(fixture.channel.maps.get('oc_12345678'), 'b1');
});

test('Feishu lists the current harness models and switches by number', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  const conversation = {
    id: '11111111-2222-4333-8444-555555555555', title: 'Feishu task', currentEngine: 'dsh', seq: 2,
  };
  fixture.manager.items.set(conversation.id, conversation);
  fixture.channel.maps.set('oc_12345678', conversation.id);
  fixture.manager.settings = () => ({ connection: 'api', model: 'model-a', thinkingBudget: 'high' });
  fixture.manager.loadConfig = () => ({});
  fixture.manager.conversationModels = () => [
    { id: 'model-a', name: 'Model A', thinking: ['high'], connection: 'api' },
    { id: 'model-b', name: 'Model B', thinking: [], connection: 'api' },
  ];
  fixture.manager.saveSettings = () => {};
  fixture.manager.onEvent = () => {};
  const configure = [];
  fixture.channel.port.execute = async request => {
    configure.push(request);
    return { ok: true, appliesNextTurn: false };
  };
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', text: '/models' });
  assert.match(fixture.replies.at(-1).text, /DeepSeek Harness/);
  assert.match(fixture.replies.at(-1).text, /1\. Model A/);
  assert.match(fixture.replies.at(-1).text, /2\. Model B/);
  assert.match(fixture.replies.at(-1).text, /当前/);
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', text: '/model 2' });
  assert.equal(configure[0].action, 'configure');
  assert.equal(configure[0].payload.settings.model, 'model-b');
  assert.match(fixture.replies.at(-1).text, /Model B/);
});

test('Feishu harness switch is rejected while running and accepts an alias', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  const conversation = { id: '11111111-2222-4333-8444-555555555555', title: 'Feishu task', currentEngine: 'dsh', seq: 2 };
  fixture.manager.items.set(conversation.id, conversation);
  fixture.channel.maps.set('oc_12345678', conversation.id);
  fixture.manager.remoteEngines = ['dsh', 'codex'];
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', text: '/harness' });
  assert.match(fixture.replies.at(-1).text, /DeepSeek Harness · 当前/);
  fixture.manager.busy = () => true;
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', text: '/harness codex' });
  assert.match(fixture.replies.at(-1).text, /请先 \/stop/);
  fixture.manager.busy = () => false;
  const calls = [];
  fixture.channel.port.execute = async request => { calls.push(request); return { ok: true }; };
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', text: '/harness deepseek' });
  assert.equal(calls[0].action, 'switch-engine');
  assert.equal(calls[0].payload.engine, 'dsh');
});

test('Feishu approval card uses opaque one-shot actions and consumes both choices', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  const calls = [];
  const patches = [];
  fixture.channel.client = { im: { message: {
    create: async payload => { calls.push(payload); return { data: { message_id: 'om_card' } }; },
    patch: async payload => { patches.push(payload); return {}; },
  } } };
  fixture.manager.items.set('conversation-1', { id: 'conversation-1', title: 'Task', currentEngine: 'dsh', seq: 1 });
  const request = { approvalId: 'req-1', runId: 7, chatId: 'oc_12345678', conversationId: 'conversation-1',
    group: 'conversation-1:req-1', fingerprint: 'f'.repeat(64), toolName: 'shell', reason: 'Run tests',
    details: '{"command":"npm test"}' };
  await fixture.channel.sendApproval(request, 'oc_12345678');
  assert.equal(calls[0].data.msg_type, 'interactive');
  const card = JSON.parse(calls[0].data.content);
  assert.equal(card.header.title.content, 'Camellia 审批请求');
  const buttons = card.elements.find(element => element.tag === 'action').actions;
  assert.equal(buttons.length, 2);
  const allow = buttons[0].value.camelliaApproval;
  const deny = buttons[1].value.camelliaApproval;
  assert.notEqual(allow, deny);
  assert.equal(fixture.channel.approvalActions.get(allow).allow, true);
  assert.equal(fixture.channel.approvalActions.get(deny).allow, false);
  fixture.channel.approvalCalls.length = 0;
  await fixture.channel.handleCard({ token: 't1', operator: { open_id: 'ou_12345678' },
    context: { open_chat_id: 'oc_12345678', open_message_id: 'om_card' },
    action: { value: { camelliaApproval: allow } } });
  assert.equal(fixture.channel.approvalActions.has(allow), false);
  assert.equal(fixture.channel.approvalActions.has(deny), false);
  assert.equal(fixture.channel.approvalCalls[0].payload.allow, true);
  await fixture.channel.handleCard({ token: 't2', operator: { open_id: 'ou_12345678' },
    context: { open_chat_id: 'oc_12345678', open_message_id: 'om_card' },
    action: { value: { camelliaApproval: deny } } });
  assert.equal(fixture.channel.approvalCalls.length, 1);
  assert.match(fixture.replies.at(-1).text, /过期|已处理/);
  const finalCard = JSON.parse(patches.at(-1).data.content);
  assert.equal(finalCard.header.template, 'green');
  assert.match(JSON.stringify(finalCard), /已允许/);
});

test('Feishu an approval action is persisted for restart expiry handling', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  fixture.manager.items.set('conversation-1', { id: 'conversation-1', title: 'Task', currentEngine: 'dsh', seq: 1 });
  fixture.channel.approvalCard({ approvalId: 'req-persist', runId: 4, chatId: 'oc_12345678',
    conversationId: 'conversation-1', group: 'conversation-1:req-persist',
    fingerprint: 'f'.repeat(64), toolName: 'shell', details: '{}' });
  const stored = new FeishuActionStore({ file: path.join(fixture.root, 'remote', 'feishu', 'actions.json') });
  assert.ok(stored.view().some(action => action.approvalId === 'req-persist'));
});

test('a retried card callback is claimed once by the durable event ledger', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  fixture.manager.items.set('conversation-1', { id: 'conversation-1', title: 'Task', currentEngine: 'dsh', seq: 1 });
  const request = { approvalId: 'req-retry', runId: 8, chatId: 'oc_12345678', conversationId: 'conversation-1',
    group: 'conversation-1:req-retry', fingerprint: 'f'.repeat(64), toolName: 'shell', reason: 'Run tests', details: '{}' };
  fixture.channel.approvalCard(request);
  const token = [...fixture.channel.approvalActions.keys()][0];
  const callback = { event_id: 'evt-card-retry', operator_id: 'ou_12345678', chat_id: 'oc_12345678',
    action_value: JSON.stringify({ camelliaApproval: token }) };
  await fixture.channel.handleCard(callback);
  await fixture.channel.handleCard(callback);
  assert.equal(fixture.channel.approvalCalls.filter(call => call.action === 'approve').length, 1);
});

test('Feishu approval notifications are sent once per request fingerprint', async context => {
  const fixture = channelFixture(context);
  fixture.channel.maps.set('oc_12345678', 'conversation-1');
  fixture.manager.items.set('conversation-1', { id: 'conversation-1', title: 'Task', currentEngine: 'dsh', seq: 1 });
  fixture.manager.active.set('conversation-1', { facade: { gen: 4 }, permissions: new Map() });
  let sent = 0;
  fixture.channel.sendApproval = async () => { sent++; };
  const update = { type: 'gui:permission', sessionId: 'conversation-1', requestId: 'req-2',
    toolName: 'shell', input: { command: 'npm test' } };
  fixture.channel.onEvent(update);
  fixture.channel.onEvent(update);
  assert.equal(sent, 1);
});

test('Feishu sends a question card and submits the selected option', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  fixture.manager.items.set('conversation-1', { id: 'conversation-1', title: 'Task', currentEngine: 'dsh', seq: 1 });
  fixture.channel.maps.set('oc_12345678', 'conversation-1');
  fixture.manager.active.set('conversation-1', { facade: { gen: 9 }, permissions: new Map() });
  let card = null;
  fixture.channel.sendCard = async (chatId, value) => { card = value; return { data: { message_id: 'om_q' } }; };
  fixture.channel.onEvent({ type: 'gui:permission', sessionId: 'conversation-1', requestId: 'req-q',
    toolName: 'question', questions: [{ id: 'mode', header: 'Choose mode', question: 'Which mode?',
      options: [{ label: 'Fast' }, { label: 'Safe' }] }] });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(card);
  const actionElement = card.elements.find(element => element.tag === 'action');
  const button = actionElement.actions[0];
  assert.equal(button.value.answer, 'Fast');
  await fixture.channel.handleCard({ event_id: 'evt-q', operator: { open_id: 'ou_12345678' },
    context: { open_chat_id: 'oc_12345678', open_message_id: 'om_q' },
    action: { value: { camelliaQuestion: button.value.camelliaQuestion, answer: 'Fast' } } });
  const submitted = fixture.channel.approvalCalls.at(-1);
  assert.equal(submitted.action, 'approve');
  assert.deepEqual(submitted.payload.input, { mode: 'Fast' });
  assert.equal(submitted.payload.allow, true);
});

test('Feishu accepts a text answer for a question without buttons', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  fixture.manager.items.set('conversation-1', { id: 'conversation-1', title: 'Task', currentEngine: 'dsh', seq: 1 });
  fixture.channel.questionRequests.set('oc_12345678', {
    approvalId: 'req-answer', runId: 3, conversationId: 'conversation-1', fingerprint: 'f'.repeat(64),
    questions: [{ id: 'name', header: 'Name', question: 'What name?' }], expiresAt: Date.now() + 60_000,
  });
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678',
    chatType: 'p2p', text: '/answer Alice' });
  const submitted = fixture.channel.approvalCalls.at(-1);
  assert.equal(submitted.action, 'approve');
  assert.deepEqual(submitted.payload.input, { name: 'Alice' });
  assert.equal(fixture.channel.questionRequests.has('oc_12345678'), false);
});

test('Feishu event dispatch ignores empty updates without throwing', () => {
  const channel = Object.create(FeishuChannel.prototype);
  channel.maps = { chatFor: () => null };
  channel.manager = { items: new Map(), active: new Map(), recovering: new Map() };
  assert.doesNotThrow(() => channel.onEvent(null));
  assert.doesNotThrow(() => channel.onEvent(undefined));
  assert.doesNotThrow(() => channel.onEvent({}));
});

test('Feishu queue view, remove and edit use the latest numbered list', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  const conversation = { id: 'conversation-1', title: 'Task', currentEngine: 'dsh', seq: 1 };
  fixture.manager.items.set(conversation.id, conversation);
  fixture.channel.maps.set('oc_12345678', conversation.id);
  const calls = [];
  fixture.manager.remoteQueue = {
    entries: [{ id: 'q1', conversationId: conversation.id, source: 'mobile', state: 'queued', text: 'first' },
      { id: 'q2', conversationId: conversation.id, source: 'desktop', state: 'queued', text: 'second' }],
    view: id => fixture.manager.remoteQueue.entries.filter(entry => entry.conversationId === id),
    remove: (id, queueId) => { calls.push(['remove', queueId]); return { ok: true }; },
    beginEdit: (id, queueId, expected) => { calls.push(['begin', queueId, expected]); return { ok: true, editToken: 'lease' }; },
    saveEdit: (id, queueId, text) => { calls.push(['save', queueId, text]); return { ok: true }; },
    cancelEdit: () => ({ ok: true }),
    pause: id => { calls.push(['pause', id]); },
    resume: id => { calls.push(['resume', id]); },
  };
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', text: '/queue' });
  assert.match(fixture.replies.at(-1).text, /1\. 等待中/);
  assert.match(fixture.replies.at(-1).text, /second/);
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', text: '/queue-remove 2' });
  assert.deepEqual(calls[0], ['remove', 'q2']);
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', text: '/queue-edit 1 revised' });
  assert.deepEqual(calls[1], ['begin', 'q1', 'first']);
  assert.deepEqual(calls[2], ['save', 'q1', 'revised']);
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', text: '/queue-pause' });
  assert.equal(calls[3][0], 'pause');
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678', text: '/queue-resume' });
  assert.equal(calls[4][0], 'resume');
});

test('Feishu ignores every group message even from the bound user', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  const group = {
    event_id: 'g1', sender: { sender_id: { open_id: 'ou_12345678' }, sender_type: 'user' },
    message: { message_id: 'om_group', chat_id: 'oc_group_12345678', chat_type: 'group', message_type: 'text',
      content: JSON.stringify({ text: '@_bot_1 hello' }),
      mentions: [{ key: '@_bot_1', id: { open_id: 'ou_bot_12345678' } }] },
  };
  fixture.manager.items.set('conversation-1', { id: 'conversation-1', title: 'Task', currentEngine: 'dsh', seq: 1 });
  fixture.channel.maps.set('oc_group_12345678', 'conversation-1');
  let sent = 0;
  fixture.channel.send = async () => { sent++; };
  await fixture.channel.handleMessage(group);
  assert.equal(sent, 0);
  assert.equal(fixture.replies.length, 0);
  assert.equal(fixture.channel.maps.get('oc_group_12345678'), 'conversation-1');
});

test('Feishu approval cards are bound to the chat that requested them', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  const request = { approvalId: 'req-2', runId: 8, chatId: 'oc_12345678', conversationId: 'conversation-1',
    group: 'conversation-1:req-2', fingerprint: 'f'.repeat(64), toolName: 'shell', reason: 'Run tests',
    details: '{"command":"npm test"}' };
  fixture.channel.approvalCard(request);
  const token = [...fixture.channel.approvalActions.keys()][0];
  fixture.manager.items.set('conversation-1', { id: 'conversation-1', title: 'Task', currentEngine: 'dsh', seq: 1 });
  const before = fixture.channel.approvalCalls.length;
  await fixture.channel.handleCard({ token: 'other', operator: { open_id: 'ou_12345678' },
    context: { open_chat_id: 'oc_other_1234567890', open_message_id: 'om_card' },
    action: { value: { camelliaApproval: token } } });
  assert.equal(fixture.channel.approvalCalls.length, before);
  assert.equal(fixture.channel.actions.consume(token).conversationId, 'conversation-1');
});

test('Feishu artifact lists are paged and fetch by number on demand', async context => {
  const fixture = channelFixture(context);
  const { code } = fixture.channel.bindings.generateCode();
  fixture.channel.bindings.bind({ code, openId: 'ou_12345678', chatId: 'oc_12345678' });
  const conversation = { id: 'conversation-1', title: 'Task', currentEngine: 'dsh', seq: 1 };
  fixture.manager.items.set(conversation.id, conversation);
  fixture.channel.maps.set('oc_12345678', conversation.id);

  const calls = [];
  fixture.channel.artifactList = (event, value, offset = 0) => {
    calls.push(offset);
    const artifacts = Array.from({ length: 3 }, (_, index) => ({ id: String(index).repeat(64),
      name: `file-${index}.pdf`, kind: 'document', extension: 'PDF', size: 1024 }));
    return { artifacts: offset ? [] : artifacts, nextOffset: offset ? null : 3 };
  };
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678',
    chatType: 'p2p', text: '/files' });
  assert.ok(calls.length >= 1);
  assert.ok(calls.every(offset => offset === 0));
  assert.match(fixture.replies.at(-1).text, /共 3 个/);
  assert.match(fixture.replies.at(-1).text, /\/file/);

  const queued = [];
  fixture.channel.queueArtifacts = async (event, value, files) => { queued.push(...files); };
  fixture.channel.artifactById = (event, value, id) => ({
    id, name: 'file-1.pdf', kind: 'document', extension: 'PDF', size: 1024,
  });
  await fixture.channel.dispatch({ chatId: 'oc_12345678', senderOpenId: 'ou_12345678',
    chatType: 'p2p', text: '/file 2' });
  assert.equal(queued.length, 1);
  assert.equal(queued[0].name, 'file-1.pdf');
  assert.match(fixture.replies.at(-1).text, /正在准备/);
});

test('Feishu artifact summary cards expose only metadata and a list action', () => {
  const channel = Object.create(FeishuChannel.prototype);
  channel.artifactLists = new Map();
  channel.artifactList = () => ({ artifacts: [
    { id: 'a'.repeat(64), name: 'report.pdf', kind: 'document', extension: 'PDF', size: 2048 },
  ], nextOffset: null });
  const cached = channel.artifactCache({ chatId: 'oc_12345678', senderOpenId: 'system' },
    { id: 'conversation-1' }, 0);
  const card = channel.artifactSummaryCard({ id: 'conversation-1' }, cached.artifacts, cached);
  const text = JSON.stringify(card);
  assert.match(text, /本轮共 1 个产物/);
  assert.match(text, /camelliaArtifact/);
  assert.doesNotMatch(text, /private|canonical|path/i);
});

test('Feishu final delivery sends an artifact index instead of every linked file', async context => {
  const fixture = channelFixture(context);
  const conversation = { id: 'conversation-artifacts', title: 'Artifacts', currentEngine: 'dsh', seq: 4 };
  fixture.manager.items.set(conversation.id, conversation);
  fixture.manager.messages = () => [{ seq: 5, role: 'assistant', text: 'See [report](report.pdf)',
    artifacts: [{ path: path.join(fixture.root, 'report.pdf') }] }];
  fixture.channel.maps.set('oc_12345678', conversation.id);
  fixture.channel.artifactList = () => ({ artifacts: [
    { id: 'a'.repeat(64), name: 'report.pdf', kind: 'document', extension: 'PDF', size: 2048 },
  ], nextOffset: null });
  fixture.channel.turnArtifacts = () => [{ id: 'a'.repeat(64), name: 'report.pdf',
    kind: 'document', extension: 'PDF', size: 2048 }];
  const cards = [];
  fixture.channel.sendCard = async (chatId, card) => {
    cards.push({ chatId, data: { content: JSON.stringify(card) } });
    return { data: { message_id: 'om_artifacts' } };
  };
  fixture.channel.sendText = async () => {};
  fixture.channel.watch(conversation.id, 'oc_12345678', 4);
  fixture.channel.streamUpdate(conversation.id);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(cards.length, 1);
  assert.match(cards[0].data.content, /本轮共 1 个产物/);
  assert.equal(fixture.channel.outbox.view().some(entry => entry.kind === 'media'), false);
  clearTimeout(fixture.channel.watchers.get(conversation.id)?.timer);
  fixture.channel.watchers.clear();
});

test('Feishu delivers an explicit image without invalidating the outbox id', async context => {
  const fixture = channelFixture(context);
  const conversation = { id: 'conversation-image', title: 'Logo', currentEngine: 'dsh', seq: 4 };
  fixture.manager.items.set(conversation.id, conversation);
  const file = path.join(fixture.root, 'icon-256.png');
  fs.writeFileSync(file, 'png');
  fixture.manager.messages = () => [{ seq: 5, role: 'assistant',
    artifacts: [{ path: file, canonicalPath: file }],
    text: `![Camellia Logo](${file})` }];
  fixture.channel.maps.set('oc_12345678', conversation.id);
  fixture.channel.nativeStreaming = false;
  const texts = [], files = [];
  fixture.channel.sendText = async (chatId, text) => { texts.push(text); };
  fixture.channel.sendCard = async () => ({ data: { message_id: 'om_artifacts' } });
  fixture.channel.sendMediaFile = async (chatId, text, source, options) => { files.push({ source, options }); };
  fixture.channel.watch(conversation.id, 'oc_12345678', 4);
  fixture.channel.streamUpdate(conversation.id);
  await new Promise(resolve => setTimeout(resolve, 40));
  // A file name contains a dot and the old id also embedded ":media:", which
  // made enqueue() throw and blocked the whole answer.
  assert.equal(texts.length, 1);
  assert.equal(files.length, 1);
  assert.equal(files[0].source, file);
  assert.match(fixture.channel.mediaOutboxId(conversation.id, 'oc_12345678', 4, 5, file),
    /^[A-Za-z0-9_-]{1,160}$/);
  assert.equal(fixture.channel.maps.deliveredSeq('oc_12345678'), 5);
  assert.equal(fixture.channel.outbox.pending().length, 0);
  clearTimeout(fixture.channel.watchers.get(conversation.id)?.timer);
  fixture.channel.watchers.clear();
});

test('Feishu explicit image syntax still uploads one preview', async context => {
  const fixture = channelFixture(context);
  const file = path.join(fixture.root, 'chart.png');
  fs.writeFileSync(file, 'png');
  const { outgoing } = require('../src/main/remote/feishu/media');
  assert.deepEqual(outgoing([{ path: file, canonicalPath: file }], `![Chart](${file})`), [file]);
  assert.deepEqual(outgoing([{ path: file, canonicalPath: file }], `[Chart](${file})`), []);
});
