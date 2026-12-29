'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readJson, writeJson } = require('../../shared/json-store');

// Older Camellia releases wrote this exact deny list into whichever
// antigravity-cli settings file they could reach. Because deny rules outrank
// every preset, an affected machine reports "Permission denied ... Matches
// user-configured deny rule" for reads, writes and commands alike, even when
// the conversation runs with full access.
const LEGACY_DENY = Object.freeze(['read_file(*)', 'write_file(*)', 'command(*)',
  'unsandboxed(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)']);
const LEGACY_SET = new Set(LEGACY_DENY);

// The official CLI documents "unsandboxed" as an invalid rule that it ignores
// and that grants nothing. Only Camellia ever wrote it, so its presence in a
// deny list identifies our own write without guessing about user intent.
const FINGERPRINT = 'unsandboxed(*)';

function denyList(value) {
  const deny = value?.permissions?.deny;
  return Array.isArray(deny) ? deny : [];
}

function legacyDeny(value) {
  return denyList(value).filter(rule => LEGACY_SET.has(rule));
}

function hasFingerprint(value) {
  return denyList(value).includes(FINGERPRINT);
}

// Describe one file without touching it. Unreadable or malformed files are
// reported, never rewritten: an unparsable settings file may belong to a CLI
// version whose schema we do not know.
function inspect(file) {
  const result = { file, exists: false, affected: false, removed: [], kept: 0, error: '' };
  try {
    if (!fs.lstatSync(file).isFile()) { result.error = 'Not a regular file'; return result; }
  } catch (error) {
    if (error.code === 'ENOENT') return result;
    result.error = error.code || 'Unreadable';
    return result;
  }
  result.exists = true;
  let value;
  try { value = readJson(file, null); }
  catch (error) { result.error = error.message; return result; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) { result.error = 'Invalid settings object'; return result; }
  const deny = denyList(value);
  result.affected = hasFingerprint(value);
  result.kept = deny.length - legacyDeny(value).length;
  result.removed = legacyDeny(value);
  return result;
}

// Remove only the Camellia-authored rules. Any rule the user added stays, and
// an untouched file is never rewritten. The original file is preserved next to
// it as .workbench.bak, matching the settings editor's own backup convention.
function repair(file) {
  const report = inspect(file);
  if (!report.exists || report.error || !report.affected) return { ...report, repaired: false };
  const value = readJson(file, {});
  const legacy = new Set(legacyDeny(value));
  const deny = denyList(value).filter(rule => !legacy.has(rule));
  const permissions = { ...(value.permissions || {}) };
  if (deny.length) permissions.deny = deny;
  else delete permissions.deny;
  if (Object.keys(permissions).length) value.permissions = permissions;
  else delete value.permissions;
  const backup = file + '.workbench.bak';
  try { if (!fs.existsSync(backup)) fs.copyFileSync(file, backup); }
  catch (error) { return { ...report, repaired: false, error: 'Backup failed: ' + (error.code || error.message) }; }
  try { writeJson(file, value); }
  catch (error) { return { ...report, repaired: false, error: 'Write failed: ' + (error.code || error.message) }; }
  const after = inspect(file);
  return { ...after, removed: report.removed, repaired: !after.affected && !after.error };
}

function accountSettingsFiles(dataDir) {
  const root = path.join(dataDir, 'subscription-accounts', 'antigravity');
  const files = [];
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return files; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(entry.name)) continue;
    files.push(path.join(root, entry.name, 'gemini', 'antigravity-cli', 'settings.json'));
  }
  return files;
}

function discussionSettingsFiles(dataDir) {
  const root = path.join(dataDir, 'discussions', 'native-antigravity');
  const files = [];
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return files; }
  for (const entry of entries) {
    if (!entry.isDirectory()
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entry.name)) continue;
    files.push(path.join(root, entry.name, 'profile', '.gemini', 'antigravity-cli', 'settings.json'));
  }
  return files;
}

function settingsFiles({ dataDir, cliSettingsFile }) {
  const files = new Set();
  if (cliSettingsFile) files.add(cliSettingsFile);
  for (const file of accountSettingsFiles(dataDir)) files.add(file);
  for (const file of discussionSettingsFiles(dataDir)) files.add(file);
  return [...files];
}

// A single entry point for the settings button and for the startup sweep. With
// apply=false it only reports, which keeps the UI able to show a preview.
function repairPermissions({ dataDir, cliSettingsFile, apply = false }) {
  const files = settingsFiles({ dataDir, cliSettingsFile });
  const reports = files.map(file => apply ? repair(file) : inspect(file));
  const affected = reports.filter(row => row.affected);
  return {
    ok: !reports.some(row => row.error),
    applied: Boolean(apply),
    scanned: reports.length,
    affected: affected.length,
    repaired: reports.filter(row => row.repaired).length,
    failures: reports.filter(row => row.error).map(row => ({ file: row.file, error: row.error })),
    files: reports.map(row => ({ file: row.file, exists: row.exists, affected: row.affected,
      repaired: Boolean(row.repaired), removed: row.removed.length, kept: row.kept, error: row.error })),
  };
}

module.exports = { LEGACY_DENY, FINGERPRINT, hasFingerprint, legacyDeny, inspect, repair, settingsFiles, repairPermissions };
