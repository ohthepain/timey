import { seedContribution } from './group-contribution-fixture.mjs';
import { configureFixtureIdentity } from './git-fixture.mjs';
import { startProject } from './factory-startup-fixture.mjs';
import { newFlow } from './factory-ui/flow-store.mjs';
import { flowTarget } from './factory-ui/flow-observer.mjs';
import {
  projectFlowFixture,
  admitMergeFixture,
  fixtureFlowExecutor,
  fixtureCoordination,
} from './project-flow-fixture.mjs';
import { firstUnexpectedResponse } from './browser-response-origin.mjs';
import { deliveryFeatureProof } from './factory-ui/flow-repair-evidence.mjs';
import { normalizeFocusedTests } from './verify-merge-checks.mjs';
import { deliveryWorkProof } from './factory-ui/flow-delivery.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { bossMessages } from './factory-ui/boss-chat.mjs';
import { writeBrowserEvidenceFixture } from './flow-browser-evidence-fixture.mjs';
import { runFocusedBrowser } from './factory-ui/flow-browser-evidence.mjs';
import { retainBrowserEvidence } from './verify-browser-evidence.mjs';
import {
  inspectCloseDeliveryRecord,
  retainCloseDeliveryRecord,
  retainProofAttachments,
} from './factory-ui/close-delivery-record.mjs';
import { observedFocusedPasses, pushTestReplays } from './factory-ui/flow-failed-test-replay.mjs';
import { replayFocusedCommands } from './factory-ui/flow-focused-evidence.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import fs, {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { executeCommand } from './factory-ui/flow-executor.mjs';
import { digest } from './factory-ui/common.mjs';
import { deliveryTutorials } from './factory-ui/delivery-tutorials.mjs';
import { verifiedChecks } from './factory-ui/review-walkthrough.mjs';
import {
  childWalkthroughs,
  closureReviewEntry,
  prepareClosureReview,
  retainClosureReviews,
  reviewScreens,
} from './factory-ui/closure-review.mjs';
import { retainedGroupAttempt, groupProofRows, requireGroupProof } from './factory-ui/flow-group-proof.mjs';
import { groupClosureSnapshot } from './factory-ui/flow-group-closure.mjs';
import { reportedLiveProofRequirements, saveLiveProof } from './factory-ui/flow-live-proof.mjs';
import { runRetro } from './factory-ui/flow-retro.mjs';
import { flowClosureArtifact } from './factory-ui/flow-delivery.mjs';
import { collectEvidence, hydrateEvidence, registerEvidenceResolver } from './factory-ui/stores/evidence.mjs';
import { BlockCatalog } from './factory-ui/block-catalog.mjs';
import { readProjectPreferences, saveProjectPreferences } from './factory-ui/project-preferences.mjs';
import { blockDetails, definitionMap } from './factory-ui/flow-block-data.mjs';
import {
  conversationMessages,
  conversationState,
  conversationFiles,
  saveConversationState,
} from './factory-ui/conversation-store.mjs';
import { resumeWorkDependencies, runWorkVerification } from './factory-ui/flow-verification.mjs';

const cases = [];
const test = import.meta.main ? nodeTest : (...args) => cases.push(args);

export function registerFlowExecutorChecks(part) {
  for (let i = part; i < cases.length; i += 3) nodeTest(...cases[i]);
}

function fixture(t, options = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'timey-flow-executor-')));
  const git = (...args) =>
    execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  git('init', '-b', 'dev');
  configureFixtureIdentity(root, 'Flow test', 'flow@example.invalid');
  writeFileSync(join(root, '.gitignore'), '.issues/\n');
  writeFileSync(join(root, 'source.txt'), 'Initial source.\n');
  writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  git('add', '.');
  git('commit', '-m', 'Fixture');
  mkdirSync(join(root, '.issues'));
  writeFileSync(join(root, '.issues/triage-labels.md'), 'Fixture policy.\n');
  const skillPath = join(root, '.issues/sample-skill.md');
  writeFileSync(skillPath, 'A fixture skill.\n');
  const calls = [];
  let emit;
  const connection = {
    async ready() {},
    async start(cwd, sandbox, retain, _issueId, _settingsRoot, instructions) {
      calls.push({ method: 'start', cwd, sandbox, instructions });
      retain({ status: 'ready', threadId: 'the-one-issue-chat' });
      return 'the-one-issue-chat';
    },
    async resume(id, cwd, sandbox, instructions) {
      calls.push({ method: 'resume', id, cwd, sandbox, instructions });
    },
    async call(method, params) {
      calls.push({ method, params });
      if (method === 'skills/list')
        return {
          data: [{ skills: [{ name: 'sample', path: skillPath, enabled: true }] }],
        };
      if (method === 'model/list') return { data: [{ id: 'gpt-6.1-sol', displayName: 'Sol' }] };
      if (method === 'thread/read') return { thread: { status: { type: 'idle' } } };
      throw Error('Unexpected fixture transport method ' + method);
    },
    async turn(threadId, cwd, prompt, schema, skills, settings, receipt) {
      calls.push({
        method: 'turn',
        threadId,
        cwd,
        prompt,
        schema,
        skills,
        settings,
      });
      receipt.accepted({ threadId, turnId: 'turn-' + calls.length });
      emit({
        method: 'item/agentMessage/delta',
        params: { threadId, delta: 'Observed progress.' },
      });
      return (
        options.respond?.(prompt, cwd) ?? (activeKind === 'work' ? fixtureResponse(issue) : 'Observed block result.')
      );
    },
    async interrupt(threadId) {
      calls.push({ method: 'interrupt', threadId });
    },
    close() {
      calls.push({ method: 'close' });
    },
  };
  const service = {
    root,
    lifecycleRuns: {},
    lifecycleTasks: new Map(),
    issueCleanupTasks: new Map(),
    store: { runs: [], connected: new Set(), event() {} },
    issueChats: {
      tasks: new Map(),
      active: new Map(),
      scheduler: { view: () => ({ entries: [] }) },
      release() {},
    },
    ownServer() {},
    guard(...args) {
      calls.push({ method: 'guard', args });
    },
  };
  const executor = fixtureFlowExecutor(service, {
    verifyWork: async () => ({ evidence: [] }),
    createConnection({ onEvent }) {
      emit = onEvent;
      calls.push({ method: 'connection' });
      return connection;
    },
    ...options,
  });
  const issue = {
    id: 'fixture-issue',
    issueNumber: 4,
    title: 'Make the flow explicit',
    content: 'Do one explicit block at a time.',
  };
  const flow = {
    issueId: issue.id,
    type: 'feature',
    request: {
      goal: issue.title,
      proof: 'Saved output.',
      knownFacts: '',
      constraints: '',
    },
    target: { branch: 'dev', remote: 'origin', base: null },
    workspace: null,
    blocks: [],
  };
  const progress = [];
  const attempts = [];
  let n = 0;
  let activeKind;
  async function run(kind = 'work', { attempt: attemptFields, onPhase, ...changes } = {}) {
    activeKind = kind;
    if (kind === 'merge' && !service.projectStores) await fixtureBoss({ root, service });
    const attempt = { id: 'attempt-' + ++n, status: 'running', details: changes.details ?? [], ...attemptFields };
    attempts.push(attempt);
    const block = {
      id: 'block-' + kind,
      kind,
      skill: null,
      prompt: 'Perform this explicit block only.',
      iterations: 1,
      edits: [],
      attempts: [attempt],
      ...changes,
    };
    return executor.run({
      issue,
      flow: { ...flow },
      block,
      attempt,
      definition: changes.definition,
      signal: changes.signal,
      continuing: changes.continuing,
      waitAtCheckpoint: changes.waitAtCheckpoint,
      input: changes.input ?? { confirmed: true },
      onPhase,
      onProgress: (text) => progress.push(text),
      onWorkspace: (workspace) => {
        calls.push({ method: 'workspace', workspace });
        flow.workspace = workspace;
      },
    });
  }
  t.after(() => {
    executor.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    git,
    service,
    executor,
    provider: options.provider,
    connection,
    calls,
    attempts,
    issue,
    flow,
    run,
    progress,
    emit: (message) => emit(message),
  };
}

test('dependency recovery retains DNS diagnostics across interruption and resumes within its retry bound', async (t) => {
  const f = fixture(t);
  const checkout = join(f.root, 'saved-issue-checkout');
  mkdirSync(checkout);
  const lock = 'lockfileVersion: 9.0\n';
  writeFileSync(join(checkout, 'pnpm-lock.yaml'), lock);
  const workspace = { checkout };
  const folder = join(f.root, 'attempt-evidence');
  const first = new AbortController();
  const initial = {
    signal: first.signal,
    onProgress() {},
  };
  await assert.rejects(
    runWorkVerification(initial, { ...workspace, base: 'base' }, folder, async ({ log }) => {
      first.abort();
      mkdirSync(folder, { recursive: true });
      writeFileSync(log, 'registry DNS lookup failed: ENOTFOUND');
      throw Error('registry DNS lookup failed: ENOTFOUND');
    }),
    /ENOTFOUND/
  );
  const recoveryPath = join(checkout, '.issues/evidence/dependency-recovery.json');
  const interrupted = JSON.parse(readFileSync(recoveryPath, 'utf8'));
  assert.equal(interrupted.attempts.length, 1);
  assert.equal(interrupted.attempts[0].status, 'interrupted');
  assert.match(interrupted.attempts[0].diagnostic, /ENOTFOUND/);
  assert.ok(existsSync(interrupted.attempts[0].log));

  let installs = 0;
  await resumeWorkDependencies(
    { signal: new AbortController().signal, onProgress() {} },
    workspace,
    folder,
    async (input) => {
      assert.deepEqual(input.args, ['install', '--frozen-lockfile']);
      installs += 1;
      if (installs === 1) throw Error('registry DNS lookup failed: EAI_AGAIN');
      mkdirSync(join(checkout, 'node_modules/.pnpm'), { recursive: true });
      writeFileSync(join(checkout, 'node_modules/.pnpm/lock.yaml'), lock);
      writeFileSync(input.log, 'Install completed.');
    }
  );
  const recovered = JSON.parse(readFileSync(recoveryPath, 'utf8'));
  assert.equal(installs, 2);
  assert.equal(recovered.retryLimit, 3);
  assert.equal(recovered.attempts.length, 3);
  assert.equal(recovered.attempts[1].status, 'failed');
  assert.equal(recovered.attempts[2].status, 'passed');
  assert.equal(recovered.status, 'ready');
  assert.match(recovered.recovery, /dependencyPreflight confirmed/);
  assert.match(recovered.attempts[1].diagnostic, /EAI_AGAIN/);
});

function fixtureResponse(issue) {
  const tutorialRequirements = (issue.issue_group?.children ?? [issue]).map(({ id }) => ({
    id,
    command: null,
    reason: 'The fixture records a Work turn without changing controls.',
  }));
  return 'Observed block result.\n```flow-result\n' + JSON.stringify({ tutorialRequirements }) + '\n```';
}

const tutorialRequirements = [{ id: 'fixture-issue', command: null, reason: 'Only the test harness changes.' }];

test('an explicit work block makes one model turn and records its managed checkout before connection', async (t) => {
  const f = fixture(t);
  const hostedCheck = 'After deploying the candidate, reload the issue and check that it is still in the same folder.';
  const turnResult = f.connection.turn;
  f.connection.turn = async (...args) => {
    await turnResult(...args);
    const proof = join(args[1], '.issues', 'observed-proof.txt');
    mkdirSync(join(args[1], '.issues'), { recursive: true });
    writeFileSync(proof, 'The created issue appeared in the same folder.');
    return [
      'Observed the issue in the same folder. The live reload check requires deployment.',
      '',
      '```flow-result',
      JSON.stringify({
        tutorialRequirements,
        files: { proof: '.issues/observed-proof.txt' },
        focusedTests: [['node', '--test', 'scripts/folder-operations.check.mjs']],
        hostedProof: [hostedCheck],
      }),
      '```',
    ].join('\n');
  };
  const requestedProof = 'Create an issue from the folder and check it again after deploying the candidate.';
  const result = await f.run('work', { skill: 'sample', details: [{ key: 'requestedProof', value: requestedProof }] });
  assert.equal(f.calls.filter((call) => call.method === 'turn').length, 1);
  assert.equal(f.calls.find((call) => call.method === 'start').sandbox, 'workspace-write');
  assert.ok(
    f.calls.findIndex((call) => call.method === 'workspace') < f.calls.findIndex((call) => call.method === 'connection')
  );
  const turn = f.calls.find((call) => call.method === 'turn');
  assert.deepEqual(turn.skills, [
    {
      type: 'skill',
      name: 'sample',
      path: join(f.root, '.issues/sample-skill.md'),
    },
  ]);
  assert.equal(JSON.parse(turn.prompt).block, 'work');
  assert.deepEqual(JSON.parse(turn.prompt).details, [{ key: 'requestedProof', value: requestedProof }]);
  const system = f.calls.find((call) => call.method === 'start').instructions;
  assert.match(system, /Keep all work inside the saved issue checkout/);
  assert.match(system, /Use Requested Proof to check the current result/);
  assert.match(system, /If a check depends on\s+delivering or deploying this candidate/);
  assert.doesNotMatch(system, /Do not continue to another block/);
  assert.equal(result.workspace.branch, 'codex/4-make-the-flow-explicit');
  assert.equal(f.service.lifecycleRuns[f.issue.id].chatCheckout.checkout, result.workspace.checkout);
  assert.match(conversationFiles(f.root, f.issue.id).directory, /issue-work.*fixture-issue.*conversations/);
  assert.equal(readFileSync(result.evidence[0].path, 'utf8'), result.output);
  assert.match(result.output, /The live reload check requires deployment/);
  assert.equal(result.status, undefined);
  assert.deepEqual(result.result.focusedTests, [['node', '--test', 'scripts/folder-operations.check.mjs']]);
  assert.deepEqual(result.result.hostedProof, [hostedCheck]);
  assert.equal(
    readFileSync(result.artifacts.files.proof.path, 'utf8'),
    'The created issue appeared in the same folder.'
  );
  assert.equal(conversationState(f.root, f.issue.id).flowBlocks['block-work'].status, 'idle');
  assert.ok(f.progress.includes('Observed progress.'));
});

test('Work starts when an older checkout still owns the display-number branch', async (t) => {
  const f = fixture(t);
  const olderBranch = 'codex/issue-' + f.issue.issueNumber;
  const olderCheckout = join(f.root, '.issues/issue-work/older-issue');
  f.git('worktree', 'add', '-b', olderBranch, olderCheckout, 'HEAD');
  writeFileSync(join(olderCheckout, 'source.txt'), 'Older issue edits.\n');

  const first = await f.run();
  const retried = await f.run();

  assert.notEqual(first.workspace.branch, olderBranch);
  assert.deepEqual(retried.workspace, first.workspace);
  assert.equal(f.git('-C', olderCheckout, 'branch', '--show-current'), olderBranch);
  assert.equal(readFileSync(join(olderCheckout, 'source.txt'), 'utf8'), 'Older issue edits.\n');
});

test('Work retains passing Flow scenarios and Node test name filters', async (t) => {
  const f = fixture(t);
  const focusedTests = [
    [
      'node',
      'scripts/flow-browser.mjs',
      '--project-discuss',
      '--project-issues',
      '--local-notes',
      '--issue-status-folders',
    ],
    [
      'node',
      '--test',
      '--test-name-pattern',
      'parallel lanes join before suggested publication',
      'scripts/flow.check.mjs',
    ],
  ];
  f.connection.turn = async (_threadId, checkout) => {
    const scripts = join(checkout, 'scripts');
    mkdirSync(scripts);
    writeFileSync(
      join(scripts, 'browser-scenario-policy.mjs'),
      readFileSync(new URL('./browser-scenario-policy.mjs', import.meta.url), 'utf8')
    );
    execFileSync('git', ['add', 'scripts'], { cwd: checkout });
    execFileSync('git', ['commit', '-qm', 'Add Flow scenarios'], { cwd: checkout });
    return '```flow-result\n' + JSON.stringify({ tutorialRequirements, focusedTests }) + '\n```';
  };
  const result = await f.run('work');
  assert.deepEqual(result.result.focusedTests, [
    focusedTests[0],
    [
      'node',
      '--test',
      '--test-name-pattern=parallel lanes join before suggested publication',
      'scripts/flow.check.mjs',
    ],
  ]);
});

test('Work accepts focused Flow scenarios and CI parts registered in the candidate checkout', async (t) => {
  const f = fixture(t);
  const focusedTests = [
    ['node', 'scripts/flow-browser.mjs', '--ci-part=1a', '--candidate-browser-check', '--issue-annotations'],
    ['node', 'scripts/flow-browser.mjs', '--ci-part=1b', '--candidate-browser-check'],
  ];
  f.connection.turn = async (_threadId, checkout) => {
    const scripts = join(checkout, 'scripts');
    mkdirSync(scripts);
    writeFileSync(
      join(scripts, 'browser-scenario-policy.mjs'),
      `throw Error('The server must read the candidate registry without running it.');
export const flowBrowserScenarioNames = {
  '--candidate-browser-check': 'Candidate browser check',
  '--issue-annotations': 'Issue annotations',
};
export const flowBrowserCiParts = new Set(['--ci-part=1a', '--ci-part=1b']);
`
    );
    execFileSync('git', ['add', 'scripts'], { cwd: checkout });
    execFileSync('git', ['commit', '-qm', 'Register candidate browser check'], { cwd: checkout });
    writeFileSync(join(checkout, '.issues/browser-proof.txt'), 'Candidate-selected annotation scenario passed.\n');
    return (
      '```flow-result\n' +
      JSON.stringify({ tutorialRequirements, focusedTests, files: { proof: '.issues/browser-proof.txt' } }) +
      '\n```'
    );
  };
  const result = await f.run('work');
  assert.deepEqual(result.result.focusedTests, focusedTests);
  const proof = result.artifacts.files.proof;
  const bytes = readFileSync(proof.path);
  assert.equal(bytes.toString(), 'Candidate-selected annotation scenario passed.\n');
  assert.equal(proof.sha256, digest(bytes));
  f.connection.turn = async () =>
    '```flow-result\n' +
    JSON.stringify({ focusedTests: [['node', 'scripts/flow-browser.mjs', '--project-discuss']] }) +
    '\n```';
  await assert.rejects(f.run('work', { continuing: true }), /argument 3 "--project-discuss"/);
});

test('Work and Retry distinguish implementation from an earlier idle issue capture', async (t) => {
  const f = fixture(t);
  const details = [
    { key: 'goal', value: 'Create an idle issue capturing the agreed project Settings design.' },
    {
      key: 'constraints',
      value:
        'Create the issue only and leave it idle; do not start implementation. Preserve inheritance and keep secrets read-only.',
    },
  ];
  await f.run('work', { details });
  await f.run('work', { details, continuing: true });
  const turns = f.calls.filter(({ method }) => method === 'turn');
  assert.equal(turns.length, 2);
  for (const turn of turns) {
    const input = JSON.parse(turn.prompt);
    assert.equal(input.workExecution.issueId, f.issue.id);
    assert.match(input.workExecution.task, /Implement the saved issue/);
    assert.match(input.workExecution.task, /capture-only.*earlier creation/i);
    assert.match(input.workExecution.task, /Preserve.*product constraints.*human.*permission/i);
    assert.match(input.workExecution.task, /implementation.*proof/i);
    assert.deepEqual(input.details, details);
  }
  assert.equal(f.calls.filter(({ method }) => method === 'resume').length, 1);
});

test('Work and Retry authorize implementation from the saved Asset Storage design', async (t) => {
  const f = fixture(t);
  const details = [
    { key: 'goal', value: 'Add Asset Storage management' },
    {
      key: 'report',
      value:
        'Finish the design interview, record the remaining decisions in the plan, and obtain the user’s confirmation of shared understanding and explicit approval before implementing or enabling deletion behavior.',
    },
    {
      key: 'constraints',
      value: 'Enabling deletion for existing project data requires explicit approval after the review.',
    },
  ];
  await f.run('work', { details });
  await f.run('work', { details, continuing: true });

  const sessions = f.calls.filter(({ method }) => method === 'start' || method === 'resume');
  assert.deepEqual(
    sessions.map(({ method }) => method),
    ['start', 'resume']
  );
  for (const { instructions } of sessions) {
    assert.match(instructions, /Running Work authorizes implementation within the saved issue scope/);
    assert.match(instructions, /generic design or implementation sign-off/);
    assert.match(instructions, /Preserve explicit checkpoints for specific operations/);
    assert.match(instructions, /Continue with independent work/);
  }
  for (const turn of f.calls.filter(({ method }) => method === 'turn')) {
    assert.deepEqual(JSON.parse(turn.prompt).details, details);
  }
});

test('Work retains a model-reported Factory defect for Boss recovery on a bug issue', async (t) => {
  const defect = 'Factory rejects the valid version 1 flow in the saved Work record.';
  const failure = 'Requested proof could not be collected. ' + defect;
  const output = '```flow-result\n' + JSON.stringify({ failure, factoryBug: defect }) + '\n```';
  const f = fixture(t, {
    respond: () => output,
    verifyWork: () => assert.fail('There is no Work candidate to verify.'),
  });
  f.flow.type = 'bug';

  const result = await f.run('work');

  assert.equal(result.status, 'blocked');
  assert.equal(result.summary, failure);
  assert.equal(result.factoryBug, defect);
  assert.equal(readFileSync(result.evidence[0].path, 'utf8'), output);
  const turns = f.calls.filter(({ method }) => method === 'turn');
  assert.equal(turns.length, 1);
  assert.match(JSON.parse(turns[0].prompt).factoryBugHandoff, /demonstrated Factory defect/);
});

void test('Investigate can report a Factory defect while retaining its read-only sandbox', async (t) => {
  const defect = 'Factory drops retained evidence when an archived Flow is read.';
  const manifest = { failure: 'The investigation cannot read its source evidence.', factoryBug: defect };
  const f = fixture(t, {
    respond(prompt) {
      assert.match(JSON.parse(prompt).factoryBugHandoff ?? '', /demonstrated Factory defect/);
      return '```flow-result\n' + JSON.stringify(manifest) + '\n```';
    },
  });
  f.flow.routeType = 'investigation';
  f.issue.request_type = 'investigation';
  const result = await f.run('investigate');

  assert.equal(f.calls.find(({ method }) => method === 'start').sandbox, 'read-only');
  assert.equal(result.status, 'blocked');
  assert.equal(result.factoryBug, defect);
  assert.match(readFileSync(result.evidence[0].path, 'utf8'), /Factory drops retained evidence/);

  manifest.liveVerification = { operation: 'full-send-late-target' };
  const awaitingApproval = await f.run('investigate');
  assert.equal(awaitingApproval.factoryBug, undefined);
  assert.ok(awaitingApproval.result.verificationRequestError);
});

test('first Work uses the current selected local branch and retains its checkout when the branch moves', async (t) => {
  const f = fixture(t);
  const destination = f.git('rev-parse', 'dev');
  f.git('checkout', '-b', 'selected-base');
  f.flow.startingPoint = { ref: 'refs/heads/selected-base', name: 'selected-base', commit: destination };
  writeFileSync(join(f.root, 'source.txt'), 'Content from the selected starting branch.\n');
  f.git('commit', '-am', 'Selected branch content');
  const selected = f.git('rev-parse', 'HEAD');
  f.git('checkout', 'dev');
  const first = await f.run('work');
  assert.equal(first.workspace.base, selected);
  assert.equal(
    readFileSync(join(first.workspace.checkout, 'source.txt'), 'utf8'),
    'Content from the selected starting branch.\n'
  );
  assert.equal(f.git('rev-parse', 'dev'), destination);
  assert.equal(f.git('branch', '--show-current'), 'dev');
  f.git('update-ref', 'refs/heads/selected-base', destination);
  const retry = await f.run('work');
  assert.equal(retry.workspace.base, selected, 'A retained checkout must keep its original base.');
});

test('first Work fetches the selected remote branch before creating its checkout', async (t) => {
  const f = fixture(t);
  f.git('remote', 'add', 'origin', f.root);
  const captured = f.git('rev-parse', 'dev');
  f.git('branch', 'selected-base', captured);
  f.git('fetch', 'origin', 'selected-base');
  f.flow.startingPoint = { ref: 'refs/remotes/origin/selected-base', name: 'origin/selected-base', commit: captured };
  f.git('checkout', 'selected-base');
  writeFileSync(join(f.root, 'source.txt'), 'Latest starting branch content.\n');
  f.git('commit', '-am', 'Advance the starting branch');
  const latest = f.git('rev-parse', 'HEAD');
  f.git('checkout', 'dev');
  assert.equal(f.git('rev-parse', 'origin/selected-base'), captured);

  const first = await f.run('work');

  assert.equal(first.workspace.base, latest);
  assert.equal(f.git('-C', first.workspace.checkout, 'rev-parse', 'HEAD'), latest);
  assert.equal(f.git('rev-parse', 'dev'), captured);
});

test('first Work creates its issue checkout from the saved Boss batch commit', async (t) => {
  const f = fixture(t);
  const target = f.git('rev-parse', 'dev');
  f.git('checkout', '-b', 'boss/batch/test');
  writeFileSync(join(f.root, 'source.txt'), 'A contribution already on the batch branch.\n');
  f.git('commit', '-am', 'Integrate the earlier contribution');
  const base = f.git('rev-parse', 'HEAD');
  f.git('checkout', 'dev');
  f.flow.startingPoint = { ref: 'refs/heads/dev', name: 'dev', commit: target };
  f.flow.bossContribution = { batchId: 'test', branch: 'boss/batch/test', base };

  const work = await f.run('work');

  assert.equal(work.workspace.branch, 'codex/4-make-the-flow-explicit');
  assert.equal(work.workspace.base, base);
  assert.equal(f.git('-C', work.workspace.checkout, 'rev-parse', 'HEAD'), base);
  assert.equal(f.git('rev-parse', 'dev'), target);
  await assert.rejects(f.run('publish'), /Use Merge.*Boss batch/);
});

test('Work repairs formatting and Fallow in its own chat and standalone Verify cannot run', async (t) => {
  const checks = [];
  const f = fixture(t, {
    async verifyWork(_ctx, workspace, folder) {
      checks.push({ workspace, folder });
      if (checks.length === 1)
        throw Object.assign(Error('Fallow failed'), {
          verificationFailure: true,
          evidence: [{ label: 'Failure', path: 'fallow.log' }],
        });
      return { evidence: [] };
    },
  });
  const worked = await f.run('work');
  assert.equal(worked.result.verification, undefined);
  assert.equal(worked.artifacts.values.candidate, worked.result.head);
  assert.ok(worked.evidence.some(({ path }) => path === 'fallow.log'));
  const turns = f.calls.filter(({ method }) => method === 'turn');
  assert.equal(turns.length, 2);
  assert.equal(turns[0].threadId, turns[1].threadId);
  assert.match(turns[0].prompt, /--work-checks[\s\S]*--write-format/);
  assert.match(turns[1].prompt, /fallow\.log/);
  assert.equal(checks.length, 2);
  await assert.rejects(() => f.run('verify'), /Run tests in Work or Merge/);
});

test('Work continues in the same conversation until its checked changes are committed', async (t) => {
  let checks = 0;
  const f = fixture(t, {
    async verifyWork(_ctx, workspace) {
      if (++checks === 1) writeFileSync(join(workspace.checkout, 'source.txt'), 'Checked candidate.\n');
      return { evidence: [] };
    },
  });
  const turn = f.connection.turn.bind(f.connection);
  let turns = 0;
  f.connection.turn = async (...args) => {
    if (++turns === 2) {
      assert.match(args[2], /commit/i);
      f.git('-C', args[1], 'commit', '-am', 'Commit checked changes');
    }
    return turn(...args);
  };
  const worked = await f.run('work');
  assert.equal(turns, 2);
  assert.equal(checks, 2);
  const conversations = f.calls.filter(({ method }) => method === 'turn').map(({ threadId }) => threadId);
  assert.equal(new Set(conversations).size, 1);
  assert.equal(worked.result.base, worked.workspace.base);
  assert.equal(worked.result.commit, worked.result.head);
  assert.equal(worked.result.tree, f.git('-C', worked.workspace.checkout, 'rev-parse', 'HEAD^{tree}'));
  assert.equal(worked.result.uncommitted, false);
  assert.equal(worked.artifacts.values.candidateTree, worked.result.tree);
  assert.equal(worked.artifacts.values.candidateCommit, worked.result.commit);
  assert.equal(worked.artifacts.values.candidateUncommitted, false);
});

test('Work cannot complete while checked changes remain uncommitted', async (t) => {
  const f = fixture(t, {
    async verifyWork(_ctx, workspace) {
      writeFileSync(join(workspace.checkout, 'new-source.txt'), 'Uncommitted candidate.\n');
      return { evidence: [] };
    },
  });
  await assert.rejects(f.run('work'), /unfinished steps after 3 continuations.*[Cc]ommit/);
  assert.equal(f.calls.filter(({ method }) => method === 'turn').length, 4);
  assert.equal(readFileSync(join(f.flow.workspace.checkout, 'new-source.txt'), 'utf8'), 'Uncommitted candidate.\n');
});

test('Work stays blocked when Fallow still fails after repairs', async (t) => {
  const f = fixture(t, {
    async verifyWork() {
      throw Object.assign(Error('Still failing the required check'), { verificationFailure: true });
    },
  });
  await assert.rejects(f.run('work'), /Still failing/);
  assert.equal(f.calls.filter(({ method }) => method === 'turn').length, 4);
});

test('an unchanged explicit continuation reuses the same checkout, conversation and selected skill', async (t) => {
  const f = fixture(t);
  const first = await f.run('work', { skill: 'sample' });
  const second = await f.run('work', {
    skill: 'sample',
    continuing: true,
  });
  assert.deepEqual(first.workspace, second.workspace);
  assert.equal(f.calls.filter((call) => call.method === 'start').length, 1);
  assert.equal(f.calls.filter((call) => call.method === 'thread/read').length, 1);
  assert.equal(f.calls.filter((call) => call.method === 'turn').length, 2);
  assert.equal(new Set(f.calls.filter((call) => call.method === 'turn').map((call) => call.threadId)).size, 1);
  assert.deepEqual(
    f.calls.filter((call) => call.method === 'turn').map((call) => call.prompt),
    [f.calls.find((call) => call.method === 'turn').prompt, f.calls.find((call) => call.method === 'turn').prompt]
  );
  assert.equal(conversationMessages(f.root, f.issue.id).length, 4);
  await f.run('work', { skill: null, continuing: true });
  assert.equal(f.calls.filter((call) => call.method === 'start').length, 2);
});

test('read-only request and understanding need no legacy lifecycle configuration', async (t) => {
  const f = fixture(t);
  rmSync(join(f.root, '.issues/triage-labels.md'));
  await f.run('request');
  await f.run('understand');
  assert.equal(f.calls.filter((call) => call.method === 'turn').length, 2);
  assert.ok(
    f.calls.filter((call) => ['start', 'resume'].includes(call.method)).every((call) => call.sandbox === 'read-only')
  );
  await assert.rejects(f.run('work'), /lifecycle configuration is missing.*Project settings/);
  assert.equal(f.calls.filter((call) => call.method === 'turn').length, 2);
});

test('inline suggestion is kept separate from the investigation evidence and terminal manifest', async (t) => {
  const suggestion = 'Which input bypasses validation?';
  const manifest = '\n```flow-result\n{"values":{}}\n```';
  const f = fixture(t, {
    respond: () => 'Observed findings.\n```timey-suggestion\n' + suggestion + '\n```' + manifest,
  });
  f.flow.routeType = 'investigation';
  f.issue.request_type = 'investigation';
  const result = await f.run('investigate', {
    attempt: { investigation: { mode: 'discussion' } },
    definition: {
      usable: true,
      prompt: 'Investigate only.',
      artifacts: [{ key: 'response', kind: 'file', label: 'Block response' }],
    },
  });
  const start = f.calls.find(({ method }) => method === 'start');
  assert.equal(start.sandbox, 'read-only');
  assert.match(start.instructions, /timey-suggestion/);
  assert.equal(result.result.suggestion, suggestion);
  assert.equal(result.output, 'Observed findings.' + manifest);
  assert.equal(readFileSync(result.artifacts.files.response.path, 'utf8'), result.output);
});

test('investigations inspect committed snapshots, retain proof, and remove temporary files without Git worktrees', async (t) => {
  const f = fixture(t);
  f.flow.routeType = 'investigation';
  const refs = f.git('show-ref');
  const worktrees = f.git('worktree', 'list', '--porcelain');
  const source = f
    .git('ls-files')
    .split('\n')
    .find((name) => name && !name.startsWith('.'));
  const original = readFileSync(join(f.root, source), 'utf8');
  writeFileSync(join(f.root, source), 'uncommitted source');
  f.connection.turn = async (_id, cwd) => {
    assert.equal(readFileSync(join(cwd, source), 'utf8'), original);
    assert.equal(f.git('worktree', 'list', '--porcelain'), worktrees);
    writeFileSync(join(cwd, 'diagnostic.txt'), 'Diagnostic proof');
    return (
      'Observed findings.\n```flow-result\n' +
      JSON.stringify({ files: { log: 'diagnostic.txt' }, values: {} }) +
      '\n```'
    );
  };
  const result = await f.run('understand', {
    definition: {
      usable: true,
      prompt: 'Investigate only.',
      artifacts: [
        { key: 'response', kind: 'file', label: 'Block response' },
        { key: 'log', kind: 'file', label: 'Diagnostic log' },
      ],
    },
  });
  const snapshot = f.calls.find(({ method }) => method === 'start').cwd;
  assert.equal(existsSync(snapshot), false);
  assert.equal(readFileSync(result.artifacts.files.log.path, 'utf8'), 'Diagnostic proof');
  assert.equal(readFileSync(join(f.root, source), 'utf8'), 'uncommitted source');
  assert.equal(f.git('show-ref'), refs);
  assert.equal(f.git('worktree', 'list', '--porcelain'), worktrees);
  assert.equal(f.flow.workspace, null);
  assert.equal(result.workspace, undefined);
});

test('late provider output cannot change a completed investigation response or its retained checksum', async (t) => {
  const f = fixture(t);
  f.flow.routeType = 'investigation';
  f.connection.close = () =>
    f.emit({ method: 'item/agentMessage/delta', params: { threadId: 'the-one-issue-chat', delta: 'late fragment' } });
  const result = await f.run('understand', {
    definition: {
      usable: true,
      prompt: 'Investigate only.',
      artifacts: [{ key: 'response', kind: 'file', label: 'Block response' }],
    },
  });
  const response = result.artifacts.files.response;
  assert.equal(readFileSync(response.path, 'utf8'), result.output);
  assert.equal(digest(readFileSync(response.path)), response.sha256);
  f.emit({
    method: 'item/agentMessage/delta',
    params: { threadId: 'the-one-issue-chat', delta: 'another late fragment' },
  });
  assert.equal(digest(readFileSync(response.path)), response.sha256);
});

test('failed investigation removes its temporary snapshot and retains its response evidence', async (t) => {
  const f = fixture(t);
  f.flow.routeType = 'investigation';
  f.connection.turn = async () => {
    throw Object.assign(Error('Diagnostic failed'), { terminalStatus: 'failed', partialText: 'Partial finding' });
  };
  await assert.rejects(f.run('understand'), /Diagnostic failed/);
  const snapshot = f.calls.find(({ method }) => method === 'start').cwd;
  assert.equal(existsSync(snapshot), false);
  assert.equal(f.flow.workspace, null);
  assert.match(
    readFileSync(join(f.root, '.issues/factory-ui/flow-evidence/attempt-1/output.txt'), 'utf8'),
    /Partial finding/
  );
});

test('read-only Understand is told that Factory retains its response without a writable proof file', async (t) => {
  const f = fixture(t);
  const result = await f.run('understand');
  const start = f.calls.find(({ method }) => method === 'start');
  assert.equal(start.sandbox, 'read-only');
  assert.match(start.instructions, /Factory automatically saves your final response/);
  assert.match(start.instructions, /do not need to create a proof file/i);
  assert.match(
    f.calls.find(({ method }) => method === 'turn').prompt,
    /Factory automatically saves your final response/
  );
  assert.equal(existsSync(result.artifacts.files.response.path), true);
});

test('a read-only investigation master retains child proof and requires complete coverage', async (t) => {
  const first = { id: 'first', status: 'passed', observation: 'Read the retained run and confirmed its revision.' };
  const second = { id: 'second', status: 'passed', observation: 'Compared the receipt with the saved observation.' };
  const unmet = {
    ...second,
    status: 'failed',
    observation: 'The receipt has no raw log.',
    nextAction: 'Recover the log.',
  };
  const cases = [
    { name: 'complete', manifest: { subIssueProof: [first, second] }, saved: [first, second] },
    { name: 'omitted', manifest: {}, blocked: true, saved: [] },
    { name: 'partial', manifest: { subIssueProof: [first] }, blocked: true, saved: [first] },
    {
      name: 'inconsistent',
      manifest: { subIssueProof: [first, { ...second, nextAction: 'Find the matching log.' }] },
      blocked: true,
      saved: [first],
    },
    { name: 'duplicate', manifest: { subIssueProof: [first, first, second] }, blocked: true, saved: [second] },
    {
      name: 'out-of-scope',
      manifest: { subIssueProof: [first, second, { ...second, id: 'detached' }] },
      blocked: true,
      saved: [first, second],
    },
    {
      name: 'unmet',
      manifest: { subIssueProof: [first, unmet], failure: 'The original log is unavailable.' },
      blocked: true,
      saved: [first, unmet],
    },
  ];
  for (const { name, manifest, blocked, saved } of cases) {
    await t.test(name, async (t) => {
      const output = 'Findings.\n\n```flow-result\n' + JSON.stringify(manifest) + '\n```';
      const f = fixture(t, {
        respond(input) {
          const { subIssues } = JSON.parse(input);
          assert.match(subIssues.task, /flow-result/);
          assert.deepEqual(
            subIssues.attached.map(({ id }) => id),
            ['first', 'second']
          );
          return output;
        },
      });
      f.issue.request_type = f.flow.routeType = 'investigation';
      f.issue.issue_group = {
        children: [
          { id: 'first', title: 'Run history', requestedProof: 'Confirm the inspected revision.' },
          { id: 'second', title: 'Receipt', requestedProof: 'Retain the matching log.' },
          { id: 'detached', title: 'Detached', detachedAt: '2026-12-01' },
        ],
      };
      const result = await f.run('investigate', { attempt: { groupIssueIds: ['first', 'second'] } });
      assert.equal(f.calls.find(({ method }) => method === 'start').sandbox, 'read-only');
      assert.equal(existsSync(result.result.checkout), false);
      assert.equal(result.status, blocked ? 'blocked' : undefined);
      if (manifest.failure) assert.equal(result.summary, manifest.failure);
      const proof = result.artifacts.files.subIssueProof;
      if (saved.length) {
        const bytes = readFileSync(proof.path);
        assert.deepEqual(JSON.parse(bytes), saved);
        assert.equal(digest(bytes), proof.sha256);
        assert.ok(result.evidence.some(({ sha256 }) => sha256 === proof.sha256));
      }

      const attempt = { ...f.attempts[0], ...result, status: result.status ?? 'completed' };
      f.flow.blocks = [{ id: 'block-investigate', kind: 'investigate', attempts: [attempt] }];
      const displayed = groupProofRows(f.flow, undefined, {}, f.root);
      assert.deepEqual(
        [...displayed.keys()],
        saved.map(({ id }) => id)
      );
      const required = () => requireGroupProof(f.issue, f.flow, result.result.tree, {}, f.root);
      if (blocked) assert.throws(required, { code: 'GROUP_PROOF_REQUIRED' });
      else assert.deepEqual(required(), [proof]);

      if (name === 'complete' || name === 'unmet') {
        const { response } = result.artifacts.files;
        delete attempt.artifacts.files.subIssueProof;
        const { childProof } = groupClosureSnapshot(f.root, f.issue, f.flow, undefined, result.result.head);
        assert.deepEqual(
          childProof.map(({ id, verdict }) => [id, verdict?.status]),
          saved.map(({ id, status }) => [id, status])
        );
        if (blocked) {
          assert.equal(groupProofRows(f.flow, undefined, {}, f.root).get('second').nextAction, unmet.nextAction);
        } else {
          assert.deepEqual(required(), [response]);
          assert.ok(childProof.every(({ outstandingProof }) => !outstandingProof));
        }
        writeFileSync(response.path, output + '\nChanged after retention.');
        assert.equal(groupProofRows(f.flow, undefined, {}, f.root).size, 0);
      }
    });
  }
});

test('Understand receives retained source publication attempts from the coordinator instead of its empty checkout', async (t) => {
  const f = fixture(t);
  f.issue.source_issue = 'original-issue';
  mkdirSync(join(f.root, '.issues/closed'), { recursive: true });
  writeFileSync(
    join(f.root, '.issues/closed/original-issue.md'),
    '---\nid: original-issue\ntitle: Publication problem\nstate: closed\n---\nOriginal request.\n'
  );
  mkdirSync(join(f.root, '.issues/flows/original-issue'), { recursive: true });
  const responsePath = join(f.root, '.issues/factory-ui/flow-evidence/original-attempt/github-response.json');
  mkdirSync(join(f.root, '.issues/factory-ui/flow-evidence/original-attempt'), { recursive: true });
  const responseBody = JSON.stringify({ status: 422, response: { message: 'Validation Failed' } });
  writeFileSync(responsePath, responseBody);
  writeFileSync(
    join(f.root, '.issues/flows/original-issue/flow.json'),
    JSON.stringify({
      blocks: [
        {
          kind: 'publish',
          attempts: [
            {
              id: 'original-attempt',
              startedAt: '2026-11-17T14:00:20.609Z',
              status: 'blocked',
              summary: 'GitHub request failed (HTTP 422).',
              details: [{ key: 'candidateCommit', value: 'candidate-revision' }],
              result: { head: 'pushed-revision' },
              evidence: [{ key: 'githubResponse', path: responsePath, sha256: digest(responseBody) }],
            },
          ],
        },
      ],
    })
  );
  const result = await f.run('understand');
  const input = JSON.parse(f.calls.find(({ method }) => method === 'turn').prompt);
  assert.equal(input.sourceIssue.issueId, 'original-issue');
  assert.equal(input.sourceIssue.attempts[0].id, 'original-attempt');
  assert.equal(input.sourceIssue.attempts[0].result.head, 'pushed-revision');
  assert.equal(input.sourceIssue.attempts[0].githubResponse.status, 422);
  const proof = result.evidence.find(({ key }) => key === 'sourceIssue');
  assert.equal(JSON.parse(readFileSync(proof.path, 'utf8')).attempts[0].details[0].value, 'candidate-revision');
  assert.equal(existsSync(join(result.workspace.checkout, '.issues/closed/original-issue.md')), false);
  writeFileSync(responsePath, 'Changed after retention');
  f.issue.source_attempt = 'original-attempt';
  await f.run('understand');
  const changed = JSON.parse(f.calls.findLast(({ method }) => method === 'turn').prompt);
  assert.match(changed.sourceIssue.attempts[0].githubResponse.unavailable, /changed or lacks a digest/);
  assert.equal(changed.sourceIssue.attemptId, 'original-attempt');
  f.issue.source_attempt = 'not-a-source-attempt';
  await f.run('understand');
  const selected = JSON.parse(f.calls.findLast(({ method }) => method === 'turn').prompt);
  assert.match(selected.sourceIssue.unavailable, /recorded source attempt is unavailable/);
});

void test('Investigate receives coordinator Merge evidence for named attempts and linked issues', async (t) => {
  const f = fixture(t);
  f.flow.routeType = 'investigation';
  const named = 'f139c83e-3d49-4ccb-83af-601b7272b48c';
  const linked = 'aaa1b60d-c5bd-4ff9-a832-d40fbf258dee';
  const delivery = 'b3eaa528-a03d-4578-a00a-bb15bbb984ed';
  const unrelated = '084c487e-9dee-4195-bd74-99e685beba7d';
  f.issue.content = 'Trace attempt f139c83e, [the linked issue](/?issue=boss-batch), and PR #310.';
  const flowDirectory = join(f.root, '.issues/flows/boss-batch');
  mkdirSync(flowDirectory, { recursive: true });
  writeFileSync(
    join(flowDirectory, 'flow.json'),
    JSON.stringify({
      issueId: 'boss-batch',
      blocks: [{ kind: 'merge', attempts: [{ id: linked }] }],
    })
  );
  const deliveryFlow = join(f.root, '.issues/flows/delivery-batch');
  mkdirSync(deliveryFlow, { recursive: true });
  writeFileSync(
    join(deliveryFlow, 'flow.json'),
    JSON.stringify({
      issueId: 'delivery-batch',
      blocks: [{ kind: 'merge', attempts: [{ id: delivery }] }],
    })
  );
  const observations = join(f.root, '.issues/store-runtime/github-observations');
  mkdirSync(observations, { recursive: true });
  writeFileSync(join(f.root, '.issues/git-settings.json'), JSON.stringify({ repository: 'example/factory' }));
  writeFileSync(
    join(observations, digest('delivery-batch') + '.json'),
    JSON.stringify({
      repository: 'example/factory',
      value: { pr: { number: 310 } },
    })
  );
  for (const attemptId of [named, linked, delivery, unrelated]) {
    const directory = join(f.root, '.issues/factory-ui/flow-evidence', attemptId);
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, 'merge-timing-live.json'),
      JSON.stringify({
        attemptId,
        terminalStatus: 'blocked',
        intervals: [
          { phase: 'boss-slot-request', status: 'queued' },
          { phase: 'result-evidence-saving', status: 'failed', storeError: { code: 'STORE_UNAVAILABLE' } },
        ],
        privateRunnerData: 'internal adapter data',
      })
    );
  }
  f.service.projectStores = {
    coordination: {
      async get(key) {
        if (key !== 'operations/finish-' + named) return null;
        return {
          value: {
            kind: 'finish-attempt',
            status: 'confirmed',
            confirmedAt: '2026-12-04T09:40:06.204Z',
            input: { owner: { issueId: 'origin-issue', attemptId: named }, result: { status: 'blocked' } },
            token: 'internal receipt data',
          },
        };
      },
    },
  };

  const result = await f.run('investigate');
  const { prompt, cwd } = f.calls.find(({ method }) => method === 'turn');
  const record = JSON.parse(prompt).relatedMergeEvidence;
  assert.deepEqual(
    record.attempts.map(({ attemptId }) => attemptId),
    [named, linked, delivery]
  );
  assert.equal(record.attempts[0].issueId, 'origin-issue');
  assert.equal(record.attempts[0].finish.confirmedAt, '2026-12-04T09:40:06.204Z');
  assert.equal(
    record.attempts[0].timing.events.find(({ storeError }) => storeError)?.storeError.code,
    'STORE_UNAVAILABLE'
  );
  assert.equal(record.attempts[1].issueId, 'boss-batch');
  assert.equal(record.attempts[2].issueId, 'delivery-batch');
  assert.doesNotMatch(prompt, /internal (adapter|receipt) data/);
  assert.equal(f.calls.find(({ method }) => method === 'start').sandbox, 'read-only');
  assert.equal(existsSync(join(cwd, '.issues/factory-ui/flow-evidence', named)), false);
  const snapshot = result.evidence.find(({ key }) => key === 'relatedMergeEvidence');
  assert.equal(digest(readFileSync(snapshot.path)), snapshot.sha256);
});

void test('Investigate keeps long Boss slot waits and final CI boundaries in the evidence handoff', async (t) => {
  const f = fixture(t);
  f.flow.routeType = 'investigation';
  const attemptId = '68420b0c-8eac-44cf-ad4a-5d6ed76be5c0';
  f.issue.content = `Recover slot and CI timing for attempt ${attemptId}.`;
  const directory = join(f.root, '.issues/factory-ui/flow-evidence', attemptId);
  mkdirSync(directory, { recursive: true });
  const requests = Array.from({ length: 10_012 }, (_, poll) => ({
    attemptId,
    phase: 'boss-slot-request',
    startedAt: new Date(Date.UTC(2026, 11, 4, 19, 51, 1, poll * 1000)).toISOString(),
    finishedAt: new Date(Date.UTC(2026, 11, 4, 19, 51, 1, poll * 1000 + 56)).toISOString(),
    elapsedMs: 56,
    status: 'queued',
    targetBranch: 'dev',
    revision: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    id: `${attemptId}:poll:${poll}`,
  }));
  const ownerAttempt = 'ca712c32-743b-4c9b-b29e-5a23f19f025d';
  const intervals = [
    ...requests,
    { phase: 'boss-slot-state', ownerAttempt, operation: 'another Merge' },
    { phase: 'boss-slot-granted', startedAt: '2026-12-04T22:50:25.647Z' },
    { phase: 'first-ci-discovery', pr: 301, runId: '12345' },
    { phase: 'ci-execution', finishedAt: '2026-12-04T23:01:00Z' },
    { phase: 'merge-confirmation' },
    { phase: 'boss-slot-release' },
  ];
  const trace = JSON.stringify({ attemptId, terminalStatus: 'completed', intervals }, null, 2);
  assert.ok(Buffer.byteLength(trace) > 4 * 1024 * 1024);
  writeFileSync(join(directory, 'merge-timing.json'), trace);
  writeFileSync(
    join(directory, 'merge-timing-live.json'),
    JSON.stringify({ attemptId, intervals: requests.slice(0, 1) })
  );

  const result = await f.run('investigate');
  const snapshot = result.evidence.find(({ key }) => key === 'relatedMergeEvidence');
  const { attempts } = JSON.parse(readFileSync(snapshot.path, 'utf8'));
  const { timing } = attempts[0];
  assert.equal(timing.source.sha256, digest(trace));
  const events = timing.events;
  assert.equal(events.find(({ phase }) => phase === 'boss-slot-request').startedAt, requests[0].startedAt);
  assert.equal(events.find(({ phase }) => phase === 'boss-slot-state').ownerAttempt, ownerAttempt);
  assert.equal(events.find(({ phase }) => phase === 'first-ci-discovery').runId, '12345');
  assert.ok(events.some(({ phase }) => phase === 'ci-execution'));
  assert.ok(events.some(({ phase }) => phase === 'boss-slot-release'));
  assert.ok(events.length < 24);
  assert.equal(timing.omittedEvents, intervals.length - events.length);
});

void test('Investigate continues its read-only turn after Factory recovers an Actions read', async (t) => {
  const request = { kind: 'run', runId: 46285675698 };
  let reads = 0;
  const f = fixture(t, {
    investigationActions: {
      read(repository, actual) {
        assert.equal(repository, 'example/factory');
        assert.deepEqual(actual, request);
        if (++reads === 1) throw Object.assign(Error('GitHub is temporarily unavailable.'), { transient: true });
        return { id: request.runId, conclusion: 'success' };
      },
    },
    async respond(prompt) {
      const { definitions, invoke } = f.connection.blockTools;
      assert.deepEqual(
        definitions.map(({ name }) => name),
        [
          'github_actions_read',
          'factory_investigation_report',
          'factory_s3_diagnostics',
          'factory_investigation_artifacts',
          'factory_test_runtime',
          'factory_aws_diagnostics',
          'factory_benchmark_runtime',
          'factory_fallow_runtime',
        ]
      );
      const read = await invoke('github_actions_read', request);
      if (read.status === 'retrying')
        return 'Independent fixture checks passed.\n```flow-result\n{"failure":"Awaiting GitHub Actions run metadata.","githubActionsPending":true}\n```';
      assert.match(prompt, /Factory retried the read-only GitHub Actions requests/);
      assert.equal(read.value.conclusion, 'success');
      return 'Retained GitHub Actions metadata confirms the run passed.';
    },
  });
  f.flow.routeType = 'investigation';
  writeFileSync(
    join(f.root, '.issues/git-settings.json'),
    JSON.stringify({ provider: 'github', repository: 'example/factory' })
  );
  const result = await f.run('investigate');
  assert.equal(f.calls.find(({ method }) => method === 'start').sandbox, 'read-only');
  assert.equal(f.calls.filter(({ method }) => method === 'turn').length, 2);
  assert.equal(result.operationalBlocker, undefined);
  assert.notEqual(result.status, 'blocked');
  assert.match(result.output, /Independent fixture checks passed[\s\S]+run passed/);
  assert.equal(reads, 2);
});

test('Investigate admits a candidate from a source report supplied by reference', async (t) => {
  const candidate = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const f = fixture(t, {
    async respond(prompt) {
      const { sourceIssue } = JSON.parse(prompt);
      assert.ok(sourceIssue.evidence.sha256);
      assert.equal(sourceIssue.report, undefined);
      const result = await f.connection.blockTools.invoke('factory_fallow_runtime', {
        candidate,
        base: '00000000',
      });
      assert.equal(result.candidate?.commit, candidate);
      assert.match(result.stage, /mismatched base/);
      return 'Verified the recorded candidate.';
    },
  });
  const objects = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
  writeFileSync(join(f.root, '.git/objects/info/alternates'), objects);
  f.flow.routeType = 'investigation';
  f.issue.source_issue = 'comparison';
  mkdirSync(join(f.root, '.issues/closed'));
  writeFileSync(
    join(f.root, '.issues/closed/comparison.md'),
    '---\nid: comparison\ntitle: Comparison\nstate: closed\n---\n' + 'History.\n'.repeat(8000) + candidate
  );
  const result = await f.run('investigate');
  assert.match(result.output, /Verified the recorded candidate/);
});

void test('Investigate reads linked report evidence and S3 counters without a sandbox network request', async (t) => {
  const reportId = 'a'.repeat(64);
  const content = '<article><h1>Checkpoint traffic</h1><p>Measure before changing publication.</p></article>';
  const f = fixture(t, {
    investigationEvidence: {
      readS3(projectId) {
        assert.match(projectId, /^local-/);
        return { totals: [{ operation: 'PutObject', calls: 7, bytesWritten: 420 }], recent: [] };
      },
    },
    async respond() {
      const { definitions, invoke } = f.connection.blockTools;
      assert.deepEqual(
        definitions.map(({ name }) => name),
        [
          'factory_investigation_report',
          'factory_s3_diagnostics',
          'factory_investigation_artifacts',
          'factory_test_runtime',
          'factory_aws_diagnostics',
          'factory_benchmark_runtime',
          'factory_fallow_runtime',
        ]
      );
      const report = await invoke('factory_investigation_report', { reportId });
      assert.equal(report.status, 'retained-output');
      assert.equal(report.content, content);
      assert.equal(report.sha256, digest(content));
      const diagnostics = await invoke('factory_s3_diagnostics', {});
      assert.equal(diagnostics.totals[0].bytesWritten, 420);
      await assert.rejects(() => invoke('factory_investigation_report', { reportId: 'b'.repeat(64) }), /linked/);
      return 'Verified retained report and live request counters.';
    },
  });
  f.flow.routeType = 'investigation';
  f.issue.content = `Investigation report: http://127.0.0.1:4317/?projectTab=reports&report=${reportId}`;
  const flow = join(f.root, '.issues/flows/source-issue');
  const evidence = join(f.root, '.issues/factory-ui/flow-evidence/report-attempt');
  mkdirSync(flow, { recursive: true });
  mkdirSync(evidence, { recursive: true });
  const path = join(evidence, 'report.html');
  writeFileSync(path, content);
  writeFileSync(
    join(flow, 'flow.json'),
    JSON.stringify({
      issueId: 'source-issue',
      blocks: [
        {
          kind: 'generate-report',
          attempts: [
            {
              id: 'report-attempt',
              status: 'completed',
              artifacts: {
                values: { reportId, reportTitle: 'Checkpoint traffic' },
                files: { report: { path, sha256: digest(content) } },
              },
            },
          ],
        },
      ],
    })
  );
  const result = await f.run('investigate');
  assert.equal(f.calls.find(({ method }) => method === 'start').sandbox, 'read-only');
  assert.match(result.output, /Verified retained report and live request counters/);
  const snapshot = result.evidence.find(({ key }) => key === 'factoryInvestigationEvidence');
  const retained = readFileSync(snapshot.path);
  assert.equal(digest(retained), snapshot.sha256);
  assert.equal(JSON.parse(retained)[1].result.totals[0].bytesWritten, 420);
});

test('legacy work and queued prompts prevent model or checkout startup', async (t) => {
  const f = fixture(t);
  f.service.lifecycleTasks.set(f.issue.id, Promise.resolve());
  await assert.rejects(f.run(), /Legacy issue work/);
  assert.equal(f.calls.length, 0);
  f.service.lifecycleTasks.clear();
  f.service.issueChats.scheduler.view = () => ({ entries: [{ id: 'queued' }] });
  await assert.rejects(f.run(), /queued prompts/);
  assert.equal(f.calls.length, 0);
});

test('skills unavailable from the real transport list never dispatch a model turn', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.run('understand', { skill: 'missing' }), /available skill/);
  assert.equal(f.calls.filter((call) => call.method === 'turn').length, 0);
});

test('prototype requires an explicit instruction and edit sends only enabled items', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.run('prototype', { prompt: '' }), /Describe the prototype/);
  assert.equal(f.calls.length, 0);
  await f.run('edit', {
    details: [{ key: 'enabledEdits', value: ['Use a blue title.'] }],
    edits: [
      { id: 'yes', text: 'Use a blue title.', enabled: true },
      { id: 'no', text: 'Delete every title.', enabled: false },
    ],
  });
  const prompt = f.calls.find((call) => call.method === 'turn').prompt;
  assert.match(prompt, /Use a blue title/);
  assert.doesNotMatch(prompt, /Delete every title/);
});

test('Sol runs the configured iterations in the same conversation using an available Sol model', async (t) => {
  const f = fixture(t);
  const result = await f.run('sol', { iterations: 3 });
  const turns = f.calls.filter((call) => call.method === 'turn');
  assert.equal(turns.length, 3);
  assert.ok(turns.every((call) => call.settings.model === 'gpt-6.1-sol'));
  assert.equal(new Set(turns.map((call) => call.threadId)).size, 1);
  assert.equal(result.result.iterations, 3);
});

test('Sol refuses substitute models and starts no review', async (t) => {
  const f = fixture(t);
  const call = f.connection.call;
  f.connection.call = (method, params) =>
    method === 'model/list' ? Promise.resolve({ data: [{ id: 'gpt-6-luna' }] }) : call(method, params);
  await assert.rejects(f.run('sol'), /No Sol model is available/);
  assert.equal(f.calls.filter((entry) => entry.method === 'turn').length, 0);
});

test('abort interrupts the owned model turn and retains partial output with uncertain state', async (t) => {
  const f = fixture(t);
  const abort = new AbortController();
  let started;
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  let fail;
  f.connection.turn = async () =>
    new Promise((_, reject) => {
      fail = reject;
      started();
    });
  f.connection.interrupt = async (threadId) => {
    f.calls.push({ method: 'interrupt', threadId });
    fail(
      Object.assign(Error('Interrupted'), {
        terminalStatus: 'interrupted',
        partialText: 'Partial evidence.',
      })
    );
  };
  const task = f.run('understand', { signal: abort.signal });
  await ready;
  abort.abort();
  await assert.rejects(task, (error) => {
    assert.equal(readFileSync(error.evidence[0].path, 'utf8'), 'Partial evidence.');
    return true;
  });
  assert.equal(f.calls.filter((call) => call.method === 'interrupt').length, 1);
  assert.equal(conversationState(f.root, f.issue.id).flowBlocks['block-understand'].status, 'idle');
});

test('provider input stops the block and preserves its request instead of hanging', async (t) => {
  const f = fixture(t);
  f.connection.turn = async () => {
    f.emit({
      method: 'ui/approval',
      params: {
        threadId: 'the-one-issue-chat',
        requestId: 'question',
        questions: [{ id: 'q', question: 'Which output?' }],
      },
    });
    return new Promise(() => {});
  };
  await assert.rejects(f.run('understand'), (error) => {
    assert.match(error.message, /human input/);
    assert.equal(JSON.parse(readFileSync(error.evidence[0].path, 'utf8')).requestId, 'question');
    return true;
  });
  assert.equal(conversationState(f.root, f.issue.id).flowBlocks['block-understand'].status, 'attention');
});

test('Flow command approvals wait for a decision bound to the current block and attempt', async (t) => {
  const f = fixture(t);
  const requested = Promise.withResolvers();
  const approved = Promise.withResolvers();
  f.connection.requests = new Map();
  f.connection.turn = async () => {
    const request = {
      id: 'permission',
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'the-one-issue-chat', command: 'Edit fixture', availableDecisions: ['accept', 'decline'] },
    };
    f.connection.requests.set(request.id, request);
    f.emit({ method: 'ui/approval', params: { requestId: request.id, ...request.params } });
    requested.resolve();
    return approved.promise;
  };
  f.connection.answer = (id, threadId, response) => {
    assert.equal(threadId, 'the-one-issue-chat');
    assert.equal(response.decision, 'option:0');
    f.connection.requests.delete(id);
    approved.resolve('Approved result.');
  };
  const running = f.run('understand');
  await requested.promise;
  const [request] = f.executor.approvals(f.issue.id);
  assert.equal(request.blockId, 'block-understand');
  assert.equal(request.scope.command, 'Edit fixture');
  assert.throws(
    () => f.executor.answer(f.issue.id, request.blockId, 'stale-attempt', request.requestId, {}),
    /no longer belongs/
  );
  const answer = (response) =>
    f.executor.answer(f.issue.id, request.blockId, request.attemptId, request.requestId, response);
  assert.throws(() => answer({ decision: 'option:0' }), /has not been reviewed/);
  const pending = f.connection.requests.get(request.requestId);
  pending.params.command = 'Edit a different fixture';
  assert.throws(
    () => answer({ decision: request.scope.decision, permissionToken: request.scope.token }),
    /request changed/
  );
  const [changed] = f.executor.approvals(f.issue.id);
  answer({ decision: changed.scope.decision, permissionToken: changed.scope.token });
  await running;
  assert.deepEqual(f.executor.approvals(f.issue.id), []);
});

test('protected merge and delete block without saved delivery evidence and start no model', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.run('merge'), /No protected PR candidate or managed/);
  await assert.rejects(f.run('delete-worktree'), /No managed checkout/);
  assert.equal(f.calls.filter((call) => call.method === 'connection').length, 0);
});

for (const installed of ['matching', 'missing', 'stale', 'missing workspace']) {
  test(`Work verification prepares ${installed} dependencies and retains command evidence`, async (t) => {
    const executions = [];
    const lock = 'lockfileVersion: 9.0\n';
    const workspaces = 'packages:\n  - packages/example\n';
    function installFixture(checkout, installedLock = lock, installWorkspace = true) {
      mkdirSync(join(checkout, 'node_modules/.pnpm'), { recursive: true });
      writeFileSync(join(checkout, 'node_modules/.pnpm/lock.yaml'), installedLock);
      if (installWorkspace)
        mkdirSync(join(checkout, 'packages/example/node_modules'), {
          recursive: true,
        });
    }
    const f = fixture(t);
    const { workspace } = await f.run('understand');
    writeFileSync(join(workspace.checkout, 'pnpm-lock.yaml'), lock);
    writeFileSync(join(workspace.checkout, 'pnpm-workspace.yaml'), workspaces);
    if (installed !== 'missing')
      installFixture(workspace.checkout, installed === 'stale' ? 'old lock' : lock, installed !== 'missing workspace');
    const summary = join(workspace.checkout, '.issues/evidence/work-summary.json');
    const ctx = { signal: new AbortController().signal, onProgress() {} };
    const result = await runWorkVerification(ctx, workspace, join(f.root, 'verification'), async (input) => {
      executions.push(input);
      writeFileSync(input.log, 'Fixture command result.');
      if (input.command === 'pnpm') return installFixture(input.cwd);
      mkdirSync(dirname(summary), { recursive: true });
      writeFileSync(summary, '{}');
      return 'Verification summary: ' + summary;
    });
    assert.deepEqual(
      executions.map(({ command }) => command),
      installed === 'matching' ? [process.execPath] : ['pnpm', process.execPath]
    );
    assert.ok(executions.every(({ cwd }) => cwd === workspace.checkout));
    if (installed !== 'matching') assert.deepEqual(executions[0].args, ['install', '--frozen-lockfile']);
    assert.ok(executions.at(-1).args.includes('--work-checks'));
    assert.ok(result.evidence.some(({ path }) => path === summary));
    assert.ok(result.evidence.every((item) => existsSync(item.path)));
  });
}

test('missing saved checkout blocks instead of silently replacing it', async (t) => {
  const f = fixture(t);
  f.service.lifecycleRuns[f.issue.id] = {
    issueId: f.issue.id,
    chatCheckout: {
      checkout: join(f.root, '.issues/issue-work/lost'),
      branch: 'codex/issue-4',
      base: f.git('rev-parse', 'HEAD'),
    },
  };
  await assert.rejects(f.run('understand'), /saved issue checkout is missing/);
  assert.equal(f.calls.length, 0);
});

test('Work checkout retry recreates a missing checkout for a saved issue branch', async (t) => {
  const f = fixture(t);
  const { workspace } = await f.run('understand');
  const inCheckout = (...args) =>
    execFileSync('git', ['-C', workspace.checkout, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  writeFileSync(join(workspace.checkout, 'source.txt'), 'Saved issue work.\n');
  inCheckout('commit', '-am', 'Issue work');
  const head = inCheckout('rev-parse', 'HEAD');
  f.git('worktree', 'remove', workspace.checkout);

  const retried = await f.run('work', { continuing: true });
  assert.deepEqual(retried.workspace, workspace);
  assert.equal(f.calls.findLast(({ method }) => method === 'turn').cwd, workspace.checkout);
  assert.equal(inCheckout('rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(join(workspace.checkout, 'source.txt'), 'utf8'), 'Saved issue work.\n');
});

test('Work starts in the checkout it prepared after a discard', async (t) => {
  const f = fixture(t);
  f.flow.discarded = { id: '514d2b12-8508-4176-9b45-bfaf03e33ced' };

  const { workspace } = await f.run('work');

  assert.equal(workspace.branch, 'codex/4-make-the-flow-explicit-restart-514d2b12');
  assert.equal(f.calls.filter(({ method }) => method === 'workspace').length, 1);
  assert.equal(f.calls.findLast(({ method }) => method === 'turn').cwd, workspace.checkout);
});

test('Work refuses a checkout that changes branches during dependency recovery', async (t) => {
  const f = fixture(t, {
    execute({ command, cwd }) {
      assert.equal(command, 'pnpm');
      execFileSync('git', ['-C', cwd, 'switch', '-c', 'unexpected-branch'], { stdio: 'pipe' });
      mkdirSync(join(cwd, 'node_modules/.pnpm'), { recursive: true });
      writeFileSync(join(cwd, 'node_modules/.pnpm/lock.yaml'), readFileSync(join(cwd, 'pnpm-lock.yaml')));
    },
  });
  const { workspace } = await f.run('understand');
  mkdirSync(join(workspace.checkout, '.issues/evidence'), { recursive: true });
  writeFileSync(
    join(workspace.checkout, '.issues/evidence/dependency-recovery.json'),
    JSON.stringify({ status: 'blocked', retryLimit: 3, attempts: [] })
  );

  await assert.rejects(f.run('work', { continuing: true }), /checkout changed branches/);
  assert.equal(f.calls.filter(({ method }) => method === 'turn').length, 1);
});

test('Work checkout retry reports the other worktree and preserves its dirty files and branch', async (t) => {
  const f = fixture(t);
  const { workspace } = await f.run('understand');
  const elsewhere = join(f.root, '.issues', 'other checkout');
  f.git('worktree', 'move', workspace.checkout, elsewhere);
  writeFileSync(join(elsewhere, 'source.txt'), 'Uncommitted work.\n');
  writeFileSync(join(elsewhere, 'untracked.txt'), 'Untracked work.\n');
  const head = f.git('rev-parse', workspace.branch);
  const registry = f.git('worktree', 'list', '--porcelain');
  const turns = f.calls.filter(({ method }) => method === 'turn').length;

  await assert.rejects(f.run('work', { continuing: true }), (error) => {
    assert.ok(error.message.includes(workspace.branch));
    assert.ok(error.message.includes(elsewhere));
    assert.match(error.message, /move .* back .* retry Work/i);
    return true;
  });
  assert.equal(f.git('worktree', 'list', '--porcelain'), registry);
  assert.equal(f.git('rev-parse', workspace.branch), head);
  assert.equal(readFileSync(join(elsewhere, 'source.txt'), 'utf8'), 'Uncommitted work.\n');
  assert.equal(readFileSync(join(elsewhere, 'untracked.txt'), 'utf8'), 'Untracked work.\n');
  assert.equal(f.calls.filter(({ method }) => method === 'turn').length, turns);

  writeFileSync(join(elsewhere, 'source.txt'), 'Initial source.\n');
  rmSync(join(elsewhere, 'untracked.txt'));
  f.git('worktree', 'move', elsewhere, workspace.checkout);
  await f.run('work', { continuing: true });
  assert.equal(f.calls.findLast(({ method }) => method === 'turn').cwd, workspace.checkout);
});

test('Work checkout retry preserves an unrelated branch after a legacy failed reservation', async (t) => {
  const f = fixture(t);
  const branch = 'codex/issue-4';
  const checkout = join(f.root, '.issues/issue-work', f.issue.id);
  const base = f.git('rev-parse', 'HEAD');
  f.git('branch', branch, base);
  f.git('switch', branch);
  writeFileSync(join(f.root, 'source.txt'), 'Unrelated committed work.\n');
  f.git('commit', '-am', 'Unrelated work');
  const unrelated = f.git('rev-parse', 'HEAD');
  f.git('switch', 'dev');
  await assert.rejects(async () => f.git('worktree', 'add', '-b', branch, checkout, base), /already exists/);
  f.service.lifecycleRuns[f.issue.id] = { issueId: f.issue.id, chatCheckout: { checkout, branch, base } };
  f.flow.blocks = [
    {
      kind: 'work',
      attempts: [
        {
          status: 'blocked',
          summary: `Command failed: git -C ${f.root} worktree add -b ${branch} ${checkout} ${base}\nfatal: a branch named '${branch}' already exists\n`,
        },
      ],
    },
  ];
  const registry = f.git('worktree', 'list', '--porcelain');
  for (let retry = 0; retry < 2; retry++) {
    await assert.rejects(f.run('work', { continuing: true }), /already exists.*ownership.*Rename.*retry Work/s);
  }
  assert.equal(f.git('rev-parse', branch), unrelated);
  assert.equal(f.git('worktree', 'list', '--porcelain'), registry);
  assert.equal(existsSync(checkout), false);
  assert.equal(
    f.calls.some(({ method }) => method === 'turn'),
    false
  );

  f.git('branch', '-m', branch, 'unrelated-work');
  await f.run('work', { continuing: true });
  assert.equal(f.calls.findLast(({ method }) => method === 'turn').cwd, checkout);
  assert.equal(f.git('rev-parse', 'unrelated-work'), unrelated);
  assert.equal(f.git('show', 'unrelated-work:source.txt'), 'Unrelated committed work.');
});

test('Work checkout retry preserves a stale worktree registration and its staged changes', async (t) => {
  const f = fixture(t);
  const { workspace } = await f.run('understand');
  writeFileSync(join(workspace.checkout, 'source.txt'), 'Staged issue work.\n');
  execFileSync('git', ['-C', workspace.checkout, 'add', 'source.txt']);
  const backup = join(f.root, '.issues', 'checkout-backup');
  renameSync(workspace.checkout, backup);
  const registry = f.git('worktree', 'list', '--porcelain');
  await assert.rejects(f.run('work', { continuing: true }), /still registers.*Restore.*retry Work/s);
  assert.equal(f.git('worktree', 'list', '--porcelain'), registry);
  assert.equal(existsSync(workspace.checkout), false);
  renameSync(backup, workspace.checkout);
  assert.equal(
    execFileSync('git', ['-C', workspace.checkout, 'show', ':source.txt'], { encoding: 'utf8' }),
    'Staged issue work.\n'
  );
});

test('stop during uncertain chat startup returns without creating a replacement chat', async (t) => {
  const f = fixture(t);
  const abort = new AbortController();
  let signalStarted;
  const started = new Promise((resolve) => {
    signalStarted = resolve;
  });
  f.connection.start = async (_cwd, _sandbox, retain) => {
    retain({ status: 'starting' });
    signalStarted();
    return new Promise(() => {});
  };
  const task = f.run('understand', { signal: abort.signal });
  await started;
  abort.abort();
  await assert.rejects(task, /block was stopped/);
  const state = conversationState(f.root, f.issue.id).flowBlocks['block-understand'];
  assert.equal(state.status, 'attention');
  assert.equal(state.startup.status, 'starting');
  await assert.rejects(f.run('understand'), /startup is uncertain/);
  assert.equal(f.calls.filter((call) => call.method === 'turn').length, 0);
});

test('stop reaches explicit command execution and preserves its log', async (t) => {
  const abort = new AbortController();
  let signalStarted;
  const started = new Promise((resolve) => {
    signalStarted = resolve;
  });
  let receivedSignal;
  const f = fixture(t, {
    execute(input) {
      receivedSignal = input.signal;
      writeFileSync(input.log, 'Command began.\n');
      signalStarted();
      return new Promise((_, reject) =>
        input.signal.addEventListener(
          'abort',
          () =>
            reject(
              Object.assign(Error('Command interrupted'), {
                name: 'AbortError',
                evidence: [{ path: input.log, label: 'Interrupted command output' }],
              })
            ),
          { once: true }
        )
      );
    },
  });
  const task = f.run('update-branch', { signal: abort.signal });
  await started;
  abort.abort();
  await assert.rejects(task, (error) => {
    assert.equal(error.name, 'AbortError');
    assert.equal(readFileSync(error.evidence[0].path, 'utf8'), 'Command began.\n');
    return true;
  });
  assert.equal(receivedSignal.aborted, true);
});

export function mergeFixture(
  t,
  {
    target = 'dev',
    seedSettings = true,
    merged = false,
    onWait,
    repair,
    onGit,
    fetchFrom,
    onPush,
    onRemoteHead,
    onReady,
    onLookup,
    onMerge,
    onInspect,
    readFocusedPasses,
    readyChecks,
    github,
    mergeTree,
    mergeNow,
    respond,
    browser,
    verifyWork,
  } = {}
) {
  const observations = [];
  let publishedHead;
  let nextTarget = 0;
  const advanceTarget = () => {
    const file = 'target-' + ++nextTarget + '.txt';
    writeFileSync(join(f.root, file), 'Change on target.\n');
    f.git('add', file);
    f.git('commit', '-m', file);
  };
  const pullRequest = (branch = f.flow.workspace.branch) => ({
    number: 9,
    state: merged ? 'closed' : 'open',
    merged_at: merged ? '2026-11-16T00:00:00Z' : null,
    head: { sha: publishedHead || f.flow.workspace.base, ref: branch, repo: { full_name: 'test/fixture' } },
    base: { ref: target, sha: f.git('rev-parse', target), repo: { full_name: 'test/fixture' } },
  });
  const f = fixture(t, {
    repair,
    respond,
    mergeNow,
    ...(verifyWork && { verifyWork }),
    readFocusedPasses,
    async mergeDelay(interval) {
      await onWait?.(advanceTarget, interval, () => {
        merged = true;
      });
    },
    async execute(input) {
      const { command, cwd, args, log } = input;
      if (command === 'pnpm') return executeCommand(input);
      if (command === 'node') return browser(input);
      if (log) writeFileSync(log, '$ git ' + args.join(' ') + '\n', { flag: 'a' });
      await onGit?.(args);
      const git = (...values) =>
        execFileSync('git', ['-C', cwd, ...values], { encoding: 'utf8', stdio: 'pipe' }).trim();
      if (args[0] === 'fetch') {
        if (fetchFrom)
          return executeCommand({
            ...input,
            args: ['-c', 'url.' + fetchFrom() + '.insteadOf=git@github.com:test/fixture.git', ...args],
          });
        return git('update-ref', args.at(-1).split(':')[1], f.git('rev-parse', target));
      }
      if (args[0] === 'ls-remote') {
        await onRemoteHead?.(args);
        const actual = publishedHead || f.flow.workspace.base;
        return `${actual}\trefs/heads/${f.flow.workspace.branch}`;
      }
      if (args[0] === 'push') {
        const apply = () => {
          publishedHead = args[2].split(':')[0];
          observations.push({ operation: 'push', head: publishedHead });
        };
        return onPush ? onPush(apply) : apply();
      }
      return git(...args);
    },
    async verifyCandidate() {
      assert.fail('Merge must use GitHub checks without invoking local verification.');
    },
    provider: {
      config: { repository: 'test/fixture', target },
      async gh(args, outputPath) {
        if (args[1] === 'repos/test/fixture/git/ref/heads/' + f.flow.workspace.branch)
          return JSON.stringify({
            ref: 'refs/heads/' + f.flow.workspace.branch,
            object: { sha: pullRequest().head.sha },
          });
        if (args[1] === 'repos/test/fixture/git/commits/actual-merge') {
          const checkout = f.flow.workspace.checkout;
          return JSON.stringify({
            sha: 'actual-merge',
            tree: { sha: mergeTree ? mergeTree() : f.git('-C', checkout, 'rev-parse', 'HEAD^{tree}') },
            parents: [f.git('rev-parse', target), pullRequest().head.sha].map((sha) => ({ sha })),
          });
        }
        if (github) {
          const output = await github(args);
          if (outputPath) return writeFileSync(outputPath, output);
          return output;
        }
        return JSON.stringify({
          data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: null } } },
        });
      },
      async findIssueBranchPR(branch) {
        const result = await onLookup?.(pullRequest(branch));
        return result === undefined ? pullRequest(branch) : result;
      },
      async ready(pr, branch, head, settings) {
        assert.equal(head, pr.head.sha);
        observations.push({ operation: 'ready', head });
        await onReady?.(pr, branch, head, settings);
        return {
          head,
          merged,
          target: f.git('rev-parse', target),
          checks: readyChecks?.() ?? [
            {
              name: 'Verify',
              detailsUrl: 'https://github.com/test/fixture/actions/runs/90/job/91',
            },
          ],
          ...(merged ? { merge: { revision: 'actual-merge', url: 'https://example.invalid/pr/9' } } : {}),
        };
      },
      async inspect() {
        return onInspect?.(pullRequest()) ?? pullRequest();
      },
      async merge(_number, head, { beforeMerge }) {
        await beforeMerge();
        await onMerge?.(() => {
          merged = true;
        });
        observations.push({ operation: 'merge', head });
        return {
          revision: 'actual-merge',
          url: 'https://example.invalid/pr/9',
        };
      },
    },
  });
  f.git('remote', 'add', 'origin', 'git@github.com:test/fixture.git');
  if (seedSettings)
    writeFileSync(
      join(f.root, '.issues/git-settings.json'),
      JSON.stringify({ provider: 'github', repository: 'test/fixture', remote: 'origin', target })
    );
  return {
    ...f,
    observations,
    advanceTarget,
    publishHead(head) {
      publishedHead = head;
    },
  };
}

for (const change of ['alias', 'environment', 'candidate', 'unchanged upstream tree']) {
  test('Work and Merge compare focused evidence after a change of ' + change, async (t) => {
    const calls = [];
    const f = mergeFixture(t, {
      browser: async (input) => {
        calls.push([input.command, ...input.args]);
        return executeCommand(input);
      },
    });
    const command = ['node', '--test', 'scripts/example.check.mjs'];
    const original = process.env.TMPDIR;
    t.after(() => {
      if (original === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = original;
    });
    const alias = join(f.root, '.issues/temp');
    fs.symlinkSync(tmpdir(), alias, 'dir');
    f.connection.turn = async (_, checkout) => {
      mkdirSync(join(checkout, 'scripts'));
      writeFileSync(join(checkout, command[2]), "import test from 'node:test'; test('example', () => {});");
      f.git('-C', checkout, 'add', 'scripts');
      f.git('-C', checkout, 'commit', '-qm', 'Register example');
      const proof = '.issues/example.log';
      mkdirSync(join(checkout, '.issues'), { recursive: true });
      const output = execFileSync('node', command.slice(1), {
        cwd: checkout,
        env: { ...process.env, NODE_TEST_CONTEXT: undefined },
        encoding: 'utf8',
      });
      assert.match(output, /example/);
      writeFileSync(join(checkout, proof), output);
      const manifest = { tutorialRequirements, focusedTests: [command], files: { proof } };
      return '```flow-result\n' + JSON.stringify(manifest) + '\n```';
    };
    const { result, artifacts } = await f.run('work');
    assert.equal(result.focusedContext.resolvedTemporaryRoot, realpathSync(tmpdir()));
    f.flow.blocks.push({
      id: 'work',
      kind: 'work',
      attempts: [{ id: 'example', status: 'completed', result, artifacts }],
    });
    f.publishHead(result.head);
    if (change === 'candidate') f.advanceTarget();
    if (change === 'unchanged upstream tree')
      f.git('commit', '--allow-empty', '-qm', 'Advance target without changing inputs');
    process.env.TMPDIR = change === 'environment' ? join(f.root, '.issues') : alias;
    const merged = await f.run('merge');
    const receipt = JSON.parse(readFileSync(merged.result.deliveryReceipt.path));
    const [work] = receipt.workProof.attempts;
    assert.deepEqual(work.focusedContext, result.focusedContext);
    assert.deepEqual(calls, ['alias', 'unchanged upstream tree'].includes(change) ? [] : [command]);
    if (calls.length) {
      const [replay] = receipt.focusedReplays;
      const { context } = JSON.parse(readFileSync(replay.record.path));
      assert.equal(context.temporaryRoot, tmpdir());
      assert.equal(context.resolvedTemporaryRoot, realpathSync(tmpdir()));
      assert.equal(replay.exit, 0);
    }
  });
}

test('Work and Merge retain both named authentication fixtures on the candidate tree', async (t) => {
  const f = mergeFixture(t);
  const focusedTests = ['test:auth:browser', 'test:auth:saved'].map((name) => ['pnpm', 'run', name]);
  const flags = ['--browser', '--saved-auth'];
  const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  writeFileSync(join(f.root, 'package.json'), JSON.stringify({ scripts }));
  f.git('add', 'package.json');
  f.git('commit', '-qm', 'Register auth modes');
  f.connection.turn = async (_, checkout) => {
    mkdirSync(join(checkout, 'scripts'));
    writeFileSync(join(checkout, 'scripts/auth-fixture.py'), 'import sys\nprint("fixture mode", *sys.argv[1:])\n');
    f.git('-C', checkout, 'add', '.');
    f.git('-C', checkout, 'commit', '-qm', 'Add auth fixtures');
    for (const [index, [cmd, ...args]] of focusedTests.entries()) {
      assert.ok(execFileSync(cmd, args, { cwd: checkout, encoding: 'utf8' }).includes('fixture mode ' + flags[index]));
    }
    return '```flow-result\n' + JSON.stringify({ tutorialRequirements, focusedTests }) + '\n```';
  };
  const work = await f.run('work');
  const system = f.calls.find((c) => c.method === 'start').instructions;
  assert.match(system, /only a named script with no trailing arguments/);
  assert.match(system, /record the full\s+command and result separately.*replay gap/);
  assert.deepEqual(work.result.focusedTests, focusedTests);
  for (const [index, flag] of flags.entries()) {
    assert.ok(system.includes(JSON.stringify(focusedTests[index])));
    assert.throws(() => normalizeFocusedTests([['pnpm', 'run', 'test:auth', '--', flag]]), {
      message:
        'Record focused test commands as argument arrays. Command 1, argument 4 "--". Pass only the focused pnpm test script name.',
    });
  }
  f.flow.blocks.push({
    id: 'work',
    kind: 'work',
    attempts: [{ id: 'auth', status: 'completed', result: work.result }],
  });
  f.publishHead(work.result.head);
  const merged = await f.run('merge');
  const receipt = JSON.parse(readFileSync(merged.result.deliveryReceipt.path));
  const { focusedReplays } = receipt;
  assert.deepEqual(
    focusedReplays.map((r) => r.command),
    focusedTests
  );
  assert.equal(receipt.featureProof.current.status, 'passed');
  for (const [index, replay] of focusedReplays.entries()) {
    assert.equal(replay.candidate.tree, work.result.tree);
    assert.ok(readFileSync(replay.log.path, 'utf8').includes('fixture mode ' + flags[index]));
  }
  t.diagnostic(
    JSON.stringify(
      focusedReplays.map(({ candidate, command, exit, log }) => ({ candidate, command, exit, sha256: log.sha256 }))
    )
  );
  const [first, second] = focusedReplays;
  for (const [status, runs] of [
    ['missing', [first]],
    ['failed', [first, { ...second, exit: 1 }]],
  ]) {
    const { current } = deliveryFeatureProof(f.root, { ...receipt, focusedReplays: runs });
    assert.equal(current.status, 'outstanding');
    assert.equal(current.checks[1].status, status);
  }
});

test('Update Branch leaves publication of the updated candidate to Merge', async (t) => {
  const f = mergeFixture(t);
  await f.run('understand');
  f.advanceTarget();
  const update = await f.run('update-branch');
  assert.ok(update.result.fetchedCommit);
  f.flow.blocks.push({
    id: 'updated-branch',
    kind: 'update-branch',
    after: [],
    attempts: [{ status: 'completed', result: update.result }],
  });
  await f.run('merge', { after: ['updated-branch'] });
  assert.ok(f.observations.some(({ operation }) => operation === 'push'));
});

test('focused browser replay retains a hash-named attachment log', async (t) => {
  const { root, git } = fixture(t);
  const candidate = { head: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}') };
  const folder = join(root, '.issues', 'retained-browser');
  mkdirSync(folder);
  const log = 'Saved browser attachment.\n';
  const sha256 = digest(log);
  const name = sha256 + '.log';
  const result = await runFocusedBrowser(
    { signal: new AbortController().signal },
    { checkout: root },
    folder,
    candidate,
    ['node', 'scripts/flow-browser.mjs', '--project-discuss'],
    async (input) =>
      writeBrowserEvidenceFixture(input, {
        ...candidate,
        scenarios: [{ name: 'Project Discuss', passed: true }],
        files: { [name]: log },
      })
  );
  assert.equal(result.files.find((file) => file.label === name)?.sha256, sha256);
  assert.equal(readFileSync(join(folder, name), 'utf8'), log);
});

test('Merge focused replay recognizes each passing browser scenario by name', async (t) => {
  const { root, git } = fixture(t);
  const candidate = { head: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}') };
  const command = [
    'node',
    'scripts/flow-browser.mjs',
    '--ci-part=1a',
    '--project-navigation',
    '--project-investigate',
    '--inbox-flow',
    '--inbox-execution-status',
  ];
  const expectedCases = [
    'The shared Factory header keeps every project tab and relocated control usable',
    'Investigate fills the workspace and restores the selected investigation after Discuss',
    'Issue flow dates, statuses, folder ordering and block drag',
    'Inbox and opened issue share execution and delivery status',
  ];
  const replays = replayFocusedCommands(
    { signal: new AbortController().signal },
    { checkout: root },
    join(root, '.issues'),
    candidate,
    [[{ command, expectedCases }]],
    async ({ command: tool, args, log }) => {
      assert.deepEqual([tool, ...args], command);
      writeFileSync(log, expectedCases.map((name) => `START ${name}\nPASS browser scenario: ${name}\n`).join(''));
    },
    { timing: { measure: (_name, _identity, run) => run() } }
  );
  const { value: replay } = await replays.next();
  assert.deepEqual(
    replay.caseResults,
    expectedCases.map((name) => ({ name, passed: true }))
  );
  assert.equal(replay.exit, 0);
});

const replayFlags = ['--project-navigation', '--project-investigate', '--inbox-flow', '--inbox-execution-status'];
const replayCommand = ['node', 'scripts/flow-browser.mjs', '--ci-part=1a', ...replayFlags];
const replayTitles = [
  'The shared Factory header keeps every project tab and relocated control usable',
  'Investigate fills the workspace and restores the selected investigation after Discuss',
  'Issue flow dates, statuses, folder ordering and block drag',
  'Inbox and opened issue share execution and delivery status',
];

function verifyJob(job, conclusion) {
  return {
    name: 'Verify',
    isRequired: true,
    status: 'COMPLETED',
    conclusion,
    detailsUrl: 'https://github.com/test/fixture/actions/runs/90/job/' + job,
  };
}

function failedVerify(job) {
  return Object.assign(Error('Required Verify failed.'), {
    code: 'ci-failure',
    githubChecks: [{ name: job.name, url: job.detailsUrl }],
    observedChecks: [job],
  });
}

function recoveryGitHub(args, head, check) {
  if (args[1].endsWith('/actions/runs/90')) return JSON.stringify({ head_sha: head, run_attempt: 1 });
  if (args[1] === 'download' && check) {
    const folder = args.at(-1);
    writeFileSync(join(folder, 'browser.log'), 'The original CI browser check failed.\n');
    writeFileSync(
      join(folder, 'ci-summary.json'),
      JSON.stringify({ checks: [{ ...check, exit: 1, log: 'browser.log' }] })
    );
    return '';
  }
  if (args[1] === 'download' || args[1] === 'rerun') throw Error('Unavailable for this original job.');
  if (args[1] === 'view') return 'The original Verify job failed.';
  return JSON.stringify({ data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: null } } } });
}

function committedParser(f) {
  const checkout = f.flow.workspace.checkout;
  const scripts = join(checkout, 'scripts');
  mkdirSync(join(scripts, 'factory-ui'), { recursive: true });
  writeFileSync(
    join(scripts, 'browser-scenario-policy.mjs'),
    readFileSync(new URL('./browser-scenario-policy.mjs', import.meta.url))
  );
  writeFileSync(
    join(scripts, 'factory-ui/flow-failed-test-replay.mjs'),
    "import { stripVTControlCharacters } from 'node:util';\nexport " + observedFocusedPasses.toString()
  );
  f.git('-C', checkout, 'add', 'scripts');
  f.git('-C', checkout, 'commit', '-qm', 'Recognize browser scenario passes in focused Merge replays');
}

function repairResult(result) {
  const file = result.evidence.find(({ label }) => label === 'Merge repair index');
  const round = JSON.parse(readFileSync(file.path)).attempts.at(-1);
  return { round, outcome: JSON.parse(readFileSync(round.result.path)) };
}

async function unchangedBrowserFixture(t, variant) {
  let round = 0;
  let head;
  const runs = [];
  const f = mergeFixture(t, {
    readFocusedPasses(output) {
      return new Set(Array.from(output.matchAll(/^PASS (.+)$/gm), ([, name]) => name));
    },
    onReady(_pr, _branch, checkedHead) {
      if (round < 2) {
        head = checkedHead;
        throw failedVerify(verifyJob('91', 'FAILURE'));
      }
    },
    github: (args) =>
      recoveryGitHub(
        args,
        head,
        round === 1 && { name: 'browser', command: replayCommand, expectedCases: replayTitles }
      ),
    browser({ command, args, log }) {
      assert.deepEqual([command, ...args], replayCommand);
      runs.push(f.git('-C', f.flow.workspace.checkout, 'rev-parse', 'HEAD'));
      const titles = runs.length === 2 && variant === 'different order' ? [...replayTitles].reverse() : replayTitles;
      writeFileSync(log, titles.map((name) => 'START ' + name + '\nPASS browser scenario: ' + name + '\n').join(''));
      if (runs.length === 2 && variant === 'failed scenario')
        throw Object.assign(Error('Scenario failed.'), { exitCode: 1 });
    },
  });
  await f.run('understand');
  const checkout = f.flow.workspace.checkout;
  f.connection.turn = async () => {
    round++;
    if (round === 1) {
      writeFileSync(join(checkout, 'source.txt'), 'First repair\n');
      f.git('-C', checkout, 'commit', '-qam', 'First repair');
    }
    if (round === 2) committedParser(f);
    if (round === 3 && variant === 'changed target') f.advanceTarget();
    return 'Repair finished.';
  };
  return { f, checkout, runs };
}

for (const variant of ['passed', 'failed scenario', 'different order', 'changed target']) {
  test('Merge unchanged candidate browser recheck: ' + variant, async (t) => {
    const { f, checkout, runs } = await unchangedBrowserFixture(t, variant);
    if (variant === 'passed') {
      const result = await f.run('merge');
      const { round, outcome } = repairResult(result);
      assert.equal(round.round, 3);
      assert.equal(outcome.status, 'rechecked');
      assert.deepEqual(outcome.recheck.order, replayTitles);
      assert.deepEqual(outcome.recheck.command, replayCommand);
      assert.equal(outcome.recheck.identity.tree, f.git('-C', checkout, 'rev-parse', 'HEAD^{tree}'));
      assert.equal(outcome.recheck.identity.target, f.git('rev-parse', 'dev'));
      assert.equal(outcome.recheck.identity.head, runs[0]);
      assert.equal(result.result.revision, 'actual-merge');
      t.diagnostic(JSON.stringify(outcome.recheck));
    } else {
      await assert.rejects(
        f.run('merge'),
        variant === 'changed target' ? /comparison target changed/ : /corrected verifier replay failed/
      );
      assert.ok(!f.observations.some(({ operation }) => operation === 'merge'));
    }
    const candidate = f.git('-C', checkout, 'rev-parse', 'HEAD');
    assert.deepEqual(runs, variant === 'changed target' ? [candidate] : [candidate, candidate]);
    assert.equal(f.git('-C', checkout, 'status', '--porcelain'), '');
  });
}

function unchangedCIFixture(t, variant) {
  let repaired = false;
  let original;
  const failed = verifyJob('91', 'FAILURE');
  const passed = verifyJob('92', 'SUCCESS');
  const f = mergeFixture(t, {
    onReady(_pr, _branch, head) {
      original = head;
      if (!repaired || variant === 'failed') throw failedVerify(failed);
      if (variant === 'pending') throw Object.assign(Error('Required Verify pending'), { code: 'STRATEGY_PENDING' });
    },
    onInspect(pr) {
      if (repaired && variant === 'changed head') return { ...pr, head: { ...pr.head, sha: 'f'.repeat(40) } };
      if (repaired && variant === 'changed PR') return { ...pr, number: 10 };
    },
    readyChecks: () => [passed],
    github: (args) => recoveryGitHub(args, original),
  });
  return {
    f,
    failed,
    passed,
    repair() {
      repaired = true;
      if (variant === 'dirty') writeFileSync(join(f.flow.workspace.checkout, 'source.txt'), 'Dirty repair checkout');
      if (variant === 'changed target') f.advanceTarget();
      return 'Checked the hosted rerun.';
    },
  };
}

for (const [variant, diagnostic] of [
  ['passed'],
  ['failed', /Verify failed/],
  ['pending', /Verify pending/],
  ['changed head', /different PR, head or target/],
  ['changed PR', /linked PR source/],
  ['changed target', /comparison target changed/],
  ['dirty', /checkout changed/],
]) {
  test('Merge unchanged candidate required CI recheck: ' + variant, async (t) => {
    const { f, repair, failed, passed } = unchangedCIFixture(t, variant);
    await f.run('understand');
    f.connection.turn = repair;
    const head = f.git('-C', f.flow.workspace.checkout, 'rev-parse', 'HEAD');
    if (diagnostic) {
      await assert.rejects(f.run('merge'), diagnostic);
      assert.ok(!f.observations.some(({ operation }) => operation === 'merge'));
      return;
    }
    const result = await f.run('merge');
    const { round, outcome } = repairResult(result);
    assert.equal(round.failure.revision.commit, head);
    assert.equal(outcome.recheck.identity.head, head);
    assert.equal(outcome.recheck.identity.pr, 9);
    assert.equal(outcome.recheck.identity.target, f.git('rev-parse', 'dev'));
    assert.deepEqual(outcome.recheck.previous, [failed]);
    assert.deepEqual(outcome.recheck.current, [passed]);
    assert.equal(result.result.revision, 'actual-merge');
    assert.equal(f.git('-C', f.flow.workspace.checkout, 'rev-parse', 'HEAD'), head);
    t.diagnostic(JSON.stringify(outcome.recheck));
  });
}

test('Work saves valid single-scenario evidence submitted in orderedBrowserReplay', async (t) => {
  const f = fixture(t);
  const name = 'Queue header';
  const command = ['node', 'scripts/flow-browser.mjs', '--queue-header'];
  const results = '.issues/queue/results.json';
  await f.run('understand');
  const { checkout } = f.flow.workspace;
  const registry = join(checkout, 'scripts', 'browser-scenario-policy.mjs');
  mkdirSync(dirname(registry));
  writeFileSync(registry, `const flowBrowserScenarioNames = { '--queue-header': '${name}' };`);
  f.git('-C', checkout, 'add', 'scripts');
  f.git('-C', checkout, 'commit', '-qm', 'Register browser scenario');
  const baseline = {
    revision: f.git('-C', checkout, 'rev-parse', 'HEAD'),
    tree: f.git('-C', checkout, 'rev-parse', 'HEAD^{tree}'),
  };
  f.git('-C', checkout, 'commit', '--allow-empty', '-qm', 'Record focused candidate');
  const candidate = {
    revision: f.git('-C', checkout, 'rev-parse', 'HEAD'),
    tree: f.git('-C', checkout, 'rev-parse', 'HEAD^{tree}'),
    clean: true,
  };
  const { screenshot, index } = browserAttachmentFixture(checkout, dirname(join(checkout, results)), candidate);
  const attachmentIndex = { path: 'browser-attachments.json', sha256: index.sha256 };
  const manifest = { tutorialRequirements, focusedTests: [command], orderedBrowserReplay: { results } };
  const data = { attachmentIndex, candidate, command, results: [{ name, passed: true }], passed: true };
  f.connection.turn = async () => 'Completed browser check.\n```flow-result\n' + JSON.stringify(manifest) + '\n```';
  const submit = (changes) => {
    writeFileSync(join(checkout, results), JSON.stringify({ ...data, ...changes }));
    return f.run('work');
  };

  const work = await submit();
  const instructions = f.calls.findLast((call) => call.method === 'start' || call.method === 'resume').instructions;
  const guide = readFileSync(new URL('../docs/agents/verification.md', import.meta.url), 'utf8');
  for (const example of [
    { focusedTests: [command], files: { proof: 'queue-proof.json' } },
    { orderedBrowserReplay: { results: 'candidate/results.json', comparison: 'baseline/results.json' } },
  ]) {
    assert.ok(instructions.includes(JSON.stringify(example)));
    assert.ok(guide.includes(JSON.stringify(example)));
  }

  assert.equal(work.status, undefined);
  assert.equal(work.failure, undefined);
  assert.deepEqual(work.result.focusedTests, [command]);
  assert.equal(work.result.orderedBrowserReplay, undefined);
  assert.match(work.summary, /orderedBrowserReplay.*single.*focused/i);
  const proof = work.evidence.find(({ label }) => label === 'Focused Work browser proof');
  assert.deepEqual(work.artifacts.files.proof, proof);
  const bytes = readFileSync(proof.path);
  assert.deepEqual(JSON.parse(bytes), data);
  assert.equal(proof.sha256, digest(bytes));
  t.diagnostic(work.summary.split('\n')[0]);

  const comparison = '.issues/before.json';
  manifest.orderedBrowserReplay.comparison = comparison;
  manifest.files = { proof: '.issues/queue-proof.json' };
  for (const clean of [false, true]) {
    await t.test(`single-scenario comparison with clean=${clean}`, async () => {
      const before = {
        candidate: { ...baseline, clean },
        command,
        results: [{ name, passed: false }],
        passed: false,
        failure: 'Waiting for Merge slot 1',
      };
      attachmentFixtureFile(join(checkout, comparison), before);
      const original = attachmentFixtureFile(join(checkout, manifest.files.proof), { before, after: data });
      const saved = await submit();
      assert.equal(saved.failure, undefined);
      assert.equal(
        saved.evidence.some((file) => file.label === 'Ordered replay comparison'),
        false
      );
      assert.equal(saved.status, undefined);
      assert.match(saved.summary, /comparison.*excluded.*single scenario/i);
      assert.match(saved.summary, /focusedTests.*before.*after.*files\.proof/i);
      t.diagnostic(saved.summary.split('\n')[0]);
      const focused = saved.evidence.find(({ label }) => label === 'Focused Work browser proof');
      assert.deepEqual(JSON.parse(readFileSync(focused.path)), data);
      const { attachments } = JSON.parse(readFileSync(focused.attachmentIndex.path));
      const image = attachments.find((entry) => entry.sha256 === screenshot.sha256);
      assert.equal(digest(readFileSync(join(dirname(focused.path), image.path))), screenshot.sha256);
      assert.equal(saved.artifacts.files.proof.sha256, original.sha256);
      assert.equal(JSON.parse(readFileSync(saved.artifacts.files.proof.path)).before.candidate.clean, clean);
      const attempt = { ...saved, id: 'work-1', status: 'completed' };
      const block = { id: 'work', kind: 'work', after: [], attempts: [attempt] };
      const delivery = deliveryWorkProof(
        { ...f, evidenceRoot: f.root, flow: { ...f.flow, blocks: [block] }, block: { after: ['work'] } },
        saved.result
      );
      assert.deepEqual(delivery.openBrowserReplays, []);
      assert.equal(delivery.attempts[0].orderedBrowserReplay, undefined);
      assert.deepEqual(delivery.attempts[0].focusedTests, [command]);
      assert.equal(delivery.attempts[0].status, 'retained');
    });
  }
  await assert.rejects(submit({ candidate: { ...candidate, clean: false } }), /clean commit/);
  manifest.focusedTests = [];
  await assert.rejects(submit(), /in focusedTests/);
  manifest.focusedTests = [command];

  await t.test('rejects a different commit', async () => {
    await assert.rejects(
      submit({
        candidate: { ...candidate, revision: f.git('rev-parse', 'dev'), tree: f.git('rev-parse', 'dev^{tree}') },
      }),
      /committed Work candidate/
    );
  });
  await t.test('rejects a mismatched tree', async () => {
    await assert.rejects(
      submit({ candidate: { ...candidate, tree: f.git('rev-parse', 'dev^{tree}') } }),
      /actual tree/
    );
  });
  await t.test('rejects inconsistent scenario and run outcomes', async () => {
    await assert.rejects(submit({ results: [{ name, passed: false }] }), /record the registered scenario as passing/);
  });
  await t.test('rejects a failed single scenario', async () => {
    await assert.rejects(
      submit({ passed: false, results: [{ name, passed: false }], failure: 'Unexpected HTTP 400' }),
      /passing run/
    );
  });
});

test('ordered Work replay retains focused passes and carries the emitting scenario through branch refresh and delivery', async (t) => {
  const emitter = 'Pinned chat composer retains its conversation across Factory navigation';
  const observer = 'Local notes capture and handoff preserve flow';
  const command = ['node', 'scripts/flow-browser.mjs', '--local-notes', '--pinned-chat-composer'];
  const focusedTests = command.slice(2).map((selector) => [...command.slice(0, 2), selector]);
  const path = '/api/project-discuss-action';
  const failedResponse = { scenario: emitter, status: 400, path };
  const response = firstUnexpectedResponse([failedResponse], [{ response: failedResponse, scenario: observer }]);
  const gitAt = (cwd, ...args) => f.git('-C', cwd, ...args);
  const identity = (cwd) => ({
    head: gitAt(cwd, 'rev-parse', 'HEAD'),
    tree: gitAt(cwd, 'rev-parse', 'HEAD^{tree}'),
  });
  const f = mergeFixture(t, {
    browser(input) {
      assert.deepEqual(input.args, command.slice(1));
      writeBrowserEvidenceFixture(input, {
        ...identity(input.cwd),
        scenarios: [emitter, observer].map((name) => ({ name, passed: true })),
      });
    },
  });
  await f.run('understand');
  const { checkout } = f.flow.workspace;
  const registry = join(checkout, 'scripts', 'browser-scenario-policy.mjs');
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(registry, `const flowBrowserScenarioNames = { '--local-notes': '${observer}' };`);
  gitAt(checkout, 'add', 'scripts');
  gitAt(checkout, 'commit', '-qm', 'Commit browser comparison without the new scenario');
  const baseline = identity(checkout);
  const baselineResults = '.issues/replay-baseline.json';
  writeFileSync(
    join(checkout, baselineResults),
    JSON.stringify({
      candidate: { revision: baseline.head, tree: baseline.tree, clean: true },
      command,
      results: [{ name: observer, passed: false }],
      passed: false,
      failure: 'Unexpected HTTP 400',
    })
  );
  writeFileSync(
    registry,
    `const flowBrowserScenarioNames = { '--local-notes': '${observer}', '--pinned-chat-composer': '${emitter}' };`
  );
  gitAt(checkout, 'add', 'scripts');
  gitAt(checkout, 'commit', '-qm', 'Commit browser candidate');
  const registered = identity(checkout);
  gitAt(checkout, 'commit', '--allow-empty', '-qm', 'Run candidate on a separate revision');
  const failed = identity(checkout);
  function workReport(passed, comparison, replayCommand = command) {
    const { head, tree } = identity(checkout);
    const results = `.issues/replay-${head}.json`;
    writeFileSync(
      join(checkout, results),
      JSON.stringify({
        candidate: { revision: head, tree, clean: true },
        command: replayCommand,
        results: [
          { name: emitter, passed: true },
          { name: observer, passed },
        ],
        passed,
        ...(passed ? {} : { failure: 'Unexpected HTTP 400', firstUnexpectedResponse: response }),
      })
    );
    return (
      '```flow-result\n' +
      JSON.stringify({ tutorialRequirements, focusedTests, orderedBrowserReplay: { results, comparison } }) +
      '\n```'
    );
  }
  f.connection.turn = async () => workReport(true, baselineResults);
  const passing = await f.run('work');
  const unavailable = `Comparison revision ${baseline.head} does not register --pinned-chat-composer.`;
  assert.equal(passing.status, undefined);
  assert.equal(passing.result.orderedBrowserReplay.exit, 0);
  assert.deepEqual(passing.result.orderedBrowserReplay.candidate, failed);
  assert.equal(passing.result.orderedBrowserReplay.comparisonUnavailable, unavailable);
  assert.ok(passing.summary.includes(unavailable));

  f.connection.turn = async () => workReport(true, baselineResults, [...command, '--unregistered']);
  await assert.rejects(f.run('work'), /--unregistered/);
  const mismatch = '.issues/replay-mismatch.json';
  const baseRun = JSON.parse(readFileSync(join(checkout, baselineResults)));
  writeFileSync(join(checkout, mismatch), JSON.stringify({ ...baseRun, command: command.slice(0, -1) }));
  f.connection.turn = async () => workReport(true, mismatch);
  await assert.rejects(f.run('work'), /same ordered replay command/);

  const comparison = '.issues/registered-comparison.json';
  f.connection.turn = async () => workReport(true, comparison);
  for (const clean of [false, true]) {
    attachmentFixtureFile(join(checkout, comparison), {
      ...baseRun,
      candidate: { revision: registered.head, tree: registered.tree, clean },
    });
    if (!clean) await assert.rejects(f.run('work'), /clean commit/);
    else {
      const compared = await f.run('work');
      assert.equal(compared.status, undefined);
      assert.deepEqual(compared.result.orderedBrowserReplay.comparison.candidate, registered);
    }
  }

  f.connection.turn = async () => workReport(false, baselineResults);
  const work = await f.run('work');
  const replay = work.result.orderedBrowserReplay;
  assert.equal(work.status, 'blocked');
  assert.deepEqual(work.result.focusedTests, focusedTests);
  assert.deepEqual(replay.candidate, failed);
  assert.equal(replay.comparison, undefined);
  assert.match(replay.comparisonUnavailable, /--pinned-chat-composer/);
  assert.deepEqual(replay.firstUnexpectedResponse, { scenario: emitter, status: 400, path });
  assert.match(work.summary, /Pinned chat composer.*HTTP 400/);
  const workBlock = {
    id: 'work',
    kind: 'work',
    after: [],
    attempts: [{ id: 'work-1', status: work.status, result: work.result }],
  };
  f.flow.blocks.push(workBlock);
  f.publishHead(failed.head);
  f.advanceTarget();
  const update = await f.run('update-branch');
  assert.notEqual(update.result.head, failed.head);
  assert.deepEqual(update.result.openBrowserReplays, [replay]);
  const delivery = { id: 'merge', after: ['work'] };
  const advanced = identity(checkout);
  assert.deepEqual(deliveryWorkProof({ ...f, block: delivery }, advanced).openBrowserReplays, [replay]);
  const merged = await f.run('merge', { after: delivery.after });
  const receipt = JSON.parse(readFileSync(merged.result.deliveryReceipt.path, 'utf8'));
  assert.deepEqual(receipt.workProof.attempts[0].orderedBrowserReplay, replay);
  assert.deepEqual(receipt.orderedBrowserReplays[0].candidate, advanced);
  assert.equal(receipt.orderedBrowserReplays[0].exit, 0);
  assert.deepEqual(receipt.workProof.openBrowserReplays, []);
  const { intervals } = retainedMergeTiming(merged);
  const replayTiming = intervals.find((entry) => entry.phase === 'focused-replay' && entry.command);
  assert.deepEqual(replayTiming.command, command);
  assert.equal(replayTiming.revision, advanced.head);
  assert.equal(replayTiming.tree, advanced.tree);
  assert.equal(replayTiming.status, 'passed');
  assert.ok(replayTiming.finishedAt <= intervals.find(({ phase }) => phase === 'merge-confirmation').startedAt);
  t.diagnostic(
    JSON.stringify({ replayTiming, confirmation: intervals.find(({ phase }) => phase === 'merge-confirmation') })
  );

  f.connection.turn = async () => workReport(true, `.issues/replay-${failed.head}.json`);
  const laterWork = await f.run('work');
  assert.equal(laterWork.status, undefined);
  assert.deepEqual(laterWork.result.orderedBrowserReplay.candidate, advanced);
  assert.equal(laterWork.result.orderedBrowserReplay.exit, 0);
  assert.deepEqual(laterWork.result.orderedBrowserReplay.comparison.candidate, failed);
  assert.equal(laterWork.result.orderedBrowserReplay.comparison.exit, 1);
});

const attachmentScenarios = [
  { selector: '--local-notes', name: 'Local notes capture and handoff preserve flow' },
  {
    selector: '--pinned-chat-composer',
    name: 'Pinned chat composer retains its conversation across Factory navigation',
  },
];
const attachmentCommand = ['node', 'scripts/flow-browser.mjs', ...attachmentScenarios.map(({ selector }) => selector)];
const attachmentProofText = 'Separate Work proof remained available.\n';

function attachmentFixtureFile(path, value) {
  const bytes = typeof value === 'string' ? value : JSON.stringify(value);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return { path, sha256: digest(bytes) };
}

function browserAttachmentFixture(root, output, candidate, damage) {
  const screenshotRef = 'screenshots/proof.png';
  const screenshot = attachmentFixtureFile(join(output, screenshotRef), 'Fixture screenshot bytes');
  const measurement = attachmentFixtureFile(join(output, 'fixture-proof.json'), {
    measurements: { drawer: { screenshot: { ...screenshot, path: screenshotRef } } },
  });
  const trace = attachmentFixtureFile(join(output, 'trace.zip'), 'Fixture trace bytes');
  const rawResults = {
    candidate,
    command: attachmentCommand,
    output,
    project: root,
    results: attachmentScenarios.map(({ name }) => ({ name, passed: true })),
    passed: true,
    proof: { ...measurement, path: 'fixture-proof.json' },
    files: [{ name: 'trace.zip', sha256: trace.sha256 }],
  };
  const path = join(output, 'results.json');
  const index = retainProofAttachments(root, root, output, 'browser-attachments.json', rawResults, {
    parent: path,
    output,
  });
  const { attachments } = JSON.parse(readFileSync(index.path));
  const { path: archivedScreenshot } = attachments.find(({ sha256 }) => sha256 === screenshot.sha256);
  const results = attachmentFixtureFile(path, {
    ...rawResults,
    files: [
      ...attachments.map(({ path: name, sha256 }) => ({ name, sha256 })),
      { name: 'browser-attachments.json', sha256: index.sha256 },
    ],
    attachmentIndex: { path: 'browser-attachments.json', sha256: index.sha256 },
  });
  if (damage) {
    rmSync(screenshot.path);
    const archived = join(output, archivedScreenshot);
    if (damage === 'missing') rmSync(archived);
    else writeFileSync(archived, 'Changed screenshot bytes');
  }
  return { results, index, measurement, screenshot, trace, screenshotRef, damage };
}

async function workBrowserAttachmentFixture(f, damage) {
  await f.run('understand');
  const { checkout } = f.flow.workspace;
  const gitAt = (...args) => f.git('-C', checkout, ...args);
  const registry = Object.fromEntries(attachmentScenarios.map(({ selector, name }) => [selector, name]));
  attachmentFixtureFile(
    join(checkout, 'scripts/browser-scenario-policy.mjs'),
    'const flowBrowserScenarioNames = ' + JSON.stringify(registry) + ';'
  );
  gitAt('add', 'scripts');
  gitAt('commit', '-qm', 'Register browser proof scenarios');
  const candidate = { head: gitAt('rev-parse', 'HEAD'), tree: gitAt('rev-parse', 'HEAD^{tree}') };
  const browser = browserAttachmentFixture(
    checkout,
    join(checkout, '.issues/evidence/original-replay'),
    { revision: candidate.head, tree: candidate.tree, clean: true },
    damage
  );
  const text = attachmentFixtureFile(join(checkout, '.issues/replay-proof.txt'), attachmentProofText);
  f.connection.turn = async () =>
    '```flow-result\n' +
    JSON.stringify({
      files: { proof: '.issues/replay-proof.txt' },
      tutorialRequirements,
      focusedTests: [attachmentCommand],
      orderedBrowserReplay: { results: '.issues/evidence/original-replay/results.json' },
    }) +
    '\n```';
  const work = await f.run('work');
  assert.equal(work.failure, undefined);
  assert.deepEqual(work.result.orderedBrowserReplay.candidate, candidate);
  rmSync(checkout, { recursive: true });
  assertRetainedBrowserBundle(work.result.orderedBrowserReplay.results, browser);
  f.flow.blocks.push({
    id: 'work',
    kind: 'work',
    after: [],
    attempts: [{ ...work, id: 'work-attachment-fixture', status: 'completed' }],
  });
  const block = { after: ['work'] };
  const workProof = deliveryWorkProof({ ...f, block, evidenceRoot: f.root }, candidate);
  assert.equal(workProof.attempts[0].file.sha256, text.sha256);
  return { ...browser, text, candidate, workProof };
}

function verificationBrowserAttachmentFixture(f, check, damage) {
  const candidate = { head: f.git('rev-parse', 'HEAD'), tree: f.git('rev-parse', 'HEAD^{tree}') };
  const output = join(f.root, '.issues/original-verification', check);
  const browser = browserAttachmentFixture(
    f.root,
    join(output, 'flow'),
    { revision: candidate.head, tree: candidate.tree, clean: true },
    damage
  );
  const retained = join(f.root, '.issues/retained-verification', check);
  const artifacts = retainBrowserEvidence(output, retained);
  rmSync(output, { recursive: true });
  assertRetainedBrowserBundle(
    artifacts.find(({ sha256 }) => sha256 === browser.results.sha256),
    browser
  );
  const evidence = attachmentFixtureFile(join(retained, 'verification.json'), {
    revision: candidate.head,
    snapshot_tree: candidate.tree,
    checks: [{ name: check, command: attachmentCommand, passed: true, artifacts }],
  });
  const mergeEvidence = [{ candidate, evidence: [evidence] }];
  return { ...browser, candidate, mergeEvidence };
}

function assertRetainedBrowserBundle(file, { results, index, screenshot, damage }) {
  const resultBytes = readFileSync(file.path);
  assert.equal(digest(resultBytes), results.sha256);
  const { attachmentIndex } = JSON.parse(resultBytes);
  const indexPath = join(dirname(file.path), attachmentIndex.path);
  const indexBytes = readFileSync(indexPath);
  assert.equal(digest(indexBytes), index.sha256);
  for (const { path, sha256 } of JSON.parse(indexBytes).attachments) {
    if (damage && sha256 === screenshot.sha256) continue;
    assert.equal(digest(readFileSync(join(dirname(indexPath), path))), sha256);
  }
}

async function retainedBrowserCloseAndRetro(f, { candidate: { head, tree }, workProof, mergeEvidence }) {
  const testedIssueCandidate = { commit: head, tree };
  const deliveryRecord = attachmentFixtureFile(join(f.root, '.issues/close-draft.json'), {
    testedIssueCandidate,
    delivered: testedIssueCandidate,
    workProof,
    mergeEvidence,
  });
  const directory = join(f.root, '.issues/close-proof');
  mkdirSync(directory);
  const saved = retainCloseDeliveryRecord(f.root, directory, { deliveryRecord, checkout: f.flow.workspace?.checkout });
  const manifest = saved.at(-1);
  const close = inspectCloseDeliveryRecord(manifest.path);
  f.service.store.directory = join(f.root, '.issues');
  f.service.codex = f.connection;
  const retro = await runRetro(
    f.service,
    {
      issue: f.issue,
      flow: {
        ...f.flow,
        blocks: [...f.flow.blocks, { kind: 'close', attempts: [{ id: 'closed', evidence: [manifest] }] }],
      },
      signal: new AbortController().signal,
      definition: { prompt: 'Review the retained browser attachments.' },
    },
    () => ({
      async begin() {},
      async ask() {
        return JSON.stringify({ summary: 'Reviewed retained evidence.', recommendations: [] });
      },
      close() {},
    })
  );
  const { sections } = JSON.parse(readFileSync(retro.evidence[0].path));
  const retroClose = JSON.parse(readFileSync(sections.closeDelivery.path));
  return [
    { ...close, read: (entry) => readFileSync(join(directory, entry.path)) },
    {
      testedIssueCandidate: retroClose.testedIssueCandidate,
      attachments: retroClose.archive,
      gaps: retroClose.attachmentGaps,
      read: (entry) => readFileSync(entry.exported.path),
    },
  ];
}

function assertArchivedBrowserAttachments(archive, browser) {
  const {
    candidate: { head, tree },
    results,
    index,
    measurement,
    screenshot,
    trace,
    text,
    screenshotRef,
    damage,
  } = browser;
  assert.deepEqual(archive.testedIssueCandidate, { commit: head, tree });
  const read = ({ sha256 }) => {
    const attachment = archive.attachments.find((entry) => entry.sha256 === sha256);
    assert.ok(attachment, 'Missing archived attachment ' + sha256);
    assert.deepEqual({ revision: attachment.revision, tree: attachment.tree }, { revision: head, tree });
    const bytes = archive.read(attachment);
    assert.equal(digest(bytes), sha256);
    return bytes;
  };
  const raw = JSON.parse(read(results));
  assert.deepEqual(raw.candidate, { revision: head, tree, clean: true });
  assert.deepEqual(raw.attachmentIndex, { path: 'browser-attachments.json', sha256: index.sha256 });
  const originalIndex = JSON.parse(read(raw.attachmentIndex));
  const { measurements } = JSON.parse(read(measurement));
  assert.equal(measurements.drawer.screenshot.path, screenshotRef);
  const indexedScreenshot = originalIndex.attachments.find(({ reference }) => reference === screenshotRef);
  assert.equal(indexedScreenshot.sha256, measurements.drawer.screenshot.sha256);
  assert.equal(read(trace).toString(), 'Fixture trace bytes');
  if (text) assert.equal(read(text).toString(), attachmentProofText);
  if (!damage) {
    assert.equal(read(indexedScreenshot).toString(), 'Fixture screenshot bytes');
    assert.deepEqual(archive.gaps, []);
    return;
  }
  assert.ok(!archive.attachments.some(({ sha256 }) => sha256 === screenshot.sha256));
  const reason = damage === 'missing' ? 'missing' : 'digest-mismatch';
  const gap = archive.gaps.find((entry) => entry.sha256 === screenshot.sha256 && entry.reason === reason);
  assert.ok(gap, JSON.stringify(archive.gaps));
  assert.deepEqual({ revision: gap.revision, tree: gap.tree }, { revision: head, tree });
  if (damage === 'altered') assert.equal(gap.actualSha256, digest('Changed screenshot bytes'));
}

test('Close and Retro retain browser attachments from Work, Flow verification and Boss preflight', async (t) => {
  for (const workflow of ['ordered Work', 'browser', 'boss-preflight-browser-inbox']) {
    for (const damage of [undefined, 'missing', 'altered']) {
      await t.test(workflow + ' with ' + (damage ?? 'intact') + ' attachments', async (t) => {
        const f = fixture(t);
        const browser =
          workflow === 'ordered Work'
            ? await workBrowserAttachmentFixture(f, damage)
            : verificationBrowserAttachmentFixture(f, workflow, damage);
        for (const archive of await retainedBrowserCloseAndRetro(f, browser)) {
          assertArchivedBrowserAttachments(archive, browser);
        }
        t.diagnostic(
          damage
            ? `Close and Retro recorded ${damage === 'missing' ? 'missing' : 'digest-mismatch'} for the indexed screenshot.`
            : 'Close and Retro verified the retained result, index, nested screenshot and trace against the candidate.'
        );
      });
    }
  }
});

test('Merge reports the outstanding Folder Chat proof after external delivery on a different tree', async (t) => {
  const command = ['node', 'scripts/flow-browser.mjs', '--folder-chat'];
  const hostedCheck = 'Observe the hosted deployment.';
  const f = mergeFixture(t, {
    merged: true,
    mergeTree: () => f.git('rev-parse', 'dev^{tree}'),
  });
  await f.run('understand');
  const { base } = f.flow.workspace;
  const tree = f.git('rev-parse', base + '^{tree}');
  f.flow.blocks.push({
    id: 'work',
    kind: 'work',
    attempts: [
      { status: 'completed', result: { head: base, tree, focusedTests: [command], hostedProof: [hostedCheck] } },
    ],
  });
  f.advanceTarget();
  const { result, status, summary } = await f.run('merge');
  assert.equal(status, 'blocked');
  assert.match(summary, /Reconcile delivery/);
  const receipt = JSON.parse(readFileSync(result.deliveryReceipt.path));
  assert.equal(receipt.candidate.tree, tree);
  assert.notEqual(receipt.delivered.tree, tree);
  assert.equal(receipt.delivered.commit, result.revision);
  assert.equal(receipt.featureProof.current.status, 'outstanding');
  assert.deepEqual(result.deliveryVerification, { status: 'pending', reason: receipt.featureProof.current.reason });
  assert.match(result.deliveryVerification.reason, /--folder-chat/);
  assert.equal(receipt.featureProof.outstandingHosted[0].check, hostedCheck);
});

test('Merge and Close retain the timing replay and repair turn after a target refresh', async (t) => {
  const timing = ['node', '--test', 'scripts/verify-ci-timing.check.mjs'];
  const browser = ['node', 'scripts/flow-browser.mjs', '--folder-chat'];
  let readiness = 0;
  const f = mergeFixture(t, {
    onReady() {
      readiness++;
      if (readiness === 1) throw Object.assign(Error('PR #193 timing repair fixture.'), { code: 'ci-failure' });
      if (readiness === 2) f.advanceTarget();
    },
    browser(input) {
      const { head, tree } = identity();
      if (input.args[0] === '--test') {
        assert.deepEqual(input.args, timing.slice(1));
        writeFileSync(input.log, 'Verify timing fixture passed.\n');
        return;
      }
      assert.deepEqual(input.args, browser.slice(1));
      writeBrowserEvidenceFixture(input, { head, tree, scenarios: [{ name: 'Folder chat', passed: true }] });
    },
  });
  await f.run('understand');
  const workspace = f.flow.workspace;
  const issueGit = (...args) => f.git('-C', workspace.checkout, ...args);
  const identity = () => ({ head: issueGit('rev-parse', 'HEAD'), tree: issueGit('rev-parse', 'HEAD^{tree}') });
  const registry = 'scripts/browser-scenario-policy.mjs';
  mkdirSync(join(workspace.checkout, 'scripts'), { recursive: true });
  writeFileSync(
    join(workspace.checkout, registry),
    "const flowBrowserScenarioNames = { '--folder-chat': 'Folder chat' };"
  );
  issueGit('add', registry);
  issueGit('commit', '-m', 'Register folder chat check');
  const workCandidate = identity();
  const proofPath = join(f.root, '.issues', 'work-timing.json');
  writeFileSync(proofPath, JSON.stringify({ ...workCandidate, command: timing, status: 'passed' }));
  const proof = { path: proofPath, sha256: digest(readFileSync(proofPath)) };
  const requested = 'Replay Verify job timing and check Folder Chat.';
  f.flow.request.requestedProof = requested;
  f.flow.blocks.push({
    id: 'work',
    kind: 'work',
    attempts: [
      {
        id: 'work-193',
        status: 'completed',
        result: { ...workCandidate, focusedTests: [timing, browser] },
        artifacts: { files: { proof } },
      },
    ],
  });
  f.publishHead(workCandidate.head);
  const turn = f.connection.turn.bind(f.connection);
  f.connection.turn = async (...args) => {
    writeFileSync(join(workspace.checkout, 'source.txt'), 'Timing repair.\n');
    issueGit('commit', '-am', 'Repair timing check');
    return turn(...args);
  };
  const merged = await f.run('merge');
  const { result } = merged;
  const receipt = JSON.parse(readFileSync(result.deliveryReceipt.path));
  const index = JSON.parse(readFileSync(merged.evidence.find(({ label }) => label === 'Merge repair index').path));
  const [repair] = index.attempts;
  const current = receipt.featureProof.current;
  assert.notEqual(current.candidate.tree, repair.repairedRevision.tree);
  assert.notEqual(current.candidate.tree, workCandidate.tree);
  assert.deepEqual(receipt.workProof.attempts[0].file, proof);
  assert.equal(receipt.workProof.attempts[0].tree, workCandidate.tree);
  assert.equal(current.status, 'passed');
  assert.deepEqual(
    current.checks.map(({ command, status }) => ({ command, status })),
    [
      { command: timing, status: 'passed' },
      { command: browser, status: 'passed' },
    ]
  );
  const timingCheck = current.checks.find(({ command }) => command[1] === '--test');
  assert.equal(timingCheck.status, 'passed');
  const { replay } = timingCheck;
  assert.deepEqual(replay.candidate, identity());
  assert.deepEqual(replay.repairOrigin, {
    attemptId: index.attemptId,
    round: repair.round,
    threadId: repair.conversation.threadId,
    turnId: repair.conversation.turnId,
  });
  assert.ok(conversationMessages(f.root, f.issue.id).some(({ id }) => id === repair.conversation.requestId));
  assert.equal(digest(readFileSync(replay.log.path)), replay.log.sha256);
  f.flow.blocks.push({ kind: 'merge', attempts: [{ status: 'completed', result }] });
  const provider = {
    config: { repository: 'test/fixture', target: 'dev' },
    async inspectExternalDelivery(number) {
      return {
        number,
        head: result.head,
        branch: workspace.branch,
        target: 'dev',
        targetRevision: result.target,
        mergedAt: '2026-12-01T10:00:00Z',
        mergeCommit: result.revision,
      };
    },
  };
  const folder = join(f.root, '.issues');
  await flowClosureArtifact(
    f.service,
    {
      issue: f.issue,
      flow: f.flow,
      block: {},
      input: { confirmed: true },
      signal: new AbortController().signal,
    },
    workspace,
    folder,
    { provider }
  );
  const close = JSON.parse(readFileSync(join(folder, 'merged-delivery.json')));
  assert.deepEqual(close.featureProof.current, current);
  t.diagnostic(
    JSON.stringify({
      work: workCandidate,
      repair: repair.repairedRevision,
      refreshed: replay.candidate,
      origin: replay.repairOrigin,
    })
  );
});

const coordinationCheck = ['node', '--test', 'scripts/boss-delivery.check.mjs'];
const batchCheck = ['node', '--test', 'scripts/boss-batch.check.mjs'];
const publicationCheck = [
  'node',
  '--test',
  '--test-name-pattern=publication orders only pending Merge requests',
  'scripts/boss-delivery.check.mjs',
];
const hostedScenario = 'Verify the staged required checks against the intended GitHub protections.';
const publicationFixture =
  "import { test } from 'node:test'; test('publication orders only pending Merge requests', () => {});\n";

test('Merge retains repaired check results and earlier Work proof through the Artifact store', async (t) => {
  const observations = { batchOrder: ['large', 'small'], selection: ['small'], bytes: 42 };
  const child = { id: 'asset-storage', title: 'Asset Storage', requestedProof: 'Run the Asset Storage browser check.' };
  const focusedCommand = ['node', 'scripts/flow-browser.mjs', '--asset-storage'];
  const secondScenario = ['node', 'scripts/flow-browser.mjs', '--project-discuss'];
  const combinedBrowser = [...focusedCommand, secondScenario.at(-1)];
  const savedCommands = [focusedCommand, coordinationCheck, batchCheck, publicationCheck, secondScenario];
  const gitAt = (cwd, ...args) => f.git('-C', cwd, ...args);
  let firstReadiness = true;
  const f = mergeFixture(t, {
    onReady() {
      if (!firstReadiness) return;
      firstReadiness = false;
      throw Object.assign(Error('Fixture CI failure on the first repair.'), { code: 'ci-failure' });
    },
    browser(input) {
      if (input.args[0] === '--test')
        return executeCommand({ ...input, environment: { NODE_TEST_CONTEXT: undefined } });
      assert.deepEqual(input.args, combinedBrowser.slice(1));
      writeBrowserEvidenceFixture(input, {
        head: gitAt(input.cwd, 'rev-parse', 'HEAD'),
        tree: gitAt(input.cwd, 'rev-parse', 'HEAD^{tree}'),
        scenarios: [{ name: 'Asset Storage', passed: true }],
        files: {
          'asset-storage-observations.json': JSON.stringify(observations),
          'asset-storage.png': 'fixture screenshot bytes',
        },
      });
    },
    onGit(args) {
      if (args[0] === 'push')
        assert.ok(
          existsSync(
            join(
              f.root,
              '.issues/factory-ui/flow-evidence',
              'attempt-2',
              'browser-' + args[2].split(':')[0],
              'asset-storage-observations.json'
            )
          )
        );
    },
  });
  await f.run('understand');
  f.issue.issue_group = { children: [child] };
  const { checkout } = f.flow.workspace;
  const registry = join(checkout, 'scripts', 'browser-scenario-policy.mjs');
  mkdirSync(join(registry, '..'), { recursive: true });
  writeFileSync(
    registry,
    "const flowBrowserScenarioNames = { '--asset-storage': 'Asset Storage', '--project-discuss': 'Project Discuss' };"
  );
  writeFileSync(join(checkout, coordinationCheck.at(-1)), publicationFixture);
  writeFileSync(join(checkout, batchCheck.at(-1)), "import 'node:test';\n");
  writeFileSync(join(checkout, 'source.txt'), 'Work source.\n');
  gitAt(checkout, 'add', 'source.txt');
  gitAt(checkout, 'add', 'scripts');
  gitAt(checkout, 'commit', '-qm', 'Commit Work candidate');
  const work = {
    head: gitAt(checkout, 'rev-parse', 'HEAD'),
    tree: gitAt(checkout, 'rev-parse', 'HEAD^{tree}'),
    focusedTests: savedCommands,
    hostedProof: [hostedScenario],
  };
  const path = join(f.root, '.issues', 'original-work.json');
  writeFileSync(path, '{"original":true}');
  const proof = { path, sha256: digest(readFileSync(path)) };
  const verdictPath = join(f.root, '.issues', 'child-work.json');
  writeFileSync(
    verdictPath,
    JSON.stringify([
      { id: child.id, status: 'passed', observation: 'Work browser check passed.', focusedTests: [focusedCommand] },
    ])
  );
  const subIssueProof = { path: verdictPath, sha256: digest(readFileSync(verdictPath)) };
  f.flow.blocks.push({
    id: 'work',
    kind: 'work',
    attempts: [
      {
        id: 'work-1',
        status: 'completed',
        groupIssueIds: [child.id],
        result: work,
        artifacts: { files: { proof, subIssueProof } },
      },
    ],
  });
  f.publishHead(work.head);
  writeFileSync(join(f.root, 'source.txt'), 'Target source.\n');
  f.git('commit', '-am', 'Advance target with conflicting source');
  const repairTurn = f.connection.turn.bind(f.connection);
  const repairHeads = [];
  f.connection.turn = async (...args) => {
    if (!repairHeads.length) assert.match(gitAt(checkout, 'ls-files', '-u'), /source.txt/);
    writeFileSync(join(checkout, 'source.txt'), `Work and target source, repair ${repairHeads.length + 1}.\n`);
    gitAt(checkout, 'add', 'source.txt');
    if (repairHeads.length) {
      failCoordinationReplay(checkout, gitAt);
      gitAt(checkout, 'commit', '-m', 'Repair candidate');
    } else {
      gitAt(checkout, 'commit', '--no-edit');
    }
    repairHeads.push(gitAt(checkout, 'rev-parse', 'HEAD'));
    await repairTurn(...args);
    const path = '.issues/merge-target-update.json';
    writeFileSync(
      join(checkout, path),
      JSON.stringify({
        sourceCommit: gitAt(checkout, 'rev-parse', 'HEAD'),
        sourceTree: gitAt(checkout, 'rev-parse', 'HEAD^{tree}'),
        sourceDiff: '',
        sourceClean: true,
        sourceEnvironment: { node: process.version },
        fixture: 'GitHub responses are simulated.',
        scenarios: [{ result: { head: 'fixture-head', revision: 'fixture-merge' } }],
      })
    );
    return (
      'Repair retained browser evidence.\n```flow-result\n' + JSON.stringify({ files: { result: path } }) + '\n```'
    );
  };
  const outcome = await f.run('merge', {
    definition: {
      mergeWorkflow: { policy: 'automatic', pollSeconds: 5, checkTimeoutSeconds: 900, repairAttempts: 3 },
      artifacts: [{ key: 'result', kind: 'file', label: 'Repair result' }],
    },
  });
  const receipt = JSON.parse(readFileSync(outcome.result.deliveryReceipt.path));
  assert.equal(receipt.candidate.commit, outcome.result.head);
  assert.notEqual(receipt.candidate.tree, work.tree);
  assert.equal(receipt.workProof.attempts[0].status, 'different-tree');
  assert.deepEqual(receipt.workProof.attempts[0].file, proof);
  assert.equal(receipt.browser.exit, 0);
  assert.deepEqual(receipt.browser.command, combinedBrowser);
  assert.equal(receipt.comparisonTarget, f.git('rev-parse', 'dev'));
  assert.deepEqual(receipt.browser.children, [
    {
      id: child.id,
      attemptId: 'work-1',
      checks: [focusedCommand],
      shared: false,
      qualification: 'The replay used the saved scenarios in a combined browser command.',
    },
  ]);
  assert.deepEqual(receipt.workProof.groupAttempts[0].scope, [child.id]);
  assert.equal(receipt.workProof.groupAttempts[0].tree, work.tree);
  assert.equal(receipt.workProof.groupAttempts[0].file.sha256, subIssueProof.sha256);
  const { repairBrowserProof } = receipt;
  assert.equal(repairBrowserProof.attemptId, 'attempt-2');
  assert.equal(repairBrowserProof.round, 2);
  assert.equal(repairBrowserProof.sourceCommit, receipt.candidate.commit);
  assert.equal(repairBrowserProof.sourceTree, receipt.candidate.tree);
  assert.deepEqual(repairBrowserProof.environment, {
    node: process.version,
    fixture: 'GitHub responses are simulated.',
  });
  assert.equal(digest(readFileSync(repairBrowserProof.file.path)), repairBrowserProof.file.sha256);
  assert.equal(receipt.jobs[0].jobId, '91');
  assert.deepEqual(
    receipt.featureProof.repairs.map(({ candidate }) => candidate.commit),
    repairHeads
  );
  assert.deepEqual(receipt.featureProof.commands, savedCommands);
  assert.equal(receipt.featureProof.current.status, 'outstanding');
  assert.equal(receipt.featureProof.current.candidate.tree, receipt.candidate.tree);
  assert.deepEqual(receipt.featureProof.current.scenarios, [{ name: 'Asset Storage', passed: true }]);
  assert.equal(receipt.workProof.attempts[0].head, work.head);
  assert.equal(receipt.workProof.attempts[0].tree, work.tree);
  assertRepairedFocusedChecks(outcome, receipt);
  const artifacts = await openArtifactStore({ id: 'proof', kind: 'files' }, { root: f.root, projectId: 'factory' });
  const manifest = await collectEvidence({ root: f.root, flow: outcome, artifacts });
  assert.deepEqual(manifest.gaps, []);
  const observation = manifest.files.find(({ path }) => path.endsWith('asset-storage-observations.json'));
  assert.equal(observation.ref.storeId, 'proof');
  assert.deepEqual(JSON.parse(await artifacts.get(observation.ref)), observations);
  const screenshot = receipt.browser.files.find(({ path }) => path.endsWith('.png'));
  assert.equal(digest(readFileSync(screenshot.path)), screenshot.sha256);
  t.diagnostic(JSON.stringify(repairedProofObservations(receipt)));
  await verifyDeliveredBrowserRetrospective(f, outcome, repairBrowserProof, 'failed');
  const failedReplay = receipt.featureProof.current.checks.find(({ status }) => status === 'failed').replay;
  rmSync(failedReplay.log.path);
  const withMissingCoordination = await verifyDeliveredBrowserRetrospective(f, outcome, repairBrowserProof, 'missing');
  t.diagnostic(JSON.stringify({ closeWithMissingCoordination: withMissingCoordination }));
  delete receipt.browser;
  receipt.browserReplays = receipt.browserReplays.filter(({ candidate }) => candidate.head !== outcome.result.head);
  receipt.featureProof.repairs.at(-1).replays = receipt.featureProof.repairs
    .at(-1)
    .replays.filter(({ command }) => command[1] !== 'scripts/flow-browser.mjs');
  const withoutReplay = JSON.stringify(receipt);
  writeFileSync(outcome.result.deliveryReceipt.path, withoutReplay);
  outcome.result.deliveryReceipt.sha256 = digest(withoutReplay);
  await verifyDeliveredBrowserRetrospective(f, outcome, repairBrowserProof, 'missing', false);
});

function failCoordinationReplay(checkout, gitAt) {
  const path = coordinationCheck.at(-1);
  writeFileSync(
    join(checkout, path),
    publicationFixture +
      "test('restart recovery', () => { throw Error('Fixture coordination regression after repair.'); });\n"
  );
  gitAt(checkout, 'add', path);
}

function assertRepairedFocusedChecks(outcome, receipt) {
  const indexFile = outcome.evidence.find(({ label }) => label === 'Merge repair index');
  const index = JSON.parse(readFileSync(indexFile.path));
  assert.deepEqual(
    receipt.featureProof.repairs.map(({ featureCheck }) => featureCheck.checks.map(({ status }) => status)),
    [
      ['passed', 'passed', 'passed', 'passed', 'missing'],
      ['passed', 'failed', 'passed', 'passed', 'missing'],
    ]
  );
  for (const [position, repair] of receipt.featureProof.repairs.entries()) {
    const { round, candidate, replays } = repair;
    for (const replay of replays) {
      assert.deepEqual(replay.candidate, { head: candidate.commit, tree: candidate.tree });
      assert.equal(replay.repairAttemptId, `${index.attemptId}-repair-${round}`);
      assert.equal(replay.environment.node, process.version);
      assert.equal(digest(readFileSync(replay.log.path)), replay.log.sha256);
    }
    assert.deepEqual(index.attempts[position].replays, replays);
  }
  const { replay } = receipt.featureProof.current.checks[1];
  assert.deepEqual(replay.command, coordinationCheck);
  assert.equal(replay.exit, 1);
  assert.match(readFileSync(replay.log.path, 'utf8'), /Fixture coordination regression after repair/);
  assert.deepEqual(
    receipt.featureProof.outstandingHosted.map(({ check, status }) => ({ check, status })),
    [{ check: hostedScenario, status: 'missing' }]
  );
}

function repairedProofObservations({ workProof, featureProof }) {
  return {
    original: workProof.attempts[0],
    repairs: featureProof.repairs.map(({ before, candidate, replays }) => ({
      before,
      candidate,
      replays: replays.map(({ command, exit, log, repairAttemptId, environment }) => ({
        command,
        exit,
        repairAttemptId,
        environment,
        log: readFileSync(log.path, 'utf8'),
      })),
    })),
    outstandingHosted: featureProof.outstandingHosted,
  };
}

async function verifyDeliveredBrowserRetrospective(f, merge, proof, coordination, retained = true) {
  f.service.store.directory = join(f.root, '.issues');
  f.service.codex = f.connection;
  const retro = await runRetro(
    f.service,
    {
      issue: f.issue,
      flow: {
        ...f.flow,
        blocks: [
          ...f.flow.blocks,
          { kind: 'merge', label: 'Merge', attempts: [{ id: proof.attemptId, status: 'completed', ...merge }] },
        ],
      },
      signal: new AbortController().signal,
      definition: { prompt: 'Review the fixture.' },
    },
    () => ({
      async begin() {},
      async ask() {
        return JSON.stringify({ summary: 'Reviewed fixture evidence.', recommendations: [] });
      },
      close() {},
    })
  );
  const index = JSON.parse(readFileSync(retro.evidence[0].path));
  const [delivery] = JSON.parse(readFileSync(index.sections.deliveryReceipts.path));
  const [work, ...replays] = JSON.parse(readFileSync(index.sections.groupVerifications.path));
  const closure = JSON.parse(readFileSync(index.sections.groupClosure.path));
  assert.equal(work.attemptId, 'work-1');
  assert.equal(digest(readFileSync(work.proof.path)), work.proof.sha256);
  assert.equal(closure.featureProof.current.status, 'outstanding');
  assert.deepEqual(
    closure.featureProof.current.checks.map(({ status }) => status),
    [retained ? 'passed' : 'missing', coordination, 'passed', 'passed', 'missing']
  );
  assert.deepEqual(
    closure.featureProof.outstandingHosted.map(({ check, status }) => ({ check, status })),
    [{ check: hostedScenario, status: 'missing' }]
  );
  if (retained) {
    const replay = replays.find(({ finalCandidate }) => finalCandidate);
    assert.deepEqual(replay.candidate, { head: delivery.candidate.commit, tree: delivery.candidate.tree });
    assert.equal(replay.delivered.jobs[0].jobId, '91');
    assert.equal(replay.delivered.comparisonTarget, delivery.comparisonTarget);
    assert.equal(replay.children[0].id, closure.children[0].id);
    assert.equal(digest(readFileSync(replay.log.path)), replay.log.sha256);
    assert.match(closure.children[0].applicability, /replay covers the earlier check/);
    assert.equal(closure.children[0].browserReplay.log.sha256, replay.log.sha256);
  } else {
    assert.equal(closure.children[0].outstandingProof, f.issue.issue_group.children[0].requestedProof);
    assert.equal(closure.children[0].browserReplay, undefined);
  }
  assert.equal(delivery.repairBrowserProof.file.sha256, proof.file.sha256);
  assert.equal(digest(readFileSync(delivery.repairBrowserProof.file.path)), proof.file.sha256);
  assert.match(readFileSync(delivery.repairBrowserProof.file.path, 'utf8'), /GitHub responses are simulated/);
  const { candidate, checks } = closure.featureProof.current;
  return {
    candidate,
    checks: checks.map(({ command, status }) => ({ command, status })),
    outstandingHosted: closure.featureProof.outstandingHosted,
  };
}

const headingsChild = {
  id: '20261224T143504509-51faf39a00948748',
  title: 'Show issue numbers and make groups headings in Daily closure review',
  wording:
    'Show issue numbers and make groups headings in Daily closure review\n\n## Requirements\n- Prefix every standalone issue, group heading and sub-issue title with its display number, as in `#1234 Fix login errors`.\n- Keep each group’s title and original issue link above its sub-issues. Omit the Reviewed/Unreviewed badge, Review and Mark reviewed controls, and the entire Verified behavior section, including any recorded behaviors or empty message.\n- Exclude groups from outstanding review counts and completion requirements. Reviewing all sub-issues completes the group’s review without a separate action.\n- Preserve standalone and sub-issue evidence, review actions and individual statuses. Apply these rules to both historical and new closures without deleting retained evidence.\n\n## Acceptance checks\n- Check a historical day and a new day with standalone and grouped closures. Verify the numbers, hierarchy and original issue links.\n- Check groups with and without recorded behaviors. Neither displays a report or review controls. Individual issues still show their reports or empty message.\n- Verify outstanding counts with partially reviewed children, after reviewing the final child and after reload. An outstanding standalone issue still counts independently.',
  requestedProof: 'Demonstrate the behavior requested in the original issue.',
};

test('Work saves a standalone Daily decision and rejects missing or unjustified exemptions', async (t) => {
  const manifest = {};
  const f = fixture(t, {
    prepareWorkDependencies: async () => {},
    respond: () => '```flow-result\n' + JSON.stringify(manifest) + '\n```',
  });
  await assert.rejects(f.run('work'), /tutorialRequirements/);
  manifest.focusedTests = [];
  manifest.tutorialRequirements = [{ id: f.issue.id, command: null }];
  await assert.rejects(f.run('work'), /short reason/);
  manifest.tutorialRequirements = tutorialRequirements;
  const work = await f.run('work');
  assert.deepEqual(work.result.tutorialRequirements, tutorialRequirements);
});

const settingsOwner = '20261226T100000000-0000000000000491';
const mergeOwner = '20261226T110000000-0000000000000503';
const absorbedSettings = '20261226T090000000-0000000000000490';
const absorbedChat = '20261226T103000000-0000000000000502';
const settings = ['node', '--test', 'scripts/openai-header.check.mjs'];
const warning = ['node', '--test', 'scripts/merge-warning-browser.check.mjs'];
const chat = ['node', '--test', 'scripts/sidebar-chat-input.check.mjs'];
const compatibility = ['node', '--test', 'scripts/flow-compatibility.check.mjs'];

function tutorialResponse(input, checkout, commands, change) {
  const { tutorialSubjectIds } = input.workExecution;
  assert.ok(Array.isArray(tutorialSubjectIds), 'Work must list tutorialSubjectIds');
  const interactive = commands.filter((command) => command !== compatibility);
  const tutorialRequirements = tutorialSubjectIds.map((id, i) => ({ id, command: interactive[i] }));
  const walkthroughs = interactive.map((command, i) => ({
    issueId: tutorialSubjectIds[input.subIssues ? i : 0],
    command,
    surface: 'Factory',
    steps: [
      {
        before: '/9j/AA==',
        after: '/9j/BB==',
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        instruction: 'Open the control',
        expected: command.at(-1),
      },
    ],
  }));
  const files = { proof: '.issues/daily.json' };
  writeFileSync(join(checkout, files.proof), JSON.stringify({ walkthroughs }));
  if (input.subIssues) {
    files.subIssueProof = '.issues/children.json';
    const verdicts = tutorialRequirements.map(({ id, command }) => ({
      id,
      status: 'passed',
      observation: 'Checked the control',
      focusedTests: [command],
    }));
    writeFileSync(join(checkout, files.subIssueProof), JSON.stringify(verdicts));
  }
  change?.(tutorialRequirements);
  return '```flow-result\n' + JSON.stringify({ focusedTests: commands, tutorialRequirements, files }) + '\n```';
}

function dailyTutorials(f, work, children) {
  const checks = work.result.focusedTests.map((command) => ({
    command,
    status: 'passed',
    workAttempt: { file: work.artifacts.files.proof },
  }));
  const current = { status: 'passed', checks };
  const workProof = {
    attempts: [work.result],
    children,
    groupAttempts: children ? [retainedGroupAttempt(f.root, work)] : [],
  };
  const artifact = deliveryTutorials(f.root, f.issue, { workProof, featureProof: { current } }, (file) => ({
    bytes: readFileSync(file.path),
  }));
  const closure = { at: '2026-12-27T11:00:00Z', reason: 'fixed' };
  prepareClosureReview(f.root, f.issue, closure, { ...artifact, verifiedChecks: verifiedChecks(current) });
  retainClosureReviews(f.root, { ...f.issue, closure });
  const entry = closureReviewEntry(f.root, closure.review_id);
  assert.deepEqual(entry.tutorialRequirements, work.result.tutorialRequirements);
  assert.deepEqual(
    entry.guide.observations,
    work.result.focusedTests.map((command) => 'Passed · ' + command.join(' '))
  );
  return entry;
}

for (const { id, source, wording, goal, commands } of [
  {
    id: settingsOwner,
    source: absorbedSettings,
    wording: 'Check Remote compatibility automatically. Include #490 Settings authentication.',
    goal: 'Keep automatic Remote checks and show authentication in Settings.',
    commands: [compatibility, settings],
  },
  {
    id: mergeOwner,
    source: absorbedChat,
    wording: 'Show a merge warning and include #502 sidebar chat input.',
    goal: 'Track the merge warning under ' + mergeOwner + ' and sidebar chat under ' + absorbedChat + '.',
    commands: [warning, chat],
  },
]) {
  test('Work tutorial subjects after Retro for #' + Number(id.slice(-4)), async (t) => {
    const details = [
      { key: 'wording', value: wording },
      { key: 'goal', value: goal },
      { key: 'knownFacts', value: 'Absorbed source ' + source },
    ];
    let change;
    const f = fixture(t, {
      prepareWorkDependencies: async () => {},
      respond(prompt, checkout) {
        const input = JSON.parse(prompt);
        assert.deepEqual(input.details, details);
        assert.deepEqual(input.workExecution.tutorialSubjectIds, [id]);
        assert.match(input.workExecution.browserCoverage, /individual test name/);
        assert.match(
          input.workExecution.tutorialRequirements,
          /source references and tracking instructions.*without adding tutorial subjects/i
        );
        assert.match(
          input.workExecution.tutorialRequirements,
          /only if the entire subject has no meaningful user interaction/
        );
        return tutorialResponse(input, checkout, commands, change);
      },
    });
    f.issue.id = f.flow.issueId = id;
    f.issue.content = wording;
    f.flow.request.goal = goal;
    const run = () => f.run('work', { details });
    const work = await run();
    assert.deepEqual(work.result.tutorialRequirements, [{ id, command: id === settingsOwner ? settings : warning }]);
    assert.deepEqual(work.result.focusedTests, commands);
    const entry = dailyTutorials(f, work);
    const screens = reviewScreens(f.root, entry.id);
    assert.deepEqual(
      screens.map((item) => [item.issueId, item.command]),
      commands.filter((c) => c !== compatibility).map((c) => [id, c])
    );
    t.diagnostic(
      JSON.stringify({
        owner: entry.issueId,
        checks: entry.guide.observations,
        recordings: screens.map((item) => item.command),
      })
    );
    change = (rows) => {
      if (id === settingsOwner)
        Object.assign(rows[0], { command: null, reason: 'Remote compatibility runs automatically.' });
      rows.push({ id: source, command: commands[1] });
    };
    await assert.rejects(run(), /one tutorial requirement/);
    change = (rows) => rows.push(rows[0]);
    await assert.rejects(run(), /one tutorial requirement/);
    change = (rows) => rows.pop();
    await assert.rejects(run(), /one tutorial requirement/);
    change = (rows) => (rows[0].command = ['node', '--test', 'scripts/other.check.mjs']);
    await assert.rejects(run(), /must match a focused Work check/);
    change = (rows) => (rows[0].command = null);
    await assert.rejects(run(), /short reason/);
  });
}

test('Work tutorial subjects follow attached children in the current attempt', async (t) => {
  const children = [
    { id: mergeOwner, title: 'Merge warning' },
    { id: absorbedChat, title: 'Sidebar chat' },
  ];
  const f = fixture(t, {
    prepareWorkDependencies: async () => {},
    respond(prompt, checkout) {
      const input = JSON.parse(prompt);
      const commands = input.subIssues.attached.map((child) => (child.id === mergeOwner ? warning : chat));
      return tutorialResponse(input, checkout, commands);
    },
  });
  f.issue.issue_group = { children };
  for (const scope of [children, children.slice(1)]) {
    const attempt = scope === children ? {} : { groupIssueIds: [absorbedChat] };
    const work = await f.run('work', { attempt });
    const rows = scope.map(({ id }) => ({ id, command: id === mergeOwner ? warning : chat }));
    assert.deepEqual(work.result.tutorialRequirements, rows);
    const entry = dailyTutorials(f, work, scope);
    for (const { id, command } of rows) {
      const screens = childWalkthroughs(f.root, entry.id, id, [command]);
      assert.deepEqual(
        screens.map((item) => item.command),
        [command]
      );
      t.diagnostic(JSON.stringify({ owner: id, recordings: screens.map((item) => item.command) }));
    }
  }
});

test('Work binds grouped Daily recordings to the attached children and passing commands', async (t) => {
  const command = ['node', '--test', 'scripts/capture-tutorial.check.mjs'];
  const visual = { id: headingsChild.id, command };
  const storage = { id: 'storage', command: null, reason: 'Logs are stored automatically.' };
  const manifest = { focusedTests: [command], tutorialRequirements: [visual, storage] };
  const f = fixture(t, {
    prepareWorkDependencies: async () => {},
    respond() {
      return '```flow-result\n' + JSON.stringify(manifest) + '\n```';
    },
  });
  f.issue.issue_group = { children: [headingsChild, { id: 'storage', title: 'Store logs' }] };
  const work = await f.run('work');
  assert.deepEqual(work.result.tutorialRequirements, [visual, storage]);
  manifest.tutorialRequirements = [storage];
  await assert.rejects(f.run('work'), /one tutorial requirement for each attached child/);
  manifest.tutorialRequirements = [storage, { ...visual, command: ['node', '--test', 'scripts/other.check.mjs'] }];
  await assert.rejects(f.run('work'), /must match a focused Work check/);
});

async function groupedTutorialFixture(t, includeHeadings, runSecond, file = 'scripts/inline.check.mjs') {
  const command = ['node', '--test', 'scripts/capture-tutorial.check.mjs'];
  const second = ['node', '--test', file];
  const focusedTests = [command, second];
  const children = [headingsChild, { id: 'sort', title: 'Sort entries' }, { id: 'storage', title: 'Store logs' }];
  const tutorialRequirements = children.map(({ id }) =>
    id === 'storage' ? { id, command: null, reason: 'Logs are stored automatically.' } : { id, command }
  );
  const walkthroughs = children.slice(includeHeadings ? 0 : 1, 2).map(({ id, title }) => ({
    issueId: id,
    command,
    surface: 'Factory',
    steps: [
      {
        before: '/9j/AA==',
        after: '/9j/BB==',
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        instruction: 'Open Daily',
        expected: title,
      },
    ],
  }));
  const f = mergeFixture(t, {
    browser({ args, log, environment }) {
      if (args.at(-1) === second.at(-1)) {
        if (runSecond) return runSecond(log);
        return writeFileSync(log, 'ok 1 - inline editor\n');
      }
      assert.deepEqual(args, command.slice(1));
      writeFileSync(log, 'ok 1 - Daily recordings\n');
      for (const item of walkthroughs)
        writeFileSync(
          join(environment.TIMEY_FOCUSED_TEST_OUTPUT, 'tutorial-' + item.issueId + '.json'),
          JSON.stringify(item)
        );
    },
  });
  await f.run('understand');
  f.issue.issue_group = { children };
  const { checkout } = f.flow.workspace;
  const git = (...args) => f.git('-C', checkout, ...args);
  mkdirSync(join(checkout, 'scripts/factory-ui'), { recursive: true });
  writeFileSync(join(checkout, 'scripts/factory-ui/daily.js'), 'export const daily = true;');
  for (const check of focusedTests) writeFileSync(join(checkout, check.at(-1)), "import 'node:test';");
  git('add', 'scripts');
  git('commit', '-m', 'Change Daily headings');
  const head = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const retain = (name, value) => {
    const path = join(f.root, '.issues', name);
    const bytes = JSON.stringify(value);
    writeFileSync(path, bytes);
    return { path, sha256: digest(bytes) };
  };
  const verdicts = children.map(({ id }) => ({
    id,
    status: 'passed',
    observation: 'Focused check passed',
    focusedTests,
  }));
  const files = { proof: retain('daily.json', { walkthroughs }), subIssueProof: retain('children.json', verdicts) };
  const result = { head, tree, focusedTests, tutorialRequirements };
  f.flow.blocks.push({
    id: 'work',
    kind: 'work',
    attempts: [{ id: 'daily-work', status: 'completed', result, artifacts: { files } }],
  });
  f.publishHead(head);
  return { f, head };
}

for (const diagnostic of ['', 'HTTP 401', 'HTTP 403', 'permission denied', 'ENOTFOUND', 'ETIMEDOUT', 'TAP HTTP 403']) {
  test('Merge dispatches one repair for a focused assertion with ' + (diagnostic || 'no diagnostic'), async (t) => {
    const events = [];
    const assertion = 'This flow changed. Refresh before saving this edit.';
    const { f } = await groupedTutorialFixture(
      t,
      true,
      (log) => {
        events.push('check');
        if (events.length > 1) return writeFileSync(log, 'ok 1 - Merge dispatch\n');
        const info = diagnostic && '# PR #42 fixture failed: ' + diagnostic + ' password=ghp_fixture\n';
        const failure = diagnostic.startsWith('TAP')
          ? `not ok 1 - Merge dispatch\n  ---\n  error: '${assertion}'\n  code: 'ERR_ASSERTION'\n  ...\n`
          : '✖ Merge dispatch\n  AssertionError [ERR_ASSERTION]: ' + assertion + '\n';
        writeFileSync(log, info + failure);
        throw Object.assign(Error('Check failed'), { exitCode: 1 });
      },
      'scripts/github-quota-guard.check.mjs'
    );
    const turn = f.connection.turn.bind(f.connection);
    f.connection.turn = async (...args) => {
      events.push('repair');
      const { failure, evidence } = JSON.parse(args[2]);
      assert.match(failure, /node --test scripts\/github-quota-guard\.check\.mjs/);
      assert.ok(failure.includes(assertion));
      const log = evidence.find(({ label }) => label === 'Focused Merge check output');
      const retained = readFileSync(log.path, 'utf8');
      assert.ok(retained.includes(diagnostic));
      if (diagnostic) assert.match(retained, /\[redacted\]/);
      assert.doesNotMatch(failure + retained, /ghp_fixture/);
      const { checkout } = f.flow.workspace;
      writeFileSync(join(checkout, 'source.txt'), 'Repaired dispatch.\n');
      f.git('-C', checkout, 'commit', '-am', 'Repair dispatch');
      return turn(...args);
    };
    t.after(() => t.diagnostic(JSON.stringify(events)));
    const prepared = await f.run('merge', humanFirstMerge);
    assert.deepEqual(events, ['check', 'repair', 'check']);
    assert.equal(prepared.status, 'blocked');
    assert.ok(!f.observations.some(({ operation }) => operation === 'merge'));
    const merged = await approveMerge(f, prepared);
    assert.equal(merged.result.revision, 'actual-merge');
    assert.equal(events.filter((event) => event === 'repair').length, 1);
  });
}

for (const reason of [
  'HTTP 403',
  'listen EACCES: permission denied',
  'getaddrinfo ENOTFOUND',
  'connect ETIMEDOUT',
  'getaddrinfo EAI_AGAIN',
]) {
  test('Merge stops a focused operation failure without repair or retry: ' + reason, async (t) => {
    let checks = 0;
    const { f } = await groupedTutorialFixture(t, true, (log) => {
      checks++;
      const output = reason.includes('EAI_AGAIN')
        ? `not ok 1 - lookup\n  ---\n  error: '${reason}'\n  code: 'EAI_AGAIN'\n  ...\n`
        : 'Error: ' + reason + '\n';
      writeFileSync(log, output);
      throw Object.assign(Error('Check failed'), { exitCode: 1 });
    });
    const turns = () => f.calls.filter(({ method }) => method === 'turn').length;
    const before = turns();
    await assert.rejects(f.run('merge'), (error) => error.message.includes(reason));
    assert.equal(checks, 1);
    assert.equal(turns(), before);
    assert.deepEqual(f.observations, []);
  });
}

test('Merge reports a focused timeout and keeps successful Daily recordings', async (t) => {
  const { f } = await groupedTutorialFixture(t, true, (log) => {
    writeFileSync(log, 'TimeoutError: waiting for inline editor exceeded 30000ms.\n1 test failed\n');
    throw Object.assign(Error('Check failed'), { exitCode: 1 });
  });
  await assert.rejects(f.run('merge'), (error) => {
    assert.match(error.message, /node --test scripts\/inline\.check\.mjs/);
    assert.match(error.message, /TimeoutError: waiting for inline editor/);
    assert.doesNotMatch(error.message, /Missing verified Daily tutorial/);
    const recording = error.evidence.find(({ label }) => label === 'tutorial-sort.json');
    assert.equal(JSON.parse(readFileSync(recording.path, 'utf8')).surface, 'Factory');
    return true;
  });
  assert.ok(!f.observations.some(({ operation }) => operation === 'merge'));
});

async function checkDailyClose({ f, head }) {
  const { workspace } = f.flow;
  const provider = {
    config: { repository: 'test/fixture', target: 'dev' },
    async findByBranch() {
      return { number: 9 };
    },
    async inspectExternalDelivery(number) {
      return {
        number,
        head,
        branch: workspace.branch,
        target: 'dev',
        targetRevision: head,
        mergedAt: '2026-12-01T10:00:00Z',
        mergeCommit: head,
      };
    },
  };
  return flowClosureArtifact(
    f.service,
    { issue: f.issue, flow: f.flow, block: {}, input: { confirmed: true }, signal: new AbortController().signal },
    workspace,
    join(f.root, '.issues'),
    { provider }
  );
}

for (const operation of ['Merge', 'Close']) {
  test(operation + ' checks grouped Daily recordings for #413 and its visual sibling', async (t) => {
    const run = async (includeHeadings) => {
      const fixture = await groupedTutorialFixture(t, includeHeadings);
      if (operation === 'Close') return checkDailyClose(fixture);
      const { f } = fixture;
      try {
        return await f.run('merge');
      } finally {
        assert.equal(
          f.observations.some(({ operation }) => operation === 'merge'),
          includeHeadings
        );
      }
    };
    await assert.rejects(
      run(false),
      /Missing verified Daily tutorial for Show issue numbers and make groups headings in Daily closure review\./
    );
    await run(true);
  });
}

test('Merge uses GitHub readiness for a master without starting another verification turn', async (t) => {
  const f = mergeFixture(t);
  await f.run('understand');
  f.issue.issue_group = {
    children: [{ id: 'attached', title: 'Attached issue', requestedProof: 'Open the browser fixture.' }],
  };
  const attempts = [{ status: 'blocked', evidence: [{ label: 'Merge repair index' }] }];
  const callsBeforeMerge = f.calls.length;

  const merged = await f.run('merge', { attempts });

  assert.equal(merged.result.revision, 'actual-merge');
  assert.deepEqual(
    f.observations.map(({ operation }) => operation),
    ['push', 'ready', 'ready', 'merge']
  );
  assert.ok(!f.calls.slice(callsBeforeMerge).some(({ instructions }) => instructions));
});

test('Work surfaces an attached live check before Merge without granting remote writes', async (t) => {
  const child = {
    id: 'live-check',
    title: 'Verify the live transition',
    requestedProof: 'Observe a disposable live PR merge after its required checks.',
  };
  const liveMicrophone = 'Dictate a sentence with the live microphone.';
  const f = fixture(t, {
    prepareWorkDependencies: async () => {},
    respond(prompt) {
      const input = JSON.parse(prompt);
      assert.match(input.liveProofHandoff, /does not authorize that side effect/);
      assert.deepEqual(
        input.subIssues.attached.map(({ id }) => id),
        [child.id]
      );
      const manifest = {
        tutorialRequirements: [{ id: child.id, command: null, reason: 'Only the automated checks change.' }],
        liveProofRequirements: [
          { id: child.id, check: child.requestedProof },
          { id: child.id, check: liveMicrophone, source: 'live-observation' },
        ],
      };
      return `The candidate is ready for an authorized live check.\n\`\`\`flow-result\n${JSON.stringify(manifest)}\n\`\`\``;
    },
  });
  f.issue.issue_group = { children: [child] };
  const result = await f.run('work');
  assert.equal(result.status, undefined);
  assert.deepEqual(
    result.result.liveProofRequirements.map(({ check }) => check),
    [child.requestedProof, liveMicrophone]
  );
  assert.ok(result.result.head);
});

test('An authorized live attachment remains in history while Merge uses GitHub readiness', async (t) => {
  const child = {
    id: '20261126T044948057-295a460d8895b92a',
    title: 'Work All Night waits for required checks',
    requestedProof:
      'Observe an unreviewed live PR stay open while a required check is pending or failing, then merge automatically when checks pass.',
  };
  const liveProofRequirements = [{ id: child.id, check: child.requestedProof }];
  const sibling = { id: 'other', title: 'Check the report', requestedProof: 'Inspect the rendered report.' };
  const f = mergeFixture(t);
  await f.run('understand');
  f.issue.issue_group = { children: [child, sibling] };
  const workspace = f.flow.workspace;
  const candidate = {
    head: f.git('-C', workspace.checkout, 'rev-parse', 'HEAD'),
    tree: f.git('-C', workspace.checkout, 'rev-parse', 'HEAD^{tree}'),
  };
  const legacyFile = join(f.root, '.issues', 'legacy-proof.json');
  const legacyBytes = JSON.stringify([
    {
      id: child.id,
      status: 'passed',
      source: 'live-github',
      observation:
        'Fixture of a retained live record showing an unreviewed PR stayed open while pending and merged after success.',
    },
  ]);
  writeFileSync(legacyFile, legacyBytes);
  const work = {
    id: 'work',
    kind: 'work',
    after: [],
    attempts: [
      {
        status: 'completed',
        result: { tree: candidate.tree },
        artifacts: { files: { subIssueProof: { path: legacyFile, sha256: digest(legacyBytes) } } },
      },
    ],
  };
  f.flow.blocks.push(work);
  assert.equal(groupProofRows(f.flow, candidate.tree, {}, f.root).get(child.id).status, 'passed');
  const reported = reportedLiveProofRequirements({ issue: f.issue, attempt: {} }, { liveProofRequirements });
  work.attempts.push({ status: 'blocked', result: { tree: candidate.tree, liveProofRequirements: reported } });
  assert.equal(groupProofRows(f.flow, candidate.tree, {}, f.root).has(child.id), false);
  assert.equal(readFileSync(legacyFile, 'utf8'), legacyBytes);

  const merge = { id: 'block-merge', kind: 'merge', after: ['work'], attempts: [] };
  f.flow.blocks.push(merge);
  const prepare = () => f.run('merge', { after: merge.after, attempts: merge.attempts, input: { prepareMerge: true } });
  const store = {
    async save(flow) {
      return structuredClone(flow);
    },
  };
  const scope = { repository: 'test/disposable', branch: 'proof-source', target: 'proof-target' };
  const submit = (action, input) =>
    saveLiveProof(
      f.service,
      f.issue,
      f.flow,
      workspace,
      'live-proof-' + action,
      {
        ...input,
        confirmed: true,
      },
      store
    );
  await assert.rejects(
    submit('authorize', {
      childId: child.id,
      check: child.requestedProof,
      candidate,
      scope: { ...scope, repository: 'test/fixture', target: 'dev' },
    }),
    /outside the production PR/
  );
  const { record: authorization } = await submit('authorize', {
    childId: child.id,
    check: child.requestedProof,
    candidate,
    scope,
  });
  const bundle = {
    authorizationId: authorization.id,
    status: 'passed',
    pr: { ...scope, number: 41, head: candidate.head },
    observations: [
      { at: '2026-11-26T08:01:00Z', observed: 'Required check pending, zero reviews, PR open.' },
      { at: '2026-11-26T08:02:00Z', observed: 'Required check passed, zero reviews, PR automatically merged.' },
    ],
    logs: [{ name: 'github-observations', text: 'Fixture transcript of the two GitHub observations' }],
  };
  await assert.rejects(submit('attach', { ...bundle, source: 'fixture' }), /live-github/);
  const { record: attachment } = await submit('attach', { ...bundle, source: 'live-github' });
  assert.equal((await submit('attach', { ...bundle, source: 'live-github' })).record.id, attachment.id);
  f.flow.liveProof = JSON.parse(JSON.stringify(f.flow.liveProof));
  const ready = await prepare();
  assert.equal(ready.result.mergeConfirmation.pr, 9);
  assert.ok(!f.observations.some(({ operation }) => operation === 'merge'));
  const merged = await f.run('merge', { after: merge.after });
  assert.equal(merged.result.revision, 'actual-merge');
  const receipt = JSON.parse(readFileSync(merged.result.deliveryReceipt.path, 'utf8'));
  assert.equal(receipt.workProof.requirements[0].status, 'satisfied');
  assert.deepEqual(receipt.workProof.requirements[0].evidence, attachment.evidence);
  assert.equal(f.calls.filter(({ method }) => method === 'turn').length, 1);
  assert.deepEqual(f.flow.liveProof.attachments, [attachment]);
  for (const { path, sha256 } of attachment.evidence) assert.equal(digest(readFileSync(path)), sha256);
});

test('Retro retains historical final group proof and command logs for a second runner', async (t) => {
  const producer = mergeFixture(t);
  await producer.run('understand');
  const folder = join(producer.root, '.issues/factory-ui/flow-evidence/legacy-group-proof');
  mkdirSync(folder, { recursive: true });
  const retained = (name, contents) => {
    const path = join(folder, name);
    writeFileSync(path, contents);
    return { path, sha256: digest(readFileSync(path)) };
  };
  const checks = [['node scripts/flow-browser.mjs --project-discuss', 'Discuss scenario rendered and passed']];
  const [command, output] = checks[0];
  const proof = retained('sub-issue-proof.json', JSON.stringify([{ id: 'attached', status: 'passed' }]));
  const log = retained('command-1.log', `$ ${command}\n${output}\n\nStatus: completed, exit: 0`);
  const { checkout } = producer.flow.workspace;
  const groupVerification = {
    head: producer.git('-C', checkout, 'rev-parse', 'HEAD'),
    tree: producer.git('-C', checkout, 'rev-parse', 'HEAD^{tree}'),
    threadId: 'legacy-thread',
    turnId: 'legacy-turn',
  };
  const index = retained(
    'verification.json',
    JSON.stringify({ ...groupVerification, proof, logs: [{ ...log, command }] })
  );
  const verification = { ...index, label: 'Final group verification', groupVerification };
  const merge = {
    id: 'legacy-merge',
    result: { groupProof: { ...groupVerification, file: proof, verification } },
    evidence: [verification, proof, log],
  };
  await verifyFinalGroupRetrospective(t, producer, merge, checks);
});

test('PR #141 fixture keeps Work and repair evidence through blocked Merge, retry, and Close', async (t) => {
  const producer = mergeFixture(t);
  await producer.run('understand');
  const live = { id: 'live', title: 'Verify the live check', requestedProof: 'Observe the live check in GitHub.' };
  const attached = { id: 'attached', title: 'Check the browser', requestedProof: 'Run the browser scenario.' };
  const sameTree = { id: 'same-tree', title: 'Check the report', requestedProof: 'Inspect the report.' };
  const secondLive = { ...live, id: 'second-live' };
  const dirty = { ...sameTree, id: 'dirty' };
  const missing = { ...sameTree, id: 'missing' };
  const earlier = Array.from({ length: 5 }, (_, i) => ({ ...attached, id: 'earlier-' + i }));
  producer.issue.issue_group = { children: [attached, live, sameTree, secondLive, dirty, missing, ...earlier] };
  const path = join(producer.root, '.issues', 'failed-sub-issue-proof.json');
  const rows = [
    { id: 'attached', status: 'failed', observation: 'Browser assertion failed.' },
    ...earlier.map(({ id }) => ({ id, status: 'passed', observation: 'Work check passed.' })),
    { id: dirty.id, status: 'passed', observation: 'Work browser passed with local edits.' },
  ];
  writeFileSync(path, JSON.stringify(rows));
  const result = {
    head: producer.git('rev-parse', 'HEAD'),
    tree: producer.git('rev-parse', 'HEAD^{tree}'),
    threadId: 'proof-thread',
    turnId: 'proof-turn',
    liveProofRequirements: reportedLiveProofRequirements(
      { issue: producer.issue, attempt: {} },
      { liveProofRequirements: [live, secondLive].map(({ id, requestedProof }) => ({ id, check: requestedProof })) }
    ),
  };
  const work = {
    id: 'work-proof',
    status: 'blocked',
    groupIssueIds: rows.map(({ id }) => id),
    result,
    artifacts: {
      files: {
        subIssueProof: { path, sha256: digest(readFileSync(path)) },
      },
    },
  };
  const response = 'One final candidate child failed.';
  const groupFolder = join(producer.root, '.issues', 'group-proof-' + result.head);
  mkdirSync(groupFolder);
  const oldEvidence = (name, body) => {
    const path = join(groupFolder, name);
    writeFileSync(path, body);
    return { path, sha256: digest(readFileSync(path)) };
  };
  const historical = {
    comparisonTarget: '535b8fc26843d779d564c36b4e07f5aa82067597',
    workSide: { commit: '3b4bd647c71c9be3d347382222adce47ed6ff4ae', tree: '4685514324e4f6c7e07f0478b38edeebafdc840f' },
    candidate: { commit: 'e0c3098299b5d5e8d04de7fa9834a921fc87a73c', tree: 'df5618dff388341bd71bb04b0900d0a4116698ec' },
    merge: '2d150fb3e554d2fce4cd3516f01d08b48d45c32e',
  };
  const failedLog = oldEvidence('actual-failure.log', 'The fixture browser failed during repair.');
  const passedLog = oldEvidence('actual-passing.log', 'The fixture browser passed while parent checkout had edits.');
  const failureAlias = { ...failedLog, path: join(groupFolder, 'other-runner', 'failure.log') };
  const failedRepair = oldEvidence(
    'failed-result.json',
    JSON.stringify({ status: 'failed', evidence: [failureAlias] })
  );
  const passingRepair = oldEvidence(
    'passing-result.json',
    JSON.stringify({ status: 'committed', evidence: [passedLog] })
  );
  const repairIndex = oldEvidence(
    'repair-index.json',
    JSON.stringify({
      attemptId: 'blocked-merge',
      delivery: { ...historical, pr: 141 },
      attempts: [
        { round: 1, result: failedRepair, failure: { checks: [{ name: 'Browser', exit: 1, log: failureAlias }] } },
        {
          round: 2,
          result: passingRepair,
          failure: {},
          browserProof: {
            sourceCommit: historical.candidate.commit,
            sourceTree: historical.candidate.tree,
            qualification: 'The browser fixture passed while its parent checkout had uncommitted changes.',
            file: passedLog,
          },
        },
      ],
    })
  );
  const legacyEvidence = [
    oldEvidence('output.txt', response),
    oldEvidence('artifact-subIssueProof-verdicts.json', JSON.stringify(rows)),
    oldEvidence('artifact-log-combined.log', 'Final browser run exited 1.'),
  ];
  writeFileSync(join(producer.root, 'source.txt'), 'Retried candidate.');
  producer.git('commit', '-am', 'Retried candidate');
  const passedHead = producer.git('rev-parse', 'HEAD');
  const candidateTree = producer.git('rev-parse', 'HEAD^{tree}');
  const passed = oldEvidence(
    'retained-passing-proof.json',
    JSON.stringify([{ id: sameTree.id, status: 'passed', observation: 'Report inspection passed.' }])
  );
  const workRetry = {
    id: 'work-retry',
    status: 'completed',
    result: { head: passedHead, tree: candidateTree },
    artifacts: { files: { subIssueProof: passed } },
  };
  const dirtyReplay = {
    id: 'dirty-replay',
    status: 'completed',
    groupIssueIds: [dirty.id],
    result: { head: passedHead, tree: candidateTree, uncommitted: true },
    artifacts: {
      files: {
        subIssueProof: oldEvidence('dirty-replay.json', JSON.stringify(rows.filter(({ id }) => id === dirty.id))),
      },
    },
  };
  producer.git('commit', '--allow-empty', '-m', 'Publish identical tree');
  const head = producer.git('rev-parse', 'HEAD');
  const merge = [
    {
      id: 'blocked-merge',
      status: 'blocked',
      evidence: [...legacyEvidence, { ...repairIndex, label: 'Merge repair index' }, failedLog],
    },
    { id: 'retried-merge', status: 'completed', result: { pr: 9, head, revision: head } },
  ];
  const close = [{ id: 'closed', status: 'completed' }];
  producer.service.store.directory = join(producer.root, '.issues');
  const artifacts = await openArtifactStore(
    { id: 'proof', kind: 'files' },
    { root: producer.root, projectId: 'factory' }
  );
  const manifest = await collectEvidence({ root: producer.root, flow: { merge }, artifacts });
  assert.ok(manifest.gaps.some(({ path, reason }) => path === failureAlias.path && reason === 'missing'));
  const resolver = await hydrateEvidence({ manifest, artifacts, directory: join(producer.root, '.issues/retained') });
  t.after(registerEvidenceResolver(producer.root, resolver));
  producer.service.codex = {
    async ready() {},
    async call(_, { threadId }) {
      if (threadId !== result.threadId) return { thread: { turns: [] } };
      return {
        thread: {
          turns: [
            {
              id: result.turnId,
              items: [
                { type: 'agentMessage', text: response },
                {
                  type: 'commandExecution',
                  command: 'node scripts/flow-browser.mjs --asset-storage',
                  aggregatedOutput: 'Browser assertion failed.',
                  exitCode: 1,
                  status: 'failed',
                },
              ],
            },
          ],
        },
      };
    },
  };
  const retro = await runRetro(
    producer.service,
    {
      issue: producer.issue,
      flow: {
        blocks: [
          { kind: 'work', label: 'Work', attempts: [work, workRetry, dirtyReplay] },
          { kind: 'merge', label: 'Merge', attempts: merge },
          { kind: 'close', label: 'Close', attempts: close },
        ],
      },
      signal: new AbortController().signal,
      definition: { prompt: 'Review the fixture.' },
    },
    () => ({
      async begin() {},
      async ask() {
        return JSON.stringify({ summary: 'Reviewed fixture evidence.', recommendations: [] });
      },
      close() {},
    })
  );
  const { sections } = JSON.parse(readFileSync(retro.evidence[0].path));
  const [record, retry, dirtyReplayRecord, legacy] = JSON.parse(readFileSync(sections.groupVerifications.path));
  const snapshot = JSON.parse(readFileSync(sections.groupClosure.path));
  assert.deepEqual(snapshot.candidate, { head, tree: candidateTree });
  const [browserProof, pending, retained, secondPending, dirtyCheck, missingCheck] = snapshot.children;
  assert.equal(browserProof.verdict.status, 'failed');
  assert.equal(browserProof.verdict.tree, result.tree);
  assert.equal(browserProof.outstandingProof, attached.requestedProof);
  assert.match(browserProof.applicability, /earlier tree/);
  assert.equal(pending.verdict, null);
  assert.equal(pending.outstandingProof, live.requestedProof);
  assert.match(pending.applicability, /no bounded authorization/);
  assert.equal(retained.verdict.head, passedHead);
  assert.equal(retained.outstandingProof, null);
  assert.match(retained.applicability, /source tree is identical/);
  assert.equal(secondPending.outstandingProof, secondLive.requestedProof);
  assert.equal(dirtyCheck.verdict.status, 'passed');
  assert.match(dirtyCheck.applicability, /uncommitted changes/);
  assert.equal(missingCheck.outstandingProof, missing.requestedProof);
  assert.match(missingCheck.applicability, /No retained verdict/);
  assert.equal(record.verdicts.length, 7);
  assert.deepEqual(
    record.scope,
    rows.map(({ id }) => id)
  );
  assert.equal(dirtyReplayRecord.uncommitted, true);
  assert.equal(record.turnId, result.turnId);
  assert.equal(record.tree, result.tree);
  assert.deepEqual(JSON.parse(readFileSync(record.proof.path)), rows);
  assert.deepEqual(
    record.operations.map(({ id, status }) => [id, status]),
    [...merge, ...close].map(({ id, status }) => [id, status])
  );
  assert.equal(record.logs[0].exitCode, 1);
  assert.equal(readFileSync(record.logs[0].path, 'utf8'), 'Browser assertion failed.');
  assert.equal(retry.attemptId, workRetry.id);
  assert.equal(retry.tree, candidateTree);
  assert.equal(legacy.attemptId, 'blocked-merge');
  assert.equal(legacy.turnId, result.turnId);
  assert.equal(legacy.tree, result.tree);
  assert.deepEqual(JSON.parse(readFileSync(legacy.proof.path)), rows);
  assert.equal(readFileSync(legacy.logs[0].path, 'utf8'), 'Final browser run exited 1.');
  const [repair] = JSON.parse(readFileSync(sections.mergeRepairs.path));
  assert.deepEqual(repair.delivery, { ...historical, pr: 141 });
  assert.deepEqual(
    repair.attempts.map(({ round, status }) => [round, status]),
    [
      [1, 'failed'],
      [2, 'committed'],
    ]
  );
  assert.match(repair.attempts[1].browserProof.qualification, /uncommitted changes/);
  for (const reference of repair.attempts.flatMap(({ result, attachments }) => [result, ...attachments]))
    assert.equal(digest(readFileSync(reference.path)), reference.sha256);
  assert.equal(repair.attempts[0].failure.checks[0].log.sha256, failedLog.sha256);
});

async function verifyFinalGroupRetrospective(t, producer, merge, checks) {
  const stored = new Map();
  const artifacts = {
    async put({ body }) {
      const hash = digest(body);
      stored.set(hash, body);
      return hash;
    },
    async get(hash) {
      return stored.get(hash);
    },
  };
  const consumer = fixture(t);
  const manifest = await collectEvidence({ root: producer.root, flow: { merge }, artifacts });
  assert.deepEqual(manifest.gaps, []);
  const resolver = await hydrateEvidence({ manifest, artifacts, directory: join(consumer.root, '.issues/hydrated') });
  t.after(registerEvidenceResolver(consumer.root, resolver));
  rmSync(join(producer.root, '.issues/factory-ui/flow-evidence'), { recursive: true });
  rmSync(producer.flow.workspace.checkout, { recursive: true });
  consumer.service.store.directory = join(consumer.root, '.issues');
  const { threadId, turnId, head, tree } = merge.result.groupProof;
  consumer.service.codex = {
    async ready() {},
    async call(_, request) {
      assert.equal(request.threadId, threadId);
      return { thread: { turns: [{ id: turnId, items: [] }] } };
    },
  };
  const retro = await runRetro(
    consumer.service,
    {
      issue: producer.issue,
      flow: { blocks: [{ label: 'Merge', attempts: [merge] }] },
      signal: new AbortController().signal,
      definition: { prompt: 'Review the fixture.' },
    },
    () => ({
      async begin() {},
      async ask() {
        return JSON.stringify({ summary: 'Reviewed fixture evidence.', recommendations: [] });
      },
      close() {},
    })
  );
  const { sections } = JSON.parse(readFileSync(retro.evidence[0].path));
  const [verification] = JSON.parse(readFileSync(sections.groupVerifications.path));
  const [attempt] = JSON.parse(readFileSync(sections.attempts.path));
  const [thread] = JSON.parse(readFileSync(sections.threads.path));
  assert.equal(attempt.result.groupProof.turnId, turnId);
  assert.equal(verification.attemptId, attempt.id);
  assert.equal(verification.threadId, thread.id);
  assert.equal(verification.turnId, thread.turns[0].id);
  assert.deepEqual(thread.turns[0].attemptIds, [attempt.id]);
  assert.equal(verification.head, head);
  assert.equal(verification.tree, tree);
  const read = ({ path, sha256 }) => {
    assert.ok(path.startsWith(consumer.root + '/'));
    const bytes = readFileSync(path);
    assert.equal(digest(bytes), sha256);
    return bytes.toString();
  };
  assert.equal(JSON.parse(read(verification.proof))[0].id, 'attached');
  assert.deepEqual(
    verification.logs.map(({ command }) => command),
    checks.map(([command]) => command)
  );
  for (const [index, [command, output]] of checks.entries()) {
    assert.equal(read(verification.logs[index]), `$ ${command}\n${output}\n\nStatus: completed, exit: 0`);
  }
  t.diagnostic(
    JSON.stringify({
      attemptId: attempt.id,
      threadId,
      turnId,
      head,
      tree,
      proof: { sha256: verification.proof.sha256, contents: read(verification.proof) },
      logs: verification.logs.map((log) => ({ command: log.command, sha256: log.sha256, contents: read(log) })),
    })
  );
}

function approvalAttempt(result) {
  return { id: 'approval-attempt', status: 'blocked', result: result.result };
}

const humanFirstMerge = {
  definition: {
    artifacts: [],
    mergeWorkflow: { policy: 'human-first', pollSeconds: 5, checkTimeoutSeconds: 900, repairAttempts: 3 },
  },
};

function approveMerge(f, result, onPhase) {
  return f.run('merge', {
    ...humanFirstMerge,
    onPhase,
    attempts: [approvalAttempt(result)],
    continuing: true,
    input: { confirmed: true, mergeToken: result.result.mergeConfirmation.token },
  });
}

async function fixtureBoss(f) {
  const coordination = await fixtureCoordination(f.root);
  f.service.projectStores = { coordination };
  const boss = new BossDelivery(coordination, 'test/fixture', 'dev');
  await boss.enable();
  return boss;
}

async function assertBossOwns(boss, issue) {
  const { value } = await boss.store.get(boss.key);
  assert.ok(value.holder);
  assert.deepEqual(value.active, [value.holder]);
  assert.equal(value.queue.find(({ attempt }) => attempt === value.holder).issue, issue);
}

test('Ordinary Work, Publish and Merge follow number_2 despite a legacy dev target', async (t) => {
  const target = 'number_2';
  let published = false;
  const f = mergeFixture(t, {
    target,
    seedSettings: false,
    onLookup: (pr) => (published ? pr : null),
    github: ([, endpoint]) =>
      endpoint === 'graphql'
        ? JSON.stringify({ data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: null } } } })
        : target + '\t' + f.git('rev-parse', target),
    respond(prompt, cwd) {
      assert.equal(JSON.parse(prompt).destinationRevision, base);
      writeFileSync(join(cwd, 'source.txt'), 'Ordinary change.\n');
      f.git('-C', cwd, 'commit', '-am', 'Ordinary issue');
    },
  });
  f.service.flows = { active: new Map(), bossBatches: false, selected: () => f.issue, read: () => f.flow };
  f.git('checkout', '-b', target);
  writeFileSync(join(f.root, 'folder.md'), '---\nbranch: number_2\n---\n');
  f.git('add', 'folder.md');
  f.git('commit', '-m', 'Select project branch');
  const base = f.git('rev-parse', target);
  f.git('update-ref', 'refs/remotes/origin/' + target, base);
  const connection = { provider: 'github', repository: 'test/fixture', remote: 'origin' };
  const settings = join(f.root, '.issues/git-settings.json');
  assert.equal(existsSync(settings), false);
  writeFileSync(join(f.root, '.issues/issue-delivery-config.json'), JSON.stringify({ ...connection, target: 'dev' }));
  const server = await startProject(t, f.root);
  await server.stop();
  Object.assign(f.flow, newFlow(f.issue, flowTarget(f.root)));
  assert.equal(f.flow.target.branch, target);
  const work = await f.run('work');
  assert.equal(work.workspace.base, base);
  f.service.projectStores = { coordination: await fixtureCoordination(f.root) };
  f.provider.credentials = { session: async () => ({ slug: 'factory' }) };
  f.provider.publish = async () => {
    published = true;
    return { number: 9, html_url: 'https://example.invalid/pr/9' };
  };
  const publication = await f.run('publish', { input: { automaticPublication: true } });
  assert.equal(published, true);
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), connection);
  assert.equal(publication.result.target, target);
  assert.equal(publication.result.pr, 9);
  f.flow.workspace = publication.workspace;
  f.advanceTarget();
  const review = await f.run('merge', humanFirstMerge);
  assert.equal(review.status, 'blocked');
  assert.equal(review.result.mergeConfirmation.target, f.git('rev-parse', target));
  assert.equal((await approveMerge(f, review)).result.revision, 'actual-merge');
  assert.equal(f.git('rev-parse', 'refs/remotes/origin/' + target), base);
});

async function independentMerges(t, scenario, late = false) {
  const fetches = [];
  const f = mergeFixture(t, {
    onLookup(pr) {
      if (scenario === 'target' && pr.head.sha === published) return { ...pr, base: { ...pr.base, ref: 'other' } };
    },
    fetchFrom: () => (scenario === 'missing' && fetches.length ? remote + '.offline' : remote),
    async onGit(args) {
      assert.notEqual(args[0], 'push');
      if (args[0] !== 'fetch' || !args.at(-1).startsWith('+refs/heads/' + branch + ':')) return;
      fetches.push(branch);
      if (scenario === 'ownership')
        await boss.update((record) => {
          record.holder = 'other';
        });
      if (scenario === 'advance') {
        peer('commit', '--allow-empty', '-m', 'New head');
        peer('push', 'origin', branch);
        f.publishHead(peer('rev-parse', 'HEAD'));
      }
    },
    onInspect(pr) {
      if (scenario === 'merged' && fetches.length) return { ...pr, state: 'closed', merged_at: '2026-12-26T23:30:00Z' };
    },
    onReady(pr) {
      assert.equal(pr.number, 9);
    },
  });
  await f.run('understand');
  const boss = await fixtureBoss(f);
  const { checkout, branch } = f.flow.workspace;
  f.flow.destination = { branch: 'dev', pr: 9 };
  const local = (...args) => f.git('-C', checkout, ...args);
  const remote = join(f.root, '.issues', 'shared.git');
  const other = join(f.root, '.issues', 'peer');
  const peer = (...args) => f.git('-C', other, ...args);
  writeFileSync(join(checkout, 'issue.txt'), 'Issue work');
  local('add', 'issue.txt');
  local('commit', '-m', 'Issue work');
  const source = local('rev-parse', 'HEAD');
  f.advanceTarget();
  const target = f.git('rev-parse', 'dev');
  f.git('init', '--bare', remote);
  f.git('push', remote, 'dev', branch);
  f.git('clone', '-b', branch, remote, other);
  peer('config', 'user.name', 'Peer');
  peer('config', 'user.email', 'peer@example.invalid');
  if (scenario === 'parents') peer('commit', '--allow-empty', '-m', 'Independent work');
  const firstParent = peer('rev-parse', 'HEAD');
  peer('merge', '--no-commit', 'origin/dev');
  if (scenario === 'different') {
    writeFileSync(join(other, 'peer.txt'), 'Remote work');
    peer('add', 'peer.txt');
  }
  peer('commit', '-m', 'Remote merge');
  if (!late) peer('push', 'origin', branch);
  const published = peer('rev-parse', 'HEAD');
  local('merge', '-m', 'Local merge', target);
  const before = local('rev-parse', 'HEAD');
  const describe = ['show', '-s', '--format=%H %P %T', 'HEAD'];
  t.diagnostic('local ' + local(...describe) + ' remote ' + peer(...describe));
  assert.notEqual(before, published);
  assert.equal(local('show', '-s', '--format=%P', 'HEAD'), source + ' ' + target);
  assert.equal(peer('show', '-s', '--format=%P', 'HEAD'), firstParent + ' ' + target);
  assert.equal(firstParent === source, scenario !== 'parents');
  assert.equal(local('rev-parse', 'HEAD^{tree}') === peer('rev-parse', 'HEAD^{tree}'), scenario !== 'different');
  assert.throws(() => local('merge-base', before, published), /Not a valid commit name/);
  f.publishHead(late ? source : published);
  function onPhase(phase) {
    if (phase !== 'publication' || tip() !== source) return;
    peer('push', 'origin', branch);
    f.publishHead(published);
  }
  const turns = () => f.calls.filter((c) => c.method === 'turn').length;
  const initial = turns();
  t.after(() => assert.equal(turns(), initial));
  const tip = () => f.git('-C', remote, 'rev-parse', 'refs/heads/' + branch);
  return { f, local, peer, before, published, fetches, tip, onPhase, source };
}

test('Merge adopts an equivalent PR update immediately before push', async (t) => {
  const { f, local, before, published, fetches, tip, onPhase, source } = await independentMerges(t, 'equivalent', true);
  f.publishHead(before);
  const stale = await f.run('merge', humanFirstMerge);
  assert.equal(stale.result.mergeConfirmation.head, before);
  f.publishHead(source);
  f.observations.length = 0;
  const refreshed = await approveMerge(f, stale, onPhase);
  assert.equal(refreshed.status, 'blocked');
  assert.equal(refreshed.result.mergeConfirmation.head, published);
  assert.notEqual(refreshed.result.mergeConfirmation.token, stale.result.mergeConfirmation.token);
  assert.equal(local('rev-parse', 'HEAD'), published);
  assert.equal(fetches.length, 1);
  assert.deepEqual(f.observations, [{ operation: 'ready', head: published }]);
  const audited = retainedMergeTiming(refreshed)
    .intervals.filter((i) => i.phase === 'local-preflight')
    .map((i) => i.revision);
  assert.deepEqual(audited, [before, published]);
  const merged = await approveMerge(f, refreshed);
  assert.equal(merged.result.revision, 'actual-merge');
  assert.equal(tip(), published);
  assert.deepEqual(f.observations.at(-1), { operation: 'merge', head: published });
  t.diagnostic(JSON.stringify({ audited, operations: f.observations }));
});

for (const [scenario, change] of [
  ['different', 'a changed tree'],
  ['parents', 'different parents'],
  ['target', 'an unexpected target'],
]) {
  test('Merge blocks ' + change + ' immediately before push', async (t) => {
    const { f, local, before, published, tip, onPhase } = await independentMerges(t, scenario, true);
    await assert.rejects(
      f.run('merge', { ...humanFirstMerge, onPhase }),
      scenario === 'target' ? /target|base/i : /reconcile/i
    );
    assert.equal(tip(), published);
    assert.equal(local('rev-parse', 'HEAD'), before);
    assert.deepEqual(f.observations, []);
  });
}

test('Merge recovers independent PR merges', async (t) => {
  const { f, local, before, published, fetches, tip } = await independentMerges(t, 'equivalent');
  f.publishHead(before);
  const stale = await f.run('merge', humanFirstMerge);
  assert.equal(stale.result.mergeConfirmation.head, before);
  f.publishHead(published);
  f.observations.length = 0;
  const refreshed = await approveMerge(f, stale);
  assert.equal(refreshed.result.mergeConfirmation.head, published);
  assert.notEqual(refreshed.result.mergeConfirmation.token, stale.result.mergeConfirmation.token);
  assert.equal(local('rev-parse', 'HEAD'), published);
  assert.equal(local('rev-parse', 'HEAD@{1}'), before);
  assert.equal(local('cat-file', '-t', published), 'commit');
  assert.deepEqual(f.observations, [{ operation: 'ready', head: published }]);
  const retry = await f.run('merge', humanFirstMerge);
  assert.equal(retry.result.mergeConfirmation.head, published);
  assert.equal(fetches.length, 1);
  const result = await approveMerge(f, retry);
  assert.equal(result.workspace.pr, 9);
  assert.equal(result.result.revision, 'actual-merge');
  assert.equal(tip(), published);
  assert.equal(local('rev-parse', 'HEAD@{1}'), before);
  assert.deepEqual(
    f.observations.map((o) => o.operation),
    ['ready', 'ready', 'ready', 'ready', 'merge']
  );
  assert.ok(f.observations.every((o) => o.head === published));
  t.diagnostic(JSON.stringify({ published, fetches, operations: f.observations }));
});

for (const [scenario, reason] of [
  ['different', /reconcile/i],
  ['parents', /reconcile/i],
  ['advance', /changed|advanced|moved/i],
  ['missing', /fetch.*retry/i],
  ['ownership', /exclusive ownership/i],
  ['merged', /open|merged/i],
]) {
  test('Merge preserves independent PR merges on ' + scenario, async (t) => {
    const { f, local, peer, before, published, tip, fetches } = await independentMerges(t, scenario);
    const remoteBefore = tip();
    await assert.rejects(f.run('merge', humanFirstMerge), (error) => {
      t.diagnostic(error.message);
      assert.match(error.message, reason);
      return true;
    });
    assert.equal(fetches.length, 1);
    assert.equal(local('rev-parse', 'HEAD'), before);
    assert.equal(local('status', '--porcelain'), '');
    assert.equal(tip(), scenario === 'advance' ? peer('rev-parse', 'HEAD') : remoteBefore);
    if (scenario === 'advance') peer('merge-base', '--is-ancestor', published, tip());
    assert.deepEqual(f.observations, []);
  });
}

test('Merge requires approval of its exact commit and target', async (t) => {
  const f = mergeFixture(t);
  await f.run('understand');
  const first = await f.run('merge', humanFirstMerge);
  assert.equal(first.status, 'blocked');
  assert.deepEqual(
    f.observations.map(({ operation }) => operation),
    ['push', 'ready']
  );
  const result = await approveMerge(f, first);
  assert.equal(result.result.revision, 'actual-merge');
  assert.equal(result.workspace.pr, 9);
  assert.deepEqual(
    f.observations.map(({ operation }) => operation),
    ['push', 'ready', 'push', 'ready', 'ready', 'merge']
  );
  assert.equal(f.calls.filter((item) => item.method === 'guard').at(-1).args[2], 'merge');
});

for (const outcome of ['contained', 'advanced', 'fetch failure']) {
  test('Paused Merge refresh before remaining steps: ' + outcome, async (t) => {
    const events = [];
    const f = mergeFixture(t, {
      fetchFrom: () => remote,
      onGit(args) {
        if (args[0] === 'fetch') events.push('fetch');
      },
      onLookup() {
        events.push('lookup');
        if (targetAtResume) {
          assert.ok(events.includes('fetch'), 'Fetch before PR lookup.');
          f.git('-C', checkout, 'merge-base', '--is-ancestor', targetAtResume, 'HEAD');
        }
      },
    });
    const remote = join(f.root, '.issues', 'target.git');
    f.git('init', '--bare', remote);
    f.git('push', remote, 'dev');
    const tracking = 'refs/remotes/origin/dev';
    const initial = f.git('rev-parse', 'dev');
    f.git('update-ref', tracking, initial);
    let targetAtResume;
    await f.run('understand');
    const { checkout } = f.flow.workspace;
    writeFileSync(join(checkout, 'source.txt'), 'Issue change.\n');
    f.git('-C', checkout, 'commit', '-am', 'Issue change');
    const paused = await f.run('merge', humanFirstMerge);
    assert.equal(paused.status, 'blocked');
    const previousHead = f.git('-C', checkout, 'rev-parse', 'HEAD');
    if (outcome === 'advanced') f.advanceTarget();
    f.git('push', remote, 'dev');
    targetAtResume = f.git('rev-parse', 'dev');
    if (outcome === 'advanced') {
      assert.notEqual(initial, targetAtResume);
    }
    if (outcome === 'fetch failure') renameSync(remote, remote + '.offline');
    events.length = 0;
    f.observations.length = 0;
    const resume = approveMerge(f, paused);
    if (outcome === 'fetch failure') {
      await assert.rejects(resume, (error) => {
        assert.match(error.message, /Could not fetch origin\/dev before resuming Merge/);
        assert.match(error.commandOutput, /does not appear to be a git repository/i);
        assert.ok(!error.evidence.some(({ key }) => key === 'mergeConflicts'));
        return true;
      });
      assert.deepEqual(events, ['fetch']);
      assert.deepEqual(f.observations, []);
    } else {
      const resumed = await resume;
      assert.equal(events[0], 'fetch');
      assert.ok(events.includes('lookup'));
      if (outcome === 'contained') {
        assert.equal(f.git('-C', checkout, 'rev-parse', 'HEAD'), previousHead);
        assert.equal(resumed.result.revision, 'actual-merge');
      } else {
        assert.notEqual(f.git('-C', checkout, 'rev-parse', 'HEAD'), previousHead);
        assert.equal(resumed.result.mergeConfirmation.target, targetAtResume);
      }
    }
    assert.equal(f.git('rev-parse', tracking), initial);
  });
}

function conflictRecord(outcome) {
  const journal = outcome.evidence.find(({ key }) => key === 'mergeConflicts');
  return JSON.parse(readFileSync(journal.path, 'utf8')).events[0];
}

for (const interrupted of [false, true]) {
  test(
    'Resumed Merge repairs ' + (interrupted ? 'a retained conflict after worker failure' : 'a fresh #539 conflict'),
    async (t) => {
      const f = mergeFixture(t, { fetchFrom: () => remote });
      const remote = join(f.root, '.issues', 'target.git');
      f.git('init', '--bare', remote);
      f.git('push', remote, 'dev');
      await f.run('understand');
      const { checkout } = f.flow.workspace;
      const work = (...args) => f.git('-C', checkout, ...args);
      const path = 'scripts/factory-ui/flow-delivery.mjs';
      const issue = "import { assembleDelivery } from './shared-delivery.mjs';";
      const destination = "import { saveCloseReplay } from './close-replays.mjs';";
      for (const [root, line] of [
        [checkout, issue],
        [f.root, destination],
      ]) {
        mkdirSync(join(root, dirname(path)), { recursive: true });
        writeFileSync(join(root, path), line + '\n');
        f.git('-C', root, 'add', path);
      }
      work('commit', '-m', 'Issue delivery');
      const paused = await f.run('merge', humanFirstMerge);
      const before = work('rev-parse', 'HEAD');
      f.advanceTarget();
      f.git('push', remote, 'dev');
      const target = f.git('rev-parse', 'dev');
      f.observations.length = 0;
      const turn = f.connection.turn.bind(f.connection);
      let calls = 0;
      f.connection.turn = async (...args) => {
        calls++;
        assert.equal(work('diff', '--name-only', '--diff-filter=U'), path);
        assert.equal(work('show', ':target-1.txt'), 'Change on target.');
        if (interrupted && calls === 1) throw Error('Worker stopped while resolving ' + path);
        writeFileSync(join(checkout, path), issue + '\n' + destination + '\n');
        work('add', path);
        work('commit', '--no-edit');
        return turn(...args);
      };
      const attempts = [approvalAttempt(paused)];
      let saved;
      if (interrupted) {
        await assert.rejects(approveMerge(f, paused), (error) => {
          assert.match(error.message, /Worker stopped while resolving scripts\/factory-ui\/flow-delivery/);
          saved = conflictRecord(error);
          assert.deepEqual(saved.paths, [path]);
          attempts.push({ id: 'failed-repair', status: 'failed', evidence: error.evidence });
          return true;
        });
        assert.deepEqual(f.observations, []);
        assert.equal(work('rev-parse', 'MERGE_HEAD'), target);
        assert.equal(work('rev-parse', 'HEAD'), before);
      }
      const resumed = interrupted
        ? await f.run('merge', { ...humanFirstMerge, attempts, continuing: true })
        : await approveMerge(f, paused);
      assert.equal(calls, interrupted ? 2 : 1);
      const event = conflictRecord(resumed);
      assert.deepEqual(event, { id: saved?.id ?? event.id, candidate: before, target, paths: [path] });
      assert.equal(work('show', 'HEAD:' + path), issue + '\n' + destination);
      assert.equal(work('show', 'HEAD:target-1.txt'), 'Change on target.');
      assert.equal(work('rev-parse', 'HEAD^2'), target);
      const head = work('rev-parse', 'HEAD');
      assert.equal(resumed.status, 'blocked');
      assert.equal(resumed.result.mergeConfirmation.head, head);
      assert.equal(resumed.result.mergeConfirmation.target, target);
      assert.ok(f.observations.some((item) => item.operation === 'ready' && item.head === head));
      assert.ok(!f.observations.some((item) => item.operation === 'merge'));
    }
  );
}

test('Automatic Merge can continue from a previously saved approval handoff', async (t) => {
  const f = mergeFixture(t);
  await f.run('understand');
  const prepared = await f.run('merge', humanFirstMerge);
  assert.ok(prepared.result.mergeConfirmation);

  const merged = await f.run('merge', {
    definition: { mergeWorkflow: { ...humanFirstMerge.definition.mergeWorkflow, policy: 'automatic' } },
    attempts: [approvalAttempt(prepared)],
    continuing: true,
  });

  assert.equal(merged.result.revision, 'actual-merge');
  assert.equal(merged.result.mergeConfirmation, undefined);
});

test('Merge retry reports an actionable result when the saved PR lookup returns null', async (t) => {
  let prMissing = false;
  const f = mergeFixture(t, {
    onLookup(pr) {
      return prMissing ? null : pr;
    },
  });
  await f.run('understand');
  const prepared = await f.run('merge', humanFirstMerge);
  assert.equal(prepared.status, 'blocked');

  prMissing = true;
  await assert.rejects(
    f.run('merge', {
      attempts: [approvalAttempt(prepared)],
      continuing: true,
    }),
    (error) => {
      assert.match(error.message, /No PR exists for .* Publish the issue PR first\./);
      assert.notEqual(error.code, 'FACTORY_BUG');
      assert.doesNotMatch(error.message, /Cannot destructure property 'html_url'/);
      return true;
    }
  );
});

test('Merge stops on Boss ownership loss during target refresh', async (t) => {
  const f = mergeFixture(t, {
    async onGit(args) {
      if (args[0] !== 'fetch') return;
      await boss.update((target) => {
        assert.ok(target.holder);
        target.holder = 'another-attempt';
      });
    },
  });
  await f.run('understand');
  const boss = await fixtureBoss(f);
  f.advanceTarget();
  const before = f.git('-C', f.flow.workspace.checkout, 'rev-parse', 'HEAD');
  await assert.rejects(f.run('merge'), /Merge lacks exclusive ownership/);
  assert.equal(f.git('-C', f.flow.workspace.checkout, 'rev-parse', 'HEAD'), before);
  assert.deepEqual(f.observations, []);
  assert.equal(f.git('for-each-ref', 'refs/timey/merge'), '');
});

test('Merge pushes each new candidate, then expires approval if the target moves again', async (t) => {
  let waits = 0;
  const f = mergeFixture(t, {
    onWait(advance) {
      if (++waits === 1) advance();
    },
  });
  await f.run('understand');
  const boss = await fixtureBoss(f);
  f.advanceTarget();
  const first = await f.run('merge', humanFirstMerge);
  assert.equal(first.status, 'blocked');
  const [slotRequest] = await bossMessages(boss.store);
  assert.equal(slotRequest.outcome.summary, 'You have the merge slot for Issue #4 (Make the flow explicit) on dev.');
  assert.deepEqual(
    f.observations.map(({ operation }) => operation),
    ['push', 'push', 'ready']
  );
  assert.equal(first.result.mergeConfirmation.target, f.git('rev-parse', 'dev'));
  f.advanceTarget();
  const second = await approveMerge(f, first);
  assert.equal(second.status, 'blocked');
  const { value: paused } = await boss.store.get(boss.key);
  assert.equal(paused.holder, null);
  assert.equal(paused.queue[0].state, 'paused');
  assert.notEqual(second.result.mergeConfirmation.token, first.result.mergeConfirmation.token);
  const { head, target } = second.result.mergeConfirmation;
  assert.notEqual(head, first.result.mergeConfirmation.head);
  assert.equal(target, f.git('rev-parse', 'dev'));
  f.git('merge-base', '--is-ancestor', target, head);
  assert.deepEqual(f.observations.at(-1), { operation: 'ready', head });
  assert.equal(
    f.observations.some(({ operation }) => operation === 'merge'),
    false
  );
  assert.equal((await approveMerge(f, second)).result.revision, 'actual-merge');
});

test('Merge repairs a target conflict before requesting GitHub readiness', async (t) => {
  const { inspectReadiness } = await import('./factory-ui/strategy-readiness.mjs');
  let observed = false;
  const f = mergeFixture(t, {
    async onReady(pr, branch, head, { waitForChecks } = {}) {
      if (observed) return;
      observed = true;
      const live = {
        headRefOid: head,
        baseRefName: 'dev',
        baseRefOid: f.flow.workspace.base,
        baseRef: { target: { oid: f.git('rev-parse', 'dev') } },
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'BLOCKED',
        reviewDecision: 'APPROVED',
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  contexts: { nodes: [{ name: 'test', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS' }] },
                },
              },
            },
          ],
        },
      };
      const provider = {
        config: { repository: 'test/fixture', target: 'dev' },
        gh: () => JSON.stringify([{ data: { repository: { pullRequest: live } } }]),
      };
      await inspectReadiness(provider, pr, branch, head, undefined, waitForChecks);
    },
  });
  await f.run('understand');
  const { checkout } = f.flow.workspace;
  const issueGit = (...args) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim();
  writeFileSync(join(checkout, 'source.txt'), 'Issue changes.\n');
  issueGit('commit', '-am', 'Issue changes');
  writeFileSync(join(f.root, 'source.txt'), 'Target changes.\n');
  f.git('commit', '-am', 'Target changes');
  const turn = f.connection.turn.bind(f.connection);
  f.connection.turn = async (...args) => {
    assert.equal(args[1], checkout);
    assert.match(args[2], /Resolve the target merge conflicts/);
    writeFileSync(join(checkout, 'source.txt'), 'Issue and target changes.\n');
    issueGit('add', 'source.txt');
    issueGit('commit', '--no-edit');
    return turn(...args);
  };
  const result = await f.run('merge');
  assert.equal(result.result.revision, 'actual-merge');
  const receipt = JSON.parse(readFileSync(result.result.deliveryReceipt.path, 'utf8'));
  assert.equal(receipt.delivered.tree, receipt.candidate.tree);
  assert.equal(receipt.workProof.requested, undefined);
  assert.deepEqual(receipt.featureProof.commands, []);
  assert.equal(receipt.featureProof.repairs.length, 1);
  assert.equal(receipt.featureProof.repairs[0].featureCheck.status, 'not-required');
  assert.deepEqual(receipt.featureProof.current, { candidate: receipt.delivered, checks: [], status: 'not-required' });
  assert.doesNotMatch(result.summary, /Delivery verification pending/);
  assert.equal(result.result.deliveryVerification, undefined);
  assert.deepEqual(
    f.observations.map(({ operation }) => operation),
    ['push', 'ready', 'ready', 'ready', 'merge']
  );
  assert.equal(issueGit('merge-base', 'HEAD', 'dev'), f.git('rev-parse', 'dev'));
  assert.equal(readFileSync(join(checkout, 'source.txt'), 'utf8'), 'Issue and target changes.\n');
});

test('Merge runs focused compatibility checks on the combined candidate before pushing it', async (t) => {
  const runs = [];
  const replay = ['node', 'scripts/flow-browser.mjs', '--issue-header'];
  const tutorial = {
    surface: 'Factory',
    steps: [
      {
        before: '/9j/AA==',
        after: '/9j/BB==',
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        instruction: 'Open the issue with a long title.',
        expected: 'The header wraps and the block controls remain visible.',
      },
    ],
  };
  let repaired = false;
  const f = mergeFixture(t, {
    browser(input) {
      const { args, cwd, log } = input;
      const head = f.git('-C', cwd, 'rev-parse', 'HEAD');
      const tree = f.git('-C', cwd, 'rev-parse', 'HEAD^{tree}');
      runs.push({ args, head, tree });
      assert.equal(f.git('-C', cwd, 'merge-base', head, target), target);
      assert.deepEqual(f.observations, []);
      if (args[0] === '--test') {
        const filter = args.find((arg) => arg.startsWith('--test-name-pattern='));
        const name = filter?.match(/^--test-name-pattern=\^(.+)\$$/)?.[1];
        assert.ok(name, 'Expected a single anchored compatibility test name.');
        return writeFileSync(log, 'ok 1 - ' + name + '\n');
      }
      const passed = !args.includes('--block-models') || repaired;
      writeBrowserEvidenceFixture(input, {
        head,
        tree,
        scenarios: [{ name: 'Compatibility fixture', passed, error: passed ? undefined : 'Header wraps incorrectly.' }],
        files: { 'fixture.png': 'Rendered fixture', 'tutorial-header.json': JSON.stringify(tutorial) },
      });
    },
  });
  await f.run('understand');
  const { checkout } = f.flow.workspace;
  const change = (root, path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
    f.git('-C', root, 'add', path);
    f.git('-C', root, 'commit', '-m', 'Change ' + path);
  };
  change(checkout, 'scripts/factory-ui/http.mjs', 'Retire a workspace route.\n');
  change(checkout, 'scripts/factory-server-control.check.mjs', '// Outage check fixture.\n');
  change(checkout, 'scripts/factory-ui/project-discuss.mjs', 'Update temporary Discuss.\n');
  change(
    checkout,
    'scripts/browser-scenario-policy.mjs',
    "const flowBrowserScenarioNames = { '--issue-header': 'Compatibility fixture' };"
  );
  const workHead = f.git('-C', checkout, 'rev-parse', 'HEAD');
  const tree = f.git('-C', checkout, 'rev-parse', 'HEAD^{tree}');
  f.flow.blocks.push({
    id: 'work',
    kind: 'work',
    attempts: [{ status: 'completed', result: { head: workHead, tree, focusedTests: [replay] } }],
  });
  change(f.root, 'scripts/factory-ui/flow.html', 'A narrower issue header.\n');
  const target = f.git('rev-parse', 'dev');
  const turn = f.connection.turn.bind(f.connection);
  f.connection.turn = async (...args) => {
    assert.match(args[2], /Header wraps incorrectly/);
    assert.deepEqual(f.observations, []);
    change(checkout, 'scripts/factory-ui/flow.html', 'A wrapping issue header.\n');
    repaired = true;
    return turn(...args);
  };

  const result = await f.run('merge');
  const receipt = JSON.parse(readFileSync(result.result.deliveryReceipt.path, 'utf8'));
  const report = JSON.parse(readFileSync(receipt.compatibility.path, 'utf8'));
  assert.equal(digest(readFileSync(receipt.compatibility.path)), receipt.compatibility.sha256);
  assert.equal(report.originalHead, workHead);
  assert.equal(report.target, target);
  assert.equal(report.candidate.tree, receipt.candidate.tree);
  assert.deepEqual(
    runs
      .map(({ args }) => args)
      .filter(([script]) => script === 'scripts/flow-browser.mjs')
      .map((args) => args.slice(1)),
    Array.from({ length: 2 }, () => [
      replay.slice(2),
      ['--ci-part=1a', '--master-issues'],
      ['--ci-part=1b', '--sidebar-labels'],
      ['--ci-part=1b', '--interface-state', '--sidebar-labels'],
      ['--ci-part=1b', '--storage-status', '--block-models'],
    ]).flat()
  );
  assert.equal(report.checks.length, 8);
  assert.ok(report.checks.every(({ passed }) => passed));
  assert.ok(report.checks.some(({ command }) => command.at(-1) === 'scripts/factory-server-control.check.mjs'));
  assert.ok(report.checks.some(({ command }) => command.at(-1) === 'scripts/factory-discussion.check.mjs'));
  assert.ok(report.checks.some(({ command }) => command.at(-1) === 'scripts/issue-delivery.check.mjs'));
  assert.ok(
    f.observations
      .filter(({ operation }) => operation === 'push')
      .every(({ head }) => head === receipt.candidate.commit)
  );
  assert.ok(f.observations.some(({ operation, head }) => operation === 'ready' && head === receipt.candidate.commit));
  assert.equal(result.result.revision, 'actual-merge');
});

test('Merge distinguishes runner disk exhaustion from locator failures', async (t) => {
  const name = 'Project Discuss retains independent conversations, settings and explicit controls';
  const timeout =
    "locator.waitFor: Timeout 15000ms exceeded.\n  - waiting for locator('#boss-targets').getByRole('link', { name: '20261130-boss-paused-entry' }) to be detached";
  const assertion = 'AssertionError: expected the queue to be empty';
  const trace = 'Unable to finish the browser trace: tracing.stop: ENOSPC: no space left on device, write';
  const removal = {
    scenario: name,
    status: 400,
    path: '/api/boss-action',
    request: '{"action":"remove-issue"}',
    body: '{"error":"ENOSPC: no space left on device, write"}',
  };
  for (const [label, responses, output, repairs, failure = timeout] of [
    ['queue removal and trace write', [removal], [timeout, trace], 0],
    ['response alone', [removal], [timeout], 0],
    ['error code in failed response', [{ ...removal, body: '{"code":"ENOSPC"}' }], [timeout], 0],
    ['command log alone', [], [timeout, trace], 0],
    ['ordinary timeout', [], [timeout], 1],
    [
      'passing ENOSPC test before assertion failure',
      [],
      ['ok 1 - handles ENOSPC during writes', assertion],
      1,
      assertion,
    ],
    ['unrelated response', [{ ...removal, scenario: 'Earlier scenario' }], [timeout], 1],
  ]) {
    await t.test(label, async (t) => {
      const browserLog = JSON.stringify({ responses });
      const f = mergeFixture(t, {
        browser(input) {
          const head = f.git('-C', input.cwd, 'rev-parse', 'HEAD');
          try {
            writeBrowserEvidenceFixture(input, {
              head,
              scenarios: [{ name, passed: false, error: failure }],
              files: { 'browser.log.json': browserLog },
            });
          } finally {
            writeFileSync(input.log, output.join('\n'));
          }
        },
      });
      await f.run('understand');
      const { checkout } = f.flow.workspace;
      const manifest = '.github/pr-repair-tests/queue-removal.json';
      mkdirSync(dirname(join(checkout, manifest)), { recursive: true });
      writeFileSync(
        join(checkout, manifest),
        JSON.stringify({ version: 2, name, command: ['node', 'scripts/flow-browser.mjs', '--project-discuss'] })
      );
      const registry = 'scripts/browser-scenario-policy.mjs';
      mkdirSync(join(checkout, 'scripts'), { recursive: true });
      writeFileSync(join(checkout, registry), readFileSync(new URL('./browser-scenario-policy.mjs', import.meta.url)));
      f.git('-C', checkout, 'add', registry);
      f.git('-C', checkout, 'add', manifest);
      f.git('-C', checkout, 'commit', '-qm', 'Replay queue removal');
      f.advanceTarget();
      await assert.rejects(f.run('merge'), (error) => {
        const requests = f.calls
          .filter(({ method }) => method === 'turn')
          .map(({ prompt }) => JSON.parse(prompt))
          .filter(({ failure }) => failure);
        t.diagnostic(JSON.stringify({ message: error.message, repairs: requests.length }));
        assert.equal(requests.length, repairs);
        if (repairs) {
          assert.ok(requests[0].failure.includes(failure.split('\n')[0]));
          assert.doesNotMatch(error.message, /ran out of disk space|free space/i);
        } else {
          assert.match(error.message, /runner.*disk.*ENOSPC/i);
          const summary = error.evidence.find(({ key }) => key === 'compatibility');
          const [check] = JSON.parse(readFileSync(summary.path)).checks;
          assert.equal(readFileSync(check.log, 'utf8'), output.join('\n'));
          assert.equal(
            readFileSync(check.files.find(({ label }) => label === 'browser.log.json').path, 'utf8'),
            browserLog
          );
          assert.match(readFileSync(check.results.path, 'utf8'), /locator.waitFor/);
        }
        return true;
      });
      assert.deepEqual(f.observations, []);
    });
  }
});

test('Merge blocks on the actual phase of a saved Work checkpoint replay', async (t) => {
  const replay = 'Boss Close preparation passes Fallow';
  const formatting = 'START format-changed: vp fmt --check source.txt\n';
  const fallow = 'PASS format-changed: format-changed.log\nSTART fallow: fallow audit\n';
  const fixtures = [
    {
      phase: 'changed-file formatting',
      outcome: 'failed',
      output: formatting + 'FAIL format-changed: format-changed.log\nFix changed-file formatting.\n',
    },
    {
      phase: 'affected compatibility',
      outcome: 'was interrupted',
      output:
        formatting +
        fallow +
        'PASS fallow: fallow.log\nSTART affected-compatibility: node scripts/pr-repair-tests.mjs --affected\n' +
        'Interrupted while running:\n\nVerification cancelled. No remaining checks were started.\n',
    },
    {
      phase: 'Fallow',
      outcome: 'failed',
      output: formatting + fallow + 'FAIL fallow: fallow.log\nFallow found an unused export.\n',
    },
  ];
  for (const { phase, outcome, output } of fixtures) {
    await t.test(`${phase} ${outcome}`, async (t) => {
      let logPath;
      const f = mergeFixture(t, {
        browser({ command, args, log }) {
          assert.deepEqual([command, ...args], replayCommand);
          logPath = log;
          writeFileSync(log, output);
          throw Object.assign(Error('The saved checkpoint exited unsuccessfully.'), { exitCode: 1 });
        },
      });
      await f.run('understand');
      const { checkout, base } = f.flow.workspace;
      const replayCommand = ['node', 'scripts/verify.mjs', '--work-checks', '--base', base];
      const manifest = '.github/pr-repair-tests/boss-close-fallow-checkpoint.json';
      mkdirSync(dirname(join(checkout, manifest)), { recursive: true });
      writeFileSync(join(checkout, manifest), JSON.stringify({ version: 2, name: replay, command: replayCommand }));
      f.git('-C', checkout, 'add', manifest);
      f.git('-C', checkout, 'commit', '-qm', 'Save the Work checkpoint replay');
      f.advanceTarget();

      const phaseMessage = `Work checkpoint phase ${phase} ${outcome}.`;
      function assertDiagnostic(message) {
        assert.ok(message.includes(replay), message);
        assert.ok(message.includes(phaseMessage), message);
        assert.ok(message.includes('Retained replay log'), message);
        assert.ok(message.includes(logPath), message);
      }

      await assert.rejects(f.run('merge'), (error) => {
        assertDiagnostic(error.message);
        const retained = error.evidence.find(({ path }) => path === logPath);
        assert.ok(retained, 'The Merge blocker retains the replay log.');
        assert.equal(readFileSync(retained.path, 'utf8'), output);
        assert.equal(retained.sha256, digest(output));
        return true;
      });
      const repairRequests = f.calls
        .filter(({ method }) => method === 'turn')
        .map(({ prompt }) => JSON.parse(prompt))
        .filter(({ failure }) => failure);
      assert.equal(repairRequests.length, 1);
      const [repair] = repairRequests;
      assertDiagnostic(repair.failure);
      const [{ log }] = repair.failedChecks;
      assert.equal(readFileSync(log, 'utf8'), output);
      assert.ok(repair.evidence.some(({ path, originalPath }) => path === log && originalPath === logPath));
      assert.deepEqual(f.observations, []);
      t.diagnostic(
        JSON.stringify({ replay, phase: phaseMessage, replayLogSha256: digest(output), mergeBlocked: true })
      );
    });
  }
});

for (const grouped of [false, true]) {
  test(
    'Merge focused browser repair shares ' + (grouped ? 'grouped' : 'single') + ' proof with compatibility',
    async (t) => {
      const command = ['node', 'scripts/flow-browser.mjs', '--local-notes', ...(grouped ? ['--project-discuss'] : [])];
      const notes = 'Local notes capture and handoff preserve flow';
      const discuss = 'Project Discuss retains independent conversations, settings and explicit controls';
      const events = [];
      let repaired = false;
      const f = mergeFixture(t, {
        onPush(apply) {
          events.push('push');
          apply();
        },
        async verifyWork() {
          if (repaired) events.push('audit');
          return { evidence: [] };
        },
        async browser(input) {
          const flags = input.args.slice(1);
          events.push(flags.join(' '));
          const scenarios = [];
          if (flags.includes('--project-discuss')) scenarios.push({ name: discuss, passed: true });
          if (flags.includes('--local-notes'))
            scenarios.push({ name: notes, passed: repaired, error: repaired ? undefined : 'Missing issue' });
          writeBrowserEvidenceFixture(input, { ...identity(), scenarios });
          writeFileSync(input.log, scenarios.map((s) => 'PASS browser scenario: ' + s.name).join('\n') + '\n');
        },
      });
      await f.run('understand');
      const { checkout } = f.flow.workspace;
      const git = (...args) => f.git('-C', checkout, ...args);
      const identity = () => ({ head: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}') });
      const registry = 'scripts/browser-scenario-policy.mjs';
      const manifest = '.github/pr-repair-tests/flow-local-notes.json';
      for (const path of [registry, manifest]) mkdirSync(dirname(join(checkout, path)), { recursive: true });
      writeFileSync(
        join(checkout, registry),
        `const flowBrowserScenarioNames = { '--local-notes': '${notes}', '--project-discuss': '${discuss}' };`
      );
      const record = JSON.parse(readFileSync(new URL('../' + manifest, import.meta.url), 'utf8'));
      writeFileSync(join(checkout, manifest), JSON.stringify({ ...record, command }));
      git('add', registry, manifest);
      git('commit', '-qm', 'Register the focused check and its compatibility requirement');
      f.flow.blocks.push({
        id: 'work',
        kind: 'work',
        attempts: [{ id: 'work-575', status: 'completed', result: { ...identity(), focusedTests: [command] } }],
      });
      f.publishHead(identity().head);
      const turn = f.connection.turn.bind(f.connection);
      f.connection.turn = async (...args) => {
        assert.equal(repaired, false, JSON.stringify(events));
        writeFileSync(join(checkout, 'source.txt'), 'Repair local notes');
        git('commit', '-qam', 'Repair local notes');
        repaired = true;
        events.push('repair');
        return turn(...args);
      };
      const merged = await f.run('merge');
      assert.deepEqual(events, [
        command.slice(2).join(' '),
        'repair',
        '--local-notes',
        'push',
        'audit',
        ...(grouped ? ['--local-notes --project-discuss'] : []),
      ]);
      const receipt = JSON.parse(readFileSync(merged.result.deliveryReceipt.path));
      const report = JSON.parse(readFileSync(receipt.compatibility.path));
      assert.equal(report.checks[0].log, receipt.browser.log.path);
    }
  );
}

test('Merge selects only the failed scenario and named Node test before a repair push', (t) => {
  const { root } = fixture(t);
  const policy = {
    scenarioFlag: (name) => (name === 'Inbox status' ? '--inbox-status' : undefined),
    isSelector: (flag) => flag === '--inbox-status',
    isCiPart: (flag) => flag === '--ci-part=1a',
  };
  const saved = (command, output) => {
    const path = join(root, '.issues', digest(output) + '.log');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, output);
    return { command, log: { path, sha256: digest(output) }, expectedCases: ['Earlier', 'Inbox status'] };
  };
  const checks = [
    saved(
      ['node', 'scripts/flow-browser.mjs', '--ci-part=1a', '--earlier', '--inbox-status'],
      'PASS browser scenario: Earlier\nFAIL Inbox status\n'
    ),
    saved(
      ['node', '--test', 'scripts/inbox.check.mjs'],
      '✔ Earlier\ntest at scripts/inbox.check.mjs:2:1\n✖ Inbox status (1ms)\n'
    ),
  ];
  const structured = { ...checks[0], name: 'focused-browser', failedScenarios: ['Inbox status'], log: undefined };
  const [browser] = pushTestReplays(root, [structured], policy, root);
  assert.deepEqual(browser.command, ['node', 'scripts/flow-browser.mjs', '--ci-part=1a', '--inbox-status']);
  assert.equal(browser.focusedBrowserRepair, true);
  assert.deepEqual(pushTestReplays(root, [{ ...structured, failedScenarios: [] }], policy, root), []);
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'scripts/inbox.check.mjs'), '');
  execFileSync('git', ['add', 'scripts/inbox.check.mjs'], { cwd: root });
  const raw = { name: 'github-job', log: checks[1].log };
  const explicit = { ...checks[1], environment: { CI: 'true' }, timeoutMs: 1200000 };
  assert.equal(pushTestReplays(root, [raw], policy, root).length, 1);
  const unique = pushTestReplays(root, [raw, explicit, checks[1]], policy, root);
  assert.deepEqual(
    unique.map((row) => row.timeoutMs),
    [1200000, undefined]
  );
  const selected = pushTestReplays(root, checks, policy, root);
  assert.equal(selected[0].focusedBrowserRepair, true);
  const whole = { command: checks[1].command };
  const other = { command: ['node', '--test', 'scripts/other.check.mjs'] };
  const separate = { ...whole, timeoutMs: 90000 };
  const merged = pushTestReplays(root, [whole, other, ...checks, separate], policy, root);
  assert.deepEqual(
    merged.map((row) => row.command),
    [...selected.map((row) => row.command), other.command, whole.command]
  );
  assert.equal(merged.at(-1).timeoutMs, 90000);
  assert.deepEqual(
    selected.map((row) => row.command),
    [
      ['node', 'scripts/flow-browser.mjs', '--ci-part=1a', '--inbox-status'],
      ['node', '--test', '--test-name-pattern=^Inbox status$', 'scripts/inbox.check.mjs'],
    ]
  );
  assert.deepEqual(
    selected.map((row) => row.expectedCases),
    [['Inbox status'], ['Inbox status']]
  );
});

test('Merge gates the candidate push on a saved repair check and then waits for required GitHub CI', async (t) => {
  const { inspectReadiness } = await import('./factory-ui/strategy-readiness.mjs');
  const manifest = '.github/pr-repair-tests/flow-controls-store-outage.json';
  const record = JSON.parse(readFileSync(new URL('../' + manifest, import.meta.url), 'utf8'));
  const candidates = [];
  let firstReport;
  let repaired = false;
  let waiting = true;
  let boss;
  const f = mergeFixture(t, {
    async verifyWork() {
      if (repaired) {
        assert.equal(waiting, false, 'Wait for green GitHub checks before collecting missing evidence');
        assert.equal(f.observations[0].operation, 'push');
      }
      return { evidence: [] };
    },
    async browser({ command, args, cwd, log }) {
      await assertBossOwns(boss, f.issue.id);
      assert.deepEqual(
        [command, ...args],
        repaired
          ? record.command
          : [
              ...record.command.slice(0, 2),
              '--test-reporter=tap',
              '--test-reporter-destination=stdout',
              ...record.command.slice(2),
            ]
      );
      assert.deepEqual(f.observations, []);
      if (!repaired) firstReport = join(dirname(dirname(log)), 'preflight.json');
      candidates.push(f.git('-C', cwd, 'rev-parse', 'HEAD'));
      const passed = candidates.length === 3;
      writeFileSync(log, passed ? 'ok 1 - ' + record.name + '\n' : 'not ok 1 - ' + record.name + '\n');
      if (!passed) throw Object.assign(Error('The focused check failed.'), { exitCode: 1 });
    },
    onReady(pr, branch, head, settings) {
      assert.equal(head, candidates.at(-1));
      if (waiting) assert.equal(settings?.waitForChecks, true);
      const required = {
        __typename: 'CheckRun',
        name: 'test',
        isRequired: true,
        status: waiting ? 'IN_PROGRESS' : 'COMPLETED',
        conclusion: waiting ? null : 'SUCCESS',
      };
      const view = {
        headRefOid: head,
        baseRefName: 'dev',
        baseRefOid: f.git('rev-parse', 'dev'),
        mergeStateStatus: waiting ? 'BLOCKED' : 'CLEAN',
        commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [required] } } } }] },
      };
      const provider = {
        config: { repository: 'test/fixture', target: 'dev' },
        gh: () => JSON.stringify([{ data: { repository: { pullRequest: view } } }]),
      };
      return inspectReadiness(provider, pr, branch, head, undefined, settings?.waitForChecks);
    },
    async onWait(_advance, interval) {
      await assertBossOwns(boss, f.issue.id);
      assert.equal(f.observations[0].operation, 'push');
      assert.ok(f.observations.every(({ operation }) => operation !== 'merge'));
      if (f.observations.some(({ operation }) => operation === 'ready')) {
        assert.ok(interval <= 1500, 'Final test poll delay was ' + interval);
        waiting = false;
      }
    },
  });
  mkdirSync(dirname(join(f.root, manifest)), { recursive: true });
  writeFileSync(join(f.root, manifest), JSON.stringify(record));
  f.git('add', manifest);
  f.git('commit', '-qm', 'Retain the outage check');
  await f.run('understand');
  boss = await fixtureBoss(f);
  const { checkout } = f.flow.workspace;
  const commit = (path, contents) => {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), contents);
    f.git('-C', checkout, 'add', path);
    f.git('-C', checkout, 'commit', '-qm', 'Change ' + path);
  };
  commit('scripts/factory-ui/boss-runtime.mjs', '// Boss startup changes.\n');
  f.advanceTarget();
  const turn = f.connection.turn.bind(f.connection);
  f.connection.turn = async (...args) => {
    await assertBossOwns(boss, f.issue.id);
    assert.ok(args[2].includes(record.name));
    const failed = JSON.parse(readFileSync(firstReport));
    assert.equal(failed.candidate.head, candidates[0]);
    assert.deepEqual(
      failed.checks.map(({ command, passed }) => [command, passed]),
      [[record.command, false]]
    );
    assert.deepEqual(f.observations, []);
    commit('source.txt', 'Repair attempt ' + candidates.length + '\n');
    repaired = true;
    return turn(...args);
  };
  const result = await f.run('merge');
  const { value: delivered } = await boss.store.get(boss.key);
  assert.equal(delivered.holder, null);
  assert.deepEqual(delivered.queue, []);
  const receipt = JSON.parse(readFileSync(result.result.deliveryReceipt.path, 'utf8'));
  const report = JSON.parse(readFileSync(receipt.compatibility.path, 'utf8'));
  assert.equal(candidates.length, 3);
  assert.equal(new Set(candidates).size, 3);
  assert.equal(report.candidate.head, candidates[2]);
  assert.equal(report.candidate.tree, receipt.candidate.tree);
  assert.equal(report.target, f.git('rev-parse', 'dev'));
  assert.deepEqual(
    report.checks.map(({ command, passed }) => [command, passed]),
    [[record.command, true]]
  );
  assert.ok(f.observations.every(({ head }) => head === candidates[2]));
  assert.ok(
    f.observations.findIndex(({ operation }) => operation === 'push') <
      f.observations.findIndex(({ operation }) => operation === 'ready')
  );
  t.diagnostic(
    JSON.stringify({
      outage: record.name,
      failed: JSON.parse(readFileSync(firstReport)).candidate,
      pushesAtRepair: 0,
      passed: report.candidate,
      target: report.target,
    })
  );
  assert.equal(waiting, false);
  assert.equal(f.observations.at(-1).operation, 'merge');
});

test('Merge repairs a target conflict before waiting for pending GitHub readiness', async (t) => {
  const { inspectReadiness } = await import('./factory-ui/strategy-readiness.mjs');
  let repaired = false;
  const f = mergeFixture(t, {
    async onReady(pr, branch, head, { waitForChecks } = {}) {
      if (repaired) return;
      assert.equal(head, issueGit('rev-parse', 'HEAD'));
      const provider = { config: { repository: 'test/fixture', target: 'dev' } };
      await inspectReadiness(provider, { ...pr, mergeable: null }, branch, head, undefined, waitForChecks);
    },
    onWait() {
      assert.ok(repaired, 'A target conflict must reach repair before GitHub polling waits.');
    },
  });
  await f.run('understand');
  const { checkout } = f.flow.workspace;
  const issueGit = (...args) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim();
  writeFileSync(join(checkout, 'source.txt'), 'Issue changes.\n');
  issueGit('commit', '-am', 'Issue changes');
  const publishedHead = issueGit('rev-parse', 'HEAD');
  f.publishHead(publishedHead);
  writeFileSync(join(f.root, 'source.txt'), 'Target changes.\n');
  f.git('commit', '-am', 'Target changes');
  const target = f.git('rev-parse', 'dev');
  const turn = f.connection.turn.bind(f.connection);
  f.connection.turn = async (...args) => {
    assert.match(issueGit('ls-files', '-u'), /source\.txt/);
    writeFileSync(join(checkout, 'source.txt'), 'Issue and target changes.\n');
    issueGit('add', 'source.txt');
    issueGit('commit', '--no-edit');
    repaired = true;
    return turn(...args);
  };

  const result = await f.run('merge');

  assert.equal(result.result.revision, 'actual-merge');
  assert.equal(issueGit('merge-base', 'HEAD', target), target);
  assert.equal(issueGit('merge-base', 'HEAD', publishedHead), publishedHead);
  assert.equal(readFileSync(join(checkout, 'source.txt'), 'utf8'), 'Issue and target changes.\n');
});

test('Merge reports a GitHub conflict immediately when the issue already contains the target', async (t) => {
  const { inspectReadiness } = await import('./factory-ui/strategy-readiness.mjs');
  const f = mergeFixture(t, {
    async onReady(pr, branch, head, { waitForChecks } = {}) {
      const provider = { config: { repository: 'test/fixture', target: 'dev' } };
      await inspectReadiness(provider, { ...pr, mergeable: false }, branch, head, undefined, waitForChecks);
    },
    onWait() {
      assert.fail('A reported conflict must not enter the GitHub checks wait.');
    },
  });
  await f.run('understand');
  f.connection.turn = async () => assert.fail('There are no local conflicts to repair.');

  await assert.rejects(f.run('merge'), /GitHub reports a merge conflict, but the issue branch already contains/);
});

function localCheckpointFailure(root, failed, detail) {
  const summary = join(root, '.issues', 'local-checks.json');
  const checks = ['format-changed', 'fallow', 'affected-compatibility'].map((name) => ({
    name,
    passed: name !== failed,
  }));
  writeFileSync(summary, JSON.stringify({ checks }));
  return Object.assign(Error(detail), { verificationFailure: { summaries: [summary] } });
}

for (const [failed, healthy] of [
  ['affected-compatibility', /format|fallow/i],
  ['format-changed', /fallow|affected-compatibility/i],
]) {
  test('Merge local checkpoint reports only ' + failed + ' to the blocker and repair worker', async (t) => {
    const f = mergeFixture(t, {
      async verifyWork() {
        throw localCheckpointFailure(f.root, failed, 'Verification exited with code 1.');
      },
    });
    await f.run('understand');
    let request;
    f.connection.turn = async (_thread, _checkout, prompt) => {
      request = JSON.parse(prompt);
      throw Error('Stopped after recording the repair request.');
    };
    const blocker = await f.run('merge').catch((error) => error);
    assert.match(blocker.message, /Stopped after recording/);
    assert.deepEqual(
      request.failedChecks.map(({ name }) => name),
      [failed]
    );
    for (const message of [blocker.message, request.failure]) {
      assert.ok(message.includes(failed), message);
      assert.doesNotMatch(message, healthy);
    }
  });
}

for (const source of ['current', 'stale', 'pending']) {
  test('Merge combines local failures with ' + source + ' GitHub evidence', async (t) => {
    const url = 'https://github.com/test/fixture/actions/runs/77/job/89';
    const name = 'Non-browser tests 11';
    let revision;
    const f = mergeFixture(t, {
      async verifyWork() {
        throw localCheckpointFailure(f.root, 'affected-compatibility', 'Six restart checks failed');
      },
      onReady() {
        if (source === 'pending') throw Object.assign(Error('Still running'), { code: 'STRATEGY_PENDING' });
        throw Object.assign(Error('Failed checks: ' + name), {
          code: 'ci-failure',
          earlyVerificationFailure: true,
          githubChecks: [{ name, detailsUrl: url }],
        });
      },
      async github(args) {
        switch (args[1]) {
          case 'graphql':
            return JSON.stringify({
              data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: null } } },
            });
          case 'repos/test/fixture/actions/runs/77':
            return JSON.stringify({ head_sha: source === 'stale' ? 'other' : revision, run_attempt: 1 });
          case 'repos/test/fixture/actions/jobs/89':
            return JSON.stringify({
              id: 89,
              run_id: 77,
              run_attempt: 1,
              name,
              head_sha: revision,
              status: 'completed',
              conclusion: 'failure',
            });
          case 'download':
            const folder = args[args.indexOf('--dir') + 1];
            writeFileSync(join(folder, 'factory.log'), 'Boss lost PR response failed');
            writeFileSync(
              join(folder, 'factory-summary.json'),
              JSON.stringify({
                checks: [
                  { name: 'factory', passed: false, log: 'factory.log' },
                  { name: 'format', passed: true },
                ],
              })
            );
            return '';
          case 'repos/test/fixture/actions/jobs/89/logs':
            return 'TypeError: provider.credentials.session is not a function';
          default:
            assert.fail(args.join(' '));
        }
      },
    });
    await f.run('understand');
    revision = f.git('-C', f.flow.workspace.checkout, 'rev-parse', 'HEAD');
    const requests = [];
    f.connection.turn = async (_thread, _checkout, prompt) => {
      requests.push(JSON.parse(prompt));
      throw Error('Captured combined request');
    };
    await assert.rejects(f.run('merge'), /Captured combined request/);
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.deepEqual(
      request.failedChecks.map((check) => check.name),
      source === 'current' ? ['affected-compatibility', 'factory'] : ['affected-compatibility']
    );
    assert.match(request.failure, /Six restart checks failed/);
    assert.equal(request.ciRuns?.length ?? 0, source === 'current' ? 1 : 0);
    assert.equal(
      request.evidence.some((file) => readFileSync(file.path, 'utf8').includes('provider.credentials.session')),
      source === 'current'
    );
    assert.deepEqual(
      f.observations.map((entry) => entry.operation),
      ['ready']
    );
  });
}

test('Merge repairs a failed local Fallow audit against the fetched destination before pushing', async (t) => {
  const audited = [];
  const f = mergeFixture(t, {
    async verifyWork(ctx, workspace) {
      assert.equal(ctx.block.kind, 'merge');
      assert.equal(workspace.base, f.git('rev-parse', 'dev'));
      assert.equal(f.observations.length, 0);
      audited.push(f.git('-C', workspace.checkout, 'rev-parse', 'HEAD'));
      if (audited.length === 1) {
        throw localCheckpointFailure(f.root, 'fallow', 'Introduced complexity in the issue candidate.');
      }
      return { evidence: [] };
    },
  });
  await f.run('understand');
  const { checkout } = f.flow.workspace;
  f.advanceTarget();
  const turn = f.connection.turn.bind(f.connection);
  f.connection.turn = async (...args) => {
    const { failure } = JSON.parse(args[2]);
    assert.match(failure, /fallow/i);
    assert.doesNotMatch(failure, /format|affected-compatibility/i);
    assert.equal(f.observations.length, 0);
    writeFileSync(join(checkout, 'source.txt'), 'Simplified issue candidate.\n');
    f.git('-C', checkout, 'commit', '-am', 'Repair local Fallow finding');
    return turn(...args);
  };

  const result = await f.run('merge');

  assert.equal(result.result.revision, 'actual-merge');
  assert.equal(audited.length, 2);
  const timing = result.evidence.find(({ key }) => key === 'mergeTiming');
  const { intervals } = JSON.parse(readFileSync(timing.path, 'utf8'));
  const fallback = intervals.find((row) => row.phase === 'repair-verification-fallback');
  assert.equal(fallback.revision, audited[1]);
  assert.match(fallback.reason, /no supported failed test selector|no failed checks retained/);
  assert.notEqual(audited[0], audited[1]);
  assert.deepEqual(
    f.observations.filter(({ operation }) => operation === 'push').map(({ head }) => head),
    [audited[1]]
  );
});

test('Merge preserves each GitHub browser failure and pushes all three repair candidates in order', async (t) => {
  let failedEvidence;
  let repairs = 0;
  const f = mergeFixture(t, {
    onReady() {
      if (repairs < 3) {
        const folder = join(f.root, '.issues/failed-merge-' + repairs);
        mkdirSync(folder, { recursive: true });
        const log = join(folder, 'browser.log');
        const commandLog = join(folder, 'command.log');
        const summary = join(folder, 'summary.json');
        writeFileSync(log, 'AssertionError: Only explicit Send starts a reply\n');
        writeFileSync(commandLog, 'Initial verification failed.\n');
        writeFileSync(
          summary,
          JSON.stringify({
            checks: [
              { name: 'build', passed: true },
              { name: 'browser', passed: false, exit: 1, log },
            ],
          })
        );
        const evidence = [
          { key: 'log', path: commandLog, label: 'Verification command output' },
          { path: summary, label: 'Verification summary' },
          { path: log, label: 'Failed verification checkpoint' },
        ].map((item) => ({ ...item, sha256: digest(readFileSync(item.path)) }));
        failedEvidence ??= evidence;
        throw Object.assign(Error('Closure waited for background resource checks.'), {
          code: 'ci-failure',
          verificationFailure: { summaries: [summary], logs: [log] },
          evidence,
        });
      }
    },
  });
  await f.run('understand');
  const turn = f.connection.turn.bind(f.connection);
  f.connection.turn = async (...args) => {
    const [, checkout, prompt] = args;
    assert.match(prompt, /repair inherited test failures/);
    assert.match(prompt, /Name the exact failed tests/);
    assert.match(prompt, /dedicated PR repair check/);
    assert.match(prompt, /do not duplicate full-suite runs/);
    assert.match(prompt, /Closure waited for background resource checks/);
    const repairInput = JSON.parse(prompt);
    for (const item of repairInput.evidence) {
      assert.ok(item.path.startsWith(checkout + '/'), 'Repair evidence must be readable inside the issue checkout');
      assert.ok(existsSync(item.path));
    }
    const failed = repairInput.failedChecks.find((check) => check.name === 'browser');
    assert.equal(failed.exit, 1);
    assert.match(readFileSync(failed.log, 'utf8'), /Only explicit Send starts a reply/);
    repairs++;
    writeFileSync(join(checkout, 'source.txt'), 'Browser repair ' + repairs + '\n');
    execFileSync('git', ['-C', checkout, 'commit', '-am', 'Repair inherited browser failure']);
    await turn(...args);
    const files = { result: '.issues/result.json', log: '.issues/merge.log' };
    for (const [key, file] of Object.entries(files))
      writeFileSync(join(checkout, file), JSON.stringify({ key, round: repairs }) + '\n');
    const logs = ['.issues/ci-repair.log'];
    writeFileSync(join(checkout, logs[0]), 'CI repair command ' + repairs + '\n');
    return 'Repair ' + repairs + '\n```flow-result\n' + JSON.stringify({ files, repair: { logs } }) + '\n```';
  };
  const result = await f.run('merge', {
    definition: {
      mergeWorkflow: { policy: 'automatic', pollSeconds: 5, checkTimeoutSeconds: 900, repairAttempts: 3 },
      artifacts: [
        { key: 'result', kind: 'file', label: 'Repair result' },
        { key: 'log', kind: 'file', label: 'Target fetch and merge output' },
      ],
    },
  });
  assert.equal(repairs, 3);
  assert.equal(result.result.revision, 'actual-merge');
  const selectedLog = result.artifacts.files.log;
  assert.ok(selectedLog.path.endsWith('/merge.log'));
  assert.equal(selectedLog.label, 'Target fetch and merge output');
  assert.match(readFileSync(selectedLog.path, 'utf8'), /\$ git push origin /);
  assert.deepEqual(result.evidence.slice(0, failedEvidence.length), failedEvidence);
  for (const checkpoint of failedEvidence) {
    assert.equal(digest(readFileSync(checkpoint.path)), checkpoint.sha256);
  }
  assert.equal(readFileSync(failedEvidence[0].path, 'utf8'), 'Initial verification failed.\n');
  const index = result.evidence.find(({ label }) => label === 'Merge repair index');
  const retrieve = ({ path, sha256 }) => {
    const bytes = readFileSync(path);
    assert.equal(digest(bytes), sha256);
    return bytes.toString();
  };
  const { attempts, attemptId, delivery } = JSON.parse(retrieve(index));
  const checkout = f.flow.workspace.checkout;
  assert.equal(delivery.candidate.commit, result.result.head);
  assert.equal(delivery.candidate.tree, f.git('-C', checkout, 'rev-parse', 'HEAD^{tree}'));
  assert.equal(delivery.target.commit, result.result.target);
  assert.deepEqual(delivery.merge.parents, [delivery.target.commit, delivery.candidate.commit]);
  assert.equal(delivery.merge.commit, result.result.revision);
  assert.deepEqual(
    delivery.checks.map(({ runId, jobId }) => [runId, jobId]),
    [['90', '91']]
  );
  assert.deepEqual(
    attempts.map(({ round }) => round),
    [1, 2, 3]
  );
  const messages = conversationMessages(f.root, f.issue.id);
  for (const [i, record] of attempts.entries()) {
    const { round, candidate, conversation } = record;
    const { evidence } = JSON.parse(retrieve(record.result));
    const requestId = 'flow-request-' + attemptId + '-repair-' + round;
    const responseId = 'flow-result-' + attemptId + '-repair-' + round;
    const turnRecord = evidence.find(({ repairTurn }) => repairTurn);
    assert.deepEqual(JSON.parse(retrieve(turnRecord)).logs.map(retrieve), [
      JSON.stringify({ key: 'log', round }) + '\n',
      'CI repair command ' + round + '\n',
    ]);
    assert.deepEqual(conversation, {
      turnId: turnRecord.repairTurn.turnId,
      threadId: 'the-one-issue-chat',
      requestId,
      responseId,
      requestedAt: messages.find(({ id }) => id === requestId).at,
      respondedAt: messages.find(({ id }) => id === responseId).at,
    });
    assert.ok(record.startedAt <= conversation.requestedAt);
    assert.ok(conversation.requestedAt <= conversation.respondedAt);
    assert.ok(conversation.respondedAt <= record.finishedAt);
    assert.equal(candidate, attempts[i + 1]?.failedHead ?? result.result.head);
    assert.equal(record.failure.revision.commit, record.failedHead);
    assert.equal(record.failure.revision.comparisonTarget, delivery.target.commit);
    assert.equal(record.repairedRevision.commit, candidate);
    assert.match(retrieve(record.failure.checks[0].log), /Only explicit Send starts a reply/);
    assert.ok(f.observations.some(({ operation, head }) => operation === 'push' && head === candidate));
    assert.match(retrieve(record.log), /\$ git fetch /);
    for (const file of record.failure.evidence) {
      assert.ok(file.path.includes('/repair-' + round + '/'));
      retrieve(file);
    }
    for (const key of ['result', 'log']) {
      const file = evidence.find(({ path }) =>
        path.endsWith('artifact-' + key + '-' + (key === 'log' ? 'merge.log' : 'result.json'))
      );
      assert.ok(file.path.includes('/repair-' + round + '/'));
      assert.deepEqual(JSON.parse(retrieve(file)), { key, round });
    }
    t.diagnostic(
      JSON.stringify({
        round,
        candidate,
        conversation,
        resultSha256: record.result.sha256,
        logSha256: record.log.sha256,
      })
    );
  }
  await verifyRepairRetrospective(t, f, { id: attemptId, ...result }, turn);
});

async function verifyRepairRetrospective(t, f, merge, turn) {
  const checkout = f.flow.workspace.checkout;
  const newPath = join(f.root, 'source.txt');
  writeFileSync(newPath, 'Target source change.\n');
  f.git('commit', '-am', 'Introduce a conflict on the target');
  let retries = 0;
  f.connection.turn = async (...args) => {
    await turn(...args);
    retries++;
    if (retries === 2) {
      writeFileSync(join(checkout, 'source.txt'), 'Browser repair 3\nTarget source change.\n');
      f.git('-C', checkout, 'add', 'source.txt');
    }
    const logs = ['.issues/conflict-command.log'];
    writeFileSync(join(checkout, logs[0]), 'Conflict command ' + retries + '\n');
    return 'Conflict work\n```flow-result\n' + JSON.stringify({ repair: { logs } }) + '\n```';
  };
  const branch = await f.run('update-branch');
  assert.equal(retries, 2);
  assert.equal(f.git('-C', checkout, 'rev-parse', 'HEAD^2'), f.git('rev-parse', 'dev'));

  const conflict = { id: 'attempt-3', ...branch };
  const attempts = [merge, conflict];
  const turnFiles = attempts.flatMap(({ evidence }) => evidence.filter(({ repairTurn }) => repairTurn));
  assert.equal(turnFiles.length, 5);
  const bytes = new Map();
  const artifacts = {
    async put({ body }) {
      const hash = digest(body);
      bytes.set(hash, body);
      return hash;
    },
    async get(hash) {
      return bytes.get(hash);
    },
  };
  const manifest = await collectEvidence({ root: f.root, flow: attempts, artifacts });
  assert.deepEqual(manifest.gaps, []);
  for (const file of turnFiles) {
    for (const log of JSON.parse(readFileSync(file.path)).logs) rmSync(log.path);
    rmSync(file.path);
  }
  rmSync(join(checkout, '.issues'), { recursive: true });

  const resolver = await hydrateEvidence({ manifest, artifacts, directory: join(f.root, '.issues/hydrated') });
  const repairIndex = merge.evidence.find(({ label }) => label === 'Merge repair index');
  const durable = JSON.parse(resolver.read(repairIndex.path, repairIndex.sha256));
  for (const record of durable.attempts) {
    const { log } = record.failure.checks[0];
    assert.match(resolver.read(log.path, log.sha256).toString(), /Only explicit Send starts a reply/);
    for (const file of record.failure.evidence) rmSync(file.path);
  }
  assert.deepEqual(durable.delivery.merge.parents, [merge.result.target, merge.result.head]);
  rmSync(repairIndex.path);
  t.after(registerEvidenceResolver(f.root, resolver));
  f.service.store.directory = join(f.root, '.issues');
  f.service.codex = {
    async ready() {},
    async call() {
      return { thread: { turns: turnFiles.map(({ repairTurn }) => ({ id: repairTurn.turnId, items: [] })) } };
    },
  };
  const outcome = await runRetro(
    f.service,
    {
      issue: f.issue,
      flow: {
        ...f.flow,
        blocks: [
          { label: 'Merge', attempts: [merge] },
          { label: 'Update Branch', attempts: [conflict] },
        ],
      },
      signal: new AbortController().signal,
      definition: { prompt: 'Review the fixture.' },
    },
    () => ({
      async begin() {},
      async ask() {
        return JSON.stringify({ summary: 'Reviewed fixture evidence.', recommendations: [] });
      },
      close() {},
    })
  );
  const index = JSON.parse(readFileSync(outcome.evidence[0].path));
  const repairs = JSON.parse(readFileSync(index.sections.repairs.path));
  const [mergeRepair] = JSON.parse(readFileSync(index.sections.mergeRepairs.path));
  assert.deepEqual(mergeRepair.delivery, durable.delivery);
  for (const record of mergeRepair.attempts) {
    const { log } = record.failure.checks[0];
    assert.match(readFileSync(log.path, 'utf8'), /Only explicit Send starts a reply/);
  }
  const threads = JSON.parse(readFileSync(index.sections.threads.path));
  assert.deepEqual(
    repairs.map(({ logs }) =>
      logs.map(({ path, sha256 }) => {
        const content = readFileSync(path);
        assert.equal(digest(content), sha256);
        return content.toString().trim();
      })
    ),
    [
      ['{"key":"log","round":1}', 'CI repair command 1'],
      ['{"key":"log","round":2}', 'CI repair command 2'],
      ['{"key":"log","round":3}', 'CI repair command 3'],
      ['Conflict command 1'],
      ['Conflict command 2'],
    ]
  );
  for (const repair of repairs) {
    const thread = threads.find(({ id }) => id === repair.threadId);
    const turn = thread.turns.find(({ id }) => id === repair.turnId);
    assert.deepEqual(turn.attemptIds, [repair.attemptId]);
    assert.deepEqual(turn.repairAttemptIds, [repair.id]);
  }
  t.diagnostic(
    JSON.stringify(repairs.map(({ id, turnId, logs }) => ({ id, turnId, hashes: logs.map(({ sha256 }) => sha256) })))
  );
}

for (const thrown of [false, true])
  test(`Merge names the failed test when its repair ${thrown ? 'throws' : 'returns blocked'}`, async (t) => {
    let failure;
    const f = mergeFixture(t, {
      onReady() {
        const folder = join(f.root, '.issues/failed-browser');
        mkdirSync(folder, { recursive: true });
        const summary = join(folder, 'summary.json');
        writeFileSync(summary, JSON.stringify({ checks: [{ name: 'browser', passed: false }] }));
        failure = Object.assign(Error('Fixture issues are absent from the initialized store.'), {
          code: 'ci-failure',
          verificationFailure: { summaries: [summary], logs: [] },
        });
        throw failure;
      },
    });
    await f.run('understand');
    f.connection.turn = async () => {
      if (thrown) throw Error('Three repair approaches were exhausted.');
      return '```flow-result\n' + JSON.stringify({ failure: 'Three repair approaches were exhausted.' }) + '\n```';
    };
    await assert.rejects(
      f.run('merge', {
        definition: {
          artifacts: [],
          mergeWorkflow: { policy: 'automatic', pollSeconds: 5, checkTimeoutSeconds: 900, repairAttempts: 3 },
        },
      }),
      (error) => {
        assert.match(error.message, /tests or verification checks failed.*browser/i);
        assert.match(error.message, /Three repair approaches were exhausted/);
        assert.match(error.message, /Fixture issues are absent/);
        assert.deepEqual(error.verificationFailure, failure.verificationFailure);
        return true;
      }
    );
    assert.deepEqual(
      f.observations.map(({ operation }) => operation),
      ['push', 'ready']
    );
  });

test('external merge reconciliation records GitHub facts without manufacturing verification or acceptance', async (t) => {
  const f = mergeFixture(t, { merged: true });
  await f.run('understand');
  const result = await f.run('merge', { attempts: [{ id: 'stopped-attempt', status: 'stopped' }] });
  assert.equal(result.result.alreadyMerged, true);
  assert.equal(result.result.revision, 'actual-merge');
  assert.match(result.summary, /Acceptance remains separate/);
  const timing = retainedMergeTiming(result);
  assert.equal(timing.resumedFromAttemptId, 'stopped-attempt');
  assert.equal(timing.previousStatus, 'stopped');
  const [resume] = timing.intervals.filter(({ phase }) => phase === 'confirmation-resume');
  assert.equal(resume.fromAttemptId, 'stopped-attempt');
  assert.equal(resume.revision, result.result.head);
  assert.equal(resume.tree, result.result.tree);
  assert.deepEqual(
    f.observations.map(({ operation }) => operation),
    ['ready']
  );
});

async function branchUpdateFixture(t, targetFile = 'incoming.txt', options) {
  const f = fixture(t, options);
  f.git('remote', 'add', 'origin', f.root);
  await f.run('understand');
  const { checkout } = f.flow.workspace;
  return {
    ...f,
    checkout,
    work: (...args) => f.git('-C', checkout, ...args),
    advance() {
      writeFileSync(join(f.root, targetFile), 'Incoming change.\n');
      f.git('add', targetFile);
      f.git('commit', '-m', 'Advance destination');
      return f.git('rev-parse', 'HEAD');
    },
  };
}

test('Work preserves distinct bases after Update Branch and a no-change result through Publish inputs', async (t) => {
  const checkedBases = [];
  const f = fixture(t, {
    async verifyWork(_ctx, workspace) {
      checkedBases.push(workspace.base);
      return { evidence: [] };
    },
  });
  f.git('remote', 'add', 'origin', f.root);
  const first = await f.run('work');
  const originalBase = first.workspace.base;
  writeFileSync(join(f.root, 'incoming.txt'), 'Incoming change.\n');
  f.git('add', 'incoming.txt');
  f.git('commit', '-m', 'Advance destination');
  const comparisonBase = f.git('rev-parse', 'HEAD');
  await f.run('update-branch');
  const beforeWork = f.git('-C', f.flow.workspace.checkout, 'rev-parse', 'HEAD');
  const worked = await f.run('work');
  assert.notEqual(comparisonBase, originalBase);
  assert.equal(worked.result.head, beforeWork, 'Work returns the existing commit without changes.');
  assert.equal(worked.workspace.base, originalBase);
  assert.equal(checkedBases.at(-1), comparisonBase);
  const prompt = JSON.parse(f.calls.filter(({ method }) => method === 'turn').at(-1).prompt);
  assert.equal(prompt.workComparisonBase, comparisonBase);
  assert.equal(prompt.destinationRevision, comparisonBase);
  assert.equal(worked.result.base, comparisonBase);
  assert.equal(worked.result.workspaceBase, originalBase);
  assert.equal(worked.artifacts.values.candidateBase, comparisonBase);
  assert.equal(worked.artifacts.values.candidateWorkspaceBase, originalBase);
  assert.equal(worked.artifacts.values.candidate, beforeWork);
  assert.equal(worked.artifacts.values.candidateUncommitted, false);
  const work = {
    id: 'work',
    kind: 'work',
    label: 'Work',
    after: [],
    attempts: [{ ...worked, status: 'completed' }],
  };
  const publish = { id: 'publish', kind: 'publish', label: 'Publish PR', after: ['work'], attempts: [] };
  f.flow.blocks = [work, publish];
  const definitions = definitionMap(new BlockCatalog(f.root).read().entries);
  const details = blockDetails(f.flow, f.issue, publish, definitions);
  assert.equal(details.find(({ key }) => key === 'candidateBase').value, comparisonBase);
  const workspaceDetail = details.find(({ key }) => key === 'candidateWorkspaceBase');
  assert.equal(workspaceDetail.value, originalBase);
  assert.equal(workspaceDetail.label, 'Original workspace base');
});

test('Update Branch fetches first and silently saves full local changes only when behind', async (t) => {
  const f = await branchUpdateFixture(t);
  const initialHead = f.work('rev-parse', 'HEAD');
  writeFileSync(join(f.checkout, 'source.txt'), 'Staged change.\n');
  f.work('add', 'source.txt');
  writeFileSync(join(f.checkout, 'source.txt'), 'Working copy.\n');
  writeFileSync(join(f.checkout, 'draft.txt'), 'New file.\n');
  const current = await f.run('update-branch');
  assert.equal(readFileSync(current.artifacts.files.mergeMessage.path, 'utf8'), 'Already up to date.\n');
  assert.equal(f.work('rev-parse', 'HEAD'), initialHead);
  assert.equal(f.work('show', ':source.txt'), 'Staged change.');
  assert.equal(f.work('ls-files', '--others', '--exclude-standard'), 'draft.txt');

  const target = f.advance();
  const updated = await f.run('update-branch');
  assert.equal(f.work('merge-base', 'HEAD', target), target);
  assert.equal(f.work('show', 'HEAD:source.txt'), 'Working copy.');
  assert.equal(f.work('show', 'HEAD:draft.txt'), 'New file.');
  assert.equal(f.work('status', '--porcelain'), '');
  assert.equal(
    readFileSync(updated.artifacts.files.mergeMessage.path, 'utf8').trim(),
    f.work('show', '-s', '--format=%B')
  );
});

test('Update Branch follows a linked PR base when the issue has no saved starting point', async (t) => {
  const f = await branchUpdateFixture(t);
  f.flow.startingPoint = null;
  f.flow.destination = { pr: 466, branch: 'number_2' };
  f.git('switch', '-c', 'number_2');
  const target = f.advance();
  const update = await f.run('update-branch');
  assert.equal(update.result.upstream, 'origin/number_2');
  assert.equal(update.result.fetchedCommit, target);
  assert.equal(f.work('rev-parse', 'HEAD'), target);
});

test('Update Branch uses the local starting branch upstream independently of Destination', async (t) => {
  const f = await branchUpdateFixture(t);
  const base = f.work('rev-parse', 'HEAD');
  f.git('branch', 'local-start', base);
  f.flow.startingPoint = { ref: 'refs/heads/local-start', name: 'local-start', commit: base };
  f.flow.destination = { branch: 'unrelated-destination' };
  const target = f.advance();
  await assert.rejects(f.run('update-branch'), /starting branch has no remote upstream/);
  assert.equal(f.work('rev-parse', 'HEAD'), base);
  f.git('fetch', 'origin', 'dev');
  f.git('branch', '--set-upstream-to=origin/dev', 'local-start');
  const updated = await f.run('update-branch');
  assert.deepEqual(updated.result, {
    upstream: 'origin/dev',
    fetchedCommit: target,
    head: target,
    containsFetchedCommit: true,
  });
  assert.match(readFileSync(updated.artifacts.files.mergeMessage.path, 'utf8'), /^Fast-forwarded to /);
});

void test('Update Branch starts repair when a conflicted skill cannot be discovered', async (t) => {
  const f = fixture(t);
  const path = 'user/skills/fixture/SKILL.md';
  mkdirSync(dirname(join(f.root, path)), { recursive: true });
  writeFileSync(join(f.root, path), '---\nname: fixture\ndescription: Original\n---\n');
  f.git('add', path);
  f.git('commit', '-m', 'Add a skill');
  f.git('remote', 'add', 'origin', f.root);
  await f.run('understand');
  const { checkout } = f.flow.workspace;
  const target = '---\nname: fixture\ndescription: Target\n---\n';
  writeFileSync(join(f.root, path), target);
  f.git('commit', '-am', 'Edit target skill');
  writeFileSync(join(checkout, path), '---\nname: fixture\ndescription: Issue\n---\n');
  const turn = f.connection.turn.bind(f.connection);
  f.connection.turn = async (...args) => {
    assert.match(args[2], /Resolve only these conflicted paths/);
    assert.deepEqual(args[4], []);
    assert.match(readFileSync(join(checkout, path), 'utf8'), /<<<<<<< HEAD/);
    writeFileSync(join(checkout, path), '---\nname: fixture\ndescription: Target and issue\n---\n');
    f.git('-C', checkout, 'add', path);
    return turn(...args);
  };
  await f.run('update-branch');
  assert.ok(!f.calls.some(({ method }) => method === 'skills/list'));
  assert.equal(f.git('-C', checkout, 'show', 'HEAD:' + path).includes('Target and issue'), true);
});

void test('Update Branch resumes staged conflict work before merging an advanced upstream', async (t) => {
  const f = await branchUpdateFixture(t, 'source.txt');
  const firstTarget = f.advance();
  writeFileSync(join(f.checkout, 'source.txt'), 'Local change.\n');
  f.connection.turn = async () =>
    'Choose a default.\n\n```flow-result\n{"failure":"Choose a default.","blocker":"human-input"}\n```';
  await assert.rejects(f.run('update-branch'), /Choose a default/);
  assert.equal(f.work('rev-parse', 'MERGE_HEAD'), firstTarget);
  writeFileSync(join(f.checkout, 'source.txt'), 'Local and incoming change.\n');
  f.work('add', 'source.txt');
  writeFileSync(join(f.root, 'later.txt'), 'Later upstream work.\n');
  f.git('add', 'later.txt');
  f.git('commit', '-m', 'Advance upstream again');
  const latest = f.git('rev-parse', 'HEAD');
  f.connection.turn = async () => assert.fail('The existing staged resolution must be reused.');
  const result = await f.run('update-branch', { continuing: true });
  assert.equal(result.result.fetchedCommit, latest);
  assert.equal(f.work('merge-base', 'HEAD', latest), latest);
  assert.equal(f.work('show', 'HEAD:source.txt'), 'Local and incoming change.');
  assert.equal(f.work('status', '--porcelain'), '');
});

void test('Update Branch leaves unrelated staged work in a pending merge', async (t) => {
  const f = await branchUpdateFixture(t, 'source.txt');
  const target = f.advance();
  writeFileSync(join(f.checkout, 'source.txt'), 'Issue change.\n');
  f.work('commit', '-am', 'Issue change');
  assert.throws(() => f.work('merge', '--no-edit', target));
  writeFileSync(join(f.checkout, 'unrelated.txt'), 'Unrelated staged edit.\n');
  f.work('add', 'unrelated.txt');
  const saved = f.work('rev-parse', 'HEAD');
  f.connection.turn = async () => assert.fail('Do not dispatch repair with unrelated staged edits.');
  await assert.rejects(f.run('update-branch'), /staged edits outside the merge.*unrelated\.txt/);
  assert.equal(f.work('rev-parse', 'HEAD'), saved);
  assert.equal(f.work('rev-parse', 'MERGE_HEAD'), target);
  assert.equal(f.work('show', ':unrelated.txt'), 'Unrelated staged edit.');
});

void test('Update Branch preserves a pending merge outside the new upstream history', async (t) => {
  const f = await branchUpdateFixture(t, 'source.txt');
  const base = f.work('rev-parse', 'HEAD');
  const old = f.advance();
  writeFileSync(join(f.checkout, 'source.txt'), 'Issue change.\n');
  f.work('commit', '-am', 'Issue change');
  assert.throws(() => f.work('merge', '--no-edit', old));
  const oldFile = readFileSync(join(f.checkout, 'source.txt'), 'utf8');
  f.git('switch', '-qc', 'replacement', base);
  writeFileSync(join(f.root, 'source.txt'), 'Different upstream history.\n');
  f.git('commit', '-am', 'Rewrite upstream');
  f.git('branch', '-f', 'dev', 'HEAD');
  await assert.rejects(f.run('update-branch'), /outside the fetched starting branch history/);
  assert.equal(f.work('rev-parse', 'MERGE_HEAD'), old);
  assert.equal(readFileSync(join(f.checkout, 'source.txt'), 'utf8'), oldFile);
});

test('Update Branch stops before merging when a normal Git hook rejects the local commit', async (t) => {
  const f = await branchUpdateFixture(t);
  f.advance();
  const head = f.work('rev-parse', 'HEAD');
  const hooks = join(f.root, '.git', 'hooks');
  f.git('config', 'core.hooksPath', hooks);
  writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\necho fixture-rejected >&2\nexit 1\n', { mode: 0o755 });
  writeFileSync(join(f.checkout, 'source.txt'), 'Keep this work.\n');
  await assert.rejects(f.run('update-branch'), /fixture-rejected/);
  assert.equal(f.work('rev-parse', 'HEAD'), head);
  assert.equal(f.work('show', ':source.txt'), 'Keep this work.');
  assert.equal(existsSync(join(f.checkout, 'incoming.txt')), false);
});

test('Update Branch formats local changes before running the save commit hook', async (t) => {
  const f = await branchUpdateFixture(t);
  const target = f.advance();
  const formatter = resolve('node_modules/.bin/vp');
  const hooks = join(f.root, '.git', 'hooks');
  f.git('config', 'core.hooksPath', hooks);
  mkdirSync(join(f.checkout, 'node_modules/.bin'), { recursive: true });
  writeFileSync(join(f.root, '.git/info/exclude'), 'node_modules/\n');
  writeFileSync(
    join(f.checkout, 'node_modules/.bin/vp'),
    `#!${process.execPath}\nrequire('node:child_process').execFileSync(${JSON.stringify(formatter)}, process.argv.slice(2), { stdio: 'inherit' });\n`,
    { mode: 0o755 }
  );
  writeFileSync(
    join(hooks, 'pre-commit'),
    [
      '#!/bin/sh',
      'if git diff --cached --name-only | grep -qx settings.json; then',
      '  test "$(git show :settings.json)" = \'{ "ready": true }\'',
      'fi',
    ].join('\n') + '\n',
    { mode: 0o755 }
  );
  writeFileSync(join(f.checkout, 'package.json'), '{"name":"branch-update-fixture","private":true}\n');
  writeFileSync(join(f.checkout, 'settings.json'), '{"ready":true}\n');
  await f.run('update-branch');
  assert.equal(f.work('show', 'HEAD:settings.json'), '{ "ready": true }');
  assert.equal(f.work('merge-base', 'HEAD', target), target);
});

for (const resolves of [true, false]) {
  test(`Update Branch ${resolves ? 'commits a resolved conflict' : 'retains the merge after three failed conflict attempts'}`, async (t) => {
    const f = await branchUpdateFixture(t, 'source.txt');
    const target = f.advance();
    writeFileSync(join(f.checkout, 'source.txt'), 'Local change.\n');
    const turn = f.connection.turn.bind(f.connection);
    let attempts = 0;
    f.connection.turn = async (...args) => {
      attempts++;
      assert.equal(args[1], f.checkout);
      assert.match(args[2], /only these conflicted paths.*source.txt/);
      if (!resolves) return 'Decision needed.\n\n```flow-result\n{"failure":"Choose a default."}\n```';
      writeFileSync(join(f.checkout, 'source.txt'), 'Local change.\nIncoming change.\n');
      f.work('add', 'source.txt');
      return turn(...args);
    };
    if (resolves) {
      await f.run('update-branch');
      assert.equal(f.work('rev-parse', 'HEAD^2'), target);
      assert.equal(f.work('show', 'HEAD:source.txt'), 'Local change.\nIncoming change.');
      assert.equal(f.work('status', '--porcelain'), '');
    } else {
      await assert.rejects(f.run('update-branch'), /Files to review: source.txt.*Choose a default/);
      assert.equal(f.work('rev-parse', 'MERGE_HEAD'), target);
      assert.equal(f.work('show', 'HEAD:source.txt'), 'Local change.');
      await assert.rejects(f.run('update-branch'), /Files to review: source.txt.*Choose a default/);
      assert.equal(f.work('rev-parse', 'MERGE_HEAD'), target);
      f.work('merge', '--abort');
      assert.equal(f.work('show', 'HEAD:source.txt'), 'Local change.');
    }
    assert.equal(attempts, resolves ? 1 : 6);
  });
}

test('new-flow deletion passes the reviewed checkout to the protected cleanup adapter', async (t) => {
  const calls = [];
  const f = fixture(t, {
    async deleteWorktree(service, input) {
      calls.push(input);
      assert.equal(service.lifecycleRuns[input.issueId].work.checkout, f.flow.workspace.checkout);
      return input.expected
        ? { deleted: true }
        : { path: f.flow.workspace.checkout, branch: f.flow.workspace.branch, revision: f.flow.workspace.base };
    },
  });
  await f.run('understand');
  await assert.rejects(f.run('delete-worktree'), /Review the worktree/);
  const expected = { snapshot: { digest: 'reviewed' } };
  const result = await f.run('delete-worktree', { input: { confirmed: true, expected } });
  assert.equal(result.result.deleted, true);
  assert.deepEqual(calls, [{ issueId: f.issue.id, expected }]);
  assert.equal(f.service.lifecycleRuns[f.issue.id].work, undefined);
});

test('the running block uses a local ownership view while global legacy guards keep seeing its claim', async (t) => {
  const f = fixture(t);
  const own = { attemptId: 'currently-owned' };
  f.service.flows = {
    active: new Map([
      [f.issue.id, own],
      ['another-issue', { attemptId: 'other' }],
    ]),
  };
  await f.run('understand');
  assert.equal(f.service.flows.active.get(f.issue.id), own);
  assert.equal(f.service.flows.active.size, 2);
});

test('unconfirmed provider input and accepted disconnect keep checkout ownership uncertain', async (t) => {
  const input = fixture(t);
  input.connection.turn = async () => {
    input.emit({ method: 'ui/approval', params: { threadId: 'the-one-issue-chat', requestId: 'permission' } });
    return new Promise(() => {});
  };
  input.connection.interrupt = async () => {
    throw Error('Connection lost before interruption was confirmed.');
  };
  await assert.rejects(input.run('understand'), (error) => error.uncertain === true);
  const disconnected = fixture(t);
  disconnected.connection.turn = async (...args) => {
    args[6].accepted({ threadId: 'the-one-issue-chat', turnId: 'accepted-turn' });
    throw Error('Codex disconnected while the original turn remained active.');
  };
  await assert.rejects(disconnected.run('understand'), (error) => error.uncertain === true);
});

test('Work declines interactive MCP input and continues the same turn', async (t) => {
  const { CodexConnection } = await import('./factory-ui/codex.mjs');
  const sent = [];
  let transport;
  const f = fixture(t, {
    createConnection(options) {
      transport = new CodexConnection(options);
      transport.send = (message) => sent.push(message);
      return f.connection;
    },
  });
  f.connection.turn = async (threadId, _cwd, _prompt, _schema, _skills, _settings, receipt) => {
    receipt.accepted({ threadId, turnId: 'work-prototype' });
    transport.request({
      id: 41,
      method: 'mcpServer/elicitation/request',
      params: {
        threadId,
        serverName: 'cua_repl',
        mode: 'openai/userVerification',
        title: 'Open Chrome',
        challenge: 'transient-verification-challenge',
      },
    });
    return (
      'Checked the prototype using the existing local browser fixture.\n```flow-result\n' +
      JSON.stringify({ tutorialRequirements }) +
      '\n```'
    );
  };
  const result = await f.run('work');
  assert.deepEqual(sent, [{ id: 41, result: { action: 'decline' } }]);
  assert.equal(transport.requests.size, 0);
  assert.match(result.output, /Checked the prototype using the existing local browser fixture/);
  assert.equal(f.calls.filter(({ method }) => method === 'interrupt').length, 0);
});

test('the next explicit block turn receives retained user feedback', async (t) => {
  const f = fixture(t);
  await f.run('prototype', { comments: [{ id: 'feedback', text: 'Keep the save control visible while scrolling.' }] });
  assert.match(f.calls.find((call) => call.method === 'turn').prompt, /Keep the save control visible while scrolling/);
});

test('retained blocked and completed legacy claims require reconciliation before a new flow writer', async (t) => {
  for (const status of ['blocked', 'completed']) {
    const f = fixture(t);
    writeFileSync(
      join(f.root, '.issues/factory.json'),
      JSON.stringify({ version: 1, actions: [{ id: 'retained', issues: [f.issue.id], status }] })
    );
    await assert.rejects(f.run('work'), /legacy assignment still owns/);
    assert.equal(f.calls.length, 0);
  }
});

test('Stop removes an investigation snapshot after the provider acknowledges interruption', async (t) => {
  const f = fixture(t);
  f.flow.routeType = 'investigation';
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const turn = Promise.withResolvers();
  f.connection.turn = async () => {
    started.resolve();
    return turn.promise;
  };
  f.connection.interrupt = async () => {
    turn.reject(Object.assign(Error('Stopped diagnostic'), { terminalStatus: 'interrupted' }));
  };
  const running = f.run('understand', { signal: controller.signal });
  await started.promise;
  controller.abort();
  await assert.rejects(running, /Stopped diagnostic|stopped/);
  const snapshot = f.calls.find(({ method }) => method === 'start').cwd;
  assert.equal(existsSync(snapshot), false);
  assert.equal(f.flow.workspace, null);
});

test('Work uses a saved user skill from the project when it is absent from the checkout', async (t) => {
  const f = fixture(t);
  const directory = join(f.root, 'user', 'skills', 'copied-work');
  mkdirSync(directory, { recursive: true });
  const path = join(directory, 'SKILL.md');
  writeFileSync(path, '---\nname: copied-work\ndescription: A copied skill\n---\n\nFollow the copied instructions.\n');

  const result = await f.run('work', { skill: 'copied-work', skillExplicit: true });

  assert.equal(existsSync(join(result.workspace.checkout, 'user', 'skills', 'copied-work', 'SKILL.md')), false);
  const turn = f.calls.find(({ method }) => method === 'turn');
  assert.match(turn.skills[0].text, /Follow the copied instructions\./);
});

test('investigation skills use the project catalog and preserve the investigation instructions and model settings', async (t) => {
  const f = fixture(t);
  f.flow.routeType = 'investigation';
  f.flow.executionSettings = { values: { skill: 'sample', model: 'gpt-6.1-sol', effort: 'high' } };
  await f.run('understand', { skillExplicit: false, prompt: 'Inspect validation and retain historical findings.' });
  const catalog = f.calls.find(({ method }) => method === 'skills/list');
  assert.deepEqual(catalog.params.cwds, [f.root]);
  const turn = f.calls.find(({ method }) => method === 'turn');
  assert.equal(turn.skills.length, 1);
  assert.equal(turn.settings.effort, 'high');
  assert.match(
    f.calls.find(({ method }) => method === 'start').instructions,
    /Inspect validation and retain historical findings/
  );
});

test('Work recovers a local-listener permission refusal in the same chat before recording missing proof', async (t) => {
  const f = fixture(t);
  const original = f.connection.turn;
  let attempts = 0;
  f.connection.turn = async (...args) => {
    await original(...args);
    attempts++;
    return attempts === 1
      ? '```flow-result\n{"failure":"Requested proof unavailable: node scripts/flow-browser.mjs --project-discuss failed with listen EPERM on 127.0.0.1."}\n```'
      : 'The permission-enabled check passed and collected proof.\n```flow-result\n' +
          JSON.stringify({ tutorialRequirements, focusedTests: [] }) +
          '\n```';
  };
  const result = await f.run('work');
  const turns = f.calls.filter(({ method }) => method === 'turn');
  assert.equal(turns.length, 2);
  assert.equal(turns[1].threadId, turns[0].threadId);
  assert.equal(turns[1].cwd, turns[0].cwd);
  assert.match(turns[1].prompt, /require_escalated/);
  assert.match(turns[1].prompt, /denied/i);
  assert.notEqual(result.status, 'blocked');
});

test('Work bounds repeated unfinished-check responses and retains their reason', async (t) => {
  const f = fixture(t);
  const original = f.connection.turn;
  f.connection.turn = async (...args) => {
    await original(...args);
    return '```flow-result\n{"failure":"The local server cannot start: listen EPERM on 127.0.0.1."}\n```';
  };
  await assert.rejects(f.run('work'), /unfinished steps after 3 continuations.*listen EPERM/);
  assert.equal(f.calls.filter(({ method }) => method === 'turn').length, 4);
});

test('Work respects an explicit denial of the native local-server permission request', async (t) => {
  const f = fixture(t);
  const original = f.connection.turn;
  f.connection.turn = async (...args) => {
    await original(...args);
    return '```flow-result\n{"failure":"The native permission request was denied. The local check failed with listen EPERM on 127.0.0.1."}\n```';
  };
  const result = await f.run('work');
  assert.equal(f.calls.filter(({ method }) => method === 'turn').length, 1);
  assert.equal(result.status, 'blocked');
  assert.match(result.summary, /denied/);
});

test('Work stops when native permission requests are unavailable', async (t) => {
  const f = fixture(t);
  const original = f.connection.turn;
  f.connection.turn = async (...args) => {
    await original(...args);
    return '```flow-result\n{"failure":"Native permission requests are unavailable in this session. The check failed with listen EPERM on 127.0.0.1."}\n```';
  };
  const result = await f.run('work');
  assert.equal(f.calls.filter(({ method }) => method === 'turn').length, 1);
  assert.equal(result.status, 'blocked');
  assert.match(result.summary, /unavailable/);
});

test('Work completes ordinary unfinished proof collection in the same run', async (t) => {
  let checks = 0;
  const f = fixture(t, {
    verifyWork: async () => {
      checks++;
      return { evidence: [] };
    },
  });
  const original = f.connection.turn;
  let turns = 0;
  f.connection.turn = async (...args) => {
    await original(...args);
    turns++;
    if (turns === 1)
      return '```flow-result\n{"failure":"Computed-style proof for the message divider was not collected; the focused browser check passed."}\n```';
    const folder = join(args[1], '.issues');
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, 'rendered-style.json'),
      JSON.stringify({ borderBottomStyle: 'none', borderBottomWidth: '0px' })
    );
    return (
      'Rendered border styles collected.\n```flow-result\n' +
      JSON.stringify({ files: { proof: '.issues/rendered-style.json' }, tutorialRequirements, focusedTests: [] }) +
      '\n```'
    );
  };
  const result = await f.run('work');
  const calls = f.calls.filter(({ method }) => method === 'turn');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].threadId, calls[1].threadId);
  assert.equal(calls[0].cwd, calls[1].cwd);
  assert.match(calls[1].prompt, /Continue|continue/);
  assert.notEqual(result.status, 'blocked');
  assert.equal(checks, 1);
  assert.equal(JSON.parse(readFileSync(result.artifacts.files.proof.path)).borderBottomWidth, '0px');
});

test('Work stops for a concrete human decision instead of continuing that decision itself', async (t) => {
  const f = fixture(t);
  const original = f.connection.turn;
  f.connection.turn = async (...args) => {
    await original(...args);
    return '```flow-result\n{"failure":"Choose which conflicting behavior to preserve.","blocker":"human-input"}\n```';
  };
  const result = await f.run('work');
  assert.equal(f.calls.filter(({ method }) => method === 'turn').length, 1);
  assert.equal(result.status, 'blocked');
  assert.match(result.summary, /Choose which/);
});

test('unfinished Work continuations leave the full check-repair budget available', async (t) => {
  let checks = 0;
  const f = fixture(t, {
    async verifyWork() {
      checks++;
      if (checks <= 3) throw Object.assign(Error('Fix the required check'), { verificationFailure: true });
      return { evidence: [] };
    },
  });
  const turn = f.connection.turn.bind(f.connection);
  let turns = 0;
  f.connection.turn = async (...args) => {
    turns++;
    if (turns <= 3) return '```flow-result\n{"failure":"Requested measurement is still unfinished."}\n```';
    return turn(...args);
  };
  await f.run('work');
  assert.equal(turns, 7);
  assert.equal(checks, 4);
});

test('Update Branch restarts untouched conflicts against the latest starting branch', async (t) => {
  const f = await branchUpdateFixture(t, 'source.txt');
  const oldTarget = f.advance();
  writeFileSync(join(f.checkout, 'source.txt'), 'Issue implementation.\n');
  f.work('commit', '-am', 'Preserve issue implementation');
  const saved = f.work('rev-parse', 'HEAD');
  assert.throws(() => f.work('merge', '--no-edit', oldTarget));
  writeFileSync(join(f.checkout, 'draft.txt'), 'Keep this draft.\n');
  writeFileSync(join(f.root, 'source.txt'), 'Latest starting branch change.\n');
  f.git('commit', '-am', 'Advance starting branch again');
  const latest = f.git('rev-parse', 'HEAD');
  const turn = f.connection.turn.bind(f.connection);
  let repairs = 0;
  f.connection.turn = async (...args) => {
    repairs++;
    assert.equal(f.work('rev-parse', 'MERGE_HEAD'), latest);
    writeFileSync(join(f.checkout, 'source.txt'), 'Issue implementation.\nLatest starting branch change.\n');
    f.work('add', 'source.txt');
    return turn(...args);
  };
  await f.run('update-branch');
  assert.equal(repairs, 1);
  assert.equal(f.work('merge-base', 'HEAD', latest), latest);
  assert.equal(f.work('merge-base', 'HEAD', saved), saved);
  assert.equal(f.work('show', 'HEAD:draft.txt'), 'Keep this draft.');
  assert.equal(f.work('status', '--porcelain'), '');
});

test('Update Branch leaves an unfinished cherry-pick intact', async (t) => {
  const f = await branchUpdateFixture(t, 'source.txt');
  const incoming = f.advance();
  writeFileSync(join(f.checkout, 'source.txt'), 'Issue implementation.\n');
  f.work('commit', '-am', 'Preserve issue implementation');
  const saved = f.work('rev-parse', 'HEAD');
  assert.throws(() => f.work('cherry-pick', incoming));
  await assert.rejects(f.run('update-branch'), /Git operation already in progress/);
  assert.equal(f.work('rev-parse', 'CHERRY_PICK_HEAD'), incoming);
  assert.equal(f.work('rev-parse', 'HEAD'), saved);
  assert.equal(f.work('diff', '--name-only', '--diff-filter=U'), 'source.txt');
});

test('a new Merge run preserves and resolves an in-progress merge of the current target', async (t) => {
  const commands = [];
  const f = mergeFixture(t, { onGit: (args) => commands.push(args) });
  await f.run('understand');
  const { checkout } = f.flow.workspace;
  const work = (...args) => f.git('-C', checkout, ...args);
  writeFileSync(join(checkout, 'source.txt'), 'Issue implementation.\n');
  work('commit', '-am', 'Issue implementation');
  const saved = work('rev-parse', 'HEAD');
  writeFileSync(join(f.root, 'source.txt'), 'Target implementation.\n');
  f.git('commit', '-am', 'Target implementation');
  assert.throws(() => work('merge', '--no-edit', 'dev'));
  const turn = f.connection.turn.bind(f.connection);
  f.connection.turn = async (...args) => {
    assert.equal(work('rev-parse', 'MERGE_HEAD'), f.git('rev-parse', 'dev'));
    writeFileSync(join(checkout, 'source.txt'), 'Both implementations.\n');
    work('add', 'source.txt');
    work('commit', '--no-edit');
    return turn(...args);
  };
  const result = await f.run('merge');
  assert.equal(result.result.revision, 'actual-merge');
  assert.equal(work('merge-base', 'HEAD', saved), saved);
  assert.equal(work('status', '--porcelain'), '');
  assert.equal(commands.filter((args) => args.join(' ') === 'merge --abort').length, 0);
});

test('Update Branch shows the worker decision when its response leaves conflicts unresolved', async (t) => {
  const f = await branchUpdateFixture(t, 'source.txt');
  f.advance();
  writeFileSync(join(f.checkout, 'source.txt'), 'Issue change.\n');
  f.connection.turn = async () =>
    'Decision needed: include or exclude the installed agent tooling?\n\n```flow-result\n{"status":"failure","values":{"decision":"Choose the audit scope."}}\n```';
  await assert.rejects(f.run('update-branch'), /Decision needed: include or exclude the installed agent tooling/);
});

for (const changed of [false, true]) {
  test(
    'Update Branch retries a staged lockfile merge only while the resolution is unchanged, changed=' + changed,
    async (t) => {
      let installs = 0;
      const f = await branchUpdateFixture(t, 'source.txt', {
        async execute(input) {
          if (input.command !== 'pnpm') return executeCommand(input);
          assert.deepEqual(input.args, ['install', '--frozen-lockfile']);
          installs++;
          writeFileSync(join(input.cwd, '.issues', 'installed'), 'ok');
          if (changed) {
            writeFileSync(join(input.cwd, 'source.txt'), 'Concurrent edit.\n');
            f.work('add', 'source.txt');
          }
        },
      });
      writeFileSync(join(f.root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n# new\n');
      f.git('add', 'pnpm-lock.yaml');
      const target = f.advance();
      writeFileSync(join(f.checkout, 'source.txt'), 'Issue change.\n');
      f.work('commit', '-am', 'Issue edit');
      const hooks = join(f.root, '.git', 'hooks');
      f.git('config', 'core.hooksPath', hooks);
      writeFileSync(
        join(hooks, 'pre-commit'),
        '#!/bin/sh\ntest -f .issues/installed && exit 0\necho "Execution preflight: installed dependencies do not match the snapshot lockfile. Run pnpm install --frozen-lockfile in this checkout." >&2\nexit 1\n',
        { mode: 0o755 }
      );
      let turns = 0;
      const turn = f.connection.turn.bind(f.connection);
      f.connection.turn = async (...args) => {
        turns++;
        writeFileSync(join(f.checkout, 'source.txt'), 'Resolved.\n');
        f.work('add', 'source.txt');
        return turn(...args);
      };
      if (changed) {
        await assert.rejects(f.run('update-branch'), /staged merge changed/);
        assert.equal(f.work('rev-parse', 'MERGE_HEAD'), target);
        assert.equal(f.work('show', ':source.txt'), 'Concurrent edit.');
      } else {
        const update = await f.run('update-branch');
        assert.equal(update.result.containsFetchedCommit, true);
        assert.equal(update.result.fetchedCommit, target);
        assert.equal(f.work('rev-parse', 'HEAD^2'), target);
        assert.equal(f.work('show', 'HEAD:source.txt'), 'Resolved.');
      }
      assert.equal(installs, 1);
      assert.equal(turns, 1);
      if (!changed) {
        f.connection.turn = turn;
        const merged = f.work('rev-parse', 'HEAD');
        const work = await f.run('work');
        assert.equal(work.result.head, merged);
        assert.equal(work.result.base, target);
      }
    }
  );
}

for (const dependencyProblem of [
  'installed dependencies do not match the snapshot lockfile.',
  'installed dependency lock missing: node_modules/.pnpm/lock.yaml.',
]) {
  test(`Update Branch stops conflict retries when dependency preflight reports ${dependencyProblem}`, async (t) => {
    const f = await branchUpdateFixture(t, 'source.txt');
    const target = f.advance();
    writeFileSync(join(f.checkout, 'source.txt'), 'Issue edit.\n');
    f.work('commit', '-am', 'Issue change');
    const head = f.work('rev-parse', 'HEAD');
    const hooks = join(f.root, '.git', 'hooks');
    const countFile = join(f.checkout, '.issues', 'commit-hook-count');
    f.git('config', 'core.hooksPath', hooks);
    writeFileSync(
      join(hooks, 'pre-commit'),
      '#!/bin/sh\nprintf x >> .issues/commit-hook-count\n' +
        'echo "Execution preflight: ' +
        dependencyProblem +
        ' Run pnpm install --frozen-lockfile in this checkout." >&2\nexit 1\n',
      { mode: 0o755 }
    );
    let calls = 0;
    const turn = f.connection.turn.bind(f.connection);
    f.connection.turn = async (...args) => {
      calls++;
      writeFileSync(join(f.checkout, 'source.txt'), 'Issue and target edits.\n');
      f.work('add', 'source.txt');
      return turn(...args);
    };
    let failure;
    await assert.rejects(f.run('update-branch'), (error) => {
      failure = error;
      return true;
    });
    assert.equal(calls, 1, 'Dependency failures cannot be repaired by another conflict-resolution turn.');
    assert.equal(readFileSync(countFile, 'utf8'), 'x');
    assert.match(failure.message, /pnpm install --frozen-lockfile/);
    assert.equal(f.work('rev-parse', 'HEAD'), head);
    assert.equal(f.work('rev-parse', 'MERGE_HEAD'), target);
    assert.equal(f.work('diff', '--name-only', '--diff-filter=U'), '');
    assert.equal(f.work('show', ':source.txt'), 'Issue and target edits.');
  });
}

test('Update Branch automatically retries a failed resolution with its diagnostic and then commits', async (t) => {
  const f = await branchUpdateFixture(t, 'source.txt');
  const target = f.advance();
  writeFileSync(join(f.checkout, 'source.txt'), 'Issue edit.\n');
  let calls = 0;
  const turn = f.connection.turn.bind(f.connection);
  f.connection.turn = async (...args) => {
    if (++calls === 1) return '```flow-result\n{"failure":"First approach did not resolve the file."}\n```';
    assert.match(args[2], /attempt 2 of 3/);
    assert.match(args[2], /First approach did not resolve/);
    writeFileSync(join(f.checkout, 'source.txt'), 'Issue and target edits.\n');
    f.work('add', 'source.txt');
    return turn(...args);
  };
  await f.run('update-branch');
  assert.equal(calls, 2);
  assert.equal(f.work('rev-parse', 'HEAD^2'), target);
  assert.equal(f.work('status', '--porcelain'), '');
});

const conflictUI = 'scripts/factory-ui/flow-ui.js';
const conflictQuestion = 'Should the issue row show the numbered title or the nickname?';
const stagedResolution = 'Issue and target source changes.\n';

async function decisionConflictFixture(t) {
  const f = await branchUpdateFixture(t, 'source.txt');
  for (const checkout of [f.root, f.checkout]) mkdirSync(join(checkout, dirname(conflictUI)), { recursive: true });
  writeFileSync(join(f.root, conflictUI), 'const issueLabel = issue.nickname;\n');
  f.git('add', conflictUI);
  const target = f.advance();
  writeFileSync(join(f.checkout, conflictUI), 'const issueLabel = issue.number + issue.title;\n');
  writeFileSync(join(f.checkout, 'source.txt'), 'Issue source change.\n');
  f.work('add', conflictUI, 'source.txt');
  f.work('commit', '-m', 'Use the numbered issue title');
  const issueHead = f.work('rev-parse', 'HEAD');
  let calls = 0;
  const turn = f.connection.turn.bind(f.connection);
  f.connection.turn = async (...args) => {
    calls++;
    await turn(...args);
    writeFileSync(join(f.checkout, 'source.txt'), stagedResolution);
    f.work('add', 'source.txt');
    return '```flow-result\n' + JSON.stringify({ failure: conflictQuestion, blocker: 'human-input' }) + '\n```';
  };
  let input;
  await assert.rejects(f.run('update-branch'), (error) => {
    input = error.humanInput;
    assert.equal(input.message, conflictQuestion);
    return true;
  });
  assert.equal(calls, 1);
  assert.equal(f.work('rev-parse', 'MERGE_HEAD'), target);
  assert.equal(f.work('show', ':source.txt'), stagedResolution.trim());
  return { ...f, input, issueHead, target };
}

test('Update Branch carries its conflict decision and staged paths across Retry', async (t) => {
  const f = await decisionConflictFixture(t);
  const calls = f.calls.filter(({ method }) => method === 'turn').length;
  await assert.rejects(f.run('update-branch'), (error) => {
    assert.deepEqual(error.humanInput, f.input);
    return true;
  });
  assert.equal(f.calls.filter(({ method }) => method === 'turn').length, calls);
  assert.equal(f.work('rev-parse', 'MERGE_HEAD'), f.target);
  assert.equal(f.work('rev-parse', 'HEAD'), f.issueHead);
  assert.equal(f.work('show', ':source.txt'), stagedResolution.trim());
  assert.equal(f.work('diff', '--name-only', '--diff-filter=U'), conflictUI);

  const answer = { token: f.input.token, text: 'Use the numbered title in this fixture.' };
  f.connection.turn = async (_thread, _checkout, prompt) => {
    assert.match(
      prompt,
      /Resolve only these conflicted paths and stage the resolution: \["scripts\/factory-ui\/flow-ui\.js"\]/
    );
    assert.ok(prompt.includes(JSON.stringify({ question: conflictQuestion, answer: answer.text })));
    assert.equal(f.work('show', ':source.txt'), stagedResolution.trim());
    f.work('checkout', '--ours', '--', conflictUI);
    f.work('add', conflictUI);
    return 'Resolved the issue label as directed.';
  };
  await f.run('update-branch', { input: { branchConflictAnswer: answer } });
  assert.equal(f.work('rev-parse', 'HEAD^1'), f.issueHead);
  assert.equal(f.work('rev-parse', 'HEAD^2'), f.target);
  assert.equal(f.work('show', 'HEAD:source.txt'), stagedResolution.trim());
  assert.equal(f.work('show', 'HEAD:' + conflictUI), 'const issueLabel = issue.number + issue.title;');
  assert.equal(f.work('status', '--porcelain'), '');
});

for (const changed of ['target', 'issue head', 'conflict']) {
  test(`Update Branch reevaluates a saved conflict decision when the ${changed} changes`, async (t) => {
    const f = await decisionConflictFixture(t);
    let target = f.target;
    let changedConflict;
    if (changed === 'target') {
      writeFileSync(join(f.root, conflictUI), 'const issueLabel = issue.shortNickname;\n');
      f.git('commit', '-am', 'Advance the issue label implementation');
      target = f.git('rev-parse', 'HEAD');
    }
    if (changed === 'issue head') {
      const moved = f.work('commit-tree', f.issueHead + '^{tree}', '-p', f.issueHead, '-m', 'New issue revision');
      f.work('update-ref', 'HEAD', moved, f.issueHead);
    }
    if (changed === 'conflict') {
      const path = join(f.checkout, conflictUI);
      changedConflict = readFileSync(path, 'utf8').trimEnd() + ' \n';
      writeFileSync(path, changedConflict);
    }
    const previousAnswer = 'This answer applies only to the original question.';
    const nextQuestion = 'Which issue label should this revised merge display?';
    f.connection.turn = async (_thread, _checkout, prompt) => {
      assert.equal(f.work('rev-parse', 'MERGE_HEAD'), target);
      if (changed === 'conflict') {
        assert.equal(f.work('diff', '--name-only', '--diff-filter=U'), conflictUI);
        assert.equal(f.work('show', ':source.txt'), stagedResolution.trim());
        assert.equal(readFileSync(join(f.checkout, conflictUI), 'utf8'), changedConflict);
      } else assert.equal(f.work('diff', '--name-only', '--diff-filter=U'), conflictUI + '\nsource.txt');
      assert.ok(!prompt.includes(previousAnswer));
      return '```flow-result\n' + JSON.stringify({ failure: nextQuestion, blocker: 'human-input' }) + '\n```';
    };
    await assert.rejects(
      f.run('update-branch', { input: { branchConflictAnswer: { token: f.input.token, text: previousAnswer } } }),
      (error) => {
        assert.equal(error.humanInput.message, nextQuestion);
        assert.notEqual(error.humanInput.token, f.input.token);
        return true;
      }
    );
  });
}

test('Update Branch retains a decision from an older merge while the fetched target stays fixed', async (t) => {
  const f = await branchUpdateFixture(t, 'source.txt');
  const other = 'other.txt';
  writeFileSync(join(f.root, other), 'Target version.\n');
  f.git('add', other);
  const pending = f.advance();
  writeFileSync(join(f.checkout, 'source.txt'), 'Issue version.\n');
  writeFileSync(join(f.checkout, other), 'Issue version.\n');
  f.work('add', 'source.txt', other);
  f.work('commit', '-m', 'Change both files on the issue branch');
  assert.throws(() => f.work('merge', '--no-edit', pending));
  writeFileSync(join(f.checkout, 'source.txt'), stagedResolution);
  f.work('add', 'source.txt');
  writeFileSync(join(f.root, 'later.txt'), 'Later upstream work.\n');
  f.git('add', 'later.txt');
  f.git('commit', '-m', 'Advance upstream again');
  const latest = f.git('rev-parse', 'HEAD');

  const turn = f.connection.turn.bind(f.connection);
  f.connection.turn = async (...args) => {
    assert.equal(f.work('rev-parse', 'MERGE_HEAD'), pending);
    await turn(...args);
    return '```flow-result\n' + JSON.stringify({ failure: conflictQuestion, blocker: 'human-input' }) + '\n```';
  };
  let input;
  await assert.rejects(f.run('update-branch'), (error) => {
    input = error.humanInput;
    assert.equal(input.message, conflictQuestion);
    return true;
  });

  f.connection.turn = async () => assert.fail('Retry must show the saved question before dispatch.');
  await assert.rejects(f.run('update-branch'), (error) => {
    assert.deepEqual(error.humanInput, input);
    return true;
  });
  assert.equal(f.work('show', ':source.txt'), stagedResolution.trim());

  const answer = { token: input.token, text: 'Keep both fixture changes.' };
  f.connection.turn = async (_thread, _checkout, prompt) => {
    assert.equal(f.work('rev-parse', 'MERGE_HEAD'), pending);
    assert.ok(prompt.includes(JSON.stringify({ question: conflictQuestion, answer: answer.text })));
    writeFileSync(join(f.checkout, other), 'Issue and target changes.\n');
    f.work('add', other);
    return 'Resolved the pending merge as directed.';
  };
  const result = await f.run('update-branch', { input: { branchConflictAnswer: answer } });
  assert.equal(result.result.fetchedCommit, latest);
  assert.equal(f.work('merge-base', 'HEAD', latest), latest);
  assert.equal(f.work('show', 'HEAD:source.txt'), stagedResolution.trim());
  assert.equal(f.work('status', '--porcelain'), '');
});

test('Update Branch preserves conflict edits when the target changes alongside them', async (t) => {
  const f = await decisionConflictFixture(t);
  writeFileSync(join(f.checkout, conflictUI), 'Unsaved conflict work.\n');
  writeFileSync(join(f.root, conflictUI), 'const issueLabel = issue.shortNickname;\n');
  f.git('commit', '-am', 'Advance the issue label implementation');
  await assert.rejects(f.run('update-branch'), /target or issue head and the conflict changed/);
  assert.equal(f.work('rev-parse', 'MERGE_HEAD'), f.target);
  assert.equal(f.work('show', ':source.txt'), stagedResolution.trim());
  assert.equal(readFileSync(join(f.checkout, conflictUI), 'utf8'), 'Unsaved conflict work.\n');
});

test('Merge forwards a Factory defect from its repair turn with retained evidence', async (t) => {
  const defect = 'Factory drops the saved check log before the Merge repair can read it.';
  const output = '```flow-result\n' + JSON.stringify({ failure: defect, factoryBug: defect }) + '\n```';
  const f = mergeFixture(t, {
    onReady() {
      throw Object.assign(Error('Failed verification'), {
        code: 'ci-failure',
        verificationFailure: { summaries: [] },
      });
    },
    respond(prompt) {
      return JSON.parse(prompt).failure ? output : 'Observed block result.';
    },
  });
  f.issue.request_type = 'bug';
  f.flow.type = 'bug';
  await f.run('understand');

  await assert.rejects(f.run('merge'), (error) => {
    assert.equal(error.factoryBug, defect, error.stack);
    assert.ok(
      error.evidence.some(({ path, label }) => label === 'Block response' && readFileSync(path, 'utf8') === output)
    );
    return true;
  });
  assert.equal(f.observations.filter(({ operation }) => operation === 'merge').length, 0);
});

test('Merge gives a new blocker its own repair budget and keeps pushing changed candidates', async (t) => {
  let repairs = 0;
  const f = mergeFixture(t, {
    onReady() {
      if (repairs >= 4) return;
      throw Object.assign(Error(repairs < 3 ? 'First broken check' : 'Second broken check'), {
        code: 'ci-failure',
        verificationFailure: { summaries: [] },
        blockerKey: repairs < 3 ? 'first' : 'second',
      });
    },
  });
  await f.run('understand');
  const turn = f.connection.turn.bind(f.connection);
  f.connection.turn = async (...args) => {
    const checkout = f.flow.workspace.checkout;
    writeFileSync(join(checkout, 'source.txt'), 'Repair ' + ++repairs + '\n');
    f.git('-C', checkout, 'commit', '-am', 'Repair ' + repairs);
    return turn(...args);
  };
  const result = await f.run('merge');
  assert.equal(repairs, 4);
  assert.equal(result.result.revision, 'actual-merge');
});

test('Merge stops after three changed candidates fail the same blocker', async (t) => {
  let repairs = 0;
  const f = mergeFixture(t, {
    onReady() {
      throw Object.assign(Error('Same broken check'), {
        code: 'ci-failure',
        verificationFailure: { summaries: [] },
        blockerKey: 'same',
      });
    },
  });
  await f.run('understand');
  const turn = f.connection.turn.bind(f.connection);
  f.connection.turn = async (...args) => {
    const checkout = f.flow.workspace.checkout;
    writeFileSync(join(checkout, 'source.txt'), 'Repair ' + ++repairs + '\n');
    f.git('-C', checkout, 'commit', '-am', 'Attempt repair');
    return turn(...args);
  };
  await assert.rejects(f.run('merge'), /three|3 repair attempts for the same blocker/);
  assert.equal(repairs, 3);
});

test('Merge downloads failed GitHub verification evidence, repairs it, pushes and merges', async (t) => {
  const { assertChecks } = await import('./factory-ui/strategy-readiness.mjs');
  let failed = true,
    downloads = 0;
  const f = mergeFixture(t, {
    browser: executeCommand,
    onReady() {
      if (failed)
        assertChecks([
          {
            __typename: 'CheckRun',
            name: 'test',
            status: 'COMPLETED',
            conclusion: 'FAILURE',
            detailsUrl: 'https://github.com/test/fixture/actions/runs/77/job/88',
          },
        ]);
    },
    async github(args) {
      if (args[1] === 'graphql')
        return JSON.stringify({
          data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: null } } },
        });
      if (args[0] === 'api')
        return JSON.stringify({ head_sha: f.git('-C', f.flow.workspace.checkout, 'rev-parse', 'HEAD') });
      assert.equal(args[1], 'download');
      downloads++;
      const folder = args[args.indexOf('--dir') + 1];
      writeFileSync(join(folder, 'browser.log'), 'AssertionError: GitHub-only browser failure\n');
      writeFileSync(
        join(folder, 'ci-summary.json'),
        JSON.stringify({
          checks: [
            { name: 'browser', passed: false, exit: 1, log: '/home/runner/work/project/.issues/evidence/browser.log' },
          ],
        })
      );
      return '';
    },
  });
  await f.run('understand');
  f.flow.executionSettings = {
    values: { skill: 'sample', model: 'gpt-6.1-sol', effort: 'high' },
    sources: {},
    basis: 'merge-repair-settings-fixture',
  };
  const preferences = readProjectPreferences(f.root);
  saveProjectPreferences(f.service, {
    revision: preferences.revision,
    mergeRepairs: { skill: 'poteto-mode', model: 'gpt-6-luna', effort: 'low' },
  });
  const originalCall = f.connection.call.bind(f.connection);
  f.connection.call = async (method, params) => {
    const result = await originalCall(method, params);
    if (method === 'skills/list')
      result.data[0].skills.push({ name: 'poteto-mode', path: join(f.root, '.issues/sample-skill.md'), enabled: true });
    return result;
  };
  const child = { id: 'dictation', title: 'Dictation', requestedProof: 'Dictate a sentence with the live microphone.' };
  f.issue.issue_group = { children: [child] };
  const declarations = [{ id: child.id, check: child.requestedProof, source: 'live-observation' }];
  const turn = f.connection.turn.bind(f.connection);
  let workSettings;
  f.connection.turn = async (...args) => {
    const input = JSON.parse(args[2]);
    if (!input.failure) {
      workSettings = { settings: args[5] };
      return turn(...args);
    }
    assert.match(input.failure, /Failed checks: test/);
    assert.ok(
      args[4].some(
        (skill) => skill.name === 'poteto-mode' || skill.text?.includes('Selected project skill: poteto-mode')
      )
    );
    assert.deepEqual(args[5], { model: 'gpt-6-luna', effort: 'low' });
    const check = input.failedChecks.find((check) => check.name === 'browser');
    assert.match(readFileSync(check.log, 'utf8'), /GitHub-only browser failure/);
    assert.ok(check.log.startsWith(f.flow.workspace.checkout));
    writeFileSync(join(f.flow.workspace.checkout, 'source.txt'), 'CI repair\n');
    const root = f.flow.workspace.checkout;
    const expectedTests = Array.from({ length: 6 }, (_, index) =>
      ('repair case ' + index + ' ').padEnd(index === 0 ? 86 : 87, 'x')
    );
    const pattern = '^(?:' + expectedTests.join('|') + ')$';
    assert.equal(pattern.length, 532);
    writeFileSync(
      join(root, 'six.mjs'),
      [
        "import { test } from 'node:test';",
        ...expectedTests.map((name) => 'test(' + JSON.stringify(name) + ', () => {});'),
        "test('unselected', () => { throw Error('filter was lost'); });",
      ].join('\n')
    );
    const manifest = '.github/pr-repair-tests/six.json';
    mkdirSync(dirname(join(root, manifest)), { recursive: true });
    writeFileSync(
      join(root, manifest),
      JSON.stringify({
        version: 2,
        name: 'Six selected cases',
        expectedTests,
        command: ['node', '--test', '--test-name-pattern', pattern, 'six.mjs'],
        source: {
          runId: '77',
          jobId: '88',
          checkout: f.git('-C', root, 'rev-parse', 'HEAD'),
          tree: f.git('-C', root, 'rev-parse', 'HEAD^{tree}'),
        },
      })
    );
    f.git('-C', root, 'add', manifest, 'six.mjs');
    f.git('-C', f.flow.workspace.checkout, 'commit', '-am', 'Repair CI failure');
    failed = false;
    await turn(...args);
    return (
      'The injected fixture passed. A live microphone observation is still required.\n```flow-result\n' +
      JSON.stringify({ liveProofRequirements: declarations }) +
      '\n```'
    );
  };
  const result = await f.run('merge');
  assert.equal(downloads, 1);
  assert.equal(result.result.revision, 'actual-merge');
  const repairIndex = JSON.parse(
    readFileSync(result.evidence.find(({ label }) => label === 'Merge repair index').path, 'utf8')
  );
  const repairResult = JSON.parse(readFileSync(repairIndex.attempts[0].result.path, 'utf8'));
  assert.deepEqual(repairResult.workerSettings, {
    skill: 'poteto-mode',
    model: 'gpt-6-luna',
    effort: 'low',
  });
  assert.deepEqual(f.attempts.at(-1).details.find(({ key }) => key === 'mergeRepairSettings').value, {
    round: 1,
    skill: 'poteto-mode',
    model: 'gpt-6-luna',
    effort: 'low',
  });
  await f.run('work', { skill: 'poteto-mode', skillExplicit: false });
  assert.deepEqual(workSettings, {
    settings: { model: 'gpt-6.1-sol', effort: 'high' },
  });
  assert.deepEqual(
    result.result.liveProofRequirements.map(({ id, check, source }) => ({ id, check, source })),
    declarations
  );
  assert.equal(f.observations.filter(({ operation }) => operation === 'push').length, 2);
  const receipt = JSON.parse(readFileSync(result.result.deliveryReceipt.path, 'utf8'));
  const compatibility = JSON.parse(readFileSync(receipt.compatibility.path, 'utf8'));
  assert.ok(compatibility.checks.some((check) => check.name === 'Six selected cases' && check.passed));
  assert.deepEqual(
    receipt.checks.map(({ name }) => name),
    ['Verify']
  );
  assert.deepEqual(receipt.workProof.requirements, [
    { ...declarations[0], status: 'unresolved', reason: 'no bounded authorization is recorded' },
  ]);
  t.diagnostic(
    JSON.stringify({
      receipt: { candidate: receipt.candidate, checks: receipt.checks, requirements: receipt.workProof.requirements },
    })
  );
  const timing = result.evidence.find(({ key }) => key === 'mergeTiming');
  const { intervals, elapsedMs, coveredMs, unclassifiedMs } = JSON.parse(readFileSync(timing.path, 'utf8'));
  const interval = (phase) => intervals.find((entry) => entry.phase === phase);
  assert.equal(coveredMs + unclassifiedMs, elapsedMs);
  assert.equal(interval('target-refresh').target, result.result.target);
  assert.equal(interval('failure-evidence-available').runId, '77');
  assert.equal(interval('failure-evidence-available').elapsedMs, null);
  assert.equal(interval('repair').revision, interval('failure-evidence-available').revision);
  assert.equal(interval('repair').repairedRevision, result.result.head);
  assert.ok(interval('repair').repairAttemptId.endsWith('-repair-1'));
  assert.ok(interval('repair').turnId);
  assert.equal(interval('merge-confirmation').mergedRevision, result.result.revision);
});

for (const retainOutput of [true, false]) {
  const evidence = retainOutput ? 'attributes only Retry time to the handoff' : 'refetches missing output';
  test('Merge Retry links the interrupted CI failure and ' + evidence, async (t) => {
    const { assertChecks } = await import('./factory-ui/strategy-readiness.mjs');
    const availableAt = new Date(Date.now() - 21 * 60_000).toISOString();
    const runs = ['77', '78'];
    const checks = runs.map((runId, index) => ({
      __typename: 'CheckRun',
      name: 'Verify ' + runId,
      status: 'COMPLETED',
      conclusion: 'FAILURE',
      completedAt: index === 0 ? availableAt : undefined,
      detailsUrl: `https://github.com/test/fixture/actions/runs/${runId}/job/${88 + index}`,
    }));
    const downloaded = [];
    let outage = true;
    let repaired = false;
    let revision;
    const f = mergeFixture(t, {
      onReady() {
        if (repaired) return;
        try {
          assertChecks(checks);
        } catch (error) {
          throw Object.assign(error, { observedChecks: checks });
        }
      },
      async github(args) {
        if (args[1] === 'graphql')
          return JSON.stringify({
            data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: null } } },
          });
        if (args[0] === 'api') {
          const runId = args[1].split('/').at(-1);
          if (runId === '78' && outage) throw Object.assign(Error('TLS handshake timeout'), { transient: true });
          return JSON.stringify({ head_sha: revision, run_attempt: 1 });
        }
        if (args[1] === 'download') throw Error('No verification artifact was uploaded.');
        assert.equal(args[1], 'view');
        assert.equal(args[args.indexOf('--attempt') + 1], '1');
        downloaded.push(args[2]);
        return 'Failed output for CI run ' + args[2];
      },
    });
    await f.run('understand');
    const { checkout } = f.flow.workspace;
    const git = (...args) => f.git('-C', checkout, ...args);
    revision = git('rev-parse', 'HEAD');
    const comparisonTarget = f.git('rev-parse', 'dev');
    const first = await f.run('merge');
    assert.equal(first.status, 'blocked');
    assert.match(first.summary, /TLS handshake timeout/);
    const checkpoint = first.result.ciCheckpoint;
    assert.equal(checkpoint.head, revision);
    assert.equal(checkpoint.target, comparisonTarget);
    assert.deepEqual(
      checkpoint.jobs.map(({ runId, jobId }) => [runId, jobId]),
      [
        ['77', '88'],
        ['78', '89'],
      ]
    );
    const retained = checkpoint.retained[0].evidence[0];
    assert.equal(digest(readFileSync(retained.path)), retained.sha256);
    assert.deepEqual(downloaded, ['77']);
    const turn = f.connection.turn.bind(f.connection);
    f.connection.turn = async (...args) => {
      const input = JSON.parse(args[2]);
      assert.equal(input.failedRevision, revision);
      assert.deepEqual(
        input.ciRuns.map(({ runId, checks: [check] }) => [runId, check.jobId]),
        [
          ['77', '88'],
          ['78', '89'],
        ]
      );
      assert.deepEqual(
        input.evidence.map(({ path }) => readFileSync(path, 'utf8')),
        ['Failed output for CI run 77', 'Failed output for CI run 78']
      );
      writeFileSync(join(checkout, 'source.txt'), 'Repair the reproduced CI failure.\n');
      git('commit', '-am', 'Repair the reproduced CI failure');
      repaired = true;
      return turn(...args);
    };
    if (!retainOutput) rmSync(retained.path);
    outage = false;
    const retry = await f.run('merge', { attempts: [{ id: 'attempt-2', ...first }] });
    assert.equal(retry.result.revision, 'actual-merge');
    assert.deepEqual(downloaded, retainOutput ? runs : ['77', ...runs]);

    const timing = JSON.parse(readFileSync(retry.evidence.find(({ key }) => key === 'mergeTiming').path));
    const handoffs = timing.intervals.filter(({ phase }) => phase === 'failure-evidence-available');
    assert.equal(handoffs.length, 2);
    for (const handoff of handoffs) {
      assert.equal(handoff.revision, revision);
      assert.equal(handoff.target, comparisonTarget);
      assert.deepEqual(handoff.firstObservedAttemptIds, ['attempt-2']);
      assert.equal(handoff.handoffAttemptId, timing.attemptId);
    }
    const known = handoffs.find(({ runId }) => runId === '77');
    const unknown = handoffs.find(({ runId }) => runId === '78');
    assert.equal(known.availableAt, availableAt);
    assert.equal(known.startedAt, timing.startedAt);
    assert.equal(known.elapsedMs, Date.parse(known.handoffAt) - Date.parse(timing.startedAt));
    assert.equal(unknown.availableAt, null);
    assert.equal(unknown.startedAt, null);
    assert.equal(unknown.elapsedMs, null);
    const index = JSON.parse(readFileSync(retry.evidence.find(({ label }) => label === 'Merge repair index').path));
    assert.deepEqual(index.attempts[0].failure.handoff, [known, unknown]);
    if (retainOutput) assert.equal(known.collectedAt, checkpoint.retained[0].collectedAt);
    assert.equal(known.collectedAttemptId, retainOutput ? 'attempt-2' : timing.attemptId);
    assert.equal(known.evidence[0].sha256, retained.sha256);
    assert.equal(unknown.collectedAttemptId, timing.attemptId);
    t.diagnostic(
      JSON.stringify({
        revision,
        target: comparisonTarget,
        attempt: timing.attemptId,
        downloaded,
        retainedOutputSha256: retained.sha256,
        handoffs: handoffs.map(({ evidence, ...handoff }) => ({
          ...handoff,
          evidence: evidence.map(({ sha256 }) => sha256),
        })),
      })
    );
    t.diagnostic(`Original check completed at ${availableAt}. Retry timing began at ${timing.startedAt}.`);
  });
}

test('Merge stops when repairs cycle back to the same failing source tree', async (t) => {
  let repairs = 0;
  const f = mergeFixture(t, {
    onReady() {
      throw Object.assign(Error('Same broken check'), {
        code: 'ci-failure',
        verificationFailure: { summaries: [] },
        blockerKey: 'same',
      });
    },
  });
  await f.run('understand');
  const checkout = f.flow.workspace.checkout;
  const original = readFileSync(join(checkout, 'source.txt'), 'utf8');
  const turn = f.connection.turn.bind(f.connection);
  f.connection.turn = async (...args) => {
    writeFileSync(join(checkout, 'source.txt'), ++repairs % 2 ? 'Changed candidate\n' : original);
    f.git('-C', checkout, 'commit', '-am', 'Repair attempt');
    return turn(...args);
  };
  await assert.rejects(f.run('merge'), /same failing candidate without progress/);
  assert.equal(repairs, 2);
});

for (const retrieval of ['job API', 'run fallback']) {
  test('Merge repair receives readable terminal-formatted logs via the ' + retrieval, async (t) => {
    const direct = retrieval === 'job API';
    const assertion = 'AssertionError: expected 2, received 1';
    const formatted = '\x1b[31mAssertionError:\x1b[0m expected \x1b[1m2\x1b[0m, received 1';
    const prefix = ('x'.repeat(1023) + '\n').repeat(8192);
    const expected = prefix + assertion;
    const job = {
      id: 89,
      run_id: 77,
      run_attempt: 2,
      name: 'Non-browser tests (1/3)',
      status: 'completed',
      conclusion: 'failure',
    };
    const url = 'https://github.com/test/fixture/actions/runs/77/job/89';
    let revision;
    let repaired = false;
    const f = mergeFixture(t, {
      onReady() {
        if (repaired) return;
        throw Object.assign(Error('Failed checks: ' + job.name), {
          code: 'ci-failure',
          earlyVerificationFailure: direct,
          githubChecks: [{ name: job.name, detailsUrl: url }],
        });
      },
      async github(args) {
        switch (args[1]) {
          case 'graphql':
            return JSON.stringify({
              data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: null } } },
            });
          case 'repos/test/fixture/actions/runs/77':
            return JSON.stringify({ head_sha: revision, run_attempt: job.run_attempt });
          case 'repos/test/fixture/actions/jobs/89':
            return JSON.stringify({ ...job, head_sha: revision });
          case 'repos/test/fixture/actions/jobs/89/logs':
            assert.ok(direct);
            if (!args.includes('--allow-escape-sequences'))
              throw Error(
                'the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway'
              );
            return prefix + formatted;
          case 'download':
            throw Error('No verification artifact was uploaded.');
          case 'view':
            assert.ok(!direct);
            assert.equal(args[2], '77');
            assert.equal(args[args.indexOf('--attempt') + 1], '2');
            assert.ok(args.includes('--log-failed'));
            return prefix + formatted;
          default:
            assert.fail('Unexpected GitHub operation: ' + args.join(' '));
        }
      },
    });
    await f.run('understand');
    const { checkout } = f.flow.workspace;
    const git = (...args) => f.git('-C', checkout, ...args);
    revision = git('rev-parse', 'HEAD');
    const turn = f.connection.turn.bind(f.connection);
    f.connection.turn = async (...args) => {
      const input = JSON.parse(args[2]);
      assert.equal(input.failedRevision, revision);
      assert.deepEqual(input.ciRuns, [
        { head: revision, runId: '77', attempt: 2, checks: [{ name: job.name, runId: '77', jobId: '89', url }] },
      ]);
      const [log] = input.evidence;
      const output = readFileSync(log.path, 'utf8');
      assert.equal(output, expected);
      assert.equal(readFileSync(log.originalPath, 'utf8'), expected);
      assert.equal(digest(expected), log.sha256);
      assert.deepEqual(input.failedChecks, []);
      t.diagnostic(
        JSON.stringify({
          retrieval,
          failedRevision: input.failedRevision,
          ciRuns: input.ciRuns,
          bytes: Buffer.byteLength(output),
          assertion: output.slice(prefix.length),
          sha256: log.sha256,
        })
      );
      writeFileSync(join(checkout, 'source.txt'), 'Repair the failed CI assertion.\n');
      git('commit', '-am', 'Repair failed assertion');
      repaired = true;
      return turn(...args);
    };
    const result = await f.run('merge');
    assert.equal(result.result.revision, 'actual-merge', result.summary);
    assert.ok(repaired);
  });
}

test('GitHub repair evidence rejects a run for another commit', async (t) => {
  const { retainGitHubFailure } = await import('./factory-ui/flow-ci-evidence.mjs');
  const f = fixture(t);
  const provider = {
    config: { repository: 'test/fixture' },
    async gh() {
      return JSON.stringify({ head_sha: 'other' });
    },
  };
  const error = { githubChecks: [{ url: 'https://github.com/test/fixture/actions/runs/77/job/88' }] };
  await assert.rejects(retainGitHubFailure(provider, error, 'expected', f.root), /different commit/);
});

test('GitHub repair retains failed job output when verification artifacts are unavailable', async (t) => {
  const { retainGitHubFailure } = await import('./factory-ui/flow-ci-evidence.mjs');
  const f = fixture(t);
  const provider = {
    config: { repository: 'test/fixture' },
    async gh(args, outputPath) {
      if (args[0] === 'api') return JSON.stringify({ head_sha: 'expected', run_attempt: 1 });
      if (args[1] === 'download') throw Error('No verification artifact was uploaded.');
      assert.equal(args[1], 'view');
      writeFileSync(outputPath, 'AssertionError: CI test failed before evidence upload.');
    },
  };
  const error = {
    githubChecks: [{ name: 'test', url: 'https://github.com/test/fixture/actions/runs/77/job/88' }],
    observedChecks: [
      {
        name: 'Flow browser (1a/2)',
        conclusion: 'FAILURE',
        detailsUrl: 'https://github.com/test/fixture/actions/runs/77/job/89',
      },
      {
        name: 'Early checks',
        conclusion: 'SUCCESS',
        detailsUrl: 'https://github.com/test/fixture/actions/runs/77/job/90',
      },
      {
        name: 'Flow browser (1b/2)',
        conclusion: 'FAILURE',
        detailsUrl: 'https://github.com/test/fixture/actions/runs/76/job/87',
      },
    ],
  };
  await retainGitHubFailure(provider, error, 'expected', f.root);
  assert.equal(readFileSync(error.evidence[0].path, 'utf8'), 'AssertionError: CI test failed before evidence upload.');
  assert.deepEqual(
    error.githubRuns.map(({ head, runId, attempt, checks }) => [
      head,
      runId,
      attempt,
      checks.map(({ name, jobId }) => [name, jobId]),
    ]),
    [
      [
        'expected',
        '77',
        1,
        [
          ['test', '88'],
          ['Flow browser (1a/2)', '89'],
        ],
      ],
    ]
  );
});

test('Merge collects a completed shard log before its Verify run finishes', async (t) => {
  const { retainGitHubFailure } = await import('./factory-ui/flow-ci-evidence.mjs');
  const f = fixture(t);
  const job = {
    id: 89,
    name: 'Non-browser tests (1/3)',
    head_sha: 'expected',
    run_id: 77,
    run_attempt: 2,
    status: 'completed',
    conclusion: 'failure',
  };
  let downloadedArtifact;
  const provider = {
    config: { repository: 'test/fixture' },
    async gh(args, outputPath) {
      switch (args[1]) {
        case 'repos/test/fixture/actions/runs/77':
          return JSON.stringify({ head_sha: 'expected', run_attempt: 2, status: 'in_progress' });
        case 'repos/test/fixture/actions/jobs/89':
          return JSON.stringify(job);
        case 'repos/test/fixture/actions/jobs/89/logs':
          assert.equal(job.run_attempt, 2, 'Never fetch a log for an older run attempt.');
          return writeFileSync(outputPath, 'AssertionError: the Work attempt had not started.');
        case 'download':
          downloadedArtifact = args[args.indexOf('--name') + 1];
          throw Error('The shard artifact is unavailable.');
        default:
          assert.fail(`Unexpected GitHub operation: ${args.join(' ')}`);
      }
    },
  };
  const error = {
    earlyVerificationFailure: true,
    githubChecks: [{ name: job.name, url: 'https://github.com/test/fixture/actions/runs/77/job/89' }],
  };
  await retainGitHubFailure(provider, error, 'expected', f.root);
  assert.equal(downloadedArtifact, 'verification-suite-non-browser-1-2');
  assert.equal(readFileSync(error.evidence[0].path, 'utf8'), 'AssertionError: the Work attempt had not started.');
  assert.equal(error.githubRuns[0].checks[0].jobId, '89');
  job.run_attempt = 1;
  const stale = { earlyVerificationFailure: true, githubChecks: error.githubChecks };
  await assert.rejects(retainGitHubFailure(provider, stale, 'expected', f.root), /current candidate and run attempt/);
  assert.equal(stale.evidence, undefined);
  t.diagnostic('Run 77 attempt 2 rejected job 89 from attempt 1 before downloading its log.');
});

test('Merge retries temporary readiness failures before merging', async (t) => {
  let requests = 0;
  const f = mergeFixture(t, {
    onReady() {
      if (++requests < 3)
        throw Object.assign(Error('GitHub connection reset'), {
          transient: true,
        });
    },
  });
  await f.run('understand');
  const result = await f.run('merge');
  assert.equal(result.result.revision, 'actual-merge');
  assert.deepEqual(
    f.observations.map(({ operation }) => operation),
    ['push', 'ready', 'ready', 'ready', 'ready', 'merge']
  );
  assert.equal(f.calls.filter(({ method }) => method === 'turn').length, 1);
});

test('Merge bounds temporary lookup failures and retains the final reason without repairing tests', async (t) => {
  let requests = 0;
  const f = mergeFixture(t, {
    onLookup() {
      requests++;
      throw Object.assign(Error('GitHub gateway unavailable HTTP 503'), {
        transient: true,
      });
    },
  });
  await f.run('understand');
  const result = await f.run('merge');
  assert.equal(result.status, 'blocked');
  assert.equal(result.result.deliveryRecovery.outcome, 'unavailable');
  assert.match(result.summary, /GitHub gateway unavailable HTTP 503/);
  assert.equal(requests, 4);
  assert.deepEqual(f.observations, []);
  assert.equal(f.calls.filter(({ method }) => method === 'turn').length, 1);
});

for (const change of ['none', 'manual Stop', 'unrelated edit', 'PR head', 'target revision']) {
  test('Merge Retry checks interrupted repair context: ' + change, async (t) => {
    const controller = new AbortController();
    let checkout;
    let original;
    let repairCalls = 0;
    let first;
    let firstLookup = true;
    const runUrl = 'https://github.com/test/fixture/actions/runs/90/job/91';
    const f = mergeFixture(t, {
      onLookup() {
        if (!firstLookup) return;
        firstLookup = false;
        t.mock.timers.tick(100);
      },
      onReady(_pr, _branch, head) {
        if (repairCalls) return;
        original = head;
        throw Object.assign(Error('Required CI failed.'), {
          code: 'ci-failure',
          githubChecks: [{ name: 'Verify', url: runUrl }],
        });
      },
      browser({ args, log }) {
        assert.deepEqual(args, ['--test', 'verify.mjs']);
        writeFileSync(log, 'The focused check passed on the repaired candidate.\n');
      },
      github(args) {
        if (args[1].endsWith('/actions/runs/90')) return JSON.stringify({ head_sha: original, run_attempt: 2 });
        if (args[1] === 'download') {
          const folder = args.at(-1);
          writeFileSync(join(folder, 'verify.log'), 'Fixture focused assertion failed.\n');
          writeFileSync(
            join(folder, 'ci-summary.json'),
            JSON.stringify({
              checks: [{ name: 'focused', command: ['node', '--test', 'verify.mjs'], exit: 1, log: 'verify.log' }],
            })
          );
          return '';
        }
        if (args[1] === 'view') return 'Fixture CI assertion failed.';
        return JSON.stringify({
          data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: null } } },
        });
      },
    });
    await f.run('understand');
    ({ checkout } = f.flow.workspace);
    const file = join(checkout, 'source.txt');
    const turn = f.connection.turn.bind(f.connection);
    let recordedTurn;
    f.connection.turn = async (...args) => {
      const input = JSON.parse(args[2]);
      await turn(...args);
      if (++repairCalls === 1) {
        const binding = conversationState(f.root, f.issue.id).flowBlocks['block-merge'];
        recordedTurn = binding.flowReceipt.turnId;
        writeFileSync(file, 'Repair staged in the original turn.\n');
        f.git('-C', checkout, 'add', 'source.txt');
        writeFileSync(file, 'Repair in progress.\n');
        if (change === 'manual Stop') {
          controller.abort();
          throw Object.assign(Error('The repair turn was interrupted.'), { terminalStatus: 'interrupted' });
        }
        throw Object.assign(Error('OpenAI: Allowance exhausted. Resume explicitly when available.'), {
          code: 'PROVIDER_PAUSED',
          terminalStatus: 'interrupted',
        });
      }
      assert.deepEqual(input.resumedFrom, {
        attemptId: first.id,
        round: 1,
        threadId: args[0],
        turnId: recordedTurn,
      });
      assert.equal(input.failedRevision, original);
      assert.equal(f.git('-C', checkout, 'rev-parse', 'HEAD'), original);
      assert.deepEqual(input.ciRuns, [
        {
          head: original,
          runId: '90',
          attempt: 2,
          checks: [{ runId: '90', jobId: '91', url: runUrl, name: 'Verify' }],
        },
      ]);
      assert.match(readFileSync(input.evidence[0].path, 'utf8'), /Fixture CI assertion failed/);
      assert.equal(input.failedChecks[0].name, 'focused');
      assert.match(readFileSync(input.failedChecks[0].log, 'utf8'), /Fixture focused assertion failed/);
      assert.match(f.git('-C', checkout, 'diff', '--cached'), /Repair staged in the original turn/);
      assert.equal(readFileSync(file, 'utf8'), 'Repair in progress.\n');
      assert.deepEqual(f.observations, []);
      f.git('-C', checkout, 'commit', '-am', 'Finish the paused repair');
      return 'Repaired the failed CI check.';
    };
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    await assert.rejects(f.run('merge', { signal: controller.signal }), (error) => {
      first = { id: 'attempt-2', status: controller.signal.aborted ? 'stopped' : 'blocked', evidence: error.evidence };
      assert.match(error.message, change === 'manual Stop' ? /was interrupted/ : /Allowance exhausted/);
      return true;
    });

    const originalTiming = first.evidence.find(({ key }) => key === 'mergeTiming');
    const originalBytes = readFileSync(originalTiming.path);
    const originalReport = JSON.parse(originalBytes);
    assert.ok(
      originalReport.intervals.some(({ phase, elapsedMs }) => phase === 'publication-lookup' && elapsedMs >= 100)
    );
    assert.ok(originalReport.intervals.some(({ phase, finishedAt }) => phase === 'repair' && finishedAt));
    t.mock.timers.tick(5000);

    if (change === 'unrelated edit') writeFileSync(file, 'Repair in progress. Unrelated edit.\n');
    if (change === 'PR head') f.publishHead('moved PR head');
    if (change === 'target revision') f.advanceTarget();
    const retry = () => f.run('merge', { attempts: [first] });
    f.observations.length = 0;
    if (change === 'none' || change === 'manual Stop') {
      const result = await retry();
      const retryReport = retainedMergeTiming(result);
      assert.equal(retryReport.resumedFromAttemptId, originalReport.attemptId);
      assert.ok(Date.parse(retryReport.startedAt) - Date.parse(originalReport.finishedAt) >= 5000);
      assert.deepEqual(readFileSync(originalTiming.path), originalBytes);
      if (change === 'none') t.diagnostic(JSON.stringify({ original: originalReport, retry: retryReport }));
      const index = result.evidence.find(({ label }) => label === 'Merge repair index');
      const [record] = JSON.parse(readFileSync(index.path)).attempts;
      assert.equal(record.failure.resumedFrom.turnId, recordedTurn);
      assert.equal(result.result.revision, 'actual-merge');
      assert.equal(repairCalls, 2);
      assert.ok(f.calls.some(({ method, id }) => method === 'resume' && id === record.failure.resumedFrom.threadId));
      t.diagnostic(`Resumed ${first.id} / ${recordedTurn}, CI run 90 attempt 2, checkout ${original}.`);
    } else {
      const diagnostic = {
        'unrelated edit': /checkout edits changed/,
        'PR head': /PR head changed/,
        'target revision': /target revision changed/,
      }[change];
      const status = f.git('-C', checkout, 'status', '--porcelain');
      const diff = f.git('-C', checkout, 'diff', 'HEAD');
      await assert.rejects(retry(), (error) => {
        assert.match(error.message, diagnostic);
        t.diagnostic(error.message);
        return true;
      });
      assert.equal(repairCalls, 1);
      assert.equal(f.git('-C', checkout, 'status', '--porcelain'), status);
      assert.equal(f.git('-C', checkout, 'diff', 'HEAD'), diff);
      assert.deepEqual(f.observations, []);
    }
  });
}

test('Merge Continue checks GitHub again before merging', async (t) => {
  const f = mergeFixture(t);
  await f.run('understand');
  const prepared = await f.run('merge', humanFirstMerge);
  f.observations.length = 0;
  const result = await approveMerge(f, prepared);
  assert.equal(result.result.revision, 'actual-merge');
  assert.deepEqual(
    f.observations.map(({ operation }) => operation),
    ['push', 'ready', 'ready', 'merge']
  );
  const resume = retainedMergeTiming(result).intervals.find(({ phase }) => phase === 'confirmation-resume');
  assert.equal(resume.reason, 'approval');
  assert.equal(resume.fromAttemptId, 'approval-attempt');
  assert.equal(resume.revision, result.result.head);
});

function retainedMergeTiming(result) {
  const { path, sha256 } = result.evidence.find(({ key }) => key === 'mergeTiming');
  const bytes = readFileSync(path);
  assert.equal(digest(bytes), sha256);
  return JSON.parse(bytes);
}

test('Merge records completed CI separately from readiness, confirmation resume and delayed receipt persistence', async (t) => {
  const epoch = Date.parse('2026-01-02T00:00:00Z');
  const at = (offset) => new Date(epoch + offset).toISOString();
  const completed = {
    name: 'Verify',
    detailsUrl: 'https://github.com/test/fixture/actions/runs/90/job/91',
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
    startedAt: at(20),
    completedAt: at(25),
    checkSuite: { status: 'COMPLETED', workflowRun: { runAttempt: 1, createdAt: at(19) } },
  };
  let firstLookup = true;
  let firstPoll = true;
  let waits = 0;
  const f = mergeFixture(t, {
    onLookup() {
      if (!firstLookup) return;
      firstLookup = false;
      t.mock.timers.tick(13);
    },
    onReady() {
      if (!firstPoll) return;
      firstPoll = false;
      t.mock.timers.tick(40);
      throw Object.assign(Error('Review status is still updating.'), {
        code: 'STRATEGY_PENDING',
        observedChecks: [completed],
      });
    },
    onWait() {
      t.mock.timers.tick(++waits === 1 ? 23 : 11);
    },
    onMerge(markMerged) {
      markMerged();
      throw Object.assign(Error('HTTP 502 after merge'), { transient: true });
    },
    mergeTree() {
      t.mock.timers.tick(17);
      return f.git('-C', f.flow.workspace.checkout, 'rev-parse', 'HEAD^{tree}');
    },
  });
  await f.run('understand');
  t.mock.timers.enable({ apis: ['Date'], now: epoch });
  const rename = fs.renameSync;
  fs.renameSync = (source, destination) => {
    if (destination.startsWith(f.root) && destination.endsWith('/delivery-receipt.json')) t.mock.timers.tick(37);
    return rename(source, destination);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  });

  const result = await f.run('merge');
  assert.equal(result.result.revision, 'actual-merge');
  const original = retainedMergeTiming(result);
  f.service.codex = f.connection;
  f.flow.blocks.push({ kind: 'merge', label: 'Merge', attempts: [{ ...result, id: original.attemptId }] });
  const retro = await runRetro(
    f.service,
    {
      issue: f.issue,
      flow: f.flow,
      definition: { prompt: 'Review the fixture.' },
      signal: new AbortController().signal,
    },
    () => ({
      async begin() {},
      async ask() {
        return JSON.stringify({ summary: 'Reviewed fixture evidence.', recommendations: [] });
      },
      close() {},
    })
  );
  const { sections } = JSON.parse(readFileSync(retro.evidence[0].path));
  const [{ timing }] = JSON.parse(readFileSync(sections.mergeTimings.path));
  const report = JSON.parse(readFileSync(timing.path));
  assert.deepEqual(report, original);
  const interval = (phase) => report.intervals.find((entry) => entry.phase === phase);
  const firstCommand = interval('first-command-start');
  assert.equal(firstCommand.startedAt, at(13));
  assert.equal(report.intervals.filter(({ phase }) => phase === 'first-command-start').length, 1);
  assert.equal(interval('publication-lookup').elapsedMs, 13);
  const ci = interval('first-ci-completion-observed');
  assert.equal(ci.revision, result.result.head);
  assert.equal(ci.runId, '90');
  assert.equal(ci.runAttempt, 1);
  assert.equal(ci.providerCompletedAt, at(25));
  assert.equal(ci.startedAt, at(53));
  assert.equal(ci.finishedAt, ci.startedAt);
  const wait = interval('readiness-wait');
  assert.equal(wait.startedAt, ci.finishedAt);
  assert.equal(wait.elapsedMs, 23);
  const confirmation = interval('merge-confirmation');
  const resume = interval('confirmation-resume');
  assert.equal(confirmation.startedAt, wait.finishedAt);
  assert.equal(resume.startedAt, at(87));
  assert.equal(resume.finishedAt, confirmation.finishedAt);
  const construction = interval('delivery-receipt-construction');
  const persistence = interval('delivery-receipt-persistence');
  assert.equal(construction.startedAt, confirmation.finishedAt);
  assert.equal(construction.elapsedMs, 17);
  assert.equal(persistence.startedAt, construction.finishedAt);
  assert.equal(persistence.elapsedMs, 37);
  assert.equal(persistence.revision, firstCommand.revision);
  assert.equal(persistence.mergedRevision, result.result.revision);
  assert.equal(persistence.receiptSha256, result.result.deliveryReceipt.sha256);
  assert.equal(digest(readFileSync(result.result.deliveryReceipt.path)), result.result.deliveryReceipt.sha256);
  assert.equal(report.coveredMs + report.unclassifiedMs, report.elapsedMs);
  t.diagnostic(JSON.stringify(report));
});

test('Merge retries an uncertain successful merge by inspecting GitHub without another merge request', async (t) => {
  let merges = 0;
  const f = mergeFixture(t, {
    onMerge(markMerged) {
      merges++;
      markMerged();
      throw Object.assign(Error('HTTP 502 after merge'), { transient: true });
    },
  });
  await f.run('understand');
  const result = await f.run('merge');
  assert.equal(result.result.revision, 'actual-merge');
  assert.equal(merges, 1);
});

test('Boss Merge reconciles an older uncertain write after an intermediate retry also fails', async (t) => {
  const { f, state } = mergeNetwork(t, 'GitHub API', 'extended outage');
  await f.run('understand');
  const boss = await fixtureBoss(f);
  const initial = await f.run('merge');
  const older = { id: 'attempt-2', status: initial.status, result: initial.result };
  assert.equal(initial.status, 'blocked');
  await assert.rejects(f.run('merge', { attempts: [older] }));
  const { value: pending } = await boss.store.get(boss.key);
  assert.equal(pending.holder, null);
  assert.ok(pending.writes[older.id]);
  state.online = true;
  const result = await f.run('merge', { attempts: [older, { id: 'attempt-3', status: 'failed' }] });
  assert.equal(result.result.revision, 'actual-merge');
  assert.equal(state.writes, 1);
});

for (const transport of ['Git SSH', 'Git HTTPS', 'GitHub API']) {
  for (const failure of ['temporary', 'lost reply', 'extended outage']) {
    test(`Merge connection recovery over ${transport}: ${failure}`, async (t) => {
      const network = mergeNetwork(t, transport, failure);
      const { f, state } = network;
      await f.run('understand');
      const { checkout } = f.flow.workspace;
      writeFileSync(join(checkout, 'source.txt'), 'The issue candidate differs from the remote.\n');
      f.git('-C', checkout, 'commit', '-am', 'Prepare the recovery fixture candidate');
      const result = await f.run('merge');
      if (failure === 'extended outage') {
        assert.equal(result.status, 'blocked');
        assert.equal(result.result.deliveryRecovery.outcome, 'uncertain');
        assert.match(result.summary, /Connection recovery paused/);
        assert.ok(result.evidence.some(({ path }) => existsSync(path)));
        assert.deepEqual(state.delays, [1000, 2000, 4000]);
        assert.equal(state.writes, 1);
        state.online = true;
        const retried = await f.run('merge', {
          attempts: [{ id: 'attempt-2', status: result.status, result: result.result }],
        });
        assert.equal(retried.result.revision, 'actual-merge');
        if (transport === 'Git SSH') {
          const waiting = (attempt) =>
            retainedMergeTiming(attempt).intervals.filter(({ phase }) => phase === 'publication-acknowledgment');
          const [original] = waiting(result);
          const [resumed] = waiting(retried);
          assert.equal(waiting(result).length, 1);
          assert.equal(waiting(retried).length, 1);
          assert.equal(original.finishedAt, null);
          assert.ok(resumed.finishedAt);
          assert.equal(resumed.startedAt, original.startedAt);
          assert.equal(resumed.revision, original.revision);
          assert.equal(resumed.tree, original.tree);
          assert.equal(resumed.resumedFrom.attemptId, original.attemptId);
        }
      } else {
        if (failure === 'temporary') {
          assert.equal(result.status, 'blocked');
          assert.equal(result.result.deliveryRecovery.outcome, 'uncertain');
          assert.match(result.summary, /may still land/);
        } else assert.equal(result.result.revision, 'actual-merge');
        assert.deepEqual(state.delays, [1000]);
      }
      assert.equal(state.writes, 1);
      assert.ok(state.observations > 0);
      t.diagnostic(
        `${state.writes} write attempts, ${state.observations} remote observations, backoff ${state.delays.join('/')} ms.`
      );
    });
  }
}

function mergeNetwork(t, transport, failure) {
  const api = transport === 'GitHub API';
  const extended = failure === 'extended outage';
  const state = { online: false, writes: 0, observations: 0, delays: [] };
  const f = mergeFixture(t, {
    ...(!api && {
      onPush: write,
      onRemoteHead(args) {
        const url =
          transport === 'Git HTTPS' ? 'https://github.com/test/fixture.git' : 'git@github.com:test/fixture.git';
        assert.equal(args[2], url);
        observe();
      },
    }),
    ...(api && {
      onMerge: write,
      onLookup: () => {
        if (state.writes) observe();
      },
    }),
    onWait(_advanceTarget, interval) {
      if (interval < 5000) state.delays.push(interval);
    },
  });
  if (transport === 'Git HTTPS') f.git('remote', 'set-url', 'origin', 'https://github.com/test/fixture.git');
  function write(apply) {
    state.writes++;
    if (state.writes > 1) return apply();
    if (failure !== 'temporary') apply();
    throw offline();
  }
  function observe() {
    state.observations++;
    if (extended && !state.online) throw offline();
  }
  function offline() {
    if (api) return Object.assign(Error('HTTP 503 GitHub unavailable'), { transient: true });
    const commandOutput =
      transport === 'Git HTTPS' ? 'OpenSSL SSL_read: Connection reset by peer' : 'Connection closed by remote host';
    return Object.assign(Error('The block command failed. Inspect the log.'), { commandOutput });
  }
  return { f, state };
}

for (const transient of [true, false]) {
  test('Merge can retry after exhausted or permanent GitHub failures: ' + transient, async (t) => {
    let failed = false;
    let requests = 0;
    const f = mergeFixture(t, {
      onReady() {
        requests++;
        if (failed)
          throw Object.assign(Error(transient ? 'HTTP 503 upstream unavailable' : 'HTTP 403 forbidden'), { transient });
      },
    });
    await f.run('understand');
    const prepared = await f.run('merge', humanFirstMerge);
    failed = true;
    requests = 0;
    if (transient) {
      const paused = await approveMerge(f, prepared);
      assert.equal(paused.status, 'blocked');
      assert.match(paused.summary, /HTTP 503/);
    } else {
      await assert.rejects(approveMerge(f, prepared), /HTTP 403/);
    }
    assert.equal(requests, transient ? 4 : 1);
    failed = false;
    const result = await f.run('merge');
    assert.equal(result.result.revision, 'actual-merge');
    assert.equal(f.calls.filter(({ method }) => method === 'turn').length, 1);
  });
}

test('Stop interrupts GitHub retry backoff without checking or repairing tests', async (t) => {
  const controller = new AbortController();
  let requests = 0;
  const f = mergeFixture(t, {
    onLookup() {
      requests++;
      throw Object.assign(Error('HTTP 503'), { transient: true });
    },
    onWait() {
      controller.abort();
    },
  });
  await f.run('understand');
  await assert.rejects(f.run('merge', { signal: controller.signal }), /aborted/i);
  assert.equal(requests, 1);
  assert.deepEqual(f.observations, []);
});

void test('Merge waits for newly published checks to register before merging', async (t) => {
  const { inspectReadiness } = await import('./factory-ui/strategy-readiness.mjs');
  let waiting = true;
  let waits = 0;
  const f = mergeFixture(t, {
    onReady(pr, branch, head, settings) {
      const required = {
        __typename: 'CheckRun',
        name: 'test',
        isRequired: true,
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
      };
      const view = {
        headRefOid: head,
        baseRefName: 'dev',
        baseRefOid: f.git('rev-parse', 'dev'),
        mergeStateStatus: waiting ? 'BLOCKED' : 'CLEAN',
        reviewDecision: '',
        commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: waiting ? [] : [required] } } } }] },
      };
      const provider = {
        config: { repository: 'test/fixture', target: 'dev' },
        gh: async () => JSON.stringify([{ data: { repository: { pullRequest: view } } }]),
      };
      return inspectReadiness(provider, pr, branch, head, undefined, settings?.waitForChecks);
    },
    onWait() {
      waits++;
      waiting = false;
    },
  });
  await f.run('understand');
  assert.equal((await f.run('merge')).result.revision, 'actual-merge');
  assert.equal(waits, 1);
  assert.equal(
    f.calls.filter(({ method }) => method === 'turn').length,
    1,
    'Pending CI must not invoke a repair worker.'
  );
});

void test('Merge refreshes the target while waiting for CI and incorporates an advance during the wait', async (t) => {
  let pending = 3;
  let fetches = 0;
  let fetchesAtReadiness;
  let fetchesAtPreviousWait = 0;
  const f = mergeFixture(t, {
    onReady() {
      assert.ok(fetches > fetchesAtPreviousWait, 'Refresh the target before polling GitHub readiness.');
      fetchesAtReadiness = fetches;
      if (pending) throw Object.assign(Error('Required checks pending'), { code: 'STRATEGY_PENDING' });
    },
    onGit(args) {
      if (args[0] === 'fetch') fetches++;
    },
    onWait(advance) {
      if (!pending) return;
      assert.ok(fetches > fetchesAtReadiness, 'Refresh the target after pending GitHub readiness.');
      fetchesAtPreviousWait = fetches;
      assert.equal(
        f.observations.some(({ operation }) => operation === 'verify'),
        false
      );
      if (--pending === 0) advance();
    },
  });
  await f.run('understand');
  const result = await f.run('merge');
  assert.equal(result.result.revision, 'actual-merge');
  f.git('-C', f.flow.workspace.checkout, 'merge-base', '--is-ancestor', f.git('rev-parse', 'dev'), 'HEAD');
  assert.equal(f.observations.filter(({ operation }) => operation === 'push').length, 2);
});

test('Merge waits for pending GitHub tests before merging', async (t) => {
  let pending = true;
  const phases = [];
  const onPhase = (code, details) => phases.push({ code, ...details });
  const f = mergeFixture(t, {
    onReady(_pr, _branch, head) {
      if (pending)
        throw Object.assign(Error('GitHub tests pending'), {
          code: 'STRATEGY_PENDING',
          ciProgress: { head, completedSuites: [] },
          pendingNames: ['Browser'],
        });
    },
    onMerge() {
      assert.equal(phases.at(-1).code, 'merging');
    },
    onWait() {
      assert.equal(phases.at(-1).code, 'ci');
      assert.deepEqual(phases.at(-1).pendingChecks, ['Browser']);
      assert.ok(!phases.some(({ code }) => code === 'merging'));
      assert.equal(
        f.observations.some(({ operation }) => operation === 'verify'),
        false
      );
      pending = false;
    },
  });
  await f.run('understand');
  assert.equal((await f.run('merge', { onPhase })).result.revision, 'actual-merge');
  assert.ok(phases.some(({ code }) => code === 'verification'));
  assert.equal(phases.at(-1).code, 'confirmation');
});

void test('Merge extends for fresh suite progress once and accepts passing checks on the final poll', async (t) => {
  const minute = 60_000;
  const observations = [0, 15, 20, 25, 30, 30];
  const completions = [
    [],
    ['Early checks'],
    ['Early checks', 'Non-browser tests (1/2)'],
    ['Early checks', 'Non-browser tests (1/2)', 'Non-browser tests (2/2)'],
    ['Early checks', 'Non-browser tests (1/2)', 'Non-browser tests (2/2)', 'Flow browser (1/2)'],
  ];
  let time = 0;
  let polls = 0;
  let waits = 0;
  const f = mergeFixture(t, {
    mergeNow: () => time,
    onReady(_pr, _branch, head, { waitForChecks } = {}) {
      if (!waitForChecks) return;
      assert.equal(time, observations[polls] * minute, 'Readiness is checked again at the hard cap');
      const completedSuites = completions[polls++];
      if (!completedSuites) return;
      throw Object.assign(Error('Required check test is pending.'), {
        code: 'STRATEGY_PENDING',
        ciProgress: { head, completedSuites },
      });
    },
    onWait() {
      time = observations[++waits] * minute;
    },
  });
  await f.run('understand');
  assert.equal((await f.run('merge')).result.revision, 'actual-merge');
  assert.equal(polls, 6);
  assert.equal(waits, 4);
});

void test('Merge ignores completed suites for other heads and times out after one fresh observation', async (t) => {
  let time = 0;
  let polls = 0;
  let waits = 0;
  const f = mergeFixture(t, {
    mergeNow: () => time,
    onReady() {
      polls++;
      throw Object.assign(Error('Required check test is pending.'), {
        code: 'STRATEGY_PENDING',
        ciProgress: { head: 'a different commit', completedSuites: ['Early checks', 'Non-browser tests'] },
      });
    },
    onWait() {
      waits++;
      time += 15 * 60_000;
    },
  });
  await f.run('understand');
  await assert.rejects(f.run('merge'), /GitHub checks did not finish in time/);
  assert.equal(polls, 3);
  assert.equal(waits, 1);
});

void test('Merge yields to restart between GitHub check polls before issuing a merge', async (t) => {
  const restart = Error('Restart at CI checkpoint');
  let polled = false;
  const f = mergeFixture(t, {
    onReady(_pr, _branch, head, { waitForChecks } = {}) {
      if (waitForChecks)
        throw Object.assign(Error('Checks pending'), {
          code: 'STRATEGY_PENDING',
          ciProgress: { head, completedSuites: [] },
        });
    },
    onWait() {
      polled = true;
    },
  });
  await f.run('understand');
  await assert.rejects(
    f.run('merge', {
      waitAtCheckpoint: (_reason, wait) =>
        wait(() => {
          if (polled) throw restart;
        }),
    }),
    (error) => error === restart
  );
  assert.equal(polled, true);
});

void test('Merge keeps waiting when Early checks are still running at the default deadline', async (t) => {
  const minute = 60_000;
  const observations = [0, 15, 25, 35];
  let time = 0;
  let waits = 0;
  const f = mergeFixture(t, {
    mergeNow: () => time,
    onReady(_pr, _branch, head, { waitForChecks } = {}) {
      if (!waitForChecks || time === 35 * minute) return;
      throw Object.assign(Error('Waiting for required GitHub checks to appear.'), {
        code: 'STRATEGY_PENDING',
        ciProgress: {
          head,
          earlyChecksRunning: time < 25 * minute,
          completedSuites: time >= 25 * minute ? ['Early checks', 'Non-browser tests (1/2)'] : [],
        },
      });
    },
    onWait() {
      time = observations[++waits] * minute;
    },
  });
  await f.run('understand');
  assert.equal((await f.run('merge')).result.revision, 'actual-merge');
  assert.equal(waits, 3);
});

void test('Merge counts a completed CI suite only once after repeated or rerun observations', async (t) => {
  const minute = 60_000;
  const observations = [0, 15, 20, 20];
  let time = 0;
  let waits = 0;
  let polls = 0;
  const f = mergeFixture(t, {
    mergeNow: () => time,
    onReady(_pr, _branch, head) {
      assert.equal(time, observations[polls] * minute);
      throw Object.assign(Error('Required check test is pending.'), {
        code: 'STRATEGY_PENDING',
        ciProgress: { head, completedSuites: polls++ ? ['Early checks'] : [] },
      });
    },
    onWait() {
      time = observations[++waits] * minute;
    },
  });
  await f.run('understand');
  await assert.rejects(f.run('merge'), /GitHub checks did not finish in time/);
  assert.equal(polls, 4);
  assert.equal(waits, 2);
});

test('Merge bounds unsuccessful merge requests and reports the last GitHub error', async (t) => {
  let requests = 0;
  const f = mergeFixture(t, {
    onMerge() {
      requests++;
      throw Object.assign(Error('HTTP 502 merge gateway unavailable'), {
        transient: true,
      });
    },
  });
  await f.run('understand');
  const result = await f.run('merge');
  assert.equal(result.status, 'blocked');
  assert.equal(result.result.deliveryRecovery.outcome, 'uncertain');
  assert.match(result.summary, /HTTP 502 merge gateway unavailable/);
  assert.match(result.summary, /may still land/);
  assert.equal(requests, 1);
  assert.equal(f.calls.filter(({ method }) => method === 'turn').length, 1);
});

test('Merge retains the original merge error when outcome inspection also fails', async (t) => {
  let requested = false;
  const f = mergeFixture(t, {
    onMerge() {
      requested = true;
      throw Error('HTTP 422 merge candidate rejected');
    },
    onLookup() {
      if (requested) throw Object.assign(Error('HTTP 503 outcome lookup unavailable'), { transient: true });
    },
  });
  await f.run('understand');
  await assert.rejects(f.run('merge'), (error) => {
    assert.match(error.message, /HTTP 422 merge candidate rejected/);
    assert.match(error.message, /Merge outcome could not be checked: HTTP 503 outcome lookup unavailable/);
    return true;
  });
});

test('oversized input is rejected before dispatch and does not retain uncertain ownership', async (t) => {
  const { CodexConnection } = await import('./factory-ui/codex.mjs');
  const { maximumTextInputLength, oversizedTextInputMessage } = await import('./factory-ui/codex-input.mjs');
  const f = fixture(t);
  const connection = new CodexConnection();
  connection.call = () => assert.fail('Oversized input must never reach turn/start.');
  f.connection.turn = (...args) => connection.turn(...args);
  await assert.rejects(
    f.run('understand', { details: [{ key: 'context', value: 'x'.repeat(maximumTextInputLength + 1) }] }),
    (error) => {
      assert.equal(error.message, oversizedTextInputMessage);
      assert.equal(error.turnRejected, true);
      assert.notEqual(error.uncertain, true);
      return true;
    }
  );
  assert.equal(connection.turns.size, 0);
  assert.equal(conversationState(f.root, f.issue.id).flowBlocks['block-understand'].status, 'idle');
});

test('large source issue history reaches Work by retained file reference without exceeding the input limit', async (t) => {
  const { maximumTextInputLength } = await import('./factory-ui/codex-input.mjs');
  const f = fixture(t);
  f.issue.source_issue = 'large-source';
  mkdirSync(join(f.root, '.issues/closed'), { recursive: true });
  const report = 'Full source evidence.\n'.repeat(60000);
  writeFileSync(
    join(f.root, '.issues/closed/large-source.md'),
    '---\nid: large-source\ntitle: Large source\nstate: closed\n---\n' + report
  );
  const result = await f.run('work');
  const prompt = f.calls.find(({ method }) => method === 'turn').prompt;
  assert.ok(prompt.length < maximumTextInputLength, `Work input contains ${prompt.length} characters`);
  const input = JSON.parse(prompt);
  assert.equal(input.sourceIssue.issueId, 'large-source');
  const reference = input.sourceIssue.evidence;
  const bytes = readFileSync(reference.path, 'utf8');
  assert.equal(digest(bytes), reference.sha256);
  assert.ok(JSON.parse(bytes).report.includes(report.trim()));
  assert.equal(result.evidence.find(({ key }) => key === 'sourceIssue').path, reference.path);
});

test('Retry replaces a conversation whose oversized first input was never accepted', async (t) => {
  const { maximumTextInputLength, oversizedTextInputMessage } = await import('./factory-ui/codex-input.mjs');
  const { appendMessage } = await import('./factory-ui/conversation-store.mjs');
  const f = fixture(t);
  await f.run('understand');
  const state = conversationState(f.root, f.issue.id);
  delete state.flowBlocks['block-understand'].flowReceipt;
  const { saveConversationState } = await import('./factory-ui/conversation-store.mjs');
  saveConversationState(f.root, f.issue.id, state);
  appendMessage(f.root, f.issue.id, {
    id: 'flow-request-rejected',
    kind: 'flow-block-request',
    blockId: 'block-understand',
    body: 'x'.repeat(maximumTextInputLength + 1),
  });
  f.connection.resume = () => assert.fail('The rejected first turn has no persisted conversation to resume.');
  await f.run('understand', {
    continuing: true,
    attempts: [
      { id: 'rejected', status: 'blocked', summary: oversizedTextInputMessage, output: 'Running understand block.' },
    ],
  });
  assert.equal(f.calls.filter(({ method }) => method === 'start').length, 2);
});

test('shared source ownership rejects an older local checkout when another runner retains uncommitted work', async (t) => {
  const f = fixture(t);
  await f.run();
  const before = f.calls.filter((call) => call.method === 'connection').length;
  f.service.projectStores = { runnerId: 'receiver', records: { get: async () => null } };
  f.flow.sourceUnavailable = 'Newer uncommitted source remains on the sender.';
  f.flow.sourceUnavailableRunnerId = 'sender';
  await assert.rejects(f.run(), /owning runner/);
  assert.equal(f.calls.filter((call) => call.method === 'connection').length, before);
});

test('shared execution uses its canonical workspace ahead of stale local lifecycle source', async (t) => {
  const f = fixture(t);
  const original = await f.run();
  const checkout = join(f.root, '.issues/issue-work/peer-commit');
  f.git('worktree', 'add', '-b', 'codex/peer-commit', checkout, 'HEAD');
  writeFileSync(join(checkout, 'source.txt'), 'Peer committed source.\n');
  f.git('-C', checkout, 'add', 'source.txt');
  f.git('-C', checkout, 'commit', '-m', 'Peer commit');
  f.service.lifecycleRuns[f.issue.id].work = original.workspace;
  f.flow.workspace = { checkout, branch: 'codex/peer-commit', base: original.workspace.base };
  f.service.projectStores = { runnerId: 'receiver', records: { get: async () => null } };
  const result = await f.run();
  assert.equal(result.workspace.checkout, realpathSync(checkout));
  assert.equal(readFileSync(join(result.workspace.checkout, 'source.txt'), 'utf8'), 'Peer committed source.\n');
});

test('a peer checkpoint replaces a stale same-path workspace without changing its local source', async (t) => {
  const f = fixture(t);
  const original = await f.run();
  const staleBytes = readFileSync(join(original.workspace.checkout, 'source.txt'));
  const sender = join(f.root, '.issues/issue-work/sender');
  f.git('worktree', 'add', '-b', 'codex/sender', sender, 'HEAD');
  writeFileSync(join(sender, 'source.txt'), 'New shared checkpoint.\n');
  f.git('-C', sender, 'add', 'source.txt');
  f.git('-C', sender, 'commit', '-m', 'Shared checkpoint');
  const { openArtifactStore } = await import('./factory-ui/stores/artifacts.mjs');
  const { createSourceCheckpoint } = await import('./factory-ui/stores/source-checkpoints.mjs');
  const artifacts = await openArtifactStore(
    { id: 'files', kind: 'files' },
    { root: f.root, projectId: 'source-fixture' }
  );
  f.flow.sourceCheckpoint = await createSourceCheckpoint({
    checkout: sender,
    artifacts,
    projectId: 'source-fixture',
    base: original.workspace.base,
  });
  f.flow.workspaceRunnerId = 'sender';
  f.service.projectStores = {
    runnerId: 'receiver',
    projectId: 'source-fixture',
    artifacts,
    issueArtifacts: async () => artifacts,
  };
  const result = await f.run();
  assert.notEqual(result.workspace.checkout, original.workspace.checkout);
  assert.equal(readFileSync(join(result.workspace.checkout, 'source.txt'), 'utf8'), 'New shared checkpoint.\n');
  assert.deepEqual(readFileSync(join(original.workspace.checkout, 'source.txt')), staleBytes);
});

test('block override reaches the provider while confirmed provider changes start a fresh conversation', async (t) => {
  const f = fixture(t);
  f.flow.executionSettings = { values: { model: 'gpt-6-astra', effort: 'high' }, sources: {}, basis: 'frozen' };
  saveConversationState(f.root, f.issue.id, {
    flowBlocks: { 'block-work': { threadId: 'anthropic:previous', basis: 'old' } },
  });
  await assert.rejects(f.run('work', { model: 'gpt-6.1-sol', continuing: true }), /Confirm the provider handoff/);
  assert.equal(
    f.calls.some((call) => call.method === 'turn'),
    false
  );
  const handoff = {
    fromThreadId: 'anthropic:previous',
    toModel: 'gpt-6.1-sol',
    summary: 'Keep the prior diagnosis.',
    history: 'retained-history.json',
  };
  const result = await f.run('work', { model: 'gpt-6.1-sol', continuing: true, modelHandoff: handoff });
  const turn = f.calls.find((call) => call.method === 'turn');
  assert.equal(turn.settings.model, 'gpt-6.1-sol');
  assert.equal(result.modelSettings.model, 'gpt-6.1-sol');
  assert.equal(f.flow.executionSettings.values.model, 'gpt-6-astra');
  assert.equal(
    f.calls.some((call) => call.method === 'resume'),
    false
  );
  assert.match(f.calls.find((call) => call.method === 'start').instructions, /Keep the prior diagnosis/);
});

for (const scenario of ['up to date', 'optional update', 'behind', 'merged during recovery', 'superseded']) {
  test('Published Merge revision conflict: ' + scenario, async (t) => {
    const currentMerge = (saved) => saved.blocks.find(({ kind }) => kind === 'merge').attempts.at(-1);
    let pending = true;
    const f = mergeFixture(t, {
      onReady(pr) {
        assert.equal(pr.number, 9);
        if (!pending && scenario === 'behind' && pr.head.sha === original)
          throw Object.assign(Error('GitHub requires the branch to be up to date'), { code: 'target-outdated' });
        if (pending) throw Object.assign(Error('Required checks pending'), { code: 'STRATEGY_PENDING' });
      },
      async onWait(advance, _interval, markMerged) {
        if (!pending) {
          assert.equal(scenario, 'behind');
          assert.ok(f.observations.some(({ operation, head }) => operation === 'push' && head !== original));
          return;
        }
        pending = false;
        const local = store.read(issue);
        currentMerge(local).output = 'Following required checks on PR 9.';
        store.stage(local, local.revision);
        const peer = structuredClone(flow);
        peer.folder = 'Updated by concurrent writer';
        if (scenario === 'superseded') {
          peer.blocks.find(({ kind }) => kind === 'merge').attempts.push({ id: 'replacement', status: 'running' });
        }
        await storage.project.saveFlow({
          issueId: storage.id,
          flow: peer,
          owner,
          expectedRevision: flow.revision,
          operationId: 'peer-write',
        });
        if (['behind', 'optional update'].includes(scenario)) advance();
        if (scenario === 'merged during recovery') markMerged();
        await store.flush(storage.id);
      },
    });
    await f.run('understand');
    const original = f.git('-C', f.flow.workspace.checkout, 'rev-parse', 'HEAD');
    f.publishHead(original);
    const storage = await projectFlowFixture(t, (ctx) => f.executor.run(ctx), 'files', undefined, f);
    f.service.projectStores = storage.project;
    const { flow, owner } = await admitMergeFixture(storage, 9, f.flow.workspace);
    await storage.project.refresh();
    const issue = storage.flows.selected(storage.id);
    const store = storage.flows.store;
    const controller = new AbortController();
    storage.flows.active.set(storage.id, { storeOwner: owner, controller, attemptId: owner.attemptId });
    const block = flow.blocks.find(({ kind }) => kind === 'merge');
    await storage.flows.execute(issue, flow, block.id, owner.attemptId, controller, {
      action: 'start',
      confirmed: true,
    });
    const updated = (await storage.project.readIssue(storage.id)).flow;
    const saved = currentMerge(updated);
    if (scenario === 'superseded') {
      assert.equal(saved.id, 'replacement');
      assert.deepEqual(
        f.observations.filter(({ operation }) => operation === 'merge'),
        []
      );
      return;
    }
    assert.equal(saved.status, 'completed', saved.summary);
    const { result } = saved;
    assert.equal(result.pr, 9);
    assert.equal(result.revision, 'actual-merge');
    const changes = f.observations.filter(({ operation }) => operation === 'push');
    assert.equal(changes.length, Number(scenario === 'behind'));
    if (scenario === 'behind') {
      assert.notEqual(result.head, original);
      assert.ok(f.observations.some(({ operation, head }) => operation === 'ready' && head === result.head));
    }
    assert.equal(updated.folder, 'Updated by concurrent writer');
    assert.match(currentMerge(updated).output, /Following required checks on PR 9/);
    assert.equal(currentMerge(updated).id, owner.attemptId);
    assert.equal(currentMerge(updated).result.revision, 'actual-merge');
    assert.equal(currentMerge(updated).status, 'completed');
    assert.equal(
      f.observations.filter(({ operation }) => operation === 'merge').length,
      Number(scenario !== 'merged during recovery')
    );
    t.diagnostic(
      JSON.stringify({ pr: result.pr, revision: result.revision, folder: updated.folder, observations: f.observations })
    );
  });
}

test('Preserved master verifies the combined tree before one publication', async (t) => {
  let publications = 0;
  let checks = 0;
  const children = ['access', 'review'].map((id) => ({ id, title: id, requestedProof: 'Read ' + id + '.txt' }));
  const f = mergeFixture(t, {
    onLookup: (pr) => (publications ? pr : null),
    github: ([, endpoint]) =>
      endpoint === 'graphql'
        ? JSON.stringify({ data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: null } } } })
        : 'dev\t' + base,
    respond(prompt, cwd) {
      const { subIssues, workComparisonBase } = JSON.parse(prompt);
      assert.equal(workComparisonBase, base);
      assert.equal(subIssues.integration.baseline, base);
      const candidateTree = f.git('-C', cwd, 'rev-parse', 'HEAD^{tree}');
      const rows = children.map(({ id }) => {
        const observation = readFileSync(join(cwd, id + '.txt'), 'utf8');
        assert.equal(observation, id);
        return {
          id,
          status: 'passed',
          observation,
          candidateTree,
          attemptId: checks ? subIssues.attemptId : 'historical',
        };
      });
      const path = join(cwd, '.issues/subProof.json');
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(rows));
      const manifest = {
        files: { subIssueProof: path },
        tutorialRequirements: children.map(({ id }) => ({ id, command: null, reason: 'Read file' })),
      };
      return '```flow-result\n' + JSON.stringify(manifest) + '\n```';
    },
    async verifyWork(ctx, workspace) {
      assert.equal(
        f.git('-C', workspace.checkout, 'diff', '--name-only', workspace.base, 'HEAD'),
        'access.txt\nreview.txt'
      );
      checks++;
      return { evidence: [] };
    },
  });
  const base = f.git('rev-parse', 'dev');
  f.git('update-ref', 'refs/remotes/origin/dev', base);
  f.service.flows = {
    service: f.service,
    active: new Map(),
    bossBatches: false,
    selected: () => f.issue,
    read: () => f.flow,
    issues: (id) => children.filter((child) => child.id === id),
    deliveryOptions: { discardGit: () => '' },
  };
  f.issue.issue_group = { children };
  f.flow.preservedContributions = [];
  for (const { id } of children) f.flow.preservedContributions.push(await seedContribution(f.service.flows, id));
  assert.equal(f.flow.workspace, null);
  const old = await f.run('work');
  assert.equal(old.status, 'blocked');
  assert.match(old.summary, /fresh checks/);
  const work = await f.run('work');
  assert.equal(work.status, undefined);
  assert.equal(work.result.head, old.result.head);
  assert.equal(checks, 2);
  f.flow.blocks.push({
    kind: 'work',
    id: 'work',
    after: [],
    attempts: [{ ...work, id: f.attempts.at(-1).id, status: 'completed' }],
  });
  f.service.projectStores = { coordination: await fixtureCoordination(f.root) };
  f.provider.credentials = { session: async () => ({ slug: 'factory' }) };
  f.provider.publish = async () => {
    publications++;
    return { number: 9, html_url: 'https://example.invalid/pr/9' };
  };
  const result = await f.run('publish', { input: { automaticPublication: true } });
  assert.equal(result.result.pr, 9);
  assert.equal(publications, 1);
  t.diagnostic(
    JSON.stringify({
      checks,
      publications,
      head: work.result.head,
      tree: work.result.tree,
      integration: work.result.integration,
    })
  );
});

test('Publish resolves a conflict in the owning conversation and Merge checks the updated head', async (t) => {
  const publications = [];
  const f = mergeFixture(t, {
    onLookup: (pr) => (publications.length ? pr : null),
    github: ([, endpoint]) =>
      endpoint === 'graphql'
        ? JSON.stringify({ data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: null } } } })
        : 'dev\t' + f.git('rev-parse', 'dev'),
    respond(prompt, cwd) {
      if (prompt.includes('Resolve only these conflicted paths')) {
        assert.match(prompt, /\["source.txt"\]/);
        writeFileSync(join(cwd, 'source.txt'), 'Issue and destination.\n');
        f.git('-C', cwd, 'add', 'source.txt');
        f.advanceTarget();
        return;
      }
      writeFileSync(join(cwd, 'source.txt'), 'Issue.\n');
      f.git('-C', cwd, 'commit', '-am', 'Issue');
    },
  });
  const work = await f.run('work');
  f.service.projectStores = { coordination: await fixtureCoordination(f.root) };
  f.provider.credentials = { session: async () => ({ slug: 'factory' }) };
  f.provider.publish = async (_workspace, head) => {
    publications.push(head);
    return { number: 9, html_url: 'https://example.invalid/pr/9' };
  };
  writeFileSync(join(f.root, 'source.txt'), 'Destination.\n');
  f.git('commit', '-am', 'Destination');
  const original = f.git('rev-parse', 'dev');
  const publication = await f.run('publish', { input: { automaticPublication: true } });
  f.flow.workspace = publication.workspace;
  const { head } = publication.result;
  const target = f.git('rev-parse', 'dev');
  assert.notEqual(original, target);
  assert.notEqual(head, work.result.head);
  assert.equal(f.git('rev-parse', head + '^2'), target);
  assert.deepEqual(publications, [head]);
  assert.equal(f.calls.filter((c) => c.method === 'turn').length, 2);
  const review = await f.run('merge', humanFirstMerge);
  assert.equal(review.status, 'blocked');
  assert.equal(review.result.mergeConfirmation.head, head);
  assert.equal(review.result.mergeConfirmation.target, target);
  assert.equal((await approveMerge(f, review)).result.revision, 'actual-merge');
  assert.ok(f.observations.some((event) => event.operation === 'ready'));
  for (const event of f.observations) assert.equal(event.head, head);
  t.diagnostic(
    JSON.stringify({ work: work.result.head, original, target, head, publications, observations: f.observations })
  );
});
