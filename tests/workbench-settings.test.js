'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHarness } = require('./main-process-harness.cjs');

test('settings reads one config snapshot per request and observes later disk changes', () => {
  const harness = createHarness();
  const file = path.join(harness.userData, 'desktop-config.json');
  const read = fs.readFileSync;
  let reads = 0;
  try {
    fs.writeFileSync(file, JSON.stringify({ theme: 'dark', closeToTray: true }));
    fs.readFileSync = function (target, ...args) {
      if (target === file) reads++;
      return read.call(this, target, ...args);
    };
    const first = harness.call('workbench-settings');
    assert.equal(first.theme, 'dark');
    assert.equal(first.closeToTray, true);
    assert.equal(reads, 1, 'fields must share one read rather than reparse session metadata');
    fs.writeFileSync(file, JSON.stringify({ theme: 'light', closeToTray: false }));
    const second = harness.call('workbench-settings');
    assert.equal(second.theme, 'light');
    assert.equal(second.closeToTray, false);
    assert.equal(reads, 2, 'each new request must still see external updates');
  } finally { fs.readFileSync = read; harness.cleanup(); }
});

test('detailed logging defaults off, applies immediately, persists and validates boolean values', async () => {
  const first = createHarness();
  let reopened;
  try {
    assert.equal(first.call('workbench-settings').verboseLogging, false);
    const records = [];
    first.api.getLogWriter().write = message => records.push(message);
    first.api.log('ordinary error');
    first.api.log.verbose('PRIVATE_PROMPT must not be written while disabled');
    assert.deepEqual(records, ['ordinary error']);
    assert.equal(first.call('workbench-save-settings', { verboseLogging: true }).ok, true);
    assert.equal(first.call('workbench-settings').verboseLogging, true);
    first.api.log.verbose('runtime durationMs=12 status=success');
    assert.deepEqual(records.at(-1), '[verbose] runtime durationMs=12 status=success');
    assert.equal(first.call('workbench-save-settings', { theme: 'dark' }).ok, true);
    assert.equal(first.call('workbench-settings').verboseLogging, true, 'unrelated saves preserve the setting');
    for (const verboseLogging of [null, 'yes', 1, {}, []]) {
      assert.equal(first.call('workbench-save-settings', { verboseLogging }).ok, false);
      assert.equal(first.call('workbench-settings').verboseLogging, true);
    }
    first.api.log.verbose('event before restart');
    reopened = createHarness(first.root);
    assert.equal(reopened.call('workbench-settings').verboseLogging, true);
    assert.equal(reopened.call('workbench-save-settings', { verboseLogging: false }).ok, true);
    assert.equal(first.call('workbench-settings').verboseLogging, false);
    first.api.log.verbose('must stop immediately after disabling');
    assert.equal(records.some(line => line.includes('must stop immediately')), false);
    assert.equal(records.some(line => line.includes('PRIVATE_PROMPT')), false);
  } finally {
    reopened?.cleanup();
    await first.api.getLogWriter().close();
    first.cleanup();
  }
});

test('usage date range persists across restart and rejects invalid values', () => {
  const first = createHarness();
  let reopened;
  try {
    assert.equal(first.call('workbench-settings').usageRange, '30');
    assert.equal(first.call('workbench-save-settings', { usageRange: '90' }).ok, true);
    assert.equal(first.call('workbench-settings').usageRange, '90');
    reopened = createHarness(first.root);
    assert.equal(reopened.call('workbench-settings').usageRange, '90');
    assert.equal(reopened.call('workbench-save-settings', { usageRange: 'invalid' }).ok, false);
    assert.equal(reopened.call('workbench-settings').usageRange, '90');
    assert.equal(reopened.call('workbench-save-settings', { usageRange: 'month' }).ok, true);
    assert.equal(first.call('workbench-settings').usageRange, 'month');
  } finally {
    reopened?.cleanup();
    first.cleanup();
  }
});

test('shared skills preference persists and updates the portable bridge at runtime', () => {
  const first = createHarness();
  try {
    assert.equal(first.call('workbench-settings').portableSkills, true);
    assert.equal(first.api.sharedConversations.portableSkills, true);
    assert.equal(first.call('workbench-save-settings', { portableSkills: false }).ok, true);
    assert.equal(first.call('workbench-settings').portableSkills, false);
    assert.equal(first.api.sharedConversations.portableSkills, false);
    assert.equal(first.call('workbench-save-settings', { theme: 'dark' }).ok, true);
    const reopened = createHarness(first.root);
    assert.equal(reopened.call('workbench-settings').portableSkills, false);
    assert.equal(reopened.api.sharedConversations.portableSkills, false);
    for (const portableSkills of [null, 'yes', 1]) {
      assert.equal(reopened.call('workbench-save-settings', { portableSkills }).ok, false);
      assert.equal(reopened.call('workbench-settings').portableSkills, false);
    }
    assert.equal(reopened.call('workbench-save-settings', { portableSkills: true }).ok, true);
    assert.equal(reopened.api.sharedConversations.portableSkills, true);
  } finally { first.cleanup(); }
});

test('global memory validates a user folder, persists across restart and partial saves, and clears', () => {
  const first = createHarness();
  try {
    assert.equal(first.call('workbench-settings').memoryDirectory, '');
    const directory = first.folder('shared memory 记忆');
    assert.equal(first.call('workbench-save-settings', { memoryDirectory: '  ' + directory + '  ' }).ok, true);
    assert.equal(first.call('workbench-settings').memoryDirectory, directory);
    assert.equal(first.call('workbench-save-settings', { theme: 'dark' }).ok, true);
    const reopened = createHarness(first.root);
    assert.equal(reopened.call('workbench-settings').memoryDirectory, directory);
    const file = path.join(directory, 'MEMORY.md');
    fs.writeFileSync(file, 'User-owned memory rules');
    for (const memoryDirectory of [null, {}, 42, 'relative/folder', file, directory + '-missing', directory + '\n']) {
      assert.equal(reopened.call('workbench-save-settings', { memoryDirectory }).ok, false);
      assert.equal(reopened.call('workbench-settings').memoryDirectory, directory);
    }
    assert.equal(reopened.call('workbench-save-settings', { memoryDirectory: '' }).ok, true);
    assert.equal(reopened.call('workbench-settings').memoryDirectory, '');
    assert.equal(fs.readFileSync(file, 'utf8'), 'User-owned memory rules');
  } finally { first.cleanup(); }
});

