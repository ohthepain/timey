import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { availableParallelism } from 'node:os';
import { text } from 'node:stream/consumers';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import flowIntegration from './flow-integration-tests.json' with { type: 'json' };
import { normalizeRepairCommand } from './verify-merge-checks.mjs';
import { browserFixtureArgs, replayEnvironment, repairIdentity } from './verify-test-results.mjs';
import { hasNodeReporter, withoutNodeReporters } from './node-test-reporter-options.mjs';

const manifest = '.github/pr-repair-tests.json';
const records = '.github/pr-repair-tests';
const caseReporter = fileURLToPath(new URL('./pr-repair-case-reporter.mjs', import.meta.url));
const args = process.argv.slice(2);
const baseIndex = args.indexOf('--base');
const base = baseIndex === -1 ? undefined : args[baseIndex + 1];
const ciShard = args.includes('--ci-shard');
const stackedFile = 'scripts/flow-stacked-master.check.mjs';
const stackedParts = [1, 2, 3].map((part) => 'scripts/flow-replay-stacked-' + part + '.check.mjs');
const affected = args.includes('--affected');
const parallel = ciShard || affected;
const candidate = affected && process.env.TIMEY_RETRO_CANDIDATE;
delete process.env.TIMEY_RETRO_CANDIDATE;
const previous =
  affected && (!candidate || args.includes('--github-coverage')) && process.env.TIMEY_MERGE_AFFECTED_FINGERPRINT;
delete process.env.TIMEY_MERGE_AFFECTED_FINGERPRINT;
const recordPath = Symbol('recordPath');
if (baseIndex !== -1 || affected) assert.ok(base && !base.startsWith('--'), 'Pass a comparison revision with --base.');
const changed =
  base &&
  new Set(
    execFileSync(
      'git',
      ['diff', '--name-only', '-z', '--no-renames', ...(affected ? ['--cached', base] : [base, 'HEAD'])],
      { encoding: 'utf8' }
    ).split('\0')
  );

function legacyTests() {
  const plan = JSON.parse(readFileSync(manifest, 'utf8'));
  const named = plan.tests ?? [];
  const message = 'Record 1–20 named PR repair tests using manifest version 1.';
  assert.equal(plan.version, 1, message);
  assert.ok(Array.isArray(named), message);
  const tests = plan.suite === 'flow-integration' ? [...named, ...flowIntegration.tests] : named;
  checkLegacyCount(tests.length);
  return tests;
}

function selected(path, command) {
  return !changed || changed.has(path) || touchesTestFile(command);
}

function touchesTestFile(command) {
  if (!Array.isArray(command)) return false;
  // Standalone browser checks name the test directly. Shared runners take selectors after the runner.
  const inputs = command.length === 2 ? command.slice(1) : command.slice(2);
  return inputs.some(changedFile);
}

function changedFile(arg) {
  return typeof arg === 'string' && !arg.startsWith('-') && changed.has(posix.normalize(arg));
}

function checkLegacyCount(count) {
  if (count < 1 || count > 20) throw Error('Record 1–20 named PR repair tests using manifest version 1.');
}

function readRecord(path, test) {
  const { runId, jobId, attemptId, checkout, tree } = test.source ?? {};
  const { timeoutMs = 120_000 } = test;
  const valid = (values, pattern) => values.every((value) => typeof value === 'string' && pattern.test(value));
  const message =
    path + ' needs version 2 provenance with a GitHub run and job or a Factory attempt, plus checkout and tree.';
  assert.equal(test.version, 2, message);
  if (attemptId === undefined) assert.ok(valid([runId, jobId], /^\d+$/), message);
  else assert.ok(valid([attemptId], /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/), message);
  assert.ok(valid([checkout, tree], /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/), message);
  const timeoutMessage = path + ' timeoutMs must be an integer from 120000 to 240000.';
  assert.ok(Number.isInteger(timeoutMs), timeoutMessage);
  assert.ok(timeoutMs >= 120_000, timeoutMessage);
  assert.ok(timeoutMs <= 240_000, timeoutMessage);
  if (test.environment !== undefined)
    assert.deepEqual(
      replayEnvironment(test.environment),
      test.environment,
      path + ' has unsupported replay environment settings.'
    );
  return { ...test, [recordPath]: path };
}

function recordedTests() {
  if (!existsSync(records)) return [];
  return readdirSync(records)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => records + '/' + name)
    .map((path) => ({ path, test: JSON.parse(readFileSync(path, 'utf8')) }))
    .filter(({ path, test }) => selected(path, test.command))
    .map(({ path, test }) => readRecord(path, test));
}

