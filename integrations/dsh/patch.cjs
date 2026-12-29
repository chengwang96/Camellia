'use strict';
const fs = require('node:fs');
const path = require('node:path');
const patchClientPerformance = require('./client-performance.cjs');
const settingsVersions = ['0.1.5-rc.2', '0.2.0-rc.2', '0.2.1-rc.2', '0.2.2-rc.1', '0.2.2-rc.5', '0.3.0-rc.2', '0.3.0-rc.3', '0.4.0-rc.2'];
const modernVersions = ['0.2.0-rc.2', '0.2.1-rc.2', '0.2.2-rc.1', '0.2.2-rc.5', '0.3.0-rc.2', '0.3.0-rc.3', '0.4.0-rc.2'];
const groupedVersions = ['0.3.0-rc.2', '0.3.0-rc.3', '0.4.0-rc.2'];

function replaceOnce(source, pattern, replacement, message) {
  if (typeof pattern === 'string') {
    if (source.split(pattern).length !== 2) throw new Error(message);
    return source.replace(pattern, replacement);
  }
  const flags = pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g';
  if ((source.match(new RegExp(pattern.source, flags)) || []).length !== 1) throw new Error(message);
  return source.replace(pattern, replacement);
}

module.exports = function patchDsh(runtimeDir) {
  const plugin = path.join(runtimeDir, 'node_modules/@deepseek-ai/dsh-client-ui-settings-general');
  const version = JSON.parse(fs.readFileSync(path.join(plugin, 'package.json'))).version;
  if (!settingsVersions.includes(version)) throw new Error(`The DSH settings integration does not support ${version}. Use the runtime version pinned by this project.`);
  const modern = modernVersions.includes(version);
  const grouped = groupedVersions.includes(version);
  const file = path.join(plugin, 'lib/client.js');
  const original = file + '.workbench-original';
  if (!fs.existsSync(original)) fs.copyFileSync(file, original);
  const source = fs.readFileSync(original, 'utf8');
  const component = fs.readFileSync(path.join(__dirname, 'settings-root.js'), 'utf8');
  const injection = `\nconst WorkbenchSettingsRoot = (() => { const module = { exports: {} };\n${component}\nreturn module.exports; })();\n`;
  // Subscribe to the public slot ledger so additional plugin controls retain
  // their own stores, handlers and ordering, including after a plugin reload.
  const generalItemsHook = `(() => {
      let version = -1, entries = [];
      return () => ({ hooks: { generalItems: {
        getSnapshot: () => {
          const next = ctx.slots.getVersion("settings.general.item");
          if (next !== version) {
            version = next;
            entries = ctx.slots.entries("settings.general.item").map(e => ({ id: e.options.id, order: e.options.order ?? 0 })).sort((a, b) => a.order - b.order);
          }
          return entries;
        },
        subscribe: listener => ctx.slots.subscribe("settings.general.item", listener)
      } } });
    })()`;
  const generalItems = `inject: ${generalItemsHook},`;
  const register = /},\s*SettingsRoot\);/;
  const marker = /exports\.SettingsDocumentStore\s*=\s*SettingsDocumentStore;/;
  const generalComponent = grouped
    ? /function GeneralSection\(\{\s*renderSlot\s*,\s*useGroups\s*,\s*t\s*\}\)\s*\{/
    : /function GeneralSection\(\{\s*renderSlot\s*\}\)\s*\{/;
  const generalRegistration = /ctx\.slots\.register\(\{\s*name:\s*[`"']settings\.section[`"']\s*,\s*id:\s*[`"']general[`"']\s*,/;
  let patched = replaceOnce(source, register, '},WorkbenchSettingsRoot);', 'The DSH settings extension entry point changed');
  patched = replaceOnce(patched, generalComponent, grouped
    ? `function GeneralSection({renderSlot,renderFactorySlot,useGroups,t,useGeneralItems}){if(window.dshDesktop?.settingsEmbedded===true||window.name==='workbench-settings'||new URLSearchParams(location.search).has('workbench-settings')){return require('react').createElement(WorkbenchSettingsRoot.General,{renderSlot,renderFactorySlot,useGroups,t,useGeneralItems});}`
    : `function GeneralSection({renderSlot,useGeneralItems}){if(window.dshDesktop?.settingsEmbedded===true||window.name==='workbench-settings'||new URLSearchParams(location.search).has('workbench-settings')){return require('react').createElement(WorkbenchSettingsRoot.General,{renderSlot,useGeneralItems});}`, 'The DSH General settings entry point changed');
  if (grouped) {
    patched = replaceOnce(patched, /renderSlot\(`settings\.general\.group`,\{\},\{only:group\.id\}\)/,
      `renderSlot('settings.general.group',{renderFactorySlot},{only:group.id})`,
      'The DSH General settings group view changed');
    patched = replaceOnce(patched, /return\s*\{\s*hooks\s*:\s*\{\s*groups\s*:/,
      match => match.replace(/groups(\s*):/, `generalItems: ${generalItemsHook}, groups$1:`),
      'The DSH General settings registration changed');
  } else {
    patched = replaceOnce(patched, generalRegistration, match => match + '\n' + generalItems,
      'The DSH General settings registration changed');
  }
  patched = replaceOnce(patched, marker, match => injection + match, 'The DSH settings extension entry point changed');
  fs.writeFileSync(file, patched);

  const modules = path.join(runtimeDir, 'node_modules/@deepseek-ai/dsh-client-modules');
  if (JSON.parse(fs.readFileSync(path.join(modules, 'package.json'))).version !== version) throw new Error("The DSH frontend optimization does not support this version");
  const modulesFile = path.join(modules, 'lib/index.js');
  const modulesOriginal = modulesFile + '.workbench-original';
  if (!fs.existsSync(modulesOriginal)) fs.copyFileSync(modulesFile, modulesOriginal);
  fs.writeFileSync(modulesFile, patchClientPerformance(fs.readFileSync(modulesOriginal, 'utf8'), version));

  const locale = path.join(runtimeDir, 'node_modules/@deepseek-ai/dsh-client-locale');
  if (JSON.parse(fs.readFileSync(path.join(locale, 'package.json'))).version !== version) throw new Error('The DSH locale integration does not support this version');
  const localeFile = path.join(locale, 'lib/client.js');
  const localeOriginal = localeFile + '.workbench-original';
  if (!fs.existsSync(localeOriginal)) fs.copyFileSync(localeFile, localeOriginal);
  const localeSource = fs.readFileSync(localeOriginal, 'utf8');
  const browserDefault = modern
    ? /return detectBrowserLocale\(locales\s*,\s*languages\)\s*\?\?\s*[`"']en[`"']/
    : /return detectBrowserLocale\(locales\)\s*\?\?\s*[`"']en[`"']/;
  // Camellia owns the display language. Standalone DSH keeps its native preference.
  const localeConstructor = modern
    ? /new LocaleRuntime\(ctx\s*,\s*ctx\.configForms\.get\(LOCALE_SETTINGS_NAMESPACE\)\s*,\s*bootstrap\)/
    : /new LocaleRuntime\(ctx\s*,\s*ctx\.settingsScope\.bind\(\{\s*namespace:\s*LOCALE_SETTINGS_NAMESPACE\s*\}\)\)/;
  const camelliaLocale = modern ? 'new LocaleRuntime(ctx, window.dshDesktop ? undefined : ctx.configForms.get(LOCALE_SETTINGS_NAMESPACE), bootstrap)'
    : 'new LocaleRuntime(ctx, window.dshDesktop ? undefined : ctx.settingsScope.bind({ namespace: LOCALE_SETTINGS_NAMESPACE }))';
  const installLocale = 'ctx.slots.installLocale(locale);';
  const languageRow = /ctx\.slots\.inject\(\s*[`"']settings\.general\.item[`"']\s*,\s*\(\)\s*=>\s*ctx\.slots\.register\(\{/;
  let localePatched = replaceOnce(localeSource, browserDefault, 'return "en";/* Camellia default */',
    'The DSH default locale entry point changed');
  localePatched = replaceOnce(localePatched, localeConstructor, camelliaLocale,
    'The DSH locale integration entry point changed');
  localePatched = replaceOnce(localePatched, installLocale, `${installLocale}
      if (window.dshDesktop) {
        const setLanguage = language => locale.setLocale(language === 'zh-CN' ? 'zh' : 'en');
        window.dshDesktop.workbenchSettings().then(settings => { if (settings.ok) setLanguage(settings.language); });
        ctx.effect(() => window.dshDesktop.onLanguageChanged(setLanguage), 'locale: Camellia language');
      }`, 'The DSH locale integration entry point changed');
  localePatched = replaceOnce(localePatched, languageRow, match => 'if (!window.dshDesktop) ' + match,
    'The DSH locale integration entry point changed');
  fs.writeFileSync(localeFile, localePatched);
};
