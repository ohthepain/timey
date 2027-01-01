import { verificationPlan, validFile, scheduledChecks } from './verification-plan.mjs';
import { githubPass, retainGithubPass } from './github-test-coverage.mjs';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeRepairCommand } from '../verify-merge-checks.mjs';
import { repairIdentity, replayEnvironment } from '../verify-test-results.mjs';
import { hasNodeReporter, withoutNodeReporters } from '../node-test-reporter-options.mjs';
import { candidateBrowserTestPolicy } from './candidate-browser-scenarios.mjs';
import { readCompatibilityPlan, retainCompatibilityPlan } from './compatibility-repair-plan.mjs';
import { digest, git, requireThat, writeJson } from './common.mjs';
import { browserFailure, runFocusedBrowser } from './flow-browser-evidence.mjs';
import { affectedCIRecords } from './flow-ci-preflight.mjs';
import { commandLogError, focusedCheckDiagnostic } from './flow-command-error.mjs';
import { observedFocusedPasses } from './flow-failed-test-replay.mjs';
import { replayContext, focusedReplayKey, focusedTestFiles, focusedTestOutput } from './flow-focused-evidence.mjs';
import { reuseStandalone, standaloneNodeFile } from './focused-node-reuse.mjs';
import { repairableBlocker } from './strategy-repair.mjs';

function installedCheck(name) {
  const { record, plan } = readCompatibilityPlan('.github/pr-repair-tests/' + name + '.json');
  return { ...record, plan };
}

const runningAction = installedCheck('flow-running-action-output');
const classicDelivery = installedCheck('flow-classic-delivery-retirement');
const hierarchy = installedCheck('flow-master-hierarchy');
const sidebar = installedCheck('flow-sidebar-labels');
const discussionSkills = installedCheck('temporary-discussion-skills');
const blockModels = installedCheck('flow-block-models');

const surfaces = [
  {
    paths: [
      'scripts/factory-ui/index.html',
      'scripts/factory-ui/http.mjs',
      'scripts/factory-ui/project-issues.html',
      'scripts/factory-ui/project-issues.css',
      'scripts/factory-ui/server-control.mjs',
      'scripts/factory-ui/server-control-ui.js',
      'scripts/factory-ui/stores/classic-operation.mjs',
      'scripts/factory-server-control.check.mjs',
      'scripts/issue-delivery.check.mjs',
    ],
    checks: [
      runningAction,
      classicDelivery,
      hierarchy,
      sidebar,
      {
        ...sidebar,
        name: sidebar.name + ' after Interface State',
        command: [...sidebar.command.slice(0, -1), '--interface-state', sidebar.command.at(-1)],
      },
    ],
  },
  {
    paths: [
      'scripts/factory-ui/project-discuss-provider.mjs',
      'scripts/factory-ui/project-discuss-tools.mjs',
      'scripts/factory-ui/project-discuss.mjs',
      'scripts/factory-discussion.check.mjs',
    ],
    checks: [discussionSkills],
  },
  {
    paths: [
      'scripts/factory-ui/flow.html',
      'scripts/factory-ui/flow.css',
      'scripts/factory-ui/stores/project-stores.mjs',
      'scripts/flow-browser-block-models.mjs',
    ],
    checks: [blockModels],
  },
];

const listenerPaths = [
  '.github/pr-repair-tests/flow-running-action-output.json',
  '.github/pr-repair-tests/flow-controls-store-outage.json',
  '.github/pr-repair-tests/flow-classic-delivery-retirement.json',
  '.github/pr-repair-tests/flow-master-hierarchy.json',
  '.github/pr-repair-tests/flow-sidebar-labels.json',
  '.github/pr-repair-tests/temporary-discussion-skills.json',
  '.github/pr-repair-tests/flow-block-models.json',
  'scripts/factory-ui.mjs',
  'scripts/factory-ui/http.mjs',
  'scripts/factory-ui/service.mjs',
  'scripts/factory-ui/runtime.mjs',
  'scripts/factory-ui/ui-source.mjs',
  'scripts/factory-ui/restart-process.mjs',
  'scripts/factory-ui/flow-compatibility.mjs',
  'scripts/factory-ui/flow-executor.mjs',
  'scripts/factory-ui/flow-merge.mjs',
  'scripts/factory-ui/heap-crash.mjs',
  'scripts/git-fixture.mjs',
];