function validateExpectedTests(test, [command, mode, ...args]) {
  const names = test.expectedTests;
  const filtered = args.some((arg) => arg.startsWith('--test-name-pattern='));
  if (names === undefined && !filtered) return;
  assert.deepEqual([command, mode], ['node', '--test'], 'expectedTests applies to node --test.');
  const message = `${test.name} must declare distinct, nonempty expectedTests for its named Node cases.`;
  assert.ok(Array.isArray(names), message);
  assert.ok(names.length, message);
  assert.ok(names.every(isCaseName), message);
  assert.equal(new Set(names).size, names.length, message);
}

function isCaseName(name) {
  return typeof name === 'string' && /^[^\r\n]*\S[^\r\n]*$/.test(name);
}

function replay(test, [command, ...args]) {
  const { expectedTests, environment, timeoutMs: timeout = 120_000 } = test;
  const saved = replayEnvironment(environment);
  const env = { ...process.env, NODE_OPTIONS: withoutNodeReporters(process.env.NODE_OPTIONS), ...saved };
  delete env.NODE_TEST_CONTEXT;
  if (!expectedTests)
    return spawnSync(command, browserFixtureArgs(args, saved), {
      stdio: 'inherit',
      timeout,
      env: { ...process.env, ...saved, NODE_TEST_CONTEXT: undefined },
    });
  return replayNamed(test, command, args, env, timeout, hasNodeReporter(args, saved.NODE_OPTIONS));
}

function recoveryCandidate(test) {
  return candidate && retroRecord(test);
}

function retroRecord(test) {
  return (
    test[recordPath] === records + '/retro-merge-retry.json' &&
    !hasNodeReporter(test.command, replayEnvironment(test.environment).NODE_OPTIONS)
  );
}