test('review defaults preserve active settings and drop legacy budgets and gates', () => {
  const first = createHarness();
  try {
    const defaults = { reviewerEngine: 'codex', mode: 'adversarial', allowAgentReviews: true, allowSameEngine: true };
    const legacy = { maxTokens: 64000, gate: true, turnGate: true };
    const file = path.join(first.userData, 'desktop-config.json');
    fs.writeFileSync(file, JSON.stringify({ reviewDefaults: { ...defaults, ...legacy } }));
    assert.deepEqual({ ...first.call('workbench-settings').reviewDefaults }, defaults);
    assert.equal(first.call('workbench-save-settings', {
      reviewDefaults: { ...legacy, mode: 'standard' },
    }).ok, true);
    assert.equal(first.call('workbench-save-settings', {
      reviewDefaults: { includeUntracked: false },
    }).ok, true);
    const saved = { ...defaults, mode: 'standard', includeUntracked: false };
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).reviewDefaults, saved);
    assert.equal(first.call('workbench-save-settings', { theme: 'dark' }).ok, true);
    const reopened = createHarness(first.root);
    assert.deepEqual({ ...reopened.call('workbench-settings').reviewDefaults }, saved);
    for (const reviewDefaults of [
      null, [], { reviewerEngine: 'unknown' }, { mode: 'fast' }, { allowAgentReviews: 'yes' }, { allowSameEngine: 1 },
      { includeUntracked: 'no' },
    ]) {
      assert.equal(reopened.call('workbench-save-settings', { reviewDefaults }).ok, false);
      assert.deepEqual({ ...reopened.call('workbench-settings').reviewDefaults }, saved);
    }
  } finally { first.cleanup(); }
});

test('keyboard shortcuts persist, clear and reject conflicts', () => {
  const first = createHarness();
  const accelerator = (menu, label) => menu.flatMap(item => item.submenu || []).find(item => item.label === label)?.accelerator;
  try {
    const defaults = first.call('workbench-settings').shortcuts;
    assert.equal(defaults.home, 'CommandOrControl+Shift+H');
    assert.deepEqual(first.call('shortcuts-get').shortcuts, defaults);
    assert.equal(first.call('workbench-save-settings', { shortcuts: { home: 'CmdOrCtrl+Alt+H' } }).ok, true);
    assert.equal(first.call('workbench-settings').shortcuts.home, 'CommandOrControl+Alt+H');
    assert.equal(accelerator(first.menu(), 'Home'), 'CommandOrControl+Alt+H');
    // Clearing stores an empty binding instead of restoring the default, and
    // the menu item stays available without an accelerator.
    assert.equal(first.call('workbench-save-settings', { shortcuts: { home: '  ' } }).ok, true);
    assert.equal(first.call('workbench-settings').shortcuts.home, '');
    assert.equal(accelerator(first.menu(), 'Home'), undefined);
    assert.equal(first.call('workbench-save-settings', { theme: 'dark' }).ok, true);
    const reopened = createHarness(first.root);
    assert.equal(reopened.call('workbench-settings').shortcuts.home, '');
    assert.equal(reopened.call('workbench-settings').shortcuts.goal, 'CommandOrControl+G');
    for (const shortcuts of [
      null, [], { unknown: 'CommandOrControl+L' }, { goal: 'G' }, { goal: 'CommandOrControl+Shift' },
      { goal: 'CommandOrControl+R' }, { goal: 'CommandOrControl+Shift+R' }, { goal: 42 },
    ]) {
      assert.equal(reopened.call('workbench-save-settings', { shortcuts }).ok, false, JSON.stringify(shortcuts));
      assert.equal(reopened.call('workbench-settings').shortcuts.home, '');
    }
  } finally { first.cleanup(); }
});

test('settings separates general, data, engine and model preferences and starts on General', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/api-settings.html'), 'utf8');
  const categories = [...html.matchAll(/<button data-view="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(categories, ['general', 'shortcuts', 'subscriptions', 'providers', 'usage', 'engines', 'models',
    'network', 'mobile', 'channels', 'data', 'calendar', 'archived']);
  assert.match(html, /<button data-view="general" class="active" aria-current="page"/);
  assert.match(html, /<section id="generalPage" class="page">/);
  assert.match(html, /<section id="shortcutsPage" class="page" hidden>/);
  assert.match(html, /<section id="providersPage" class="page api-page" hidden>/);
  assert.match(html, /<section id="dataPage" class="page" hidden>/);
});

test('data directory, transfer and cleanup controls live only on the data page', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/api-settings.html'), 'utf8');
  const general = html.slice(html.indexOf('<section id="generalPage"'), html.indexOf('<section id="dataPage"'));
  const data = html.slice(html.indexOf('<section id="dataPage"'), html.indexOf('<section id="modelsPage"'));
  const archived = html.slice(html.indexOf('<section id="archivedPage"'), html.indexOf('<section id="mobilePage"'));
  for (const id of ['dataPath', 'migrateDataDirectory', 'openLogs', 'verboseLoggingSection', 'verboseLogging', 'verboseLoggingStatus',
    'exportData', 'importData', 'storageSection', 'scanStorage', 'cleanStorage']) {
    assert.ok(data.includes(`id="${id}"`), id + ' belongs to Data & backups');
    assert.ok(!general.includes(`id="${id}"`), id + ' does not belong to General');
    assert.ok(!archived.includes(`id="${id}"`), id + ' does not belong to Archived');
    assert.equal(html.split(`id="${id}"`).length - 1, 1, id + ' has one control');
  }
  for (const id of ['memoryDirectory', 'language', 'theme', 'version']) assert.ok(general.includes(`id="${id}"`));
  assert.doesNotMatch(general, /checkAppUpdate|Application updates/);
  assert.match(archived, /id="archivedList"/);
  assert.match(archived, /id="deleteAllArchived"/);
});