const deploymentPaths = [
  ...listenerPaths,
  'scripts/factory-deploy-transport.mjs',
  'scripts/factory-deploy-readiness.mjs',
  'scripts/factory-workflow-fixture.mjs',
  'factory/system/flow/',
  '.agents/skills/issues/scripts/human-input.mjs',
  '.agents/skills/issues/scripts/human-input-version.json',
];

const repairSurfaces = [
  {
    manifest: 'factory-deploy-startup',
    paths: [
      ...deploymentPaths,
      'scripts/factory-deploy.check.mjs',
      'scripts/factory-deploy.mjs',
      'scripts/factory-ui/deployment.mjs',
      'scripts/verify-process.mjs',
    ],
  },
  {
    manifest: 'factory-refresh-startup',
    paths: ['scripts/factory-refresh.check.mjs', 'scripts/factory-ui/flow.html', 'scripts/factory-ui/flow-ui.js'],
  },
  {
    manifest: 'factory-restart-startup',
    paths: [...deploymentPaths, 'scripts/factory-restart.check.mjs', 'scripts/factory-restart.mjs'],
  },
  {
    manifest: 'factory-server-control-startup',
    paths: [
      ...listenerPaths,
      'scripts/factory-server-control.check.mjs',
      'scripts/factory-test-service.mjs',
      'scripts/factory-ui/server-action.mjs',
      'scripts/factory-ui/server-control.mjs',
    ],
  },
  {
    manifest: 'flow-browser-retro-report',
    paths: [
      'scripts/browser-scenario-policy.mjs',
      'scripts/flow-browser.mjs',
      'scripts/flow-browser-fixture.mjs',
      'scripts/flow-browser-routes.mjs',
      'scripts/flow-browser-scenario-fixture.mjs',
      'scripts/flow-browser-retro-report.mjs',
      'scripts/factory-ui/flow.html',
      'scripts/factory-ui/flow-ui.js',
      'scripts/factory-ui/flow.css',
      'scripts/factory-ui/issue-closure-ui.js',
      'scripts/factory-ui/project-reports-ui.js',
      'scripts/factory-ui/project-reports.css',
      'scripts/factory-ui/flow-service.mjs',
      'scripts/factory-ui/flow-executor.mjs',
      'scripts/factory-ui/flow-closure.mjs',
      'scripts/factory-ui/flow-group-closure.mjs',
      'scripts/factory-ui/flow-retro.mjs',
      'scripts/factory-ui/flow-retro-report.mjs',
      'scripts/factory-ui/strategy-closure.mjs',
      'scripts/factory-ui/issue-cleanup.mjs',
      'scripts/factory-ui/issue-report-storage.mjs',
      'scripts/factory-ui/project-settings.mjs',
      'factory/system/flow/blocks/cleanup.md',
      'factory/system/flow/blocks/retro.md',
    ],
  },
].map(({ manifest, paths }) => {
  const path = `.github/pr-repair-tests/${manifest}.json`;
  return { path, paths: [path, ...paths] };
});

function matchesChangedPath(changedPaths, paths) {
  return paths.some((path) =>
    path.endsWith('/') ? [...changedPaths].some((changed) => changed.startsWith(path)) : changedPaths.has(path)
  );
}

function changedPathsBetween(checkout, from, to) {
  return git(checkout, 'diff', '--name-only', '--no-renames', '-z', from, to).split('\0').filter(Boolean);
}

function namedNodeCases(args) {
  const patterns = args.filter((arg) => arg.startsWith('--test-name-pattern='));
  requireThat(patterns.length === 1, 'Expected one anchored Node test name pattern.');
  const pattern = /^--test-name-pattern=\^(?:\(\?:(.+)\)|([^|]+))\$/.exec(patterns[0]);
  requireThat(pattern, 'Expected literal Node test names in an anchored pattern.');
  const cases = (pattern[1] ?? pattern[2]).split('|');
  requireThat(
    cases.every((name) => name.trim() && !/[\\^$.*+?()[\]{}]/.test(name)),
    'Expected literal Node test names in the saved test name pattern.'
  );
  return cases;
}

