'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

for (const file of ['settings/api-settings.html', 'remote/remote.html']) {
  test(`${file} keeps connection details collapsed and pairing progress accessible`, () => {
    const html = fs.readFileSync(path.join(__dirname, '../src/renderer', file), 'utf8');
    const help = html.match(/<details class="mobile-help(?: device-help)?">([\s\S]*?)<\/details>/);
    assert.ok(help);
    assert.match(help[1], /<summary data-copy="connectionHelp">/);
    for (const key of ['network', 'footer', 'logout']) {
      assert.match(help[1], new RegExp(`data-copy="${key}"`));
    }
    assert.match(help[1], /id="(?:mobile-)?lifetime"/);
    const primary = html.replace(help[0], '');
    assert.match(html, /<button[^>]*data-copy="generate"/);
    assert.match(primary, /id="(?:mobile-)?networkState"[^>]*role="status"/);
    assert.match(primary, /id="(?:mobile-)?pairPending"[^>]*role="status"[^>]*hidden/);
    assert.match(primary, /id="(?:mobile-)?pair-success"[^>]*role="status"[^>]*hidden/);
    assert.match(primary, /data-copy="pairWaiting"/);
    assert.match(primary, /data-copy="pairSuccess"/);
    assert.doesNotMatch(primary, /data-copy="(?:network|footer|logout)"/);
    assert.match(primary, /id="(?:mobile-)?guardSection"[^>]*hidden/);
    assert.match(primary, /id="(?:mobile-)?guardToggle"[^>]*role="switch"/);
    assert.match(primary, /data-copy="guardHint"/);
    assert.match(primary, /id="(?:mobile-)?lanToggle"[^>]*role="switch"/);
    assert.match(primary, /id="(?:mobile-)?lanPin"[^>]*maxlength="6"/);
    assert.match(primary, /id="(?:mobile-)?lanAllowJoin"[^>]*role="switch"/);
    assert.match(primary, /id="(?:mobile-)?tailnetTrust"[^>]*class="[^"]*tailnet-trust/);
    assert.match(primary, /id="(?:mobile-)?tailnetTrustToggle"[^>]*role="switch"/);
    assert.match(primary, /id="(?:mobile-)?tailnetAutoApprove"[^>]*role="switch"/);
    assert.match(primary, /id="(?:mobile-)?tailnetDiscovery"[^>]*role="status"/);
  assert.match(primary, /id="(?:mobile-)?tailscaleFollow"[^>]*role="switch"/);
  assert.match(primary, /data-copy="tailscaleFollowHint"/);
  });
}

test('settings reserve their bottom inset outside the scroll range', () => {
  const settings = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/api-settings.css'), 'utf8');
  assert.match(settings, /\.scroll-content \{ flex: 1; min-height: 0; overflow-y: auto; padding: 0 32px; \}/);
  assert.doesNotMatch(settings, /\.scroll-content[^}]*margin-bottom/);
  assert.doesNotMatch(settings, /padding: 0 32px 30px/);
  assert.match(settings, /#mobilePage \.mobile-page-actions:not\(:has\(> :not\(\[hidden\]\)\)\) \{ display: none; \}/);
  const surface = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/settings-surface.css'), 'utf8');
  assert.match(surface, /\.scroll-content \{ padding: 0 36px; scrollbar-width: none; \}/);
  assert.doesNotMatch(surface, /\.scroll-content[^}]*margin-bottom/);
  assert.doesNotMatch(surface, /\.scroll-content[^}]*padding-bottom/);
  assert.match(surface, /\.settings-main \.page > :nth-last-child\(1 of :not\(\[hidden\], dialog\)\) \{ margin-bottom: 0; \}/);
  const remote = fs.readFileSync(path.join(__dirname, '../src/renderer/remote/remote.css'), 'utf8');
  assert.match(remote, /#error:empty \{ display: none; \}/);
  assert.match(remote, /main\.mobile-access \{ padding-bottom: 0; \}/);
  assert.match(remote, /main\.mobile-access > :last-child:not\(dialog\) \{ margin-bottom: 0; \}/);
});

test('hidden accessible text stays inside the settings page', () => {
  const surface = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/settings-surface.css'), 'utf8');
  assert.match(surface, /\.page \{ position: relative; width: 100%; \}/);
  const devices = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/device-settings.css'), 'utf8');
  assert.match(devices, /\.device-settings \{ position: relative; display: grid; gap: 16px; min-width: 0; \}/);
  const remote = fs.readFileSync(path.join(__dirname, '../src/renderer/remote/remote.css'), 'utf8');
  assert.match(remote, /main\.mobile-access \{ position: relative; max-width: 900px; \}/);
});