test('Model Settings keeps only quick switching and model sessions', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/api-settings.html'), 'utf8');
  const section = (id, end) => {
    const start = html.indexOf(`<section id="${id}"`);
    if (start < 0) return '';
    const next = html.indexOf(end, start + 20);
    return html.slice(start, next < 0 ? html.length : next);
  };
  const models = html.slice(html.indexOf('<section id="modelsPage"'), html.indexOf('<section id="networkPage"'));
  const general = html.slice(html.indexOf('<section id="generalPage"'), html.indexOf('<section id="shortcutsPage"'));
  const subscriptions = section('subscriptionsPage', '<section id="providersPage"');
  const providers = section('providersPage', '<section id="usagePage"');
  const network = section('networkPage', '<section id="calendarPage"');
  const channels = section('channelsPage', '<section id="enginesPage"');
  const ownership = {
    quickSwitchModels: models,
    conversationSessionTtl: models,
    conversationSessionLimit: models,
    preloadWebProviders: general,
    subscriptionModels: subscriptions,
    multiKeyConcurrency: providers,
    multiKeyFailover: providers,
    networkWebToolsProvider: network,
    networkWebToolsFetchMode: network,
    computerUseEnabled: channels,
    computerUseNoConfirmation: channels,
    computerUseCuaDriver: channels,
    computerUseChromeMcp: channels,
  };
  for (const [id, owner] of Object.entries(ownership)) {
    assert.ok(owner.includes(`id="${id}"`), id + ' belongs on its new page');
    assert.equal(html.split(`id="${id}"`).length - 1, 1, id + ' has exactly one control');
  }
  for (const id of ['webToolsSection', 'webToolsProvider', 'webToolsFetchMode', 'reviewDefaultEngine',
    'reviewDefaultMode', 'reviewDefaultAgentConsent', 'subscriptionModels']) {
    assert.ok(!models.includes(id), id + ' no longer lives in Model Settings');
  }
});

test('review defaults live in the Review panel, not Model Settings', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/api-settings.html'), 'utf8');
  const workbench = fs.readFileSync(path.join(__dirname, '../src/renderer/chat/workbench.html'), 'utf8');
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/chat/review-panel.js'), 'utf8');
  const models = html.slice(html.indexOf('<section id="modelsPage"'), html.indexOf('<section id="networkPage"'));
  for (const id of ['reviewDefaultEngine', 'reviewDefaultMode', 'reviewDefaultAgentConsent']) {
    assert.ok(workbench.includes(`id="${id}"`), id + ' belongs to the Review panel');
    assert.equal(html.split(`id="${id}"`).length - 1, 0, id + ' does not appear in Settings');
    assert.ok(!models.includes(`id="${id}"`), id + ' does not belong to Model Settings');
  }
  assert.doesNotMatch(html, /id="reviewDefault(?:MaxTokens|Gate|TurnGate)"/);
  assert.ok(workbench.indexOf('reviewDefaultEngine') > workbench.indexOf('reviewAdvanced'),
    'review defaults sit in the Review advanced section');
  assert.ok(source.includes('workbenchSaveSettings({ reviewDefaults: patch })'));
});

test('data navigation preserves older storage links and General targets', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/api-settings.js'), 'utf8');
  const navigation = source.slice(source.indexOf('function setView('), source.indexOf('function navigateSettings('));
  const elements = new Map(), scrolled = [];
  const context = vm.createContext({
    isDirty: () => false,
    status: () => {},
    statusScope: null,
    titles: { general: ['General', ''], data: ['Data & backups', ''], archived: ['Archived', ''] },
    $: id => {
      if (!elements.has(id)) elements.set(id, { closest: () => (['storageSection', 'exportData', 'dataPath'].includes(id) ? {} : null),
        scrollIntoView: () => scrolled.push(id) });
      return elements.get(id);
    },
    document: { querySelectorAll: () => [] },
    engineUI: { setVisible() {}, pythonPage() {} },
    window: { mobileAccessUI: { setVisible() {} } },
    resumeStorageScan: () => {},
    requestAnimationFrame: callback => callback(),
  });
  vm.runInContext(navigation, context);
  for (const [page, focus] of [['data'], ['storage'], ['general', 'exportData'], ['general', 'dataPath']]) {
    context.setView(page, undefined, focus);
    assert.equal(context.view, 'data');
    assert.equal(elements.get('dataPage').hidden, false);
    assert.equal(elements.get('generalPage').hidden, true);
    assert.equal(elements.get('archivedPage').hidden, true);
  }
  assert.deepEqual(scrolled, ['storageSection', 'exportData', 'dataPath']);
  context.setView('data', undefined, 'memoryDirectory');
  assert.deepEqual(scrolled, ['storageSection', 'exportData', 'dataPath']);
});

test('settings navigation defaults to General and preserves explicit destinations', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/api-settings.js'), 'utf8');
  const navigation = source.slice(source.indexOf('function navigateSettings('), source.indexOf('const engineUI ='));
  const calls = [];
  const context = vm.createContext({ setView: (...args) => calls.push(args) });
  vm.runInContext(navigation, context);
  context.navigateSettings();
  context.navigateSettings({});
  context.navigateSettings({ page: 'engines', engine: 'codex', focus: 'account' });
  context.navigateSettings({ page: 'providers' });
  context.navigateSettings({ page: 'data' });
  assert.deepEqual(calls, [
    ['general', undefined, undefined],
    ['general', undefined, undefined],
    ['engines', 'codex', 'account'],
    ['providers', undefined, undefined],
    ['data', undefined, undefined],
  ]);
});