export function readRepairCheck(
  checkout,
  head,
  manifest,
  { record, plan } = readCompatibilityPlan(manifest, checkout, head)
) {
  requireThat(
    typeof record.name === 'string' && /^[^\r\n]*\S[^\r\n]*$/.test(record.name),
    `${manifest} must declare a single-line check name.`
  );
  const command = normalizeRepairCommand(record, candidateBrowserTestPolicy(checkout, head));
  const [, script, ...args] = command;
  const check = {
    name: record.name,
    plan,
    source: record.source,
    command,
    environment: replayEnvironment(record.environment),
    timeoutMs: record.timeoutMs,
  };
  if (script !== '--test') return check;
  return { ...check, expectedCases: expectedNodeCases(record, args) };
}

function expectedNodeCases(record, args) {
  if (!args.some((arg) => arg.startsWith('--test-name-pattern='))) return;
  const cases = record.expectedTests ?? namedNodeCases(args);
  requireThat(Array.isArray(cases) && cases.length, 'Declare the expected Node cases.');
  requireThat(cases.every(validCaseName), 'Declare each expected Node case on a single line.');
  return cases;
}

function validCaseName(name) {
  return typeof name === 'string' && name.trim() && !/[\r\n]/.test(name);
}

function selectedRepairChecks(checkout, head, changedPaths) {
  const selected = repairSurfaces.filter(({ paths }) => matchesChangedPath(changedPaths, paths));
  if (!selected.length) return [];
  const manifests = selected.map(({ path }) => path);
  return git(checkout, 'ls-tree', '--name-only', '-z', head, '--', ...manifests)
    .split('\0')
    .filter(Boolean)
    .map((manifest) => readRepairCheck(checkout, head, manifest));
}

export function compatibilityChecks(checkout, originalHead, comparison) {
  const { head, target, jobs = [] } = comparison;
  const fork = git(checkout, 'merge-base', originalHead, target);
  const changedPaths = new Set([
    ...changedPathsBetween(checkout, target, head),
    ...changedPathsBetween(checkout, fork, target),
  ]);
  const existing = surfaces
    .filter(({ paths }) => matchesChangedPath(changedPaths, paths))
    .flatMap(({ checks }) => checks);
  const { snapshot, checks } = affectedCIRecords(checkout, comparison, [...changedPaths], jobs);
  const retained = checks.map((input) => readRepairCheck(checkout, head, input.path, input));
  if (comparison.shared) retained.sort((a, b) => Number(Boolean(b.expectedCases)) - Number(Boolean(a.expectedCases)));
  const standalone = standaloneChecks(checkout, changedPaths);
  const planned = [
    snapshot,
    ...retained,
    ...standalone,
    ...existing,
    ...selectedRepairChecks(checkout, head, changedPaths),
  ].filter(Boolean);
  const unique = new Map();
  for (const check of planned) {
    const command = repairIdentity(check);
    if (!unique.has(command)) unique.set(command, check);
  }
  return [...unique.values()];
}

function standaloneChecks(checkout, changedPaths) {
  return [...changedPaths]
    .filter(standaloneNodeFile)
    .filter((path) => existsSync(join(checkout, path)))
    .map((path) => ({ name: path, command: ['node', '--test', path] }));
}

function compatibilityBrowserReasons(result) {
  const { scenario, assertion } = browserFailure(result);
  const diagnostic = assertion ?? (result.log && commandLogError(result.log.path).original);
  return [scenario, diagnostic].filter(Boolean);
}

async function runCompatibilityBrowser(ctx, workspace, folder, candidate, record, execute) {
  const result = await runFocusedBrowser(ctx, workspace, folder, candidate, record.command, execute, record);
  return {
    ...result,
    ...record,
    passed: result.exit === 0,
    reasons: result.exit ? compatibilityBrowserReasons(result) : [],
    log: result.log?.path,
    files: [result.log, result.results, ...result.files].filter(Boolean),
  };
}