async function runNamedCommand(name, command, args, env, timeout, savedReporter) {
  const child = spawn(command, args, { env, timeout, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const [[status], stdout, stderr] = await Promise.all([
      once(child, 'close'),
      text(child.stdout),
      text(child.stderr),
    ]);
    process.stderr.write('Output PR repair: ' + name + '\n');
    if (!savedReporter) process.stderr.write(stderr);
    const error = child.killed ? Error(`Repair timed out after ${timeout}ms`) : undefined;
    return { status, stdout, stderr, error };
  } catch (error) {
    return { error };
  }
}

function namedArguments(args, savedReporter) {
  const reporters = savedReporter
    ? []
    : [
        '--test-reporter=spec',
        '--test-reporter-destination=stderr',
        `--test-reporter=${caseReporter}`,
        '--test-reporter-destination=stdout',
      ];
  const files = ciShard ? args.flatMap((arg) => (arg === stackedFile ? stackedParts : arg)) : args;
  return [...reporters, ...files];
}

async function replayNamed(test, command, args, env, timeout, savedReporter) {
  const { expectedTests } = test;
  const commandArgs = namedArguments(args, savedReporter);
  if (recoveryCandidate(test)) {
    const { replayRetro } = await import('./retro-replay.mjs');
    return replayRetro(JSON.parse(candidate), command, commandArgs, env, (names) => missingCases(expectedTests, names));
  }
  const result = parallel
    ? await runNamedCommand(test.name, command, commandArgs, env, timeout, savedReporter)
    : spawnSync(command, commandArgs, {
        stdio: savedReporter ? ['inherit', 'pipe', 'pipe'] : ['inherit', 'pipe', 'inherit'],
        encoding: 'utf8',
        timeout,
        env,
      });
  return verifyNamedResult(result, expectedTests, savedReporter);
}

function verifyNamedResult(result, expectedTests, savedReporter) {
  if (savedReporter) printSavedReporterOutput(result);
  if (result.error || result.status !== 0) return result;
  result.error = missingCases(expectedTests, reportedNames(result, savedReporter));
  return result;
}

function printSavedReporterOutput({ stdout, stderr }) {
  process.stdout.write(stdout ?? '');
  process.stderr.write(stderr ?? '');
}

function reportedNames({ stdout, stderr }, savedReporter) {
  return savedReporter
    ? Array.from(
        (stdout + '\n' + stderr).matchAll(/^(?:ok \d+ - |✔ )(.+?)(?: \([\d.]+ms\))?\r?$/gm),
        ([, name]) => name
      )
    : stdout.trim().split('\n').filter(Boolean).map(JSON.parse);
}

function missingCases(expected, names) {
  const passed = new Set(names);
  const missing = expected.filter((name) => !passed.has(name));
  if (missing.length) return Error(`Expected Node cases did not pass: ${missing.join(', ')}`);
}

function validArguments(test) {
  try {
    assert.ok(isCaseName(test.name), 'Each PR repair test needs a single-line name.');
    test.command = normalizeRepairCommand(test);
    validateExpectedTests(test, test.command);
    return true;
  } catch (error) {
    if (!affected) throw error;
    console.error(`FAIL PR repair arguments for ${test.name}: ${error.message}`);
    process.exitCode = 1;
    return false;
  }
}

function announceRepair(test) {
  console.log('RUN PR repair: ' + test.name);
  if (test.source) {
    const { runId, jobId, attemptId, checkout, tree } = test.source;
    const source = attemptId ? `Factory attempt ${attemptId}` : `run ${runId}, job ${jobId}`;
    console.log(`Source ${source}, checkout ${checkout}, tree ${tree}`);
  }
}

async function runRepair(test) {
  announceRepair(test);
  const result = await replay(test, test.command);
  if (result.error || result.status !== 0) {
    console.error('FAIL PR repair: ' + test.name);
    if (result.error) console.error(result.error.message);
    process.exitCode = 1;
    return result;
  }
  console.log('PASS PR repair: ' + test.name);
}

function affectedQueue(tests, capacity) {
  return tests
    .toSorted((a, b) => b.expectedTests.length - a.expectedTests.length)
    .map((test) => ({
      test,
      slots: Math.min(capacity, test.command.slice(2).filter((arg) => !arg.startsWith('-')).length),
    }));
}

async function runAffected(tests) {
  let free = availableParallelism();
  const pending = affectedQueue(tests, free);
  const running = new Set();
  while (pending.length) {
    const next = pending.findIndex(({ slots }) => slots <= free);
    if (next < 0 || running.size >= 4) {
      await Promise.race(running);
      continue;
    }
    const [{ test, slots }] = pending.splice(next, 1);
    free -= slots;
    const task = runRepair(test).finally(() => {
      free += slots;
      running.delete(task);
    });
    running.add(task);
  }
  await Promise.all(running);
}

function needsProof(named) {
  return Boolean(candidate || previous) && named.length > 0 && !process.exitCode;
}

function matchingCandidate(commit, tree) {
  if (!candidate) return true;
  const identity = JSON.parse(candidate);
  return [identity.phase === 'merge', identity.commit === commit, identity.tree === tree].every(Boolean);
}

function mergeProof(named) {
  if (!needsProof(named)) return;
  try {
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
    const commit = git('rev-parse', 'HEAD');
    const tree = git('write-tree');
    if (![matchingCandidate(commit, tree), !git('diff', '--name-only')].every(Boolean)) return;
    const entries = named.map((test, index) => ({
      index,
      path: test[recordPath] ?? manifest,
      name: test.name,
      command: test.command,
      expectedTests: test.expectedTests,
      retro: retroRecord(test),
    }));
    const env = { ...process.env, NODE_OPTIONS: withoutNodeReporters(process.env.NODE_OPTIONS) };
    delete env.NODE_TEST_CONTEXT;
    delete env.TIMEY_FACTORY_LOCAL_RESULTS;
    const inputs = {
      commit,
      tree,
      base,
      entries,
      named,
      node: process.version,
      cpus: availableParallelism(),
      environment: Object.entries(env).sort(),
    };
    return { fingerprint: createHash('sha256').update(JSON.stringify(inputs)).digest('hex'), entries };
  } catch {
    return;
  }
}

function matchesGithubCandidate(head, tree, target) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  return [
    target === base,
    matchingCandidate(head, tree),
    git('rev-parse', 'HEAD') === head,
    git('write-tree') === tree,
    !git('diff', '--name-only'),
  ].every(Boolean);
}

function uncoveredRepairs(named) {
  const index = args.indexOf('--github-coverage');
  if (![candidate, index >= 0].every(Boolean)) return named;
  try {
    const { path, sha256 } = JSON.parse(args[index + 1]);
    const bytes = readFileSync(path);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256);
    const { head, tree, target, passes } = JSON.parse(bytes);
    if (!matchesGithubCandidate(head, tree, target)) return named;
    return filterPassedRepairs(named, new Map(passes));
  } catch {
    return named;
  }
}

function filterPassedRepairs(named, jobs) {
  return named.filter((test) => {
    const job = jobs.get(repairIdentity(test));
    if (!job) return true;
    console.log('REUSE GitHub job ' + job.id + ': ' + test.name);
    return false;
  });
}