test('subscription accounts and API keys have separate navigation and page containers', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/api-settings.html'), 'utf8');
  const subscriptions = html.slice(html.indexOf('<section id="subscriptionsPage"'), html.indexOf('<section id="providersPage"'));
  const providers = html.slice(html.indexOf('<section id="providersPage"'), html.indexOf('<section id="usagePage"'));
  assert.match(html, /data-view="subscriptions"/);
  assert.match(html, /data-view="providers"/);
  assert.match(subscriptions, /id="subscriptionAccounts"/);
  assert.doesNotMatch(subscriptions, /id="addProvider"|id="bulkKeys"/);
  assert.match(providers, /id="addProvider"/);
  assert.doesNotMatch(providers, /id="subscriptionAccounts"/);
});

test('parked session retention settings default, clamp, persist and survive partial saves', () => {
  const first = createHarness();
  try {
    assert.equal(first.call('workbench-settings').conversations.sessionTtlMinutes, 30);
    assert.equal(first.call('workbench-settings').conversations.sessionLimit, 4);
    assert.equal(first.call('workbench-save-settings', { conversations: { mode: 'direct', sessionTtlMinutes: 5, sessionLimit: 2 } }).ok, true);
    assert.equal(first.call('workbench-settings').conversations.sessionTtlMinutes, 5);
    assert.equal(first.call('workbench-settings').conversations.sessionLimit, 2);
    // Out-of-range values are clamped instead of dropped; partial saves keep them.
    assert.equal(first.call('workbench-save-settings', { conversations: { mode: 'direct', sessionTtlMinutes: 0, sessionLimit: 0 } }).ok, true);
    assert.equal(first.call('workbench-settings').conversations.sessionTtlMinutes, 1);
    assert.equal(first.call('workbench-settings').conversations.sessionLimit, 1);
    assert.equal(first.call('workbench-save-settings', { theme: 'dark' }).ok, true);
    assert.equal(first.call('workbench-settings').conversations.sessionLimit, 1);
    const reopened = createHarness(first.root);
    assert.equal(reopened.call('workbench-settings').conversations.sessionTtlMinutes, 1);
    assert.equal(reopened.call('workbench-settings').conversations.sessionLimit, 1);
    reopened.cleanup();
  } finally { first.cleanup(); }
});

test('close-to-tray preference defaults off, persists, and survives partial saves', () => {
  const first = createHarness();
  try {
    assert.equal(first.call('workbench-settings').closeToTray, false);
    assert.equal(first.call('workbench-save-settings', { language: 'en', theme: 'system', autoRefreshBalances: false, closeToTray: true }).ok, true);
    assert.equal(first.call('workbench-settings').closeToTray, true);
    const reopened = createHarness(first.root);
    assert.equal(reopened.call('workbench-settings').closeToTray, true);
    // Older callers that do not send the key must retain the saved choice.
    assert.equal(reopened.call('workbench-save-settings', { theme: 'dark' }).ok, true);
    assert.equal(reopened.call('workbench-settings').closeToTray, true);
    assert.equal(reopened.call('workbench-save-settings', { language: 'en', theme: 'system', autoRefreshBalances: false, closeToTray: false }).ok, true);
    assert.equal(reopened.call('workbench-settings').closeToTray, false);
  } finally { first.cleanup(); }
});

test('computer-use settings persist independently and return the current runtime', () => {
  const first = createHarness();
  try {
    const initial = first.call('workbench-settings').computerUse;
    assert.equal(initial.enabled, false);
    assert.equal(initial.requireApproval, false);
    assert.equal(initial.cuaDriver, '');
    assert.equal(initial.chromeDevToolsMcp, '');
    const saved = first.call('workbench-save-settings', { computerUse: {
      enabled: true, requireApproval: true, cuaDriver: '', chromeDevToolsMcp: '',
    } });
    assert.equal(saved.ok, true);
    assert.equal(saved.config.computerUse.enabled, true);
    assert.equal(saved.config.computerUse.requireApproval, true);
    assert.equal(typeof saved.config.computerUse.runtime, 'object');
    assert.equal(first.call('workbench-settings').computerUse.enabled, true);
    assert.equal(first.call('workbench-settings').computerUse.requireApproval, true);
    assert.equal(first.call('workbench-save-settings', { theme: 'dark' }).ok, true);
    assert.equal(first.call('workbench-settings').computerUse.enabled, true);
    assert.equal(first.call('workbench-settings').computerUse.requireApproval, true);
    const reopened = createHarness(first.root);
    assert.equal(reopened.call('workbench-settings').computerUse.enabled, true);
    assert.equal(reopened.call('workbench-settings').computerUse.requireApproval, true);
    assert.equal(reopened.call('workbench-save-settings', { computerUse: { requireApproval: false } }).ok, true);
    assert.equal(reopened.call('workbench-settings').computerUse.requireApproval, false);
    assert.equal(reopened.call('workbench-save-settings', { computerUse: { enabled: false } }).ok, true);
    assert.equal(reopened.call('workbench-settings').computerUse.enabled, false);
    assert.equal(reopened.call('workbench-save-settings', { computerUse: { requireApproval: 'yes' } }).ok, false);
    assert.equal(reopened.call('workbench-save-settings', { computerUse: { cuaDriver: 'relative/cua-driver' } }).ok, false);
    assert.equal(reopened.call('workbench-save-settings', { computerUse: { enabled: 'yes' } }).ok, false);
    assert.equal(reopened.call('workbench-save-settings', { computerUse: { cuaDriver: null,
      chromeDevToolsMcp: null } }).ok, true);
    assert.equal(reopened.call('workbench-settings').computerUse.cuaDriver, '');
    assert.equal(reopened.call('workbench-settings').computerUse.chromeDevToolsMcp, '');
    reopened.cleanup();
  } finally { first.cleanup(); }
});

test('background computer use exposes the inverted no-confirmation switch', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/api-settings.html'), 'utf8');
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/api-settings.js'), 'utf8');
  assert.match(html, /id="computerUseNoConfirmation"[^>]*role="switch"/);
  assert.match(html, />Background computer use requires no confirmation<\/h2>/);
  assert.doesNotMatch(html, /Ask before each task starts/);
  assert.match(source, /\$\('computerUseNoConfirmation'\)\.checked = preferences\.computerUse\?\.requireApproval !== true/);
  assert.match(source, /requireApproval: !\$\('computerUseNoConfirmation'\)\.checked/);
});