function nodeCaseReason(expectedCases, output) {
  const passed = observedFocusedPasses(output);
  const missing = expectedCases.filter((test) => !passed.has(test));
  if (missing.length) return 'Node test output did not confirm passing cases: ' + missing.join(', ');
}

function nodeOutputReason({ name, expectedCases, command }, output) {
  if (expectedCases) return nodeCaseReason(expectedCases, output);
  if (command[2]?.startsWith('--test-name-pattern=') && !output.includes(name)) {
    return 'The Node test output did not include the named test.';
  }
}

function compatibilityNodeEnvironment(args, expectedCases) {
  const env = { NODE_TEST_CONTEXT: undefined };
  if (args.includes('--ci-suite')) return { ...env, TIMEY_FALLOW_ENFORCE: '1', TIMEY_FALLOW_WARNINGS: 'error' };
  if (expectedCases && process.env.NODE_OPTIONS) env.NODE_OPTIONS = withoutNodeReporters(process.env.NODE_OPTIONS);
  return env;
}

function compatibilityNodeArgs(args, { expectedCases, environment = {} }) {
  return expectedCases && !hasNodeReporter(args, environment.NODE_OPTIONS)
    ? ['--test', '--test-reporter=tap', '--test-reporter-destination=stdout', ...args.slice(1)]
    : args;
}

const checkpointPhases = {
  'format-changed': 'changed-file formatting',
  'factory-installation-import': 'Factory installation import preflight',
  fallow: 'Fallow',
  'affected-compatibility': 'affected compatibility',
};
const checkpointMarker =
  /^(START|PASS|FAIL) (format-changed|factory-installation-import|fallow|affected-compatibility): /gm;

function activeCheckpointPhase(output) {
  let phase;
  for (const [, status, name] of output.matchAll(checkpointMarker)) {
    phase = phaseAfterMarker(phase, status, name);
  }
  return checkpointPhases[phase];
}

function phaseAfterMarker(phase, status, name) {
  if ((phase ?? name) !== name) return phase;
  return status === 'PASS' ? undefined : name;
}

function interruptedCheckpoint(output, { exitCode, terminationSignal }) {
  return terminationSignal || exitCode === 124 || /^Verification cancelled\./m.test(output);
}

function checkpointFailure(output, error) {
  const phase = activeCheckpointPhase(output);
  const outcome = interruptedCheckpoint(output, error) ? 'was interrupted' : 'failed';
  return `Work checkpoint${phase ? ' phase ' + phase : ''} ${outcome}.`;
}

function isWorkCheckpoint([, script, mode]) {
  return script === 'scripts/verify.mjs' && mode === '--work-checks';
}

function compatibilityExit(error, record) {
  if (Number.isInteger(error.exitCode)) return error;
  if (error.terminationSignal && isWorkCheckpoint(record.command)) return error;
  throw error;
}

export async function runCompatibilityNode(ctx, workspace, folder, record, execute) {
  const [command, ...args] = record.command;
  const log = join(folder, 'check.log');
  const files = join(folder, 'files');
  writeFileSync(log, '', { mode: 0o600 });
  const error = await execute({
    command,
    args: compatibilityNodeArgs(args, record),
    cwd: workspace.checkout,
    log,
    signal: ctx.signal,
    onProgress: ctx.onProgress,
    timeoutMs: record.timeoutMs,
    environment: {
      ...compatibilityNodeEnvironment(args, record.expectedCases),
      ...record.environment,
      ...focusedTestOutput(files),
    },
  }).then(
    () => null,
    (error) => {
      if (ctx.signal.aborted) throw error;
      return compatibilityExit(error, record);
    }
  );
  return compatibilityNodeResult(record, log, files, error);
}

