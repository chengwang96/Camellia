'use strict';

// P0 proof for Antigravity account profiles. `probe` needs no signed-in
// managed profile and verifies token isolation under concurrent processes.
// `prepare` creates two profiles and prints the official login commands;
// `live` then runs real turns against those two profiles.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  MIN_PROFILE_VERSION,
  supportsIsolatedProfiles,
  createProfile,
  prepareProfile,
  cliProfileArgs,
  cliProfileEnv,
} = require('../src/engines/antigravity/profiles');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_EXE = path.join(ROOT, 'runtimes', 'antigravity', 'cli', 'agy.exe');
const API_ENV = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GEMINI_BASE_URL',
  'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_APPLICATION_CREDENTIALS', 'AGY_ADC_AUTH',
  'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_QUOTA_PROJECT', 'GOOGLE_CLOUD_LOCATION'];

function parseArgs(argv) {
  const result = { mode: 'probe', exe: DEFAULT_EXE, keep: false, requireLegacy: false,
    legacyA: false, profileA: '', profileB: '', model: '', promptA: '', promptB: '' };
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (value === '--mode') result.mode = argv[++index];
    else if (value === '--exe') result.exe = path.resolve(argv[++index]);
    else if (value === '--root') result.root = path.resolve(argv[++index]);
    else if (value === '--profile-a') result.profileA = path.resolve(argv[++index]);
    else if (value === '--profile-b') result.profileB = path.resolve(argv[++index]);
    else if (value === '--legacy-a') result.legacyA = true;
    else if (value === '--model') result.model = argv[++index];
    else if (value === '--prompt-a') result.promptA = argv[++index];
    else if (value === '--prompt-b') result.promptB = argv[++index];
    else if (value === '--keep') result.keep = true;
    else if (value === '--require-legacy') result.requireLegacy = true;
    else if (value === '--help' || value === '-h') result.help = true;
    else throw new Error('Unknown argument: ' + value);
  }
  return result;
}

function usage() {
  console.log([
    'Usage:',
    '  node tests/antigravity-profile-concurrency.cjs probe [--exe <agy.exe>] [--require-legacy] [--keep]',
    '  node tests/antigravity-profile-concurrency.cjs prepare [--exe <agy.exe>] [--root <dir>]',
    '  node tests/antigravity-profile-concurrency.cjs live (--profile-a <gemini-dir> | --legacy-a) --profile-b <gemini-dir> [--model <id>]',
    '',
    'probe: run a legacy quota check and two fresh managed-profile model checks concurrently.',
    'prepare: create two isolated profiles and print the official CLI login commands.',
    'live: run two real turns concurrently against already signed-in profiles; --legacy-a uses the system keyring account.',
  ].join('\n'));
}

function baseEnvironment() {
  const env = { ...process.env };
  for (const key of API_ENV) delete env[key];
  env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  env.AGY_CLI_NONINTERACTIVE_HEADLESS = 'true';
  return env;
}

function run(exe, args, { env, cwd, timeout = 45000 } = {}) {
  return new Promise(resolve => {
    let stdout = '', stderr = '', timedOut = false, settled = false;
    const child = spawn(exe, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32') {
        const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
        killer.once('error', () => child.kill());
      } else {
        try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
      }
    }, timeout);
    child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-200000); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-200000); });
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...result, stdout, stderr, timedOut });
    };
    child.once('error', error => finish({ code: -1, signal: null, error }));
    child.once('close', (code, signal) => finish({ code, signal }));
  });
}

function readVersion(exe) {
  return run(exe, ['--version'], { env: baseEnvironment(), timeout: 10000 })
    .then(result => (result.stdout || result.stderr).trim().split(/\r?\n/)[0]);
}