function readProofFile({ path, sha256 }) {
  const bytes = readFileSync(path);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256);
  return bytes;
}

function preparedPass(check, head, tree) {
  try {
    return verifiedPass(check, head, tree);
  } catch {
    return false;
  }
}

function verifiedPass(check, head, tree) {
  assert.deepEqual(replayEnvironment(check.environment), check.environment ?? {});
  if (
    ![check.passed === true, check.exit === 0, check.candidate.head === head, check.candidate.tree === tree].every(
      Boolean
    )
  )
    return false;
  if (!check.files.some((file) => file.path === check.log && file.sha256 === check.sha256)) return false;
  check.files.forEach(readProofFile);
  return true;
}

function localPasses() {
  const index = args.indexOf('--local-coverage');
  if ([!candidate, index < 0].some(Boolean)) return new Set();
  try {
    const report = JSON.parse(readProofFile(JSON.parse(args[index + 1])));
    const { head, tree } = report.candidate;
    if (!matchesGithubCandidate(head, tree, report.target)) return new Set();
    return new Set(report.checks.filter((check) => preparedPass(check, head, tree)).map(repairIdentity));
  } catch {
    return new Set();
  }
}

function remainingLocal(named) {
  const passes = localPasses();
  return named.filter((test) => {
    if (retroRecord(test) || !passes.has(repairIdentity(test))) return true;
    console.log('REUSE local Merge check: ' + test.name);
    return false;
  });
}

async function verifyAffected(named) {
  named = remainingLocal(uncoveredRepairs(named));
  const proof = mergeProof(named);
  if (proof && proof.fingerprint === previous) return runRemaining(proof.entries, named);
  await runCandidate(named);
  if ([candidate, proof, !process.exitCode].every(Boolean)) console.log('AFFECTED_PASS ' + JSON.stringify(proof));
}

function runRemaining(entries, named) {
  for (const entry of entries)
    if (!entry.retro) console.log('REUSE PR repair: ' + entry.name + ' (' + entry.path + ' #' + entry.index + ')');
  return runAffected(named.filter(retroRecord));
}

async function runCandidate(named) {
  // Retro rechecks the candidate index and owns cancellation during its retry.
  const retro = candidate ? named.findIndex(retroRecord) : -1;
  if (retro < 0) await runAffected(named);
  else {
    await runAffected(named.slice(0, retro));
    await runRepair(named[retro]);
    await runAffected(named.slice(retro + 1));
  }
}

async function runWorkers(tests, limit) {
  const pending = tests.values();
  async function worker() {
    for (const test of pending) await runRepair(test);
  }
  await Promise.all(Array.from({ length: Math.min(limit, availableParallelism(), tests.length) }, worker));
}

async function runShard(tests) {
  const named = tests.filter((test) => test.expectedTests);
  // Each stacked replay already launches three Node workers.
  const stacked = named.filter((test) => test.command.includes(stackedFile));
  const others = named.filter((test) => !test.command.includes(stackedFile));
  await runWorkers(stacked, 1);
  await runWorkers(others, 3);
  await runWorkers(
    tests.filter((test) => !test.expectedTests),
    1
  );
}

// Serial seconds for long replays in Verify run 52775422944. These affect placement only.
const replaySeconds = new Map([
  ['Work Markdown reloads when run without the folder capture predecessor', 7],
  ['Flow issue list, inbox chat, and storage workflows', 51],
  ['Work Markdown reloads headings and lists without changing layout, drafts or actions', 27],
  ['automatic-shared-pr-reversion', 27],
  ['boss-batch-043f056a-protected-retry', 20],
  ['boss-batch-0a45cb00-factory', 54],
  ['boss-batch-close-proof', 16],
  ['boss-batch-f0a33c34-factory', 24],
  ['boss-batch-factory-verification-fixtures', 27],
  ['boss-batch-queued-merge', 16],
  ['boss-batch-stopped-target', 17],
  ['boss-close-dialog', 17],
  ['boss-d148bcde-factory', 19],
  ['boss-merge-local-target-conflict', 40],
  ['close-pr-source-identity', 31],
  ['inbox-boss-individual-close', 37],
  ['merge-feature-replay-close', 29],
  ['night-run-and-boss-recovery', 87],
  ['ordered-work-replay-target-conflict', 29],
  ['ordinary-delivery-number-2', 35],
  ['play-stacked-delivery', 194],
  ['play-stacked-retry', 69],
  ['retro-merge-retry', 44],
  ['shared-playback-night-delivery', 106],
  ['shared-playback-night-retry', 116],
  ['stacked-night-run-detachment', 36],
]);