test('the balance and quota refresh interval is global, validated, and preserved by partial saves', () => {
  const first = createHarness();
  try {
    assert.equal(first.call('workbench-settings').accountRefreshMinutes, 15);
    assert.equal(first.call('workbench-save-settings', { language: 'en', theme: 'system', autoRefreshBalances: true, accountRefreshMinutes: 5 }).ok, true);
    assert.equal(first.call('workbench-settings').accountRefreshMinutes, 5);
    // An unsupported cadence is ignored instead of being written or crashing.
    assert.equal(first.call('workbench-save-settings', { accountRefreshMinutes: 7 }).ok, true);
    assert.equal(first.call('workbench-settings').accountRefreshMinutes, 5);
    // Callers that never knew about the key keep the saved cadence.
    assert.equal(first.call('workbench-save-settings', { theme: 'dark' }).ok, true);
    assert.equal(first.call('workbench-settings').accountRefreshMinutes, 5);
    const reopened = createHarness(first.root);
    assert.equal(reopened.call('workbench-settings').accountRefreshMinutes, 5);
    reopened.cleanup();
  } finally { first.cleanup(); }
});

test('the per-engine background quota refresh is opt-out only and survives partial saves', () => {
  const first = createHarness();
  try {
    // Every subscription engine refreshes by default.
    const defaults = first.call('workbench-settings').subscriptionAutoRefresh;
    assert.equal(defaults.antigravity, true); assert.equal(defaults.codex, true); assert.equal(defaults.kimi, true);
    // An opt-out is stored; a request to turn an engine back on clears the flag.
    assert.equal(first.call('workbench-save-settings', { subscriptionAutoRefresh: { antigravity: false } }).ok, true);
    assert.equal(first.call('workbench-settings').subscriptionAutoRefresh.antigravity, false);
    assert.equal(first.call('workbench-settings').subscriptionAutoRefresh.codex, true);
    // A partial save that never mentions the key keeps the choice.
    assert.equal(first.call('workbench-save-settings', { theme: 'dark' }).ok, true);
    assert.equal(first.call('workbench-settings').subscriptionAutoRefresh.antigravity, false);
    const reopened = createHarness(first.root);
    assert.equal(reopened.call('workbench-settings').subscriptionAutoRefresh.antigravity, false);
    assert.equal(reopened.call('workbench-save-settings', { subscriptionAutoRefresh: { antigravity: true } }).ok, true);
    assert.equal(reopened.call('workbench-settings').subscriptionAutoRefresh.antigravity, true);
    // An unknown engine or a non-boolean value is rejected without writing.
    assert.equal(reopened.call('workbench-save-settings', { subscriptionAutoRefresh: { gemini: false } }).ok, false);
    assert.equal(reopened.call('workbench-save-settings', { subscriptionAutoRefresh: { antigravity: 'no' } }).ok, false);
    assert.equal(reopened.call('workbench-settings').subscriptionAutoRefresh.antigravity, true);
    reopened.cleanup();
  } finally { first.cleanup(); }
});

const WIDTH_EVENT = 'dsh:chat-content-width-changed';

test('conversation width defaults to standard, validates, persists, and survives partial saves', () => {
  const first = createHarness();
  try {
    assert.equal(first.call('workbench-settings').chatContentWidth, 'standard');
    // Unknown values fall back to the default instead of being written.
    assert.equal(first.call('workbench-save-settings', { chatContentWidth: 'gigantic' }).ok, true);
    assert.equal(first.call('workbench-settings').chatContentWidth, 'standard');
    assert.equal(first.call('workbench-save-settings', { chatContentWidth: 'wide' }).ok, true);
    assert.equal(first.call('workbench-settings').chatContentWidth, 'wide');
    // Callers that do not know about the key keep the saved width.
    assert.equal(first.call('workbench-save-settings', { theme: 'dark' }).ok, true);
    assert.equal(first.call('workbench-settings').chatContentWidth, 'wide');
    const reopened = createHarness(first.root);
    assert.equal(reopened.call('workbench-settings').chatContentWidth, 'wide');
    reopened.cleanup();
  } finally { first.cleanup(); }
});

test('only a real conversation-width change broadcasts to the open workbench', () => {
  const harness = createHarness();
  try {
    harness.events.length = 0;
    harness.call('workbench-save-settings', { chatContentWidth: 'standard' });
    assert.equal(harness.events.filter(event => event.channel === WIDTH_EVENT).length, 0, 'an unchanged width must not re-broadcast');
    harness.call('workbench-save-settings', { chatContentWidth: 'full' });
    const widths = harness.events.filter(event => event.channel === WIDTH_EVENT).map(event => event.data);
    assert.deepEqual(widths, ['full']);
    harness.call('workbench-save-settings', { theme: 'light' });
    assert.deepEqual(harness.events.filter(event => event.channel === WIDTH_EVENT).map(event => event.data), ['full'],
      'a partial save keeps the width and stays silent');
  } finally { harness.cleanup(); }
});

const ANIMATION_EVENT = 'dsh:advanced-animations-changed';