function compatibilityNodeResult(record, log, files, error) {
  const output = readFileSync(log, 'utf8');
  const diagnostic = error ? focusedCheckDiagnostic(record.command, error.exitCode, log) : {};
  const reasons = error
    ? compatibilityFailureReasons(record, diagnostic.original, output, error)
    : [nodeOutputReason(record, output)].filter(Boolean);
  return {
    ...record,
    operationCode: diagnostic.operationCode,
    exit: error ? error.exitCode : 0,
    passed: !reasons.length,
    log,
    reasons,
    files: [{ path: log, sha256: digest(output), label: record.name }, ...focusedTestFiles(files)],
  };
}

function compatibilityFailureReasons(record, original, output, error) {
  const diagnostic = original || `Node check exited with ${error.exitCode}.`;
  if (!isWorkCheckpoint(record.command)) return [diagnostic];
  return [checkpointFailure(output, error), diagnostic];
}

function runCompatibilityCheck(ctx, workspace, folder, candidate, record, execute, comparison, plan) {
  const reused =
    !plan &&
    hasFocused(comparison) &&
    reuseStandalone(replayContext(ctx, workspace.checkout), candidate, comparison, record);
  if (reused) {
    ctx.onProgress('Reusing focused result for ' + record.name + '\n', true);
    return reused;
  }
  ctx.onProgress('Running ' + record.name + '\n', true);
  return runLocalCompatibilityCheck(ctx, workspace, folder, candidate, record, execute);
}

function runLocalCompatibilityCheck(ctx, workspace, folder, candidate, record, execute) {
  if (record.command[1] === 'scripts/flow-browser.mjs') {
    return runCompatibilityBrowser(ctx, workspace, folder, candidate, record, execute);
  }
  return workspace.repairPass?.(record, candidate) ?? runCompatibilityNode(ctx, workspace, folder, record, execute);
}

function compatibilityResult(check, candidate, directory, plan, started) {
  return {
    ...check,
    candidate,
    repairPlan: plan && retainCompatibilityPlan(directory, candidate, plan),
    sha256: check.files.find((file) => file.path === check.log)?.sha256,
    runtimeMs: Math.round(performance.now() - started),
  };
}

function browserResponses(file) {
  const log = readFileSync(file.path, 'utf8');
  try {
    const responses = JSON.parse(log)?.responses;
    return Array.isArray(responses) ? responses.filter(Boolean) : [];
  } catch {
    return [];
  }
}

function diskExhausted(attempt) {
  const diskError = /\bENOSPC: no space left on device\b/i;
  if (attempt.log && diskError.test(readFileSync(attempt.log, 'utf8'))) return true;
  const browserLog = attempt.files.find(({ label }) => label === 'browser.log.json');
  if (!browserLog) return false;
  const { scenario } = browserFailure(attempt);
  return browserResponses(browserLog).some(
    (response) =>
      response.status >= 400 &&
      (!scenario || [scenario, null, undefined].includes(response.scenario)) &&
      /\bENOSPC\b/.test(response.body)
  );
}

function lastFailure(checks) {
  return checks.findLast((check) => !check.passed);
}

function compatibilityReport(folder, report, evidence) {
  const attempt = lastFailure(report.checks);
  if (attempt && diskExhausted(attempt)) {
    attempt.operationCode = 'ENOSPC';
    attempt.reasons.unshift('The runner ran out of disk space (ENOSPC). Free space and retry the check.');
  }
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'preflight.json');
  writeJson(path, report);
  const file = {
    key: 'compatibility',
    path,
    sha256: digest(readFileSync(path)),
    label: 'Focused compatibility checks',
  };
  const artifacts = [...evidence, file];
  if (!attempt) return artifacts;
  throw compatibilityFailure(attempt, artifacts, path);
}

function compatibilityFailure({ name, command, reasons, log, operationCode }, artifacts, path) {
  if (operationCode) {
    return Object.assign(Error([...reasons, name, command.join(' ')].join('\n')), {
      code: operationCode,
      evidence: artifacts,
    });
  }
  const failure = repairableBlocker(
    'ci-failure',
    [
      'Failed compatibility check ' + name,
      command.join(' '),
      ...reasons,
      ...(isWorkCheckpoint(command) ? [`[Retained replay log](${log})`] : []),
    ].join('\n'),
    artifacts
  );
  failure.verificationFailure = { summaries: [path] };
  failure.skipFocusedReplay = true;
  return failure;
}

