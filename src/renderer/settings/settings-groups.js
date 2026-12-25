'use strict';

// Topic boundaries are explicit. A new setting joins its related controls here;
// rows, their order, and whether a panel happens to be open never imply a topic.
(() => {
  const main = document.querySelector('.settings-main');
  if (!main) return;
  const get = id => document.getElementById(id);
  const groupCopy = {
    generalPage: {
      appearance: ['Look and feel', 'Language, theme, and interface motion.'],
      interface: ['Conversation and interface', 'How conversations are sized, navigated, and displayed.'],
      'conversation-handoff': ['Conversation handoff', 'Defaults for continuing a conversation across engines.'],
      'quota-refresh': ['Balance refresh', 'Control subscription and quota updates.'],
      'workspace-tools': ['Workspace tools', 'Editor and Python paths used by workspace features.'],
      'shared-resources': ['Shared resources', 'Memory folders and skills available to every engine.'],
      'background-routing': ['Background behavior', 'Startup resources and routing behavior that stay active in the background.'],
      'local-data': ['Local data', 'Data folder controls from older installations.'],
      'data-transfer': ['Data transfer', 'Export or import settings and conversations.'],
      version: ['About', 'Application version.'],
    },
    dataPage: {
      'local-data': ['Local data', 'Open or relocate the folder that stores Camellia data.'],
      storage: ['Storage cleanup', 'Review unused files and cache maintenance before removing anything.'],
      'data-transfer': ['Transfer to another installation', 'Export a package or import one into this installation.'],
      diagnostics: ['Diagnostics', 'Optional logs for troubleshooting without conversation content.'],
    },
    enginesPage: {
      'engine-installation': ['Installation', 'Runtime version, update status, and executable path.'],
      'engine-configuration': ['Engine behavior', 'Accounts, defaults, and advanced configuration.'],
    },
    modelsPage: {
      'quick-switch': ['Quick-switch defaults', 'The model and reasoning level used when you double-click the composer model menu.'],
      'model-sessions': ['Model sessions', 'How long loaded sessions stay ready and how many each engine keeps.'],
    },
    engineCommon: {
      permissions: ['Permissions', 'Approval and sandbox behavior.'],
      'model-behavior': ['Model behavior', 'Reasoning, context, and model-specific options.'],
      responses: ['Responses', 'Language, output style, and instructions.'],
      'tasks-and-tools': ['Tasks and tools', 'Concurrency, retries, and available tools.'],
      'session-history': ['Session history', 'Retention and cleanup for session data.'],
      'usage-statistics': ['Usage statistics', 'Optional telemetry and usage reporting.'],
      'workbench-sessions': ['Session directory', 'Default folder for standalone sessions.'],
      'engine-preferences': ['Other preferences', 'Additional options for this engine.'],
    },
  };
  function translateGroupHeadings(root = document) {
    root.querySelectorAll('.settings-group-heading').forEach(heading => {
      const title = heading.querySelector('[data-settings-group-title]');
      const description = heading.querySelector('[data-settings-group-description]');
      if (title) {
        const original = title.dataset.settingsGroupTitle;
        title.textContent = title.dataset.settingsGroupTitle;
        title.dataset.i18nSource = original;
        title.dataset.i18n = '';
      }
      if (description) {
        description.textContent = description.dataset.settingsGroupDescription;
        description.dataset.i18nSource = description.dataset.settingsGroupDescription;
        description.dataset.i18n = '';
        description.hidden = !description.dataset.settingsGroupDescription;
      }
    });
  }
  function decorateGroup(parent, section, topic) {
    const copy = groupCopy[parent.id]?.[topic];
    if (!copy) return;
    let heading = section.querySelector(':scope > .settings-group-heading');
    if (!heading) {
      heading = document.createElement('header');
      heading.className = 'settings-group-heading';
      heading.innerHTML = '<h2 data-settings-group-title></h2><p class="hint" data-settings-group-description></p>';
      const title = heading.querySelector('[data-settings-group-title]');
      const description = heading.querySelector('[data-settings-group-description]');
      title.dataset.settingsGroupTitle = copy[0];
      title.dataset.i18nSource = copy[0];
      description.dataset.settingsGroupDescription = copy[1];
      description.dataset.i18nSource = copy[1];
      title.textContent = '';
      description.textContent = '';
      section.prepend(heading);
    }
    translateGroupHeadings(section);
  }
  const resolve = (parent, selector) => {
    const node = typeof selector === 'function' ? selector() : parent.querySelector(selector);
    if (!node || !parent.contains(node)) return null;
    const row = node.closest('.setting-row, .engine-field');
    return row && parent.contains(row) ? row : node;
  };
  function group(parent, topic, nodes) {
    nodes = [...new Set(nodes.filter(node => {
      if (!node) return false;
      const owner = node.closest('[data-settings-group]');
      // Some older pages put multiple controls in one row. Keep that complete
      // row in its first topic instead of duplicating or splitting the controls.
      return owner?.parentElement !== parent || owner.dataset.settingsGroup === topic;
    }))];
    if (!nodes.length) return;
    parent.classList.add('settings-groups');
    let section = [...parent.children].find(node => node.dataset.settingsGroup === topic);
    if (!section) {
      section = document.createElement('section');
      section.className = 'settings-group'; section.dataset.settingsGroup = topic;
      parent.insertBefore(section, nodes[0]);
    }
    for (const node of nodes) if (node.parentElement !== section) section.append(node);
    decorateGroup(parent, section, topic);
  }
  function arrange(id, topics) {
    const parent = get(id);
    if (!parent) return;
    for (const [topic, selectors] of topics) group(parent, topic, selectors.map(selector => resolve(parent, selector)));
  }
  // Provider editor headings contain actions; include the complete block up to
  // the next topic, and move existing nodes so their event handlers stay intact.
  function range(parent, topic, start, end, inclusive = false) {
    if (!start || !end || !parent.contains(start) || !parent.contains(end)) return [];
    const existing = start.closest('[data-settings-group]');
    if (existing?.parentElement === parent && existing.dataset.settingsGroup === topic) return [...existing.children];
    if (start.parentElement !== parent || end.parentElement !== parent) return [];
    const nodes = [];
    for (let node = start; node; node = node.nextElementSibling) {
      if (node === end) { if (inclusive) nodes.push(node); break; }
      nodes.push(node);
    }
    return nodes;
  }
  function providerEditor() {
    const editor = get('editor');
    if (!editor || editor.hidden || !get('pPriority')) return;
    const keysTitle = get('addKey')?.closest('.section-head');
    group(editor, 'provider-policy', range(editor, 'provider-policy', editor.querySelector('label[for="pPriority"]'), keysTitle));
    group(editor, 'api-keys', range(editor, 'api-keys', keysTitle, get('keyImport'), true));
    arrange('editor', [
      ['models', [() => get('modelChips')?.closest('.section')]],
      ['connection', ['#connectionAdvanced']],
      ['route-status', [() => get('routeRows')?.closest('details')]],
      ['remove-provider', ['#deleteProvider']],
    ]);
  }
  const fieldTopics = {
    permissionMode: 'permissions', approval_policy: 'permissions', sandbox_mode: 'permissions',
    'permissions.defaultMode': 'permissions', default_permission_mode: 'permissions',
    default_plan_mode: 'permissions', agentMode: 'permissions', toolPermission: 'permissions',
    thinkingBudget: 'model-behavior', contextWindow: 'model-behavior', model_reasoning_effort: 'model-behavior',
    effortLevel: 'model-behavior', web_search: 'model-behavior',
    language: 'responses', outputStyle: 'responses', instructions: 'responses',
    'loop_control.max_attempts_per_step': 'tasks-and-tools', 'background.max_running_tasks': 'tasks-and-tools',
    merge_all_available_skills: 'tasks-and-tools',
    cleanupPeriodDays: 'session-history', telemetry: 'usage-statistics', enableTelemetry: 'usage-statistics',
  };
  function engineFields() {
    const parent = get('engineCommon');
    if (!parent) return;
    const topics = new Map();
    for (const row of parent.querySelectorAll('.engine-field')) {
      const control = row.querySelector('[data-field], [data-desktop]');
      if (!control) continue;
      const topic = control.dataset.desktop === 'cwd' ? 'workbench-sessions'
        : control.dataset.desktop === 'contextWindow' ? 'model-behavior'
          : fieldTopics[control.dataset.field] || 'engine-preferences';
      if (!topics.has(topic)) topics.set(topic, []);
      topics.get(topic).push(row);
    }
    const title = parent.querySelector('.engine-common-title');
    if (title && topics.has('workbench-sessions')) topics.get('workbench-sessions').unshift(title);
    for (const [topic, rows] of topics) group(parent, topic, rows);
  }
  function organize() {
    arrange('generalPage', [
      ['appearance', ['#language', '#theme', '#advancedAnimations']],
      ['interface', ['#chatContentWidth', '#showConversationNavigator', '#showHoverHints']],
      ['conversation-handoff', ['#conversationMode', '#conversationHandoffHelp', '.setting-note', '#conversationWarn', '#conversationOriginSetting']],
      ['quota-refresh', ['#autoRefreshBalances', '#accountRefreshMinutes', '#antigravityAutoRefresh']],
      ['workspace-tools', ['#vscodeChoice', '#pythonCard']],
      ['shared-resources', ['#memoryDirectory', '#contextMemoryEnabled', '#portableSkills']],
      ['background-routing', ['#preloadWebProviders', '#closeToTray']],
      // Older installed releases keep data controls on General/Archived.
      ['local-data', ['#dataPath']],
      ['data-transfer', ['#dataMigrationSection']],
    ]);
    // The installed version closes General regardless of which preference
    // groups are present, so its divider and row always remain at the bottom.
    const general = get('generalPage');
    const version = get('version')?.closest('.setting-row');
    if (general && version) {
      group(general, 'version', [version]);
      const versionGroup = [...general.children].find(node => node.dataset.settingsGroup === 'version');
      if (versionGroup && general.lastElementChild !== versionGroup) general.append(versionGroup);
    }
    arrange('shortcutsPage', [
      ['shortcuts', ['#shortcutCommandsTitle', '#shortcutSettingsRow', '#shortcutHomeRow', '#shortcutGoalRow', '#shortcutReviewRow']],
      ['zoom-shortcuts', ['#shortcutZoomTitle', '#shortcutZoomInRow', '#shortcutZoomOutRow', '#shortcutZoomResetRow']],
    ]);
    arrange('dataPage', [
      ['local-data', ['#dataDirectorySection']], ['storage', ['#storageSection']],
      ['data-transfer', ['#dataMigrationSection']], ['diagnostics', ['#verboseLoggingSection']],
    ]);
    const data = get('dataPage');
    if (data) {
      const desired = ['local-data', 'storage', 'data-transfer', 'diagnostics']
        .map(topic => [...data.children].find(node => node.dataset.settingsGroup === topic))
        .filter(Boolean);
      const current = [...data.children].filter(node => node.dataset.settingsGroup);
      if (current.some((node, index) => node !== desired[index])) {
        for (const section of desired) data.append(section);
      }
    }
    const storage = get('storageSection');
    if (storage) {
      arrange('storageSection', [['plugin-caches', ['#maintainPluginCaches']]]);
      group(storage, 'unused-files', range(storage, 'unused-files', get('scanStorage')?.closest('.setting-row'), get('cleanStorage'), true));
    }
    arrange('modelsPage', [
      ['quick-switch', [() => get('quickSwitchModels')?.previousElementSibling, '#quickSwitchModels']],
      ['model-sessions', [() => get('conversationSessionTtl')?.closest('.section')]],
    ]);
    providerEditor();
    // Usage owns its overview, trend, and detail layout so the summary can keep
    // its two-column ledger and full-width source breakdown.
    // Device pages own their shared card/list layout in device-settings.css.
    arrange('subscriptionAccounts', [
      ['chatgpt-accounts', ['#codexAccountPanel']], ['kimi-accounts', ['#kimiAccountPanel']], ['grok-accounts', ['#grokAccountPanel']], ['google-accounts', ['#googleAccountPanel']],
    ]);
    arrange('enginesPage', [
      ['engine-installation', ['.engine-runtime']], ['engine-configuration', ['#engineLoading', '#engineContent']],
    ]);
    arrange('engineContent', [
      ['dsh-native-panel', ['#dshNative']], ['engine-preferences', ['#engineCommon']], ['native-documents', ['#nativeDocuments']],
    ]);
    engineFields();
    translateGroupHeadings(main);
    state.pending = false;
  }
  const state = window.CamelliaSettingsGroups = { pending: false, refresh: organize };
  let frame;
  new MutationObserver(() => {
    if (frame) return;
    state.pending = true;
    frame = requestAnimationFrame(() => { frame = null; organize(); });
  }).observe(main, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
  window.addEventListener('camellia:language', () => translateGroupHeadings(main));
  organize();
})();