test('advanced animations default on, validate, persist, and broadcast only real changes', () => {
  const first = createHarness();
  try {
    assert.equal(first.call('workbench-settings').advancedAnimations, true);
    first.events.length = 0;
    assert.equal(first.call('workbench-save-settings', { advancedAnimations: false }).ok, true);
    assert.equal(first.call('workbench-settings').advancedAnimations, false);
    assert.deepEqual(first.events.filter(event => event.channel === ANIMATION_EVENT).map(event => event.data), [false]);
    first.call('workbench-save-settings', { advancedAnimations: false });
    assert.equal(first.events.filter(event => event.channel === ANIMATION_EVENT).length, 1, 'an unchanged preference stays silent');
    assert.equal(first.call('workbench-save-settings', { advancedAnimations: 'off' }).ok, false);
    assert.equal(first.call('workbench-settings').advancedAnimations, false);
    assert.equal(first.call('workbench-save-settings', { theme: 'dark' }).ok, true);
    assert.equal(first.call('workbench-settings').advancedAnimations, false);
    const reopened = createHarness(first.root);
    assert.equal(reopened.call('workbench-settings').advancedAnimations, false);
    reopened.call('workbench-save-settings', { advancedAnimations: true });
    assert.deepEqual(reopened.events.filter(event => event.channel === ANIMATION_EVENT).map(event => event.data), [true]);
    reopened.cleanup();
  } finally { first.cleanup(); }
});

const NAVIGATOR_EVENT = 'dsh:conversation-navigator-changed';

test('conversation navigator defaults on, validates, persists, and broadcasts only real changes', () => {
  const first = createHarness();
  try {
    assert.equal(first.call('workbench-settings').showConversationNavigator, true);
    first.events.length = 0;
    assert.equal(first.call('workbench-save-settings', { showConversationNavigator: false }).ok, true);
    assert.equal(first.call('workbench-settings').showConversationNavigator, false);
    assert.deepEqual(first.events.filter(event => event.channel === NAVIGATOR_EVENT).map(event => event.data), [false]);
    first.call('workbench-save-settings', { showConversationNavigator: false });
    assert.equal(first.events.filter(event => event.channel === NAVIGATOR_EVENT).length, 1,
      'an unchanged preference stays silent');
    assert.equal(first.call('workbench-save-settings', { showConversationNavigator: 'off' }).ok, false);
    assert.equal(first.call('workbench-settings').showConversationNavigator, false);
    assert.equal(first.call('workbench-save-settings', { theme: 'dark' }).ok, true);
    assert.equal(first.call('workbench-settings').showConversationNavigator, false);
    const reopened = createHarness(first.root);
    assert.equal(reopened.call('workbench-settings').showConversationNavigator, false);
    reopened.call('workbench-save-settings', { showConversationNavigator: true });
    assert.deepEqual(reopened.events.filter(event => event.channel === NAVIGATOR_EVENT).map(event => event.data), [true]);
    reopened.cleanup();
  } finally { first.cleanup(); }
});

const HOVER_HINTS_EVENT = 'dsh:hover-hints-changed';

test('hover hints default on, validate, persist, and broadcast only real changes', () => {
  const first = createHarness();
  try {
    assert.equal(first.call('workbench-settings').showHoverHints, true);
    first.events.length = 0;
    assert.equal(first.call('workbench-save-settings', { showHoverHints: false }).ok, true);
    assert.equal(first.call('workbench-settings').showHoverHints, false);
    assert.deepEqual(first.events.filter(event => event.channel === HOVER_HINTS_EVENT).map(event => event.data), [false]);
    first.call('workbench-save-settings', { showHoverHints: false });
    assert.equal(first.events.filter(event => event.channel === HOVER_HINTS_EVENT).length, 1,
      'an unchanged preference stays silent');
    assert.equal(first.call('workbench-save-settings', { showHoverHints: 'off' }).ok, false);
    assert.equal(first.call('workbench-settings').showHoverHints, false);
    assert.equal(first.call('workbench-save-settings', { theme: 'dark' }).ok, true);
    assert.equal(first.call('workbench-settings').showHoverHints, false);
    const reopened = createHarness(first.root);
    assert.equal(reopened.call('workbench-settings').showHoverHints, false);
    reopened.call('workbench-save-settings', { showHoverHints: true });
    assert.deepEqual(reopened.events.filter(event => event.channel === HOVER_HINTS_EVENT).map(event => event.data), [true]);
    reopened.cleanup();
  } finally { first.cleanup(); }
});

test('web provider preload defaults off, validates boolean values and persists', () => {
  const first = createHarness();
  try {
    assert.equal(first.call('workbench-settings').preloadWebProviders, false);
    for (const value of [null, 'yes', 1, {}, []]) {
      assert.equal(first.call('workbench-save-settings', { preloadWebProviders: value }).ok, false);
      assert.equal(first.call('workbench-settings').preloadWebProviders, false);
    }
    assert.equal(first.call('workbench-save-settings', { preloadWebProviders: true }).ok, true);
    assert.equal(first.call('workbench-settings').preloadWebProviders, true);
    assert.equal(first.call('workbench-save-settings', { theme: 'dark' }).ok, true);
    const reopened = createHarness(first.root);
    assert.equal(reopened.call('workbench-settings').preloadWebProviders, true);
    assert.equal(reopened.call('workbench-save-settings', { preloadWebProviders: false }).ok, true);
    assert.equal(reopened.call('workbench-settings').preloadWebProviders, false);
    reopened.cleanup();
  } finally { first.cleanup(); }
});

