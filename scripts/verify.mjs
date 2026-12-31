import { recordOutputs } from './factory-ui/cleanup-output.mjs';
import {
  listenerPreflight,
  dependencyPreflight,
  hasVerificationPreflightError,
  workspacePackages,
} from './verify-preflight.mjs';
import { formatArgs, formattingFiles } from './format-files.mjs';
import { fallowAuditScope } from './verify-scope.mjs';
import { shareWorkCheck } from './verify-work-sharing.mjs';
import { runVerificationProcess, recoverInterruptedCheck } from './verify-process.mjs';
import { workMergeBrowser, workMergeChecks } from './verify-work-merge.mjs';
import {
  bossBrowserChecks,
  bossCompatibilityChecks,
  bossStartupCheck,
  bossStartupRecord,
  ciSuites,
  flowSuiteParts,
  localDeliveryChecks,
  prRepairPaths,
  prRepairRecordPath,
} from './verify-ci-suites.mjs';
import { flowBrowserScenarioNames, flowBrowserSmokeArgs, flowBrowserSmokeCases } from './browser-scenario-policy.mjs';
import {
  browserFixtureArgs,
  ciResultEnvironment,
  ciTestArguments,
  flowResults,
  publishCITestResults,
  publishLocalFailures,
  replayEnvironment,
} from './verify-test-results.mjs';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { assessAudit } from './audit-result.mjs';

// Analyze an exported snapshot: unstaged edits cannot mask a staged audit finding,
// and the pre-pilot recorder tests cannot write CSV files into the user's checkout.
const args = process.argv.slice(2);
const timeoutMs = 20 * 60 * 1000;
const staged = args.includes('--staged');
const auditOnly = args.includes('--audit-only');
const { retainBrowserEvidence } = auditOnly ? {} : await import('./verify-browser-evidence.mjs');
const workChecks = args.includes('--work-checks');
const checkpointOnly = workChecks && args.includes('--checkpoint-only');
const workMerge = workChecks && args.includes('--work-merge-checks');
const pushIndex = args.indexOf('--push-commit');
const pushing = pushIndex >= 0;
const requiredAudit = staged || workChecks || pushing;
const writeFormat = workChecks && args.includes('--write-format');
const step = args.includes('--step');
const bossCompatibility = args.includes('--boss-compatibility');
const bossBrowserPreflight = args.includes('--boss-browser-preflight');
const baseIndex = args.indexOf('--base');
const ciIndex = args.indexOf('--ci-suite');
const ciSuite = ciIndex < 0 ? null : args[ciIndex + 1];
if (ciIndex >= 0 && (!Object.hasOwn(ciSuites, ciSuite) || staged || auditOnly || workChecks || step))
  throw Error('Run exactly one recognized CI suite using --ci-suite.');
const suite = ciSuites[ciSuite];
const stackBrowserParts = args.includes('--stack-browser-parts') ? flowSuiteParts : [];
const stackBrowserNames = new Set(stackBrowserParts.map(([name]) => name));
const cpuCount = availableParallelism();
const factoryWorkerLimit = !ciSuite && stackBrowserParts.length && cpuCount >= 4 ? Math.floor(cpuCount / 2) : 0;
const preflightBrowser = (name) => name.startsWith('boss-preflight-browser-');
const isBrowserCheck = (name) =>
  stackBrowserNames.has(name) ||
  preflightBrowser(name) ||
  ['browser', 'flow-browser', 'timey-browser', 'boss-merge-browser', workMergeBrowser].includes(name);
