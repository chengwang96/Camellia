'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { createRuntimeManager, ENGINES } = require('../src/main/runtime-manager');
const { npmCandidates } = require('../src/main/runtime-paths');

function pinnedVersion(root, engine, googleSubscription) {
  const dir = path.join(root, 'runtimes', engine);
  const read = file => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  if (engine !== 'antigravity') return read('package.json').dependencies[ENGINES[engine].package];
  const config = read('runtime.json');
  if (!googleSubscription) return config.sdk;
  const platform = config.cli.platforms[process.platform + '-' + process.arch];
  return platform?.version || config.cli.version;
}

async function prepare({ engines = [], check = false, verifyPins = false, googleSubscription = false, root = path.resolve(__dirname, '..') } = {}) {
  const npm = npmCandidates(process.execPath).find(file => fs.existsSync(file));
  const manager = createRuntimeManager({ root, installRoot: root, node: process.execPath, npm, discoverLocal: !verifyPins,
    runtimeMode: engine => engine === 'antigravity' && googleSubscription ? 'subscription' : 'api',
    onChange: rows => { for (const row of rows) if (row.status === 'installing' || row.status === 'error') console.log(`${row.name}: ${row.message}`); } });
  for (const engine of check ? Object.keys(ENGINES) : engines) {
    if (check && !manager.locate(engine)) {
      // A leftover node_modules without the package entry means an interrupted
      // install; say so instead of silently skipping the engine.
      const dir = path.join(root, 'runtimes', engine);
      if (fs.existsSync(path.join(dir, 'node_modules'))) console.log(`${engine}: runtime incomplete — reinstall with: npm run setup:runtimes -- ${engine} (if it keeps disappearing, see docs/troubleshooting-runtimes.md)`);
      continue;
    }
    const expected = verifyPins ? pinnedVersion(root, engine, googleSubscription) : null;
    let installed;
    let missing = false;
    try { installed = await manager.ensure(engine); }
    catch (error) {
      if (!verifyPins || !/Download this engine|not installed|engine is not installed/i.test(error.message)) throw error;
      missing = true;
    }
    if (verifyPins && (!installed || installed.version !== expected)) {
      // Verify-pins is also the supported way to replace a stale local runtime.
      // The ordinary ensure path intentionally reuses a working install; for
      // pin verification we must exercise the exact committed manifest.
      console.log(`${engine}: replacing ${installed ? 'v' + installed.version : 'the missing runtime'} with v${expected}`);
      const mode = googleSubscription && engine === 'antigravity' ? 'subscription' : 'api';
      if (installed) {
        const plan = manager.uninstallPlan(engine, mode);
        await manager.uninstall(engine, plan);
      }
      installed = await manager.ensure(engine, mode, { explicitInstall: true });
    }
    if (verifyPins && installed.version !== expected)
      throw new Error(`${engine}: expected v${expected}, found v${installed.version}. The installed runtime could not be replaced.`);
    console.log(`${engine}: ready${verifyPins ? ` (v${installed.version})` : ''}`);
  }
  if (!check && !engines.length) console.log('Choose engines to download: npm run setup:runtimes -- dsh kimi\nAvailable: claude, codex, dsh, kimi, antigravity, grok. Use --all to install every engine.');
  return manager.state();
}
if (require.main === module) {
  const args = process.argv.slice(2);
  prepare({ check: args.includes('--check'), verifyPins: args.includes('--verify-pins'), googleSubscription: args.includes('--google-subscription'),
    engines: args.includes('--all') ? Object.keys(ENGINES) : args.filter(arg => !['--check', '--verify-pins', '--google-subscription'].includes(arg)) })
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = prepare;