test('General exposes the conversation width selector and the chat column reads the variable', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/api-settings.html'), 'utf8');
  const general = html.slice(html.indexOf('<section id="generalPage"'), html.indexOf('<section id="networkPage"'));
  assert.match(general, /<select id="chatContentWidth"[^>]*>/);
  assert.match(general, /<option value="standard"[^>]*>Standard width</);
  assert.match(general, /<option value="wide"[^>]*>Wider</);
  assert.match(general, /<option value="full"[^>]*>Full width</);
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/api-settings.js'), 'utf8');
  assert.ok(source.includes("chatContentWidth: $('chatContentWidth').value"));
  assert.ok(source.includes("$('chatContentWidth').value = preferences.chatContentWidth"));
  const css = fs.readFileSync(path.join(__dirname, '../src/renderer/chat/workbench.css'), 'utf8');
  assert.match(css, /\.column \{ width: 100%; max-width: var\(--content-width\); margin: 0 auto; \}/);
  assert.match(css, /--composer-width: 1080px/);
  assert.match(css, /\.input-zone > \.column \{ max-width: var\(--composer-width\); \}/);
  const chatSource = fs.readFileSync(path.join(__dirname, '../src/renderer/chat/chat.js'), 'utf8');
  assert.match(chatSource, /--composer-width', CHAT_CONTENT_WIDTHS\.wide/);
  assert.match(general, /<input id="advancedAnimations" type="checkbox"[^>]*>/);
  assert.ok(source.includes("advancedAnimations: $('advancedAnimations').checked"));
  assert.ok(source.includes("$('advancedAnimations').checked = preferences.advancedAnimations !== false"));
  assert.match(css, /data-advanced-animations="off"/);
  assert.match(general, /<input id="showConversationNavigator" type="checkbox"[^>]*>/);
  assert.ok(source.includes("showConversationNavigator: $('showConversationNavigator').checked"));
  assert.ok(source.includes("$('showConversationNavigator').checked = preferences.showConversationNavigator !== false"));
  assert.match(general, /<input id="showHoverHints" type="checkbox"[^>]*>/);
  assert.ok(source.includes("showHoverHints: $('showHoverHints').checked"));
  assert.ok(source.includes("$('showHoverHints').checked = preferences.showHoverHints !== false"));
  const models = html.slice(html.indexOf('<section id="modelsPage"'), html.indexOf('<section id="networkPage"'));
  assert.match(general, /<input id="preloadWebProviders" type="checkbox"[^>]*>/);
  assert.doesNotMatch(models, /id="preloadWebProviders"/);
  assert.ok(source.includes("preloadWebProviders: $('preloadWebProviders').checked"));
  assert.ok(source.includes("$('preloadWebProviders').checked = preferences.preloadWebProviders === true"));
  const navigatorCss = fs.readFileSync(path.join(__dirname, '../src/renderer/chat/conversation-navigator.css'), 'utf8');
  assert.match(navigatorCss, /\.conversation-marker\.is-current \.conversation-marker-line/);
});

test('calendar month corner cells round with the grid so selection rings stay complete', () => {
  const css = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/calendar-settings.css'), 'utf8');
  assert.match(css, /\.calendar-month-grid \{[^}]*border-radius: 0 0 11px 11px;[^}]*overflow: hidden;/s);
  assert.match(css, /\.calendar-month-grid > \.calendar-day-cell:nth-last-child\(7\) \{ border-bottom-left-radius: 11px; \}/);
  assert.match(css, /\.calendar-month-grid > \.calendar-day-cell:nth-last-child\(1\) \{ border-bottom-right-radius: 11px; \}/);
  assert.match(css, /\.calendar-month-grid \.calendar-day-cell\[aria-pressed="true"\] \{[^}]*box-shadow: inset 0 0 0 2px var\(--calendar-accent\);/s);
});

// The router's quota probe is what keeps an exhausted key out of rotation, so it
// must follow the switch and cadence that drive it — and nothing else.
test('only the quota switch and cadence re-run the router quota check', async () => {
  const first = createHarness();
  try {
    const port = await new Promise(resolve => {
      const server = require('node:net').createServer();
      server.listen(0, '127.0.0.1', () => { const found = server.address().port; server.close(() => resolve(found)); });
    });
    const { normalizeConfig, writeConfig } = require('../src/api/api-router-config');
    const file = path.join(first.home, '.dsh', 'ollama-proxy.json');
    writeConfig(file, normalizeConfig({ port, enabled: true, providers: [{
      id: 'test', name: 'Local test', baseUrl: 'http://127.0.0.1:19099/v1', protocol: 'openai',
      models: [{ id: 'test-model', upstream: 'test-model' }], keys: [{ id: 'test-key', key: 'isolated-test-key' }],
    }] }));
    await first.call('api-router-save-config', JSON.parse(fs.readFileSync(file, 'utf8')));
    assert.equal(first.call('api-router-get-state').running, true);
    const routerEvents = () => first.events.filter(event => event.channel === 'dsh:api-router-state').length;
    const quotaCheck = () => first.call('api-router-get-state').quotaCheck;
    const settle = () => new Promise(resolve => setTimeout(resolve, 50));
    first.events.length = 0;
    await first.call('workbench-save-settings', { language: 'zh-CN', theme: 'dark', closeToTray: true });
    await settle();
    assert.equal(routerEvents(), 0, 'an unrelated preference save must not re-probe account quota');
    // The interval and the switch that feed the probe still reach the router.
    await first.call('workbench-save-settings', { language: 'zh-CN', theme: 'dark', accountRefreshMinutes: 30 });
    await settle();
    assert.equal(quotaCheck().intervalMs, 30 * 60000);
    assert.ok(routerEvents() > 0, 'a cadence change must update the running router');
    await first.call('workbench-save-settings', { language: 'en', theme: 'dark', autoRefreshBalances: false });
    await settle();
    assert.equal(quotaCheck().enabled, false);
  } finally {
    await first.api.stopRouter();
    first.cleanup();
  }
});


