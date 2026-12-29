'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_ENTRIES = 200;
const MAX_PATH = 1024;
const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

function clean(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_PATH || /[\x00-\x1f\x7f]/.test(value))
    fail(400, 'Invalid computer folder');
  return value.trim();
}

function displayPath(target) {
  return process.platform === 'win32' ? target.replace(/\//g, '\\') : target;
}

function parentOf(target) {
  const parent = path.dirname(target);
  return parent === target ? null : parent;
}

// The phone chooses an existing directory rather than typing a host path.
// Only names, directory flags and absolute paths leave the desktop; file
// contents never do, and hidden/control entries stay hidden.
function readWorkspaceDirectory(requested) {
  const input = requested === undefined || requested === null || requested === ''
    ? os.homedir() : clean(requested);
  if (!path.isAbsolute(input)) fail(400, 'Workspace folder must be absolute');
  let target = path.resolve(input);
  let stat;
  try { stat = fs.statSync(target); }
  catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) fail(404, 'Folder not found');
    fail(400, error?.message || 'Folder is unavailable');
  }
  if (!stat.isDirectory()) fail(400, 'Path is not a folder');
  try { target = fs.realpathSync(target); }
  catch (error) { fail(400, error?.message || 'Folder is unavailable'); }
  let names;
  try { names = fs.readdirSync(target, { withFileTypes: true }); }
  catch (error) { fail(403, error?.message || 'Folder cannot be opened'); }
  const entries = [];
  const root = target;
  for (const entry of names) {
    if (entry.name.startsWith('.') || entries.length >= MAX_ENTRIES) continue;
    if (!entry.isDirectory()) continue;
    let real;
    try { real = fs.realpathSync(path.join(target, entry.name)); }
    catch { continue; }
    const relative = path.relative(root, real);
    // A linked folder can leave the directory the user chose. Do not turn the
    // folder chooser into a host-wide path walker.
    if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
    entries.push({ name: entry.name, path: displayPath(real) });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
  const parent = parentOf(target);
  return {
    path: displayPath(target),
    parent: parent ? displayPath(parent) : null,
    entries,
  };
}

// A browsed folder needs a name only when the user wants another label.
function defaultWorkspaceName(target) {
  const base = path.basename(path.resolve(clean(target)));
  return base || target;
}

module.exports = { readWorkspaceDirectory, defaultWorkspaceName, displayPath };