test('every settings category shares one accent, surface and radius vocabulary', () => {
  const read = file => fs.readFileSync(path.join(__dirname, '../src/renderer/settings', file), 'utf8');
  const surface = read('settings-surface.css');
  const pageLayout = read('settings-page-layout.css');
  const api = read('api-settings.css');
  const calendar = read('calendar-settings.css');
  const devices = read('device-settings.css');
  const feishu = read('feishu-settings.css');
  const engines = read('engine-settings.css');

  const accentRules = [...surface.matchAll(/--settings-accent:\s*[^;]+;/g)];
  assert.equal(accentRules.length, 1);
  assert.match(surface, /--settings-card-radius:\s*16px;/);
  assert.match(surface, /--settings-control-radius:\s*10px;/);

  for (const [file, css] of [
    ['api-settings', api], ['calendar-settings', calendar], ['device-settings', devices],
    ['feishu-settings', feishu], ['engine-settings', engines], ['settings-page-layout', pageLayout],
  ]) {
    assert.doesNotMatch(css, /--settings-accent:\s*(?!var\()/, `${file} redeclares the settings accent`);
    assert.doesNotMatch(css, /var\(--dsw-alias-state-business-primary\)/, `${file} bypasses the shared accent`);
    assert.doesNotMatch(css, /--(?:api-blue|network-accent|usage-accent):\s*light-dark\(/, `${file} has a page-local accent`);
  }

  assert.match(api, /--api-blue:\s*var\(--settings-accent\)/);
  assert.match(api, /--network-accent:\s*var\(--settings-accent\)/);
  assert.match(api, /--usage-accent:\s*var\(--settings-accent\)/);
  assert.match(calendar, /--calendar-accent:\s*var\(--settings-accent\)/);
});

test('mobile access summarizes connection facts without a promotional headline', () => {
  const settings = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/api-settings.css'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/api-settings.html'), 'utf8');
  const remote = fs.readFileSync(path.join(__dirname, '../src/renderer/remote/remote.js'), 'utf8');
  assert.match(html, /<section class="mobile-console-summary" aria-labelledby="mobile-overviewTitle">/);
  assert.match(html, /<dl class="mobile-console-facts">/);
  assert.match(html, /id="mobile-devicesMore"[^>]*aria-controls="mobile-devices"[^>]*aria-expanded="false"/);
  assert.match(html, /data-copy="overviewChannelsHint"/);
  assert.match(html, /data-copy="overviewApprovalHint"/);
  assert.doesNotMatch(html, /data-copy="overviewCopy"/);
  assert.doesNotMatch(remote, /overviewCopy:/);
  assert.match(settings, /#mobilePage \.mobile-console-summary \{[^}]*gap: 16px;[^}]*padding: 18px 20px;/s);
  assert.match(settings, /#mobilePage \.mobile-console-main \{[^}]*grid-template-areas:\s*"head"\s*"facts";/s);
  assert.match(settings, /#mobilePage \.mobile-console-head \{[^}]*grid-template-areas:\s*"title action"\s*"status action";/s);
  assert.match(settings, /#mobilePage \.mobile-console-actions \{[^}]*grid-area: action;[^}]*justify-self: end;/s);
  assert.match(settings, /#mobilePage \.mobile-devices-more \{/);
  assert.match(remote, /const DEVICE_PREVIEW_LIMIT = 5;/);
  assert.match(remote, /function renderDeviceDisclosure\(/);
  assert.match(remote, /devicesMore: '显示其余 \{0\} 台设备'/);
  assert.match(html, /<h2 id="mobile-overviewTitle" data-copy="overviewTitle">/);
  assert.match(settings, /#mobilePage \.mobile-console-devices \.device-row \{[^}]*grid-template-areas: "icon info actions";/s);
  assert.match(settings, /#mobilePage \.mobile-console-devices \.device-actions \{[^}]*grid-area: actions;[^}]*justify-content: flex-end;/s);
  assert.match(settings, /#mobilePage #mobile-devices \{[^}]*min-width: 0;[^}]*margin-top: 7px;/s);
  assert.doesNotMatch(settings, /#mobilePage #mobile-devices \{[^}]*max-height:/s);
  assert.match(settings, /#mobilePage \.mobile-console-devices \.device-row \{\s*grid-template-columns: 29px minmax\(0, 1fr\);\s*grid-template-areas:\s*"icon info"\s*"actions actions";/s);
});

test('authorized devices take a local remark in place instead of opening a dialog', () => {
  const remote = fs.readFileSync(path.join(__dirname, '../src/renderer/remote/remote.js'), 'utf8');
  assert.doesNotMatch(remote, /dialog\.device-rename/);
  assert.match(remote, /function renameDevice\(entry, row, title, name\)/);
  assert.match(remote, /title\.replaceWith\(field\)/);
  assert.match(remote, /call\(value \? 'rename' : 'clear-remark'/);
  assert.match(remote, /translate\(entry\.remark \? 'editRemark' : 'remark'\)/);
  const styles = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/device-settings.css'), 'utf8');
  assert.match(styles, /\.device-settings \.device-rename-field \{/);
  assert.doesNotMatch(styles, /dialog\.device-rename/);
});

test('the standalone mobile window exposes local-network controls without a second pairing form', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/remote/remote.html'), 'utf8');
  assert.match(html, /id="lanToggle"[^>]*role="switch"/);
  assert.match(html, /id="lanPin"[^>]*maxlength="6"/);
  assert.match(html, /id="lanSavePin"/);
  assert.match(html, /id="lanAllowJoin"[^>]*role="switch"/);
  assert.match(html, /data-copy="lanSecurity"/);
});

test('relay device actions have visible labels', () => {
  const remote = fs.readFileSync(path.join(__dirname, '../src/renderer/remote/remote.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/settings/api-settings.html'), 'utf8');
  assert.match(html, /id="mobile-relayRename"[^>]*data-copy="rename"/);
  for (const language of ['zh', 'en']) {
    const copy = remote.match(new RegExp(`Object\\.assign\\(copy\\.${language}, \\{ pathTitle:[\\s\\S]*?\\}\\);`));
    assert.ok(copy, language);
    assert.match(copy[0], /rename: '[^']+'/);
  }
});