test('quick-switch defaults persist per engine, clear independently, and preserve other preferences', () => {
  const harness = createHarness();
  try {
    assert.deepEqual({ ...harness.call('workbench-settings').quickSwitchModels }, {});
    assert.deepEqual({ ...harness.call('workbench-settings').quickSwitchLevels }, {});
    harness.call('workbench-save-settings', { theme: 'dark', autoRefreshBalances: false });
    assert.equal(harness.call('workbench-save-settings', { quickSwitchModels: { codex: 'model-a', claude: 'model-b' } }).ok, true);
    harness.call('workbench-save-settings', { quickSwitchModels: { codex: 'model-c' } });
    const saved = harness.call('workbench-settings');
    assert.deepEqual({ ...saved.quickSwitchModels }, { codex: 'model-c', claude: 'model-b' });
    assert.equal(saved.theme, 'dark');
    assert.equal(saved.autoRefreshBalances, false);
    assert.equal(harness.call('workbench-save-settings', { quickSwitchLevels: { codex: 'high', claude: 'medium' } }).ok, true);
    harness.call('workbench-save-settings', { quickSwitchLevels: { codex: 'xhigh' } });
    assert.deepEqual({ ...harness.call('workbench-settings').quickSwitchLevels }, { codex: 'xhigh', claude: 'medium' });
    // A model change leaves the level of other engines, and the level itself, alone.
    harness.call('workbench-save-settings', { quickSwitchModels: { codex: 'model-d' } });
    assert.deepEqual({ ...harness.call('workbench-settings').quickSwitchLevels }, { codex: 'xhigh', claude: 'medium' });
    const reopened = createHarness(harness.root);
    assert.deepEqual({ ...reopened.call('workbench-settings').quickSwitchModels }, { codex: 'model-d', claude: 'model-b' });
    assert.deepEqual({ ...reopened.call('workbench-settings').quickSwitchLevels }, { codex: 'xhigh', claude: 'medium' });
    reopened.call('workbench-save-settings', { quickSwitchModels: { codex: '' } });
    assert.deepEqual({ ...reopened.call('workbench-settings').quickSwitchModels }, { claude: 'model-b' });
    reopened.call('workbench-save-settings', { quickSwitchLevels: { codex: '' } });
    assert.deepEqual({ ...reopened.call('workbench-settings').quickSwitchLevels }, { claude: 'medium' });
    for (const invalid of [[], null, { unknown: 'model' }, { codex: 123 }]) {
      assert.equal(reopened.call('workbench-save-settings', { quickSwitchModels: invalid }).ok, false);
      assert.equal(reopened.call('workbench-save-settings', { quickSwitchLevels: invalid }).ok, false);
    }
    assert.deepEqual({ ...reopened.call('workbench-settings').quickSwitchModels }, { claude: 'model-b' });
    assert.deepEqual({ ...reopened.call('workbench-settings').quickSwitchLevels }, { claude: 'medium' });
  } finally { harness.cleanup(); }
});

test('settings navigation is available before API router configuration loads', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/api-settings.js'), 'utf8');
  assert.match(source, /document\.querySelector\('\.settings-nav nav'\)\.onclick = e => \{ const button = e\.target\.closest\('\[data-view\]'\); if \(button\) setView\(button\.dataset\.view\); \};/);
  assert.match(source, /navigateSettings\(Object\.fromEntries\(new URLSearchParams\(location\.search\)\)\);\s*void refresh\(true\);/);
});

test('hidden subscription models persist by provider without changing routes or other preferences', () => {
  const first = createHarness();
  try {
    assert.deepEqual({ ...first.call('workbench-settings').hiddenSubscriptionModels }, {});
    first.events.length = 0;
    assert.equal(first.call('workbench-save-settings', { hiddenSubscriptionModels: { codex: ['gpt-a'], kimi: ['kimi-a'] } }).ok, true);
    assert.deepEqual(first.events.filter(event => event.channel === 'dsh:engine-settings-changed').map(event => event.data.engine), ['codex', 'kimi']);
    assert.equal(first.call('workbench-save-settings', { hiddenSubscriptionModels: { codex: ['gpt-b', 'gpt-b'] } }).ok, true);
    assert.deepEqual(first.call('workbench-settings').hiddenSubscriptionModels, { codex: ['gpt-b'], kimi: ['kimi-a'] });
    assert.equal(first.call('workbench-save-settings', { theme: 'dark' }).ok, true);
    const reopened = createHarness(first.root);
    assert.deepEqual(reopened.call('workbench-settings').hiddenSubscriptionModels, { codex: ['gpt-b'], kimi: ['kimi-a'] });
    assert.equal(reopened.call('workbench-save-settings', { hiddenSubscriptionModels: { codex: [] } }).ok, true);
    assert.deepEqual(reopened.call('workbench-settings').hiddenSubscriptionModels, { kimi: ['kimi-a'] });
    for (const value of [null, [], { claude: ['model'] }, { codex: 'model' }, { kimi: [42] }, { antigravity: [' '] },
      { codex: ['a'.repeat(257)] }]) {
      assert.equal(reopened.call('workbench-save-settings', { hiddenSubscriptionModels: value }).ok, false);
      assert.deepEqual(reopened.call('workbench-settings').hiddenSubscriptionModels, { kimi: ['kimi-a'] });
    }
  } finally { first.cleanup(); }
});

test('settings initialization preserves navigation made while preferences are loading', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/api-settings.js'), 'utf8');
  const navigation = source.slice(source.indexOf('function setView('), source.indexOf('const engineUI ='));
  const startup = source.slice(source.indexOf('navigateSettings(Object.fromEntries(new URLSearchParams(location.search)))'), source.indexOf('// Closing the window'));
  for (const [initial, chosen, viaIpc, dirty] of [['mobile', null, false, false], ['general', 'mobile', false, false], ['mobile', 'general', false, false], ['general', 'mobile', true, false], ['general', 'mobile', false, true]]) {
    let finishLoading;
    let saves = 0;
    const panels = new Map();
    const context = vm.createContext({
      view: 'general', titles: { general: ['General', ''], mobile: ['Mobile access', ''] },
      status: () => {}, statusScope: null,
      $: id => { if (!panels.has(id)) panels.set(id, {}); return panels.get(id); },
      document: { querySelectorAll: () => [] },
      engineUI: { setVisible() {}, pythonPage() {} },
      window: { mobileAccessUI: { setVisible() {} } },
      isDirty: () => dirty,
      flushSave: async () => { saves++; },
      refresh: () => new Promise(resolve => { finishLoading = resolve; }),
      URLSearchParams, location: { search: '?page=' + initial },
    });
    vm.runInContext(navigation + '\n' + startup, context);
    assert.equal(context.view, initial);
    if (chosen) {
      if (viaIpc) context.navigateSettings({ page: chosen });
      else context.setView(chosen);
    }
    finishLoading();
    await new Promise(resolve => setImmediate(resolve));
    const expected = chosen || initial;
    assert.equal(context.view, expected);
    assert.equal(panels.get(expected + 'Page').hidden, false);
    assert.equal(saves, dirty ? (chosen ? 2 : 1) : 0);
  }
});
