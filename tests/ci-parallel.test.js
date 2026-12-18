'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const YAML = require('yaml');
const { casesFor, partitionCases, verifyCoverage, runWorkers } = require('./harness-thinking-smoke.cjs');
const { planShards } = require('../scripts/android-ci-shards.cjs');
const { removeTree } = require('./test-fs.cjs');

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-ci-parallel-'));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('camellia-ci-parallel-'));
    removeTree(root);
  });
  return root;
}
const passedRow = row => ({ engine: row.engine, model: row.profile.model, selected: row.level || 'default', ok: true });

test('all 126 native thinking cases survive partitioning, including Boolean and default controls', () => {
  const cases = casesFor();
  assert.equal(cases.length, 126);
  for (const count of [1, 2, 3, 4, 8]) {
    const groups = partitionCases(cases, count);
    verifyCoverage(groups.flat().map(passedRow), cases);
    assert.ok(Math.max(...groups.map(g => g.length)) - Math.min(...groups.map(g => g.length)) <= 1);
  }
  for (const engine of ['claude', 'codex', 'dsh', 'kimi', 'antigravity', 'grok']) {
    const selected = cases.filter(row => row.engine === engine);
    assert.equal(selected.length, 21);
    assert.deepEqual(selected.filter(row => row.profile.model === 'kimi-k2.6').map(row => row.level), ['', 'none', 'high']);
  }
  assert.throws(() => partitionCases(cases, 0));
  assert.throws(() => partitionCases(cases, 9));
});

for (const mode of ['complete', 'missing', 'duplicate', 'failed']) {
  test(`native worker aggregation rejects incomplete success and propagates failures: ${mode}`, async t => {
    const root = temporary(t), cases = casesFor(['grok']);
    const fixture = path.join(root, 'worker.cjs'), input = path.join(root, 'expected.json');
    fs.writeFileSync(input, JSON.stringify(cases.map(passedRow)));
    fs.writeFileSync(fixture, `
      const fs = require('node:fs'), path = require('node:path');
      const args = process.argv.slice(2), option = name => args[args.indexOf(name) + 1];
      const index = Number(option('--worker-index')), count = Number(option('--worker-count'));
      if (process.env.WORKER_MODE === 'failed' && index === 1) process.exit(7);
      let rows = JSON.parse(fs.readFileSync(process.env.WORKER_CASES, 'utf8')).filter((_, at) => at % count === index);
      if (index === 0 && process.env.WORKER_MODE === 'missing') rows.pop();
      if (index === 0 && process.env.WORKER_MODE === 'duplicate') rows[1] = rows[0];
      const root = option('--worker-root'); fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(root, 'results.json'), JSON.stringify(rows));
    `);
    const task = runWorkers(['grok'], 4, path.join(root, 'results'), { script: fixture,
      env: { ...process.env, WORKER_CASES: input, WORKER_MODE: mode } });
    if (mode === 'complete') {
      await task;
      const rows = JSON.parse(fs.readFileSync(path.join(root, 'results/results.json'), 'utf8'));
      assert.equal(rows.length, 21);
    } else await assert.rejects(task);
  });
}

test('Android shards keep whole classes, cover every suite once and reserve gateway capacity', t => {
  const root = temporary(t), names = ['HeavyTest', 'MediumTest', 'SmallTest', 'TailTest', 'OtherTest'];
  const counts = [50, 40, 30, 20, 10];
  names.forEach((name, at) => fs.writeFileSync(path.join(root, name + '.java'),
    Array.from({ length: counts[at] }, (_, index) => `public void testScenario${index}() {}`).join('\n')));
  const shards = planShards(names, 3, { directory: root });
  assert.deepEqual(shards.flatMap(shard => shard.classes).sort(), names.slice().sort());
  assert.equal(shards.reduce((sum, shard) => sum + shard.tests, 0), 150);
  assert.ok(shards[0].tests < Math.max(...shards.slice(1).map(shard => shard.tests)));
  assert.deepEqual(planShards(names, 3, { directory: root }), shards, 'Repeated selection must be deterministic');
  assert.throws(() => planShards([...names, names[0]], 3, { directory: root }), /twice/);
  assert.throws(() => planShards([...names, 'MissingTest'], 3, { directory: root }), /ENOENT/);

  fs.writeFileSync(path.join(root, 'ChildTest.java'), `
    public class ChildTest extends TailTest {
      public void testScenario0() {}
      public void testChildOnly() {}
    }
  `);
  assert.equal(planShards(['ChildTest'], 1, { directory: root })[0].tests, 21);
});

test('small Android selections still execute a nonempty shard each', t => {
  const root = temporary(t), names = ['OneTest', 'TwoTest', 'ThreeTest'];
  for (const name of names) fs.writeFileSync(path.join(root, name + '.java'), 'public void testOne() {}');
  const shards = planShards(names, 3, { directory: root });
  assert.ok(shards.every(shard => shard.tests === 1));
});

