'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'src/renderer/settings/api-settings.html'), 'utf8');
const css = [
  'api-settings.css',
  'settings-surface.css',
  'settings-page-layout.css',
].map(file => fs.readFileSync(path.join(root, 'src/renderer/settings', file), 'utf8')).join('\n');

// A control that takes the whole line must have its own width policy. Otherwise
// the global `input { width: 100% }` leaves the sibling explanation a few
// pixels wide, which is how Chinese headings turned into vertical columns.
function rowIsProtected(row) {
  if (row.includes('type="checkbox"') || row.includes('type="radio"')) return true;
  if (/runtime-path/.test(row)) return true;
  if (/memory-folder/.test(row)) return true;
  if (/vscode-controls/.test(row)) return true;
  if (/computer-use-profile-row/.test(row)) return true;
  return /computer-use-path-row/.test(row);
}

test('every settings row with a wide control has a width policy', () => {
  const rows = html.match(/<div class="setting-row[^"]*"[^>]*>.*?<\/div>\s*(?=<div class="setting-row|<\/section>|<\/details>|<\/fieldset>|<\/div>)/gs) || [];
  assert.ok(rows.length >= 10, 'the row scan must find the settings rows');
  for (const row of rows) {
    if (!/<input(?![^>]*type="(?:checkbox|radio|number)")[^>]*>|<textarea\b/.test(row)) continue;
    assert.ok(rowIsProtected(row), row.slice(0, 240));
  }
});

test('computer-use path overrides wrap instead of shrinking their labels', () => {
  assert.match(css, /\.computer-use-path-row\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.computer-use-path-row > div\s*\{[^}]*flex:\s*1 1 320px/);
  assert.match(css, /\.computer-use-path-row > input\s*\{[^}]*flex:\s*1 1 280px/);
  assert.match(css, /\.computer-use-path-row > input\s*\{[^}]*width:\s*auto/);
  assert.match(css, /\.computer-use-login-controls\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.computer-use-login-controls input\s*\{[^}]*flex:\s*1 1 220px/);
});
