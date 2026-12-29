'use strict';

// Stage the pinned Linux Codex archive for SSH workspaces. Packaging stays
// offline and optional; this command is run explicitly by a release maintainer.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

function prepareSshRuntime(root = path.resolve(__dirname, '..')) {
  root = path.resolve(root);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'runtimes/codex/package.json'), 'utf8'));
  const version = manifest.dependencies?.['@openai/codex'];
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'runtimes/codex/package-lock.json'), 'utf8'));
  const platform = lock.packages?.['node_modules/@openai/codex-linux-x64'];
  if (!version || !platform?.resolved) throw new Error('The Codex Linux runtime entry is missing from the lockfile');
  const dir = path.join(root, 'runtimes/codex');
  const target = path.join(dir, 'linux-x64.tgz');
  if (fs.existsSync(target)) return target;
  const npm = process.env.CAMELLIA_NPM || 'npm';
  const output = execFileSync(npm, ['pack', `@openai/codex@${version}-linux-x64`, '--pack-destination', dir],
    { cwd: root, encoding: 'utf8', windowsHide: true, env: { ...process.env, npm_config_update_notifier: 'false' } });
  const packed = output.trim().split(/\r?\n/).at(-1);
  if (!packed || !fs.existsSync(path.join(dir, packed))) throw new Error('npm did not produce the Codex Linux archive');
  const archive = path.join(dir, packed);
  const integrity = platform.integrity?.replace(/^sha512-/, '');
  if (integrity && createHash('sha512').update(fs.readFileSync(archive)).digest('base64') !== integrity)
    throw new Error('The Codex Linux archive does not match the pinned lockfile integrity');
  fs.renameSync(archive, target);
  return target;
}

module.exports = { prepareSshRuntime };
if (require.main === module) console.log(prepareSshRuntime());
