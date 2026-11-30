'use strict';

// Feishu sends the visible `send_message` label verbatim. Labels are therefore
// user-facing function names; slash commands stay internal and are used only
// for compatibility when someone types one directly.
const COMMAND_GROUPS = [
  {
    key: 'sessions',
    name: '会话',
    en: 'Sessions',
    commands: [
      { command: '/new', zh: '新建会话', en: 'New conversation' },
      { command: '/list', zh: '会话列表', en: 'Conversations' },
      { command: '/open', zh: '打开会话', en: 'Open conversation', picker: 'conversation' },
      { command: '/history', zh: '加载历史消息', en: 'Load history' },
      { command: '/files', zh: '本轮产物', en: 'This turn\'s artifacts' },
      { command: '/status', zh: '当前状态', en: 'Current status' },
      { command: '/stop', zh: '停止当前', en: 'Stop current' },
    ],
  },
  {
    key: 'models',
    name: '模型与队列',
    en: 'Models & queue',
    commands: [
      { command: '/models', zh: '可用模型', en: 'Available models' },
      { command: '/model', zh: '选择模型', en: 'Choose model', picker: 'model' },
      { command: '/harness', zh: '可用引擎', en: 'Available harnesses' },
      { command: '/harness', zh: '切换引擎', en: 'Switch harness',
        key: '/harness-select', picker: 'harness' },
      { command: '/queue', zh: '查看队列', en: 'View queue' },
      { command: '/queue-remove', zh: '移除排队消息', en: 'Remove queued message',
        picker: 'queue-remove' },
      { command: '/queue-edit', zh: '编辑排队消息', en: 'Edit queued message',
        picker: 'queue-edit' },
      { command: '/queue-pause', zh: '暂停队列', en: 'Pause queue' },
      { command: '/queue-resume', zh: '继续队列', en: 'Resume queue' },
    ],
  },
  {
    key: 'more',
    name: '其他操作',
    en: 'More actions',
    commands: [
      { command: '/menu', zh: '操作卡片', en: 'Action card' },
      { command: '/help', zh: '使用帮助', en: 'Help' },
    ],
  },
];

function menuItem(entry) {
  return {
    name: entry.zh,
    i18n_name: { en_us: entry.en },
    behaviors: [{ type: 'send_message', is_primary: true,
      event_key: entry.key || entry.command.trim() }],
  };
}

function botMenuPayload() {
  const used = new Set();
  return {
    bot_menu: {
      bot_menu_items: COMMAND_GROUPS.map(group => ({
        name: group.name,
        i18n_name: { en_us: group.en },
        children: group.commands.map(entry => {
          const key = entry.key || entry.command.trim();
          if (used.has(key)) throw new Error('Duplicate Feishu menu command: ' + key);
          used.add(key);
          return menuItem(entry);
        }),
      })),
    },
  };
}

function menuSelection(text) {
  const value = String(text || '').trim();
  if (!value) return null;
  for (const group of COMMAND_GROUPS) {
    for (const entry of group.commands) {
      if (value === entry.zh || value === entry.en) {
        return { command: entry.command.trim(), picker: entry.picker || '' };
      }
    }
  }
  const natural = [
    [/^打开会话\s+(\d{1,3})$/i, match => '/open ' + match[1]],
    [/^open conversation\s+(\d{1,3})$/i, match => '/open ' + match[1]],
    [/^恢复会话\s+([a-f0-9-]{8,36})$/i, match => '/resume ' + match[1]],
    [/^resume conversation\s+([a-f0-9-]{8,36})$/i, match => '/resume ' + match[1]],
    [/^选择模型\s+(\d{1,3})$/i, match => '/model ' + match[1]],
    [/^choose model\s+(\d{1,3})$/i, match => '/model ' + match[1]],
    [/^切换引擎\s+(\S+)$/i, match => '/harness ' + match[1]],
    [/^switch harness\s+(\S+)$/i, match => '/harness ' + match[1]],
    [/^移除排队消息\s+(\d{1,3})$/i, match => '/queue-remove ' + match[1]],
    [/^remove queued message\s+(\d{1,3})$/i, match => '/queue-remove ' + match[1]],
    [/^编辑排队消息\s+(\d{1,3})\s+([\s\S]+)$/i, match => '/queue-edit ' + match[1] + ' ' + match[2]],
    [/^edit queued message\s+(\d{1,3})\s+([\s\S]+)$/i, match => '/queue-edit ' + match[1] + ' ' + match[2]],
    [/^回答\s+([\s\S]+)$/i, match => '/answer ' + match[1]],
    [/^answer\s+([\s\S]+)$/i, match => '/answer ' + match[1]],
  ];
  for (const [pattern, command] of natural) {
    const match = pattern.exec(value);
    if (match) return { command: command(match), hint: '', parameterized: false };
  }
  // Menus written by older Camellia versions put the command second. Their
  // two selection entries are routed to the same pickers instead of asking
  // the user to memorize a conversation ID.
  if (value === '恢复会话' || value === 'Resume conversation')
    return { command: '/resume', picker: 'conversation' };
  if (value === '回答问题' || value === 'Answer question')
    return { command: '', picker: 'question' };
  const old = /^(\S+)\s+(\/[a-z][a-z0-9-]*)$/i.exec(value);
  if (old && /^(?:新建会话|会话列表|当前状态|全部操作|New conversation|Conversations|Status|All actions)$/i.test(old[1]))
    return { command: old[2] };
  return null;
}

module.exports = { COMMAND_GROUPS, botMenuPayload, menuSelection };