const workflow = name => YAML.parse(fs.readFileSync(path.join(__dirname, '../.github/workflows/' + name + '.yml'), 'utf8'));
test('Android SDK preparation makes avdmanager available in a fresh CI step', t => {
  const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : '/bin/bash';
  if (!fs.existsSync(bash)) return t.skip('Bash is unavailable');
  const root = temporary(t);
  const tools = path.join(root, 'sdk/cmdline-tools/latest/bin'), java = path.join(root, 'jdk');
  fs.mkdirSync(tools, { recursive: true }); fs.mkdirSync(path.join(java, 'bin'), { recursive: true });
  for (const [name, output] of [['sdkmanager', 'sdk prepared'], ['avdmanager', 'AVD_MANAGER_FOUND']]) {
    const file = path.join(tools, name);
    fs.writeFileSync(file, '#!/bin/bash\nprintf "%s\\n" "' + output + '"\n');
    fs.chmodSync(file, 0o755);
  }
  const shellPath = value => process.platform === 'win32' ? value.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, drive) => '/' + drive.toLowerCase()) : value;
  const environment = path.join(root, 'github-env'), githubPath = path.join(root, 'github-path');
  const env = { ...process.env, PATH: '/usr/bin:/bin', ANDROID_HOME: shellPath(path.join(root, 'sdk')),
    JAVA_HOME_17_X64: shellPath(java), GITHUB_ENV: shellPath(environment), GITHUB_PATH: shellPath(githubPath) };
  const prepare = workflow('android').jobs.ui.steps.find(step => step.name === 'Prepare emulator SDK').run;
  const result = spawnSync(bash, ['-e', '-c', prepare], { env, windowsHide: true, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(fs.existsSync(githubPath), 'SDK command paths must survive the preparation shell');
  const paths = fs.readFileSync(githubPath, 'utf8').trim().split(/\r?\n/);
  const next = spawnSync(bash, ['-e', '-c', 'avdmanager list avd'], { windowsHide: true, encoding: 'utf8',
    env: { ...env, PATH: [...paths, '/usr/bin', '/bin'].join(':') } });
  assert.equal(next.status, 0, next.stderr || next.stdout);
  assert.match(next.stdout, /AVD_MANAGER_FOUND/);
});

test('desktop package and smoke jobs run in parallel behind per-platform aggregate gates', () => {
  const { jobs } = workflow('desktop'), gates = [], names = [];
  for (const [gateId, packageId, smokeId, acceptanceId, platform] of [
    ['build', 'package', 'smoke', 'acceptance', 'windows'],
    ['build-macos', 'package-macos', 'smoke-macos', 'acceptance-macos', 'macos'],
  ]) {
    const gate = jobs[gateId], packageJob = jobs[packageId], smokeJob = jobs[smokeId], acceptance = jobs[acceptanceId];
    assert.equal(packageJob.needs, undefined);
    assert.equal(smokeJob.needs, undefined);
    assert.deepEqual(gate.needs, [packageId, smokeId]);
    assert.equal(gate.if, 'always()');
    assert.match(gate.steps[0].run, /PACKAGE_RESULT.*= success/);
    assert.match(gate.steps[0].run, /SMOKE_RESULT.*= success/);
    assert.equal(acceptance.needs, gateId);
    assert.deepEqual(packageJob.strategy.matrix.include.map(row => row.platform), [platform]);
    assert.deepEqual(smokeJob.strategy.matrix.include.map(row => row.platform), [platform]);
    assert.equal(smokeJob.strategy.matrix.include[0].thinking_jobs, platform === 'windows' ? 2 : 4);
    assert.equal(packageJob.strategy.matrix.include[0].thinking_jobs, undefined);
    assert.deepEqual(acceptance.strategy.matrix.include.map(row => row.platform), [platform]);
    const gateRow = gate.strategy.matrix.include[0];
    gates.push(gate.name.replace('${{ matrix.platform }}', gateRow.platform).replace('${{ matrix.arch }}', gateRow.arch));
    for (const job of [packageJob, smokeJob, acceptance]) {
      const row = job.strategy.matrix.include[0];
      names.push(job.name.replace('${{ matrix.platform }}', row.platform).replace('${{ matrix.arch }}', row.arch));
    }
    assert.ok(smokeJob.steps.findIndex(s => s.name === 'Data directory migration progress window')
      < smokeJob.steps.findIndex(s => s.name === 'Native API thinking controls'));
    assert.ok(packageJob.steps.some(s => s.name === 'Build desktop artifacts'));
    assert.ok(!smokeJob.steps.some(s => s.name === 'Build desktop artifacts'));
  }
  assert.deepEqual(gates.sort(), ['windows / x64', 'macos / arm64'].sort());
  assert.deepEqual(names.sort(), [
    'Package / windows / x64', 'Package / macos / arm64',
    'Smoke / windows / x64', 'Smoke / macos / arm64',
    'Acceptance / windows / x64', 'Acceptance / macos / arm64',
  ].sort());
  assert.deepEqual(jobs.package.steps, jobs['package-macos'].steps);
  assert.deepEqual(jobs.smoke.steps, jobs['smoke-macos'].steps);
  assert.ok(jobs.smoke.steps.find(step => step.name === 'Upload smoke diagnostics on failure').with.path
    .includes('artifacts/harness-thinking-smoke-*/**/results.json'));
  assert.deepEqual(jobs.acceptance.steps, jobs['acceptance-macos'].steps);
});

