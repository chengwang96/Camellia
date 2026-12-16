'use strict';

const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { latestAntigravityCli, manifestUrl } = require('../src/main/antigravity-cli-release');
const { createDownloadConnection } = require('../src/main/download-network');
const { ENGINES, run } = require('../src/main/runtime-manager');
const { npmCandidates } = require('../src/main/runtime-paths');

const root = path.resolve(__dirname, '../runtimes');
const npmRegistry = 'https://registry.npmjs.org';
const sdkPackage = 'google-antigravity';
const pypiIndex = 'https://pypi.org/simple';
const json = value => JSON.stringify(value, null, 2) + '\n';
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));

async function fetchVersion(connection, url, select) {
  const response = await connection.fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`${url} returned HTTP ${response.status}`);
  }
  const version = select(await response.json());
  if (typeof version !== 'string' || !/^\d+(?:\.\d+)+(?:[-.+]?[\da-z]+(?:[-.+][\da-z]+)*)?$/i.test(version))
    throw new Error(`Invalid release version from ${url}`);
  return version;
}

async function resolvePins() {
  const connection = createDownloadConnection();
  try {
    const config = await readJson(path.join(root, 'antigravity', 'runtime.json'));
    const [packages, sdk, platforms] = await Promise.all([
      Promise.all(Object.entries(ENGINES).filter(([, engine]) => engine.package).map(async ([id, { package: pkg }]) => {
        const manifest = await readJson(path.join(root, id, 'package.json'));
        const version = await fetchVersion(connection, `${npmRegistry}/${pkg}/latest`, data => data.version);
        return { id, pkg, manifest, version };
      })),
      fetchVersion(connection, `https://pypi.org/pypi/${sdkPackage}/json`, data => data.info?.version),
      Promise.all(Object.keys(config.cli.platforms).map(async key => [
        key, await latestAntigravityCli(connection, { url: manifestUrl(...key.split('-')) }),
      ])),
    ]);
    return { packages, sdk, config, platforms };
  } finally {
    await connection.close();
  }
}

async function prepareCandidates(staging, { packages, sdk, config, platforms }, command = run) {
  const files = [];
  const npm = npmCandidates(process.execPath).find(existsSync);
  for (const { id, pkg, manifest, version } of packages) {
    if (manifest.dependencies[pkg] === version) continue;
    if (!npm) throw new Error('Node.js/npm not found.');
    const dir = path.join(staging, id);
    await fs.mkdir(dir);
    manifest.dependencies[pkg] = version;
    await fs.writeFile(path.join(dir, 'package.json'), json(manifest));
    // Resolve from the manifest rather than rewording the previous lock.
    // npm can otherwise carry an optional platform package as an empty
    // placeholder, which makes the next `npm ci` omit the native executable.
    await command(process.execPath, [npm, 'install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund',
      '--registry', npmRegistry], { cwd: dir });
    await command(process.execPath, [npm, 'ci', '--ignore-scripts', '--no-audit', '--no-fund', '--registry', npmRegistry],
      { cwd: dir });
    files.push(path.join(id, 'package.json'), path.join(id, 'package-lock.json'));
  }

  const dir = path.join(staging, 'antigravity');
  await fs.mkdir(dir);
  let configChanged = false;
  if (config.sdk !== sdk) {
    await fs.writeFile(path.join(dir, 'requirements.in'), `${sdkPackage}==${sdk}\n`);
    await fs.copyFile(path.join(root, 'antigravity', 'requirements.lock'), path.join(dir, 'requirements.lock'));
    try {
      await command('uv', ['--no-config', 'pip', 'compile', 'requirements.in', '--python-version', config.python,
        '--universal', '--generate-hashes', '--default-index', pypiIndex, '--output-file', 'requirements.lock'], { cwd: dir });
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('Install uv to refresh the Antigravity SDK lockfile.', { cause: error });
      throw error;
    }
    config.sdk = sdk;
    configChanged = true;
    files.push('antigravity/requirements.in', 'antigravity/requirements.lock');
  }
  const cliChanged = platforms.some(([key, release]) => {
    const pinned = config.cli.platforms[key];
    return (pinned.version || config.cli.version) !== release.version || pinned.url !== release.url || pinned.sha512 !== release.sha512;
  });
  if (cliChanged) {
    config.cli.platforms = Object.fromEntries(platforms);
    config.cli.version = config.cli.platforms['win32-x64'].version || config.cli.version;
  }
  if (configChanged || cliChanged) {
    await fs.writeFile(path.join(dir, 'runtime.json'), json(config));
    files.push('antigravity/runtime.json');
  }
  return files;
}

async function main(args) {
  if (args.length && (args.length !== 1 || args[0] !== '--write'))
    throw new Error('Usage: node scripts/refresh-runtime-pins.cjs [--write]');
  const pins = await resolvePins();
  for (const { id, pkg, manifest, version } of pins.packages) console.log(`${id}: ${manifest.dependencies[pkg]} → ${version}`);
  console.log(`antigravity SDK: ${pins.config.sdk} → ${pins.sdk}`);
  for (const [key, release] of pins.platforms) {
    const current = pins.config.cli.platforms[key].version || pins.config.cli.version;
    console.log(`antigravity CLI (${key}): ${current} → ${release.version}`);
  }
  if (!args.length) return;
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), 'camellia-runtime-pins-'));
  try {
    const files = await prepareCandidates(staging, pins);
    for (const file of files) await fs.copyFile(path.join(staging, file), path.join(root, file));
    console.log(files.length ? 'Candidate locks written. Run the native compatibility tests before committing.'
      : 'Runtime pins already match the upstream releases.');
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });

module.exports = { prepareCandidates };