function replayId(test) {
  return test[recordPath] ? posix.basename(test[recordPath], '.json') : test.name;
}

function replayWeight(test) {
  const id = replayId(test);
  if (!test.expectedTests) return 3 * (replaySeconds.get(id) ?? 27);
  return runnerWeight(replaySeconds.get(id) ?? 6, test.command.includes(stackedFile));
}

function runnerWeight(seconds, stacked) {
  return stacked ? 1.4 * seconds : seconds;
}

function repairMatrix(shards) {
  const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const factoryFiles = new Set([
    ...scripts['test:factory'].split(' ').filter((arg) => arg.endsWith('.check.mjs')),
    stackedFile,
    'scripts/boss-batch.check.mjs',
    'scripts/factory-ui.check.mjs',
    'scripts/temporary-checkout.check.mjs',
    'scripts/flow-executor.check.mjs',
    'scripts/flow-delivery.check.mjs',
  ]);
  const needsBrowser = ({ command }) =>
    command[1] !== '--test' || command.slice(2).some((arg) => !arg.startsWith('--') && !factoryFiles.has(arg));
  return shards.map(({ tests }, index) => ({ index, count: tests.length, browser: tests.some(needsBrowser) }));
}

function repairShards(tests) {
  const shards = Array.from({ length: Math.min(9, Math.max(1, tests.length)) }, () => ({ load: 0, tests: [] }));
  for (const test of tests.toSorted((a, b) => replayWeight(b) - replayWeight(a))) {
    const shard = shards.reduce((a, b) => (a.load <= b.load ? a : b));
    shard.tests.push(test);
    shard.load += replayWeight(test);
  }
  return shards;
}

function matchesStackedRunner(path) {
  try {
    return readFileSync(path).equals(readFileSync(new URL('../' + path, import.meta.url)));
  } catch {
    return false;
  }
}

function coveredByShard(test) {
  if (!test.command.includes(stackedFile)) return true;
  if (!test.expectedTests) return false;
  if (hasNodeReporter(test.command, replayEnvironment(test.environment).NODE_OPTIONS)) return false;
  return [stackedFile, ...stackedParts].every(matchesStackedRunner);
}

function printLocalPlan(tests) {
  if (!args.includes('--local-plan')) return;
  writeFileSync(1, JSON.stringify(localPlan(tests)));
  process.exit();
}

function localEstimate(test) {
  const weight = replayWeight(test);
  if (!test.command.includes(stackedFile)) return weight;
  // #616 took 83–90 seconds for groups of three or four stacked cases.
  return Math.max(weight, 20 * test.expectedTests.length);
}

function localPlan(tests) {
  return tests
    .filter((test) => test.expectedTests && validArguments(test) && !retroRecord(test))
    .filter((test) => !hasNodeReporter(test.command, replayEnvironment(test.environment).NODE_OPTIONS))
    .map((test) => ({
      name: test.name,
      command: test.command,
      expectedCases: test.expectedTests,
      environment: replayEnvironment(test.environment),
      timeoutMs: test.timeoutMs ?? 120000,
      estimatedSeconds: localEstimate(test),
    }));
}

function selectedRepairs(tests) {
  printLocalPlan(tests);
  if (args.includes('--ci-coverage')) {
    const plan = repairShards(tests).map(({ tests }) =>
      tests.filter(coveredByShard).map((test) => {
        validArguments(test);
        return repairIdentity(test);
      })
    );
    writeFileSync(1, JSON.stringify(plan));
    process.exit(0);
  }
  if (args.includes('--ci-plan')) {
    console.log(JSON.stringify(repairMatrix(repairShards(tests))));
    process.exit(0);
  }
  const index = args.indexOf('--ci-shard');
  if (index === -1) return tests;
  const shard = repairShards(tests)[args[index + 1]];
  assert.ok(shard, 'Invalid PR repair shard.');
  return shard.tests;
}

const legacy = existsSync(manifest) ? legacyTests().filter(({ command }) => selected(manifest, command)) : [];
const tests = selectedRepairs([...legacy, ...recordedTests()]);
if (!tests.length) {
  console.log('No changed PR repair test plan.');
} else {
  const valid = tests.filter(validArguments);
  if (affected) {
    await verifyAffected(valid.filter((test) => test.expectedTests));
  } else if (ciShard) {
    await runShard(valid);
  } else {
    for (const test of valid) {
      const failure = await runRepair(test);
      if (failure) process.exit(failure.status || 1);
    }
  }
}
