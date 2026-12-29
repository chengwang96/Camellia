/* Workbench settings shell, using DeepSeek Harness's public settings slots.
 * The registered sections, stores and controls remain provided by DSH plugins.
 * Compatible with @deepseek-ai/dsh-client-ui-settings-general 0.1.5-rc.2,
 * 0.2.0-rc.2, 0.2.1-rc.2, 0.2.2-rc.1, 0.2.2-rc.5, 0.3.0-rc.2, 0.3.0-rc.3 and 0.4.0-rc.2.
 */
'use strict';
const React = require('react');
const { createPortal } = require('react-dom');
const h = React.createElement;
const embedded = window.dshDesktop?.settingsEmbedded === true || window.name === 'workbench-settings' || new URLSearchParams(location.search).has('workbench-settings');
function openWorkbench(page = 'engines') {
  const target = { page, engine: 'dsh' };
  if (window.dshDesktop) window.dshDesktop.openSettingsWindow(target);
  else parent.postMessage({ type: 'workbench:settings', ...target }, '*');
}
const generalTopics = {
  permission: 'permissions', language: 'appearance', appearance: 'appearance', 'font-size': 'appearance',
  'transcript-view': 'work-display', 'developer-tools': 'work-display', 'performance-usage': 'work-display',
  shortcuts: 'input', 'composer-enter': 'input', 'link-opening': 'input',
  'session-log-deepseek': 'diagnostics', 'current-version': 'application-version',
};
function EmbeddedGeneral({ renderSlot, renderFactorySlot, useGroups, useGeneralItems }) {
  if (useGroups) {
    const groups = useGroups(s => s);
    return h('div', { className: 'workbench-native-general' }, ...groups.map(group =>
      h('section', { key: group.id, className: 'workbench-native-group', 'data-native-settings-group': group.id },
        h('h3', { className: 'workbench-native-general-title' }, group.label),
        h('div', { className: 'workbench-native-group-card' },
          renderSlot('settings.general.group', renderFactorySlot ? { renderFactorySlot } : {}, { only: group.id })))));
  }
  const entries = useGeneralItems(s => s);
  const groups = new Map();
  for (const entry of entries) {
    // Keep new plugin settings visible until their topic is explicitly assigned.
    const topic = generalTopics[entry.id] || 'plugin:' + entry.id;
    if (!groups.has(topic)) groups.set(topic, []);
    groups.get(topic).push(entry);
  }
  return h('div', { className: 'workbench-native-general' }, ...[...groups].map(([topic, items]) =>
    h('section', { key: topic, className: 'workbench-native-general-group', 'data-native-settings-group': topic },
      ...items.map(item => h('div', { key: item.id, className: 'workbench-native-general-item', 'data-native-field': item.id },
        renderSlot('settings.general.item', {}, { only: item.id }))))));
}
function EmbeddedSettings({ useSections, renderSlot, renderFactorySlot }) {
  const rows = useSections(s => s).filter(row => row.id !== 'models');
  const [selected, select] = React.useState('general');
  const [language, setLanguage] = React.useState('en');
  const active = rows.find(row => row.id === selected)?.id || rows[0]?.id;
  React.useEffect(() => {
    if (window.dshDesktop) window.dshDesktop.nativeSettingsReady();
    else parent.postMessage({ type: 'workbench:settings-ready' }, '*');
    if (window.dshDesktop) {
      window.dshDesktop.workbenchSettings().then(settings => { if (settings.ok) setLanguage(settings.language); });
      return window.dshDesktop.onLanguageChanged(setLanguage);
    }
  }, []);
  // The settings slot lives inside DSH's collapsible sidebar. Mount the embedded
  // surface at the document root so sidebar clipping/transforms cannot hide it.
  return createPortal(h('section', { className: 'workbench-native-settings', 'aria-label': "DSH settings" },
    h('style', null, `
      .workbench-native-settings {position:fixed;inset:0;z-index:1000;display:flex;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#191b1f);font:14px/1.6 system-ui,sans-serif}
      .workbench-native-nav {flex:0 0 158px;padding:16px 12px;border-right:1px solid var(--dsw-alias-border-weak,#eceef1);overflow:auto}
      .workbench-native-nav button {display:block;width:100%;border:0;border-radius:10px;background:transparent;color:inherit;font:inherit;text-align:left;padding:9px 12px;margin-bottom:4px;cursor:pointer}
      .workbench-native-nav button:hover,.workbench-native-nav [aria-current=true] {background:var(--dsw-specific-sidebar-nav-item-active,#eef0f3)}
      .workbench-native-content {flex:1;min-width:0;padding:20px 24px;overflow:auto}
      .workbench-native-general-group {margin:0;padding:0;border:0}
      .workbench-native-general-group:not(:has(.workbench-native-general-item > [data-slot] > :not([hidden]):not(:empty))) {display:none}
      .workbench-native-general-group:has(.workbench-native-general-item > [data-slot] > :not([hidden]):not(:empty)) ~ .workbench-native-general-group:has(.workbench-native-general-item > [data-slot] > :not([hidden]):not(:empty)) {margin-top:22px;padding-top:22px;border-top:1px solid var(--dsw-alias-border-l2,#eceef1)}
      .workbench-native-general-card {display:block;min-width:0}
      .workbench-native-general-card > [data-slot] {display:block;min-width:0}
      .workbench-native-general-card > [data-slot] > * {min-width:0;width:100%}
      .workbench-native-group {display:block;margin:0;padding:0;border:0}
      .workbench-native-group + .workbench-native-group {margin-top:22px;padding-top:22px;border-top:1px solid var(--dsw-alias-border-l2,#eceef1)}
      .workbench-native-group-card {display:block;min-width:0}
      .workbench-native-group-card > [data-slot] {display:block;min-width:0}
      .workbench-native-group-card > [data-slot] > * {min-width:0;width:100%}
      .workbench-native-general-item > [data-slot] > * {border-bottom:0}
      .workbench-native-general-card [data-slot="settings.general.group.display.item"],
      .workbench-native-general-card [data-slot="settings.general.group.display.item"] [data-slot],
      .workbench-native-general-card [data-slot="settings.general.group.display.item"] > *,
      .workbench-native-general-card [data-slot="settings.general.group.display.item"] > * > * {display:block;min-width:0;width:100%}
      .workbench-native-general-item:first-child > [data-slot] > * {padding-top:0}
      .workbench-native-general-item:last-child > [data-slot] > * {padding-bottom:0}
      .workbench-native-settings button:focus-visible {outline:2px solid #749bd4;outline-offset:2px}
      @media(max-width:650px){.workbench-native-nav{flex-basis:128px;padding:10px 6px}.workbench-native-content{padding:16px}}
    `),
    h('nav', { className: 'workbench-native-nav', 'aria-label': "DSH settings categories" },
      ...rows.map(row => h('button', { key: row.id, 'aria-current': row.id === active ? 'true' : 'false', onClick: () => select(row.id) }, row.label)),
      h('button', { onClick: () => openWorkbench('providers') }, language === 'zh-CN' ? '供应商与 Key ↗' : 'Providers & Keys ↗')),
    h('div', { className: 'workbench-native-content' }, active && renderFactorySlot
      ? renderFactorySlot('settings.section.view', { id: active, close: () => {} })
      : renderSlot('settings.section', { close: () => {} }, { only: active }))), document.body);
}
module.exports = function WorkbenchSettingsRoot(props) {
  if (embedded) return h(EmbeddedSettings, props);
  if (!window.dshDesktop) return h(SettingsRoot, props);
  return h('button', { type: 'button', 'aria-label': props.t('trigger'), onClick: () => openWorkbench(),
    style: { width: '100%', padding: '10px 8px', border: 0, borderRadius: 12, background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 8 } },
    props.renderSlot('settings.trigger', { wide: props.wide }));
};
module.exports.General = EmbeddedGeneral;