// Preserve the source index (including an alternate hook index), but never leak
// repository-local Git variables into the disposable clone or child checks.
const sourceEnv = { ...process.env };
const localResults = sourceEnv.TIMEY_FACTORY_LOCAL_RESULTS;
const coverageOutput = ciSuite && sourceEnv.TIMEY_CI_COVERAGE_OUTPUT;
const firstFailure = sourceEnv.TIMEY_FACTORY_FIRST_FAILURE;
const retainInvocation = firstFailure || stackBrowserParts.length > 0 || bossBrowserPreflight || bossCompatibility;
const deliveryCases = { browser: flowBrowserSmokeCases };
let savedFirstFailure = false;
const collectTestResults = Boolean(ciSuite || localResults);
const isolatedEnv = { ...sourceEnv };
delete isolatedEnv.TIMEY_RETRO_CANDIDATE;
delete isolatedEnv.TIMEY_MERGE_PREFLIGHT;
delete isolatedEnv.TIMEY_MERGE_GITHUB;
delete isolatedEnv.TIMEY_MERGE_AFFECTED_FINGERPRINT;
delete isolatedEnv.TIMEY_FACTORY_TEST_SHARD;
delete isolatedEnv.TIMEY_FACTORY_TEST_CONCURRENCY;
delete isolatedEnv.TIMEY_FACTORY_FIRST_FAILURE;
delete isolatedEnv.TIMEY_CI_COVERAGE_OUTPUT;
const localVariables = execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).trim().split('\n');
for (const key of localVariables) delete isolatedEnv[key];
for (const key of Object.keys(isolatedEnv)) if (/^GIT_CONFIG_(KEY|VALUE)_/.test(key)) delete isolatedEnv[key];
const sourceGit = (...command) => execFileSync('git', command, { encoding: 'utf8', env: sourceEnv });
const root = sourceGit('rev-parse', '--show-toplevel').trim();
const git = (cwd, ...command) =>
  execFileSync('git', ['-C', cwd, ...command], {
    encoding: 'utf8',
    env: cwd === root ? sourceEnv : isolatedEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
const head = git(root, 'rev-parse', '--verify', (pushing ? args[pushIndex + 1] : 'HEAD') + '^{commit}').trim();
const snapshot = mkdtempSync(join(tmpdir(), 'timey-verify-'));
const reportDir = join(root, '.issues', 'evidence');
mkdirSync(reportDir, { recursive: true });
const stamp = new Date().toISOString().replaceAll(':', '-') + '-' + randomUUID();
const testResultOutput = join(snapshot, '.issues/evidence', stamp + '-tests');
const browserOutput = join(snapshot, '.issues/evidence', stamp + '-browser');
const browserOutputFor = (output, name) =>
  stackBrowserNames.has(name) || preflightBrowser(name) ? join(output, name) : output;
const checkpoint = ciSuite ? 'ci-suite' : workChecks ? 'work' : staged ? 'commit' : step ? 'step' : 'verification';
const report = {
  revision: head,
  checkpoint: pushing ? 'push' : checkpoint,
  snapshot: pushing ? 'commit' : staged ? 'index' : 'working-tree',
  startedAt: new Date().toISOString(),
  phases: [],
  checks: [],
  ...(ciSuite ? { ciSuite } : {}),
  ...(retainInvocation && { invocation: [process.execPath, ...process.argv.slice(1)] }),
};
let failure = false;
const cancellation = new AbortController();
const cancel = () => cancellation.abort();
process.on('SIGINT', cancel);
process.on('SIGTERM', cancel);
function fallowEnforced(env = isolatedEnv) {
  const value = env.TIMEY_FALLOW_ENFORCE;
  return requiredAudit || value === '1' || value === 'true';
}
function checkAssessment(name, result) {
  if (name === 'fallow')
    return assessAudit(result, report.changed_files, {
      warningsAsErrors: requiredAudit || isolatedEnv.TIMEY_FALLOW_WARNINGS === 'error',
    });
  return { passed: result.status === 0 && !result.error };
}
const generatedReports = [];
function writeReport(path, bytes) {
  writeFileSync(path, bytes);
  generatedReports.push({ path, sha256: hash(bytes) });
}

function recordSkippedFallow() {
  const startedAt = new Date().toISOString();
  report.phases.push({ name: 'fallow', startedAt });
  const log = join(reportDir, `${stamp}-fallow.log`);
  writeReport(log, 'Fallow audit skipped. Set TIMEY_FALLOW_ENFORCE=1 to enforce for this verification command.\n');
  const finishedAt = new Date().toISOString();
  report.checks.push({
    name: 'fallow',
    passed: true,
    skipped: true,
    command: ['skipped'],
    cwd: snapshot,
    log,
    startedAt,
    finishedAt,
    reasons: ['Fallow enforcement is disabled unless TIMEY_FALLOW_ENFORCE=1.'],
  });
  Object.assign(report.phases.at(-1), {
    finishedAt,
    passed: true,
    skipped: true,
  });
  console.log(`SKIP fallow: ${log}`);
}
function browserEvidence(name) {
  if (!isBrowserCheck(name)) return {};
  const output = browserOutputFor(browserOutput, name);
  const failedScenarios =
    name === workMergeBrowser
      ? flowResults(join(output, 'flow'))
          .filter(({ status }) => status === 'failed')
          .map(({ name }) => name)
      : [];
  return {
    ...(failedScenarios.length ? { failedScenarios } : {}),
    artifacts: retainBrowserEvidence(output, browserOutputFor(join(reportDir, stamp + '-browser'), name)),
  };
}

function recordCheck(name, command, result, runner) {
  const log = join(reportDir, `${stamp}-${name}.log`);
  const output = [result.stdout, result.stderr, result.error].filter(Boolean).join('');
  writeReport(log, output);
  const { audit, ...details } = assessSelectedCheck(name, result, runner.expectedCases, output);
  const evidence = browserEvidence(name);
  if (evidence.artifacts) generatedReports.push(...evidence.artifacts);
  if (audit) writeReport(log + '.json', JSON.stringify(audit, null, 2) + '\n');
  failure ||= !details.passed;
  const check = {
    name,
    ...details,
    exit: result.status,
    command,
    ...runner,
    cwd: snapshot,
    log,
    ...evidence,
    shared: result.shared,
    interrupted: result.interrupted,
    pid: result.pid,
    startedAt: result.startedAt,
    finishedAt: result.finishedAt,
    timedOut: result.timedOut,
  };
  report.checks.push(check);
  printCheck(check, output, audit);
  return { check, output };
}

function printCheck({ failedScenarios, name, log, passed, reasons }, output, audit) {
  const checkName = failedScenarios?.join(', ') || name;
  console.log(`${passed ? 'PASS' : 'FAIL'} ${checkName}: ${log}`);
  if (!passed) printCheckFailure(checkName, output, log, reasons, audit);
}

function assessSelectedCheck(name, result, selected, output) {
  const details = checkAssessment(name, result);
  const missing = details.passed ? missingSelectedCases(name, selected, output) : [];
  return missing.length ? { passed: false, reasons: ['Required cases did not pass: ' + missing.join(', ')] } : details;
}

function missingSelectedCases(name, selected, output) {
  if (!selected?.length) return [];
  const passed = isBrowserCheck(name)
    ? flowResults(join(browserOutputFor(browserOutput, name), 'flow'))
        .filter(({ status }) => status === 'passed')
        .map(({ name }) => name)
    : Array.from(output.matchAll(/^ok \d+ - (.+)$/gm), ([, name]) => name);
  return selected.filter((name) => !passed.includes(name));
}

function saveFirstFailure(check, output) {
  if (savedFirstFailure || cancellation.signal.aborted || !actionableCheckFailure(check, output)) return;
  const { revision, snapshot_tree, base } = report;
  const temporary = firstFailure + '.tmp';
  writeFileSync(temporary, JSON.stringify({ revision, snapshot_tree, base, checks: [check] }), { mode: 0o600 });
  renameSync(temporary, firstFailure);
  savedFirstFailure = true;
}

function actionableCheckFailure(check, output) {
  return !check.passed && Number.isInteger(check.exit) && !hasVerificationPreflightError(output);
}

function printCheckFailure(name, output, log, reasons = [], audit) {
  if (name === 'fallow') {
    const warnings = (audit?.complexity?.findings ?? [])
      .filter((item) => item.introduced && item.effective_severity === 'warn')
      .map((item) => item.path + ':' + item.line + ' ' + item.name + ' exceeds ' + item.exceeded);
    console.error([...reasons, ...warnings].slice(0, 10).join('\n').slice(0, 3000));
    return;
  }
  printTestFailure(name, output, log, reasons);
}

function printTestFailure(name, output, log, reasons) {
  // Node's spec reporter repeats failures with assertions and locations at the end.
  const detailStart = output.indexOf('✖ failing tests:');
  const details = detailStart < 0 ? output : output.slice(detailStart);
  console.error(`::group::${name} failure details`);
  console.error(details.trim() || `No diagnostic output was returned. See ${log}`);
  console.error('::endgroup::');
  if (reasons.length) console.error([name + ':', ...reasons.map((reason) => '  - ' + reason)].join('\n'));
}
function coverageEnvironment(name) {
  if (!coverageOutput) return {};
  const node = { NODE_V8_COVERAGE: join(coverageOutput, 'node') };
  if (name === 'factory') return node;
  if (isBrowserCheck(name)) return { ...node, TIMEY_CI_COVERAGE_DIR: coverageOutput };
  return {};
}

const hash = (value) => createHash('sha256').update(value).digest('hex');

function verifiedFile(path, sha256) {
  const output = readFileSync(path, 'utf8');
  if (hash(output) !== sha256) throw Error('Merge evidence changed.');
  return output;
}

function matchingPreflight(command) {
  if (![bossBrowserPreflight, sourceEnv.TIMEY_MERGE_PREFLIGHT].every(Boolean)) return;
  try {
    const { path, sha256 } = JSON.parse(sourceEnv.TIMEY_MERGE_PREFLIGHT);
    const prior = JSON.parse(verifiedFile(path, sha256));
    const check = prior.checks.find((item) => item.name === 'affected-compatibility');
    if (
      ![
        prior.passed === true,
        prior.checkpoint === 'work',
        prior.revision === head,
        prior.snapshot_tree === report.snapshot_tree,
        prior.base === report.base,
        check.passed === true,
        check.exit === 0,
        !check.timedOut,
        JSON.stringify(check.runnerCommand) === JSON.stringify(command),
        check.timeoutMs === timeoutMs,
      ].every(Boolean)
    )
      return;
    const output = verifiedFile(check.log, check.outputHash);
    const line = output.split('\n').find((line) => line.startsWith('AFFECTED_PASS '));
    const { fingerprint } = JSON.parse(line.slice('AFFECTED_PASS '.length));
    return { fingerprint, output, path, sha256 };
  } catch {
    return;
  }
}

let github;
function verifiedGithubTests() {
  if ([ciSuite, workMerge, pushing, staged, step, auditOnly].some(Boolean)) return;
  return readGithubReceipt(githubReference());
}
function githubReference() {
  const index = args.indexOf('--github-coverage');
  return index >= 0 ? args[index + 1] : sourceEnv.TIMEY_MERGE_GITHUB;
}
function readGithubReceipt(reference) {
  if (!reference) return;
  try {
    const { path, sha256 } = JSON.parse(reference);
    const { head, tree, target, suites, run, attempt, repository, number, repairPlan } = JSON.parse(
      verifiedFile(path, sha256)
    );
    if ([head === report.revision, tree === report.snapshot_tree, target === report.base].every(Boolean))
      return { reference, suites, repairPlan, source: { head, tree, target, run, attempt, repository, number } };
  } catch {
    return;
  }
}

function recordGithubSuite(name, command, job) {
  const startedAt = new Date().toISOString();
  const log = join(reportDir, stamp + '-' + name + '.log');
  const reusedFrom = { ...github.source, job };
  writeReport(log, JSON.stringify(reusedFrom, null, 2));
  const timing = { name, startedAt, finishedAt: new Date().toISOString(), passed: true };
  report.phases.push(timing);
  report.checks.push({ ...timing, command, exit: 0, log, reusedFrom });
  console.log('REUSE GitHub ' + job.name + ' for ' + name + ' from run ' + github.source.run);
}

function preparedMergeReference() {
  const index = args.indexOf('--local-coverage');
  if ([workChecks, !workMerge, !ciSuite, index >= 0].every(Boolean)) return args[index + 1];
}

function affectedCoverage() {
  const refs = [];
  const local = preparedMergeReference();
  if (github?.repairPlan) refs.push('--github-coverage', github.reference);
  if (local) refs.push('--local-coverage', local);
  return refs;
}

function affectedArguments(base) {
  const refs = affectedCoverage();
  const script = refs.length ? join(import.meta.dirname, 'pr-repair-tests.mjs') : 'scripts/pr-repair-tests.mjs';
  return [script, '--affected', '--base', base, ...refs];
}

async function runAffected(base) {
  const args = affectedArguments(base);
  const prior = matchingPreflight([process.execPath, ...args]);
  const environment = affectedEnvironment();
  if (prior) environment.TIMEY_MERGE_AFFECTED_FINGERPRINT = prior.fingerprint;
  const { check, output } = await run('affected-compatibility', process.execPath, args, { environment });
  if (workChecks) check.outputHash = hash(output);
  if ([prior, /^REUSE PR repair: /m.test(output)].every(Boolean)) {
    check.reusedFrom = { path: prior.path, sha256: prior.sha256 };
    writeReport(check.log, output + '\nOriginal Merge preflight output\n' + prior.output);
  }
}

function affectedEnvironment() {
  if (!workChecks && !github) return {};
  return {
    TIMEY_RETRO_CANDIDATE: JSON.stringify({
      phase: workMerge ? 'work' : 'merge',
      commit: report.revision,
      tree: report.snapshot_tree,
    }),
  };
}

function verificationEnvironment(name) {
  const env = {
    ...ciResultEnvironment(collectTestResults, name, isolatedEnv, snapshot, testResultOutput),
    ...coverageEnvironment(name),
  };
  if (!isBrowserCheck(name)) return env;
  const output = browserOutputFor(browserOutput, name);
  return {
    ...env,
    TIMEY_BROWSER_OUTPUT: output,
    TIMEY_FLOW_BROWSER_OUTPUT: join(output, 'flow'),
    TIMEY_RETURN_BROWSER_OUTPUT: join(output, 'timey'),
    ...(suite?.flowPart && {
      TIMEY_CI_FLOW_TIMINGS: join(root, '.issues', 'verify-timing', 'flow-browser.json'),
    }),
  };
}

function needsFactoryImportPreflight(files) {
  return (
    existsSync(join(snapshot, 'scripts/factory-installation-fixture.mjs')) &&
    files.some((path) =>
      /^(src\/server\/|scripts\/factory-ui(?:\/|\.mjs$)|scripts\/factory-installation-fixture\.mjs$)/.test(path)
    )
  );
}

function throwIfCancelled(message = 'Verification cancelled. No remaining checks were started.') {
  if (cancellation.signal.aborted) throw Error(message);
}

async function run(name, command, commandArgs, { expectedCases, environment = {} } = {}) {
  throwIfCancelled();
  const startedAt = new Date().toISOString();
  const phase = { name, startedAt };
  report.phases.push(phase);
  console.log(`START ${name}: ${[command, ...commandArgs].join(' ')}`);
  const runnerArgs = browserFixtureArgs(commandArgs, environment);
  const env = { ...verificationEnvironment(name), ...environment };
  const execute = () =>
    runVerificationProcess(
      command,
      runnerArgs,
      {
        cwd: snapshot,
        signal: cancellation.signal,
        streamOutput: name !== 'fallow',
        timeoutMs,
        encoding: 'utf8',
        env,
      },
      join(reportDir, `${stamp}-${name}.log`)
    );
  const result = await executeCheck(name, runnerArgs, env, execute);
  const { check, output } = recordCheck(name, [command, ...commandArgs], result, {
    environment: replayEnvironment({ ...isolatedEnv, ...environment }),
    runnerCommand: [command, ...runnerArgs],
    timeoutMs,
    expectedCases,
  });
  if (firstFailure) saveFirstFailure(check, output);
  Object.assign(phase, {
    finishedAt: new Date().toISOString(),
    passed: check.passed,
  });
  if (result.timedOut)
    throw Error(
      `${name} timed out after ${timeoutMs / 60_000} minutes: ${[command, ...commandArgs].join(' ')}. See its verification log.`
    );
  throwIfCancelled(result.error);
  return { check, output };
}

function unchangedVerification() {
  return [
    git(snapshot, 'rev-parse', 'HEAD').trim() === report.revision,
    git(snapshot, 'write-tree').trim() === report.snapshot_tree,
    !git(snapshot, 'diff', '--name-only'),
    !git(snapshot, 'ls-files', '--others', '--exclude-standard'),
    git(root, 'rev-parse', 'HEAD').trim() === report.revision,
  ].every(Boolean);
}

function retainInterruption(first) {
  const path = join(reportDir, stamp + '-interrupted-affected.log');
  const bytes = [first.stdout, first.stderr, first.error].join('\n');
  writeReport(path, bytes);
  console.log(
    'Retrying affected compatibility once after a ' +
      Math.round(first.longestGapMs / 1000) +
      's heartbeat gap. Previous output: ' +
      path
  );
  return {
    path,
    sha256: hash(bytes),
    startedAt: first.startedAt,
    finishedAt: first.finishedAt,
    gapMs: first.longestGapMs,
  };
}

async function executeCheck(name, runnerArgs, env, execute) {
  const first = await dispatchCheck(name, runnerArgs, env, execute);
  if (name !== 'affected-compatibility') return first;
  return recoverInterruptedCheck(first, {
    signal: cancellation.signal,
    timeoutMs,
    unchanged: unchangedVerification,
    retain: retainInterruption,
    retry: execute,
  });
}

async function dispatchCheck(name, runnerArgs, env, execute) {
  if (name !== 'affected-compatibility' || !workChecks || firstFailure) return execute();
  const environment = { ...env };
  delete environment.TIMEY_FACTORY_LOCAL_RESULTS;
  const inputs = {
    head,
    base: report.base,
    tree: report.snapshot_tree,
    args,
    runnerArgs,
    timeoutMs,
    cpuCount,
    node: process.version,
    executable: process.execPath,
    verifier: import.meta.url,
    environment: Object.entries(environment).sort(),
  };
  return shareWorkCheck(reportDir, inputs, cancellation.signal, execute, () =>
    console.log('Sharing this affected compatibility run with another Work verifier.')
  );
}

function exportSource() {
  if (staged) {
    git(root, 'checkout-index', '--all', `--prefix=${snapshot}/`);
  } else {
    for (const name of git(root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z')
      .split('\0')
      .filter(Boolean)) {
      copySourceFile(name);
    }
  }
}

function copySourceFile(name) {
  const source = join(root, name),
    destination = join(snapshot, name);
  const entry = lstatSync(source, { throwIfNoEntry: false });
  if (!entry) return;
  mkdirSync(dirname(destination), { recursive: true });
  if (entry.isSymbolicLink()) symlinkSync(readlinkSync(source), destination);
  else cpSync(source, destination, { recursive: true, dereference: false });
}

const bin = (name) => join(firstFailure ? snapshot : root, 'node_modules', '.bin', name);

function exportDependencies(workspace = '') {
  const source = join(root, workspace, 'node_modules');
  const destination = join(snapshot, workspace, 'node_modules');
  if (firstFailure)
    cpSync(realpathSync(source), destination, {
      recursive: true,
      verbatimSymlinks: true,
      mode: constants.COPYFILE_FICLONE,
    });
  else symlinkSync(source, destination, 'dir');
}

function factoryVerificationCommand() {
  const factory = ['pnpm', 'run', 'test:factory'];
  return suite?.factoryShard ? ['env', 'TIMEY_FACTORY_TEST_SHARD=' + suite.factoryShard, ...factory] : factory;
}

function flowVerificationCommand() {
  const flow = [process.execPath, 'scripts/flow-browser.mjs'];
  if (suite?.flowPart) flow.push('--ci-part=' + suite.flowPart);
  return flow;
}

function verificationCommands() {
  const vitestCoverageArgs = coverageOutput
    ? [
        '--coverage.enabled',
        '--coverage.reportOnFailure',
        '--coverage.reporter=json',
        '--coverage.reportsDirectory=' + join(coverageOutput, 'vitest'),
      ]
    : [];
  const commands = {
    browser: [process.execPath, ...flowBrowserSmokeArgs],
    'flow-browser': flowVerificationCommand(),
    'timey-browser': [process.execPath, '--test', 'scripts/timey-factory-return.check.mjs'],
    factory: factoryVerificationCommand(),
    typecheck: [bin('tsc'), '--noEmit'],
    tests: [bin('vp'), 'test', 'run', ...ciTestArguments(collectTestResults, testResultOutput), ...vitestCoverageArgs],
    build: ['pnpm', 'run', 'build'],
  };
  const names = ciSuite
    ? suite.checks.filter((name) => name !== 'fallow')
    : [...(stackBrowserParts.length ? [] : ['browser']), ...localDeliveryChecks];
  return names.map((name) => [name, ...commands[name]]);
}

async function checkExecutionPreflight() {
  const preflight = { name: 'execution-preflight', startedAt: new Date().toISOString(), passed: false };
  report.phases.push(preflight);
  await listenerPreflight();
  if (coverageOutput) {
    mkdirSync(coverageOutput, { recursive: true });
    writeFileSync(
      join(coverageOutput, 'snapshot.json'),
      JSON.stringify({ root: realpathSync(snapshot), revision: head })
    );
  }
  Object.assign(preflight, { finishedAt: new Date().toISOString(), passed: true });
}

async function runVerificationChecks() {
  if (ciSuite !== 'early') await checkExecutionPreflight();
  if (bossCompatibility) return runParallelChecks(bossCompatibilityChecks);
  if (bossBrowserPreflight) return runBatchDeliveryChecks();
  return runDeliveryChecks();
}

async function runWorkMergeChecks() {
  const checks = workMergeChecks(report.changed_files);
  if (!checks.length) return;
  if (report.snapshot_tree !== git(root, 'rev-parse', 'HEAD^{tree}').trim())
    throw Error('Commit the Work candidate before running Merge compatibility checks.');
  await checkExecutionPreflight();
  await runParallelChecks(checks);
}

function parallelFactory(commands) {
  if (factoryWorkerLimit && commands[0]?.[0] === 'factory') return commands.shift();
}

async function runDeliveryChecks() {
  mkdirSync(testResultOutput, { recursive: true });
  const commands = verificationCommands().filter(([name, ...command]) => {
    const job = github?.suites?.[name];
    if (!job) return true;
    recordGithubSuite(name, command, job);
    return false;
  });
  const browsers = runStackBrowserParts();
  const factory = parallelFactory(commands);
  if (factory) {
    const [name, command, ...args] = factory;
    const environment = { TIMEY_FACTORY_TEST_CONCURRENCY: String(factoryWorkerLimit) };
    await finishChecks([browsers, run(name, command, args, { environment })]);
  } else {
    await browsers;
  }
  for (const [name, command, ...args] of commands)
    await run(name, command, args, { expectedCases: deliveryCases[name] });
}

async function runBatchDeliveryChecks() {
  await runBossBrowserPreflight();
  if (!failure) await runDeliveryChecks();
}

function savedRepair(name) {
  const record = prRepairRecordPath(name);
  const path = join(snapshot, record);
  return JSON.parse(readFileSync(existsSync(path) ? path : new URL('../' + record, import.meta.url), 'utf8'));
}

async function runBossBrowserPreflight() {
  const listeners = savedRepair(bossStartupRecord);
  const startup = listeners.expectedTests.find((name) => name.startsWith('Factory header '));
  await run(
    bossStartupCheck,
    process.execPath,
    [
      '--test',
      '--test-reporter=tap',
      '--test-reporter-destination=stdout',
      '--test-name-pattern=^' + startup + '$',
      'scripts/factory-header.check.mjs',
    ],
    { expectedCases: [startup], environment: { NODE_OPTIONS: '', NODE_TEST_CONTEXT: undefined } }
  );
  const pending = bossBrowserChecks.values();
  const lanes = Math.min(bossBrowserChecks.length, Math.max(1, Math.floor(cpuCount / 3)));
  await finishChecks(Array.from({ length: lanes }, () => runPreflightLane(pending)));
}

async function runPreflightLane(pending) {
  for (const [name, manifest, environment] of pending) {
    if (failure) break;
    const record = savedRepair(manifest);
    const [, ...args] = record.command;
    const expectedCases = args.map((arg) => flowBrowserScenarioNames[arg]).filter(Boolean);
    await run(name, process.execPath, args, {
      expectedCases,
      environment: { ...replayEnvironment(record.environment), ...environment },
    });
  }
}

async function runStackBrowserParts() {
  const pending = stackBrowserParts.values();
  const rejected = [];
  const lanes = cpuCount >= 6 ? 2 : 1;
  async function runLane() {
    for (const [name, part] of pending) {
      try {
        await run(name, process.execPath, ['scripts/flow-browser.mjs', '--ci-part=' + part]);
      } catch (error) {
        rejected.push(error);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(lanes, stackBrowserParts.length) }, runLane));
  if (rejected.length) throw rejected[0];
}

function runParallelChecks(checks) {
  return finishChecks(checks.map(([name, ...args]) => run(name, process.execPath, args)));
}

async function finishChecks(checks) {
  const outcomes = await Promise.allSettled(checks);
  const interrupted = outcomes.find(({ status }) => status === 'rejected');
  if (interrupted) throw interrupted.reason;
}

async function checkFormatting(base) {
  const names = git(snapshot, 'diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z', base)
    .split('\0')
    .filter(Boolean);
  const files = formattingFiles(snapshot, names);
  if (!report.changed_files.length) return;
  const { check, output } = files.length
    ? await run('format-changed', bin('vp'), ['fmt', '--check', ...formatArgs(files)])
    : await run('format-changed', process.execPath, [
        '-e',
        'console.log("No changed regular files require formatting.")',
      ]);
  if (!check.passed) throw Error(formattingFailure(output, check.log));
}

function formattingFailure(output, log) {
  if (output.includes('Format issues found in above '))
    return 'Fix changed-file formatting before continuing verification.';
  return output.trim() || `Formatter failed without diagnostic output. See ${log}`;
}

try {
  if (step && baseIndex < 0) throw Error('Step completion requires --base REF naming the start of the step.');
  const base = git(root, 'rev-parse', '--verify', `${baseIndex >= 0 ? args[baseIndex + 1] : 'HEAD'}^{commit}`).trim();
  report.base = base;
  if (writeFormat) {
    const changed = git(root, 'diff', '--name-only', '--diff-filter=ACMR', '-z', base);
    const untracked = git(root, 'ls-files', '--others', '--exclude-standard', '-z');
    const files = formattingFiles(root, (changed + untracked).split('\0').filter(Boolean));
    if (files.length) execFileSync(bin('vp'), ['fmt', ...formatArgs(files)], { cwd: root, stdio: 'inherit' });
  }
  report.phases.push({ name: 'snapshot', startedAt: new Date().toISOString() });
  execFileSync('git', ['clone', '--shared', '--no-checkout', '--quiet', root, snapshot], { env: isolatedEnv });
  if (pushing) git(snapshot, 'checkout', '--detach', head);
  else {
    git(snapshot, 'reset', '--mixed', head);
    exportSource();
  }
  const lockfile = 'pnpm-lock.yaml';
  const installedLock = join(root, lockfile);
  const snapshotLock = join(snapshot, lockfile);
  if (!existsSync(installedLock)) {
    throw Error(`Missing ${lockfile} in the checkout. Run pnpm install before verification.`);
  }
  if (!existsSync(snapshotLock)) {
    throw Error(`${lockfile} is not staged. Stage ${lockfile} so this commit matches the installed dependencies.`);
  }
  if (readFileSync(snapshotLock, 'utf8') !== readFileSync(installedLock, 'utf8')) {
    throw Error(
      'Snapshot lockfile differs from installed checkout. Install matching dependencies before verification.'
    );
  }
  const workspaces = workspacePackages(snapshot);
  dependencyPreflight(root, snapshot, workspaces);
  exportDependencies();
  // Workspace-local dependency versions must follow the exported source too.
  for (const workspace of workspaces)
    if (existsSync(join(root, workspace, 'node_modules'))) exportDependencies(workspace);
  if (!pushing) git(snapshot, 'add', '--all');
  report.snapshot_tree = git(snapshot, 'write-tree').trim();
  github = verifiedGithubTests();
  report.changed_files = git(snapshot, 'diff', '--cached', '--name-only', '-z', base).split('\0').filter(Boolean);
  git(snapshot, 'cat-file', '-e', base + '^{commit}');
  git(snapshot, 'cat-file', '-e', report.snapshot_tree + '^{tree}');
  Object.assign(report.phases.at(-1), { finishedAt: new Date().toISOString(), passed: true });
  if (!auditOnly && (!ciSuite || ciSuite === 'early')) await checkFormatting(base);
  if (workChecks && !auditOnly && needsFactoryImportPreflight(report.changed_files))
    await run('factory-installation-import', process.execPath, ['scripts/factory-installation-fixture.mjs']);
  if (failure) throw Error('Fix the copied Factory installation before running behavioral checks.');
  // Tests may substitute the pinned binary without changing node_modules.
  const fallowCommand = isolatedEnv.TIMEY_FALLOW_COMMAND || bin('fallow');
  const fallowArgs = ['audit', '--base', base, '--format', 'json'];
  // Each checkpoint uses a disposable export root; avoid stale cross-root
  // incremental cache warnings while retaining the full configured audit.
  if (fallowEnforced()) fallowArgs.push('--no-cache');
  if (report.changed_files.length === 0) fallowArgs.push('--gate', 'all');
  else fallowArgs.push(fallowAuditScope(report.changed_files));
  if (!ciSuite || ciSuite === 'early') {
    if (fallowEnforced()) await run('fallow', fallowCommand, fallowArgs);
    else recordSkippedFallow();
  }
  if (
    !auditOnly &&
    !ciSuite &&
    !bossCompatibility &&
    !checkpointOnly &&
    !failure &&
    report.changed_files.length &&
    prRepairPaths.some((path) => existsSync(join(snapshot, path)))
  )
    await runAffected(base);
  if (!auditOnly && !workChecks && !failure) await runVerificationChecks();
  if (!auditOnly && workMerge && !failure) await runWorkMergeChecks();
} catch (error) {
  failure = true;
  report.error = error.message;
  report.errorCode = error.code || 'VERIFICATION_FAILED';
  console.error(error.message);
} finally {
  process.off('SIGINT', cancel);
  process.off('SIGTERM', cancel);
  report.finishedAt = new Date().toISOString();
  if (ciSuite)
    publishCITestResults({
      configuration: suite.name,
      dir: testResultOutput,
      output: browserOutput,
      snapshot,
      reportDir,
    });
  if (localResults) {
    try {
      const browserRuns = [[join(browserOutput, 'flow'), suite?.flowPart]];
      for (const [name, part] of stackBrowserParts)
        browserRuns.push([join(browserOutputFor(browserOutput, name), 'flow'), part]);
      publishLocalFailures({ file: localResults, dir: testResultOutput, snapshot, browserRuns });
    } catch (error) {
      console.warn('Could not retain local test failures: ' + error.message);
    }
  }
  report.passed = !failure;
  writeReport(join(reportDir, `${stamp}-summary.json`), JSON.stringify(report, null, 2) + '\n');
  try {
    recordOutputs(root, generatedReports);
  } catch (error) {
    console.warn('Verification output remains protected. Could not save cleanup receipts: ' + error.message);
  }
  console.log('\nVerification summary: ' + join(reportDir, `${stamp}-summary.json`));
  rmSync(snapshot, { recursive: true, force: true });
}
process.exitCode = failure ? 1 : 0;