function stopCompatibility(shared, checks, next) {
  const failed = lastFailure(checks);
  if (!failed) return false;
  if (![shared, failed.expectedCases, next?.expectedCases].every(Boolean)) return true;
  return diskExhausted(failed);
}

function hostedCheck(ctx, directory, pass, record) {
  const file = retainGithubPass(ctx, join(directory, 'github.json'), pass);
  return { ...record, github: pass, passed: true, exit: 0, reasons: [], log: file.path, files: [file] };
}

function preparedCheck(workspace, record) {
  const check = workspace.preparedChecks?.get(repairIdentity(record));
  if (!check?.passed) return;
  if ([check.files.length, check.files.every(validFile)].every(Boolean)) return check;
}

function stageCheck(ctx, workspace, record, result) {
  const key = repairIdentity(record);
  workspace.checkHistory?.set(key, { passed: result.passed, runtimeMs: result.runtimeMs });
  if (workspace.localOnly) workspace.preparedChecks.set(key, result);
  ctx.stageEvidence?.(result.files);
  return result;
}

function selectedChecks(workspace, planned) {
  if (!workspace.localOnly) return planned;
  const early = planned.filter(workspace.localOnly).filter((check) => !pendingStandalone(workspace, check));
  return includeAffected(early, workspace);
}

function pendingStandalone({ pendingFocused }, check) {
  const { command } = check;
  return [
    !check.plan,
    command.length === 3,
    standaloneNodeFile(command[2]),
    pendingFocused?.has(focusedReplayKey(check)),
  ].every(Boolean);
}

function includeAffected(early, workspace) {
  const unique = new Map(early.map((check) => [repairIdentity(check), check]));
  for (const check of workspace.localOnly.affected ?? []) {
    const existing = unique.get(repairIdentity(check));
    unique.set(repairIdentity(check), { ...(existing ?? check), estimatedSeconds: check.estimatedSeconds });
  }
  return scheduledChecks([...unique.values()], workspace.checkHistory, workspace.verificationPlan);
}

export async function runMergeCompatibility(ctx, workspace, folder, originalHead, comparison, execute) {
  const planned = compatibilityChecks(workspace.checkout, originalHead, comparison);
  const records = selectedChecks(workspace, planned);
  const candidate = { head: comparison.head, tree: git(workspace.checkout, 'rev-parse', comparison.head + '^{tree}') };
  const target = comparison.target;
  const schedule =
    workspace.verificationPlan ??
    verificationPlan(
      { ...candidate, target },
      candidateBrowserTestPolicy(workspace.checkout, candidate.head),
      comparison.shared ? undefined : 1
    );
  const run = async ({ plan, ...record }, index) => {
    const saved = preparedCheck(workspace, record);
    if (saved) return saved;
    const directory = join(folder, String(index + 1));
    const pass = githubPass(workspace.githubCoverage, { ...candidate, target }, record);
    mkdirSync(directory, { recursive: true });
    const started = performance.now();
    const check = pass
      ? hostedCheck(ctx, directory, pass, record)
      : await runCompatibilityCheck(
          ctx,
          { ...workspace, verificationPlan: schedule, verificationTarget: target },
          directory,
          candidate,
          record,
          execute,
          comparison,
          plan
        );
    const result = compatibilityResult(check, candidate, directory, plan, started);
    return stageCheck(ctx, workspace, record, result);
  };
  const checks = await schedule.run(
    records,
    workspace.scheduleSignal ?? ctx.signal,
    run,
    (check, next) => stopCompatibility(comparison.shared, [check], next),
    workspace.pendingPool
  );
  const report = { candidate, target, originalHead, jobs: comparison.jobs, checks };
  return finishCompatibility(
    folder,
    report,
    checks.flatMap((check) => check.files)
  );
}

function finishCompatibility(folder, report, evidence) {
  return report.checks.length ? compatibilityReport(folder, report, evidence) : [];
}

function hasFocused(comparison) {
  return comparison.focused?.length;
}