test('Android trigger paths cover every test the workflow runs and its local helpers', () => {
  const { jobs, on: triggers } = workflow('android');
  assert.deepEqual(triggers.pull_request.paths, triggers.push.paths, 'push and pull_request filters must match');
  assert.ok(!triggers.push.paths.includes('tests/**'), 'tests/** would re-trigger Android for every desktop test change');
  const runs = Object.values(jobs).flatMap(job => job.steps || []).map(step => step.run || '').join('\n');
  const invoked = [...new Set(runs.match(/tests\/[\w.-]+\.(?:test\.js|cjs|js)/g) || [])];
  assert.ok(invoked.length >= 12, 'expected the Android workflow to invoke its host tests, found: ' + invoked.join(', '));
  const covered = new Set(triggers.push.paths);
  for (const file of invoked) {
    assert.ok(covered.has(file), file + ' is invoked by the Android workflow but missing from its trigger paths');
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    for (const [, helper] of source.matchAll(/require\(['"]\.\/([\w.-]+)['"]\)/g)) {
      const helperPath = 'tests/' + helper;
      assert.ok(covered.has(helperPath), helperPath + ' (imported by ' + file + ') must be listed in Android trigger paths');
    }
  }
});

test('Android aggregate requires the package and all shards, including on failure or cancellation', t => {
  const { jobs, on: triggers } = workflow('android');
  for (const trigger of ['push', 'pull_request']) assert.ok(triggers[trigger].paths.includes('scripts/android-ci-shards.cjs'));
  assert.equal(jobs.build.name, 'build');
  assert.equal(jobs.build.if, 'always()');
  assert.deepEqual(jobs.build.needs, ['package', 'ui']);
  assert.equal(jobs.ui.needs, 'package');
  assert.deepEqual(jobs.ui.strategy.matrix.shard, [1, 2, 3, 4]);
  assert.equal(jobs.ui.strategy['fail-fast'], false);
  assert.equal(jobs.ui.steps.find(step => step.name === 'Install host test dependencies').if, 'matrix.shard == 1');
  const run = jobs.ui.steps.find(step => step.name === 'Android UI and gateway integration');
  assert.equal(Number(run.env.SHARD_COUNT), jobs.ui.strategy.matrix.shard.length);
  const classes = run.run.match(/ui_classes=\(([\s\S]*?)\)/)[1].trim().split(/\s+/);
  assert.equal(new Set(classes).size, classes.length);
  const tabletClasses = run.run.match(/tablet_classes=\(([\s\S]*?)\)/)[1].trim().split(/\s+/);
  assert.equal(new Set([...classes, ...tabletClasses]).size, classes.length + tabletClasses.length);
  for (const name of ['DialogRotationTest', 'TabletConversationListTest', 'TabletDestinationsTest',
    'TabletInteractionTest', 'TabletRotationContinuityTest', 'TabletSettingsNavigationTest']) assert.ok(tabletClasses.includes(name), name);
  assert.match(run.run, /run_ui ui[^\n]*\n[\s\S]+wm size 960x1536\n[\s\S]+wm density 240\n[\s\S]+run_ui tablet-ui/);
  for (const name of ['ModernSettingsLayoutTest', 'NavigationVeilTest', 'UiConsistencyTest', 'SettingsFeedbackTest',
    'ChoiceDropdownTest', 'ComposerAttachmentOverflowTest', 'RemoteApprovalSheetTest', 'WorkbenchServersTest',
    'ConversationListScrollTest', 'DesktopRestartTest', 'EmbeddedNetworkTest', 'RemoteControlRecoveryTest']) assert.ok(classes.includes(name), name);
  assert.ok(!classes.includes('RemoteFeedbackTest'), 'RemoteControlRecoveryTest runs the inherited feedback cases');
  const gateway = run.run.match(/if \[ "\$SHARD" = 1 \]; then([\s\S]*?)\nfi/)[1];
  for (const fixture of ['pairing', 'gateway', 'discussions']) assert.match(gateway, new RegExp('android-' + fixture + '-smoke\\.cjs'));
  const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : '/bin/bash';
  if (!fs.existsSync(bash)) return t.skip('Bash is unavailable');
  for (const [packageResult, uiResult] of [['success', 'success'], ['failure', 'success'], ['success', 'failure'], ['success', 'cancelled'], ['skipped', 'skipped']]) {
    const result = spawnSync(bash, ['-e', '-c', jobs.build.steps[0].run], { windowsHide: true, encoding: 'utf8',
      env: { ...process.env, PACKAGE_RESULT: packageResult, UI_RESULT: uiResult } });
    assert.equal(result.status === 0, packageResult === 'success' && uiResult === 'success', packageResult + '/' + uiResult);
  }
});
