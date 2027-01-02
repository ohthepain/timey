import { recordOutputs } from './cleanup-output.mjs';
import { retainBrowserResultAttachments, retainProofAttachments } from './close-delivery-record.mjs';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { digest, git, requireThat, writeJson } from './common.mjs';
import { normalizeRepairCommand } from '../verify-merge-checks.mjs';
import { browserFixtureArgs, replayEnvironment } from '../verify-test-results.mjs';
import { ensureWorkDependencies } from './flow-verification.mjs';
import { upstreamBlocks } from './flow-block-data.mjs';
import { candidateBrowserTestPolicy } from './candidate-browser-scenarios.mjs';
import { applicableFocusedCommands, flowBrowserCommand, focusedEnvironment } from './flow-focused-evidence.mjs';
import { currentGroupAttempts, retainedGroupAttempt } from './flow-group-proof.mjs';

function browserWorkAttempts(ctx) {
  return upstreamBlocks(ctx.block, ctx.flow.blocks)
    .filter(({ kind }) => kind === 'work')
    .flatMap(currentGroupAttempts)
    .filter((attempt) => attempt?.status === 'completed');
}

export function candidateBrowserCommands(ctx, workspace, head, exact) {
  const commands = browserWorkAttempts(ctx)
    .flatMap(({ result }) => result?.focusedTests ?? [])
    .filter(flowBrowserCommand);
  const available = applicableFocusedCommands(workspace.checkout, head, commands);
  if (exact) return [...new Map(available.map((command) => [JSON.stringify(command), command])).values()];
  const folderControls = ['--capture-folder-issue', '--folder-workspace-grouping'];
  if (available.some((command) => folderControls.some((flag) => command.includes(flag)))) {
    available.push(
      ...folderControls.flatMap((flag) =>
        applicableFocusedCommands(workspace.checkout, head, [['node', 'scripts/flow-browser.mjs', flag]])
      )
    );
  }
  const selectors = [...new Set(available.flatMap(browserSelections))];
  return selectors.length ? [['node', 'scripts/flow-browser.mjs', ...selectors]] : [];
}

function retainedFile(path, label) {
  return { path, sha256: digest(readFileSync(path)), label };
}

function browserFiles(output) {
  return readdirSync(output, { withFileTypes: true })
    .filter(({ name }) => name.endsWith('.png') || (name.endsWith('.json') && name !== 'results.json'))
    .filter((entry) => entry.isFile())
    .map(({ name }) => ({ name, sha256: digest(readFileSync(join(output, name))) }));
}

function copyBrowserFiles(output, entries, folder) {
  return (entries ?? []).map(({ name, sha256 }) => {
    requireThat(
      /^[\w.-]+\.(?:png|json)$/.test(name) ||
        /^close-proof-[\w-]+\.log$/.test(name) ||
        /^[a-f0-9]{64}(?:\.[\w-]{1,10})?$/.test(name) ||
        name === 'trace.zip',
      'Invalid browser evidence filename.'
    );
    const source = join(output, name);
    requireThat(lstatSync(source).isFile(), 'Browser evidence must be a regular file.');
    const path = join(folder, name);
    copyFileSync(source, path);
    const file = retainedFile(path, name);
    requireThat(file.sha256 === sha256, 'Browser evidence changed after the check.');
    return file;
  });
}

function requireBrowserCandidate(workspace, candidate, result) {
  requireThat(result?.revision === candidate.head, 'Browser results belong to a different candidate commit.');
  requireThat(!result.tree || result.tree === candidate.tree, 'Browser results belong to a different candidate tree.');
  requireThat(result.clean !== false, 'The browser check ran with uncommitted source.');
  requireThat(git(workspace.checkout, 'rev-parse', 'HEAD') === candidate.head, 'The browser check changed HEAD.');
  requireThat(
    !git(workspace.checkout, 'status', '--porcelain', '--untracked-files=all'),
    'The browser check left uncommitted source.'
  );
}