function logResult(name, result) {
  const output = (result.stderr || result.stdout || '').trim().split(/\r?\n/).slice(-2).join(' | ');
  console.log(`${name}: exit=${result.code}${result.timedOut ? ' timeout' : ''}${output ? ' :: ' + output : ''}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function probe(options) {
  const root = options.root || fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-agy-profiles-'));
  fs.mkdirSync(root, { recursive: true });
  const version = await readVersion(options.exe);
  console.log(`CLI: ${options.exe}`);
  console.log(`Version: ${version || 'unknown'} (profiles require ${MIN_PROFILE_VERSION})`);
  assert(supportsIsolatedProfiles(version), `Antigravity CLI ${version || 'unknown'} does not support isolated profiles`);

  const a = prepareProfile(createProfile({ dataDir: root, id: 'account-a' }));
  const b = prepareProfile(createProfile({ dataDir: root, id: 'account-b' }));
  const legacy = createProfile({ dataDir: root, id: 'default', legacy: true });
  const env = baseEnvironment();
  const logA = path.join(root, 'account-a.log');
  const logB = path.join(root, 'account-b.log');
  const logLegacy = path.join(root, 'legacy.log');
  const [aResult, bResult, legacyResult] = await Promise.all([
    run(options.exe, [...cliProfileArgs(a), '--log-file', logA, 'models'], { cwd: root, env: cliProfileEnv(a, env), timeout: 30000 }),
    run(options.exe, [...cliProfileArgs(b), '--log-file', logB, 'models'], { cwd: root, env: cliProfileEnv(b, env), timeout: 30000 }),
    run(options.exe, ['--log-file', logLegacy, '-p', '/quota', '--output-format', 'json'], { cwd: root, env: cliProfileEnv(legacy, env), timeout: 45000 }),
  ]);
  logResult('managed A models', aResult);
  logResult('managed B models', bResult);
  logResult('legacy quota', legacyResult);

  for (const [name, profile, result] of [['A', a, aResult], ['B', b, bResult]]) {
    assert(result.code !== 0, `Managed profile ${name} unexpectedly authenticated without a token file`);
    assert(/sign in|not authenticated|not logged into/i.test(result.stdout + result.stderr),
      `Managed profile ${name} did not report a sign-in requirement`);
    assert(!fs.existsSync(profile.tokenFile), `Managed profile ${name} created a token file`);
    const logFile = name === 'A' ? logA : logB;
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    assert(log.includes(`app data directory: ${profile.appDataDir}`) || log.includes(`appDataDir=${profile.appDataDir}`),
      `Managed profile ${name} did not use its own app data directory`);
    assert(log.includes('Using file-based token storage'), `Managed profile ${name} did not force file token storage`);
    assert(!log.includes(name === 'A' ? b.appDataDir : a.appDataDir), `Managed profile ${name} read the other profile's path`);
  }

  let legacyEmail = '';
  if (legacyResult.code === 0) {
    const parsed = JSON.parse(legacyResult.stdout.trim());
    assert(Array.isArray(parsed?.command?.data?.groups), 'Legacy quota response has no groups');
    const legacyLog = fs.existsSync(logLegacy) ? fs.readFileSync(logLegacy, 'utf8') : '';
    legacyEmail = legacyLog.match(/OAuth: authenticated successfully as ([^\s]+)/)?.[1] || '';
    assert(/authenticated via keyring|authenticated successfully/.test(legacyLog),
      'Legacy process did not use the system credential');
    assert(!legacyLog.includes(a.appDataDir) && !legacyLog.includes(b.appDataDir),
      'Legacy process read a managed profile path');
  } else if (options.requireLegacy) {
    throw new Error('Legacy Google account is not signed in; run without --require-legacy to skip mixed-profile proof');
  } else {
    console.log('Legacy account unavailable; skipped mixed-profile credential proof.');
  }

  const managedLogs = [logA, logB].filter(fs.existsSync).map(file => fs.readFileSync(file, 'utf8'));
  for (const log of managedLogs) {
    assert(!legacyEmail || !log.includes(legacyEmail), 'A managed profile read the legacy account identity');
    assert(!log.includes(legacy.appDataDir), 'A managed profile read the legacy app data directory');
  }

  console.log(`PASS: two isolated managed profiles ran concurrently without sharing credentials${legacyResult.code === 0 ? ' or the legacy keyring account' : ''}.`);
  console.log(`Artifacts: ${root}`);
  if (!options.keep) fs.rmSync(root, { recursive: true, force: true });
}