function collectBrowserResult(workspace, folder, candidate, output) {
  const source = join(output, 'results.json');
  if (!existsSync(source)) return {};
  const data = JSON.parse(readFileSync(source, 'utf8'));
  requireBrowserCandidate(workspace, candidate, data.candidate);
  const path = join(folder, 'results.json');
  copyFileSync(source, path);
  const results = retainedFile(path, 'Focused browser results');
  const files = data.attachmentIndex
    ? retainedBrowserFiles(workspace.checkout, results, source, data.files, output, folder)
    : retainLegacyBrowserFiles(workspace, folder, { data, output, source, results });
  recordOutputs(
    workspace.checkout,
    [results, ...files.filter((file) => !file.archived)].map(({ path, sha256 }) => ({
      path: join(output, basename(path)),
      retained: path,
      sha256,
    }))
  );
  return {
    scenarios: data.results,
    runner: data.runner,
    failure: data.failure,
    firstUnexpectedResponse: data.firstUnexpectedResponse,
    results,
    files,
  };
}

function retainedBrowserFiles(checkout, results, source, files = [], output, folder) {
  const attachments = retainBrowserResultAttachments(results, source, checkout).map((file) => ({
    ...file,
    label: basename(file.path),
  }));
  const tutorials = files.filter(({ name }) => /^tutorial-.*\.json$/.test(name));
  return [...attachments, ...copyBrowserFiles(output, tutorials, folder)];
}

function retainLegacyBrowserFiles(workspace, folder, { data, output, source, results }) {
  const files = copyBrowserFiles(output, data.files ?? browserFiles(output), folder);
  results.attachmentIndex = retainProofAttachments(
    workspace.checkout,
    output,
    folder,
    'browser-attachments.json',
    data,
    { parent: source, output }
  );
  return files.map((file) => ({ ...file, archived: Boolean(results.attachmentIndex) }));
}

function commandExit(signal, error) {
  if (!Number.isInteger(error.exitCode) || signal.aborted) throw error;
  return error.exitCode;
}

export async function runFocusedBrowser(ctx, workspace, folder, candidate, command, execute, record = {}) {
  const run = () => executeBrowser(ctx, workspace, folder, candidate, command, execute, record);
  if (record.ordered) return run();
  if (!workspace.verificationPlan?.matches({ ...candidate, target: workspace.verificationTarget })) return run();
  const result = await workspace.verificationPlan.browser({ ...record, command }, run);
  if (result.reusedFrom) ctx.onProgress('Reusing verified browser results for ' + command.join(' ') + '\n', true);
  return result;
}

async function executeBrowser(ctx, workspace, folder, candidate, [command, ...args], execute, record) {
  const log = join(folder, 'focused-browser.log');
  const output = join(workspace.checkout, '.issues/evidence', 'flow-browser-' + randomUUID());
  const environment = replayEnvironment(record.environment);
  const runnerArgs = browserFixtureArgs(args, environment);
  const exit = await execute({
    command,
    args: runnerArgs,
    cwd: workspace.checkout,
    log,
    signal: ctx.signal,
    onProgress: ctx.onProgress,
    factoryVerification: true,
    timeoutMs: record.timeoutMs,
    environment: {
      ...environment,
      TIMEY_FLOW_BROWSER_OUTPUT: output,
      TIMEY_FOCUSED_TEST_OUTPUT: output,
      TIMEY_FLOW_BROWSER_TRACE: '1',
    },
  }).then(
    () => 0,
    (error) => commandExit(ctx.signal, error)
  );
  const browser = collectBrowserResult(workspace, folder, candidate, output);
  requireThat(exit || browser.results, 'The focused browser command returned no candidate results.');
  return {
    candidate,
    command: [command, ...args],
    runnerCommand: [command, ...runnerArgs],
    runnerEnvironment: environment,
    timeoutMs: record.timeoutMs,
    environment: { ...focusedEnvironment, kind: 'browser-fixture', runner: browser.runner },
    exit,
    log: existsSync(log) ? retainedFile(log, 'Focused browser command output') : undefined,
    files: [],
    ...browser,
  };
}

const heapReplay = '.github/pr-repair-tests/flow-inbox-drag-after-heap.json';
const sharedBrowserFixture = /^scripts\/flow-browser-(?:fixture|routes|scenario-fixture)\.mjs$/;
const browserStateChange = String.raw`\.clock\.|\.(route|unroute|addInitScript|setDefaultTimeout|setViewportSize|bringToFront)\(|page\.(on|off)\(`;

function publicationBrowserCommands(workspace, candidate, policy) {
  const { checkout } = workspace;
  const diff = (pattern) =>
    git(checkout, 'diff', '--name-only', '-z', ...pattern, candidate.base, candidate.head)
      .split('\0')
      .filter(Boolean);
  const changed = diff([]);
  const stateChanges = diff(['-G', browserStateChange]).filter((path) => /^scripts\/flow-browser.*\.mjs$/.test(path));
  const browser = [...changed.filter((path) => sharedBrowserFixture.test(path)), ...stateChanges];
  const heap = heapBrowserRecord(checkout, candidate.head, changed);
  return [heap, ...sharedBrowserRecords(browser, policy)].filter(Boolean);
}

function heapBrowserRecord(checkout, head, changed) {
  if (!changed.includes(heapReplay) && !changed.includes('scripts/flow-browser-server-heap.mjs')) return;
  const saved = existsSync(join(checkout, heapReplay))
    ? git(checkout, 'show', `${head}:${heapReplay}`)
    : readFileSync(new URL('../../' + heapReplay, import.meta.url), 'utf8');
  return { ...JSON.parse(saved), heap: true };
}

const browserModuleSelectors = {
  'actions-menu': '--actions-menu',
  activity: '--activity-indicators',
  'boss-chat': '--boss-conversation',
  'chat-calendar': '--issue-discuss',
  'inbox-status': '--inbox-execution-status',
  inbox: '--inbox-flow',
  'issue-folders': '--folder-workspace-grouping',
  'project-night-fixture': '--project-night',
  'provider-settings': '--ai-providers',
};

function sharedBrowserRecords(browser, policy) {
  const selectors = browser
    .filter((path) => path !== 'scripts/flow-browser-server-heap.mjs')
    .map(browserStateSelector)
    .filter(policy.isSelector);
  return [...new Set(selectors)].map((selector) => ({
    command: ['node', 'scripts/flow-browser.mjs', selector, '--animation-frames'],
    timeoutMs: 120_000,
  }));
}

function browserStateSelector(path) {
  if (path === 'scripts/flow-browser.mjs') return '--block-inspection';
  if (sharedBrowserFixture.test(path)) return '--workspace-open';
  const module = path.replace(/^scripts\/flow-browser-/, '').replace(/\.mjs$/, '');
  return browserModuleSelectors[module] ?? '--' + module;
}

function publicationBrowserCommand(record, policy) {
  if (!record.heap) return normalizeRepairCommand(record, policy);
  // The saved heap sequence predates registration of the middle selector.
  return normalizeRepairCommand(record, {
    ...policy,
    isSelector: (flag) => flag === '--project-investigate' || policy.isSelector(flag),
  });
}

function requiredPublicationRecords(workspace, candidate, policy, required) {
  for (const record of publicationBrowserCommands(workspace, candidate, policy))
    required.set(JSON.stringify(record.command), record);
  return [...required.values()];
}

export async function prePublishBrowserEvidence(ctx, workspace, candidate, folder, execute, required) {
  const policy = candidateBrowserTestPolicy(workspace.checkout, candidate.head);
  const records = requiredPublicationRecords(workspace, candidate, policy, required);
  if (!records.length) return [];
  await ensureWorkDependencies(ctx, workspace.checkout, folder, execute);
  const evidence = [];
  for (const [index, record] of records.entries()) {
    const directory = join(folder, 'pre-publish-browser-' + (index + 1));
    mkdirSync(directory, { recursive: true });
    const command = publicationBrowserCommand(record, policy);
    const result = await runFocusedBrowser(ctx, workspace, directory, candidate, command, execute, record);
    const failure = retainPublicationBrowserResult(directory, result, policy, evidence);
    if (failure)
      throw Object.assign(Error('Pre-publish browser replay failed: ' + failure), {
        evidence,
        code: 'ci-failure',
        failedRevision: candidate.head,
        retainedChecks: [
          { name: 'focused-browser', command, log: result.log, exit: result.exit, timeoutMs: record.timeoutMs },
        ],
      });
  }
  return evidence;
}

function retainPublicationBrowserResult(directory, result, policy, evidence) {
  const selectedCases = [...new Set(result.command.filter(policy.isSelector).map(policy.scenarioName))];
  const observed = new Set((result.scenarios ?? []).filter(({ passed }) => passed).map(({ name }) => name));
  const missing = selectedCases.filter((name) => !observed.has(name));
  const path = join(directory, 'pre-publish.json');
  const passed = result.exit === 0 && !missing.length;
  writeJson(path, { ...result, selectedCases, missing, passed });
  evidence.push(
    ...[retainedFile(path, 'Pre-publish browser replay'), result.log, result.results, ...result.files].filter(Boolean)
  );
  if (!passed) return publicationBrowserFailure(result, missing);
}