function prepare(options) {
  const root = options.root || path.join(os.tmpdir(), 'camellia-agy-profiles');
  fs.mkdirSync(root, { recursive: true });
  const profiles = ['account-a', 'account-b'].map(id => prepareProfile(createProfile({ dataDir: root, id })));
  console.log('Created isolated Antigravity profiles:');
  for (const profile of profiles) console.log(`  ${profile.id}: ${profile.geminiRoot}`);
  console.log('\nRun these commands one at a time, complete Google sign-in in the browser, then close the CLI:');
  for (const profile of profiles) {
    console.log(`\n$env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE='1'`);
    console.log(`& '${options.exe}' --gemini_dir '${profile.geminiRoot}'`);
    console.log(`Remove-Item Env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE`);
  }
  console.log('\nThen run:');
  console.log(`# Fast mixed check after signing in account-a only:`);
  console.log(`node tests/antigravity-profile-concurrency.cjs live --exe '${options.exe}' --legacy-a --profile-b '${profiles[0].geminiRoot}'`);
  console.log('\n# Full managed-profile check after signing in both:');
  console.log(`node tests/antigravity-profile-concurrency.cjs live --exe '${options.exe}' --profile-a '${profiles[0].geminiRoot}' --profile-b '${profiles[1].geminiRoot}'`);
}

async function live(options) {
  assert(options.profileB && (options.profileA || options.legacyA), 'live mode requires --profile-b and either --profile-a or --legacy-a');
  const a = options.legacyA ? createProfile({ dataDir: path.dirname(options.profileB), id: 'default', legacy: true })
    : createProfile({ dataDir: path.dirname(options.profileA), id: 'account-a', geminiDir: options.profileA });
  const b = createProfile({ dataDir: path.dirname(options.profileB), id: 'account-b', geminiDir: options.profileB });
  for (const [name, profile] of options.legacyA ? [['B', b]] : [['A', a], ['B', b]]) {
    assert(fs.existsSync(profile.tokenFile), `Profile ${name} is not signed in (missing ${profile.tokenFile})`);
  }
  const env = baseEnvironment();
  const promptA = options.promptA || 'Reply with exactly CAM_P5_PROFILE_A_OK and nothing else.';
  const promptB = options.promptB || 'Reply with exactly CAM_P5_PROFILE_B_OK and nothing else.';
  const args = prompt => ['-p', prompt, '--output-format', 'json', ...(options.model ? ['--model', options.model] : [])];
  const [aResult, bResult] = await Promise.all([
    run(options.exe, [...cliProfileArgs(a), ...args(promptA)], { cwd: os.tmpdir(), env: cliProfileEnv(a, env), timeout: 180000 }),
    run(options.exe, [...cliProfileArgs(b), ...args(promptB)], { cwd: os.tmpdir(), env: cliProfileEnv(b, env), timeout: 180000 }),
  ]);
  logResult(options.legacyA ? 'live legacy A turn' : 'live A turn', aResult);
  logResult('live B turn', bResult);
  assert(aResult.code === 0 && bResult.code === 0, 'One or both live turns failed');
  const parse = result => JSON.parse(result.stdout.trim());
  const responseA = String(parse(aResult).response || '');
  const responseB = String(parse(bResult).response || '');
  console.log('A response: ' + responseA.trim().slice(0, 200));
  console.log('B response: ' + responseB.trim().slice(0, 200));
  assert(/CAM_P5_PROFILE_A_OK/.test(responseA), 'Profile A response did not identify itself');
  assert(/CAM_P5_PROFILE_B_OK/.test(responseB), 'Profile B response did not identify itself');
  console.log('PASS: two isolated profiles completed independent live turns concurrently.');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) return usage();
  if (!fs.existsSync(options.exe)) throw new Error('Antigravity CLI not found: ' + options.exe);
  if (options.mode === 'probe') return probe(options);
  if (options.mode === 'prepare') return prepare(options);
  if (options.mode === 'live') return live(options);
  throw new Error('Unknown mode: ' + options.mode);
}

main().catch(error => {
  console.error('FAIL: ' + error.message);
  process.exitCode = 1;
});