function publicationBrowserFailure(result, missing) {
  return browserFailure(result).assertion ?? (missing.join(', ') || 'Browser command failed.');
}

function replayChildCommands(ctx, root, replay, observed) {
  const entries = browserWorkAttempts(ctx).flatMap((attempt) =>
    replayAttemptCommands(retainedGroupAttempt(root, attempt), attempt.result?.focusedTests ?? [], replay, observed)
  );
  return [...new Map(entries.map((entry) => [entry.id, entry])).values()];
}

function browserSelections(command) {
  return command.slice(2).filter((flag) => !flag.startsWith('--ci-part=') && flag !== '--reverse-fixture-scenarios');
}

function replayedCommand(command, replay) {
  const [tool, script] = command;
  if (tool !== 'node' || script !== 'scripts/flow-browser.mjs') return false;
  const flags = browserSelections(command);
  return flags.length && flags.every((flag) => replay.includes(flag));
}

export function coversFocusedCommands(replay, required) {
  return Boolean(required?.length && required.every((command) => replayedCommand(command, replay)));
}

function replayAttemptCommands({ attemptId, scope, verdicts }, commands, replay, observed) {
  const available = commands.filter((command) => observed(command));
  return verdicts
    .filter(({ id, status }) => scope.includes(id) && status === 'passed')
    .flatMap((verdict) => replayBinding(verdict, { attemptId, scope, available, replay }));
}

function replayBinding({ id, focusedTests }, { attemptId, scope, available, replay }) {
  const declared = Array.isArray(focusedTests);
  const checks = declared
    ? available.filter((command) => focusedTests.some((check) => sameCommand(check, command)))
    : available;
  if (!checks.length) return [];
  const shared = !declared && scope.length > 1;
  return [{ id, attemptId, checks, shared, ...replayScope(checks, replay) }];
}

function replayScope(checks, replay) {
  if (checks.some((check) => !sameCommand(check, replay)))
    return { qualification: 'The replay used the saved scenarios in a combined browser command.' };
}

function sameCommand(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export async function runCandidateBrowser(
  ctx,
  workspace,
  folder,
  candidate,
  execute,
  { command, root, ordered, exact, timeoutMs }
) {
  const matching = ordered.find(
    (check) => check.candidate.head === candidate.head && sameCommand(check.command, command)
  );
  const result =
    matching ?? (await runFocusedBrowser(ctx, workspace, folder, candidate, command, execute, { timeoutMs }));
  const policy = candidateBrowserTestPolicy(workspace.checkout, candidate.head);
  return withBrowserCoverage(ctx, root, result, policy, exact);
}

function withBrowserCoverage(ctx, root, result, policy, exact) {
  const { command } = result;
  const commands = exact ? [command] : browserWorkAttempts(ctx).flatMap(({ result }) => result?.focusedTests ?? []);
  const coverage = browserReplayCoverage(result, commands, policy);
  const observed = (check) => coverage.some((row) => sameCommand(check, row.command));
  const children = replayChildCommands(ctx, root, command, observed);
  return {
    ...result,
    coverage,
    environment: { ...focusedEnvironment, kind: 'browser-fixture', runner: result.runner },
    ...(children.length && { children }),
  };
}

export function browserReplayCoverage({ command, scenarios = [] }, commands, policy) {
  const observed = new Set(scenarios.map(({ name }) => name));
  return commands
    .filter((check) => replayedCommand(check, command))
    .map((check) => ({ command: check, scenarios: browserSelections(check).map((flag) => policy.scenarioName(flag)) }))
    .filter((check) => check.scenarios.every((name) => observed.has(name)));
}

export function browserFailure(check) {
  const response = check.firstUnexpectedResponse;
  if (response)
    return {
      scenario: response.scenario,
      assertion: `HTTP ${response.status} ${response.path}`,
    };
  return scenarioFailure(check);
}

function scenarioFailure(check) {
  const scenario = check.scenarios?.find(({ passed }) => !passed);
  const diagnostic = scenario?.error ?? check.failure;
  const assertion = diagnostic?.split(/\n\s+at /)[0]?.trim();
  return { scenario: scenario?.name, assertion };
}
