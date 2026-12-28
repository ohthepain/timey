import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { checkCandidate } from './factory-ui/checks.mjs';
import { digest, git, readJson } from './factory-ui/common.mjs';
import { createFlowExecutor } from './factory-ui/flow-executor.mjs';
import { launchProjects } from './factory-ui/import-projects.mjs';
import { initializeProjectLifecycle, readProjectSettings } from './factory-ui/project-settings.mjs';
import { checkedEvidence, requireMergeObservation } from './issue-delivery-policy.mjs';

const file = 'factory.operations.json';
const remote = 'https://example.invalid/garden.git';
const text = (path) => readFileSync(path, 'utf8');
const status = (root) => git(root, 'status', '--porcelain', '--untracked-files=all');
const head = (root) => git(root, 'rev-parse', 'HEAD');

function repository(t, clone) {
  const dir = mkdtempSync(join(import.meta.dirname, '../node_modules/onboarding-'));
  const env = process.env;
  process.env = { ...env, HOME: dir };
  t.after(() => {
    process.env = env;
    rmSync(dir, { recursive: true, force: true });
  });
  const source = join(dir, 'garden');
  const origin = join(dir, 'garden.git');
  mkdirSync(source);
  git(source, 'init', '-qb', 'main');
  git(source, 'config', '--global', 'user.name', 'Example');
  git(source, 'config', '--global', 'user.email', 'example@example.invalid');
  writeFileSync(join(source, 'app.txt'), 'initial');
  writeFileSync(join(source, '.gitignore'), 'prepared\n');
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'application');
  git(dir, 'clone', '--bare', source, origin);
  git(dir, 'config', '--global', 'url.' + origin + '.insteadOf', remote);
  git(source, 'remote', 'add', 'origin', remote);
  git(source, 'fetch', 'origin');
  if (!clone) writeFileSync(join(source, 'notes'), 'local draft');
  return { dir, origin, root: clone ? join(dir, 'clone') : source, base: head(source), before: status(source) };
}

async function registry(t, home) {
  const server = launchProjects(0, home);
  await once(server, 'listening');
  t.after(() => new Promise((done) => server.close(done)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  return async (action, args = {}) => {
    const response = await fetch(origin + '/api/projects', {
      method: 'POST',
      headers: { origin },
      body: JSON.stringify({ action, ...args }),
    });
    const state = await response.json();
    assert.ok(response.ok, state.error);
    return state.projects[0];
  };
}

async function onboard(t, dir, root, clone) {
  const call = await registry(t, join(dir, 'installation'));
  const { id, home } = await call('import', { root, remote: clone ? remote : undefined });
  const settings = {
    target: 'main',
    install: 'if test -f factory.operations.json; then cp factory.operations.json prepared; fi',
    test: 'cat app.txt',
  };
  await call('save', { id, settings, step: 8 });
  const preview = await call('preview', { id });
  assert.ok(!existsSync(join(root, 'prepared')));
  assert.ok(!existsSync(join(home, 'approved-operations.json')));
  await call('initialize', { id });
  const { trial } = await call('testCommand', { id, command: 'test' });
  assert.equal(trial.status, 'passed');
  assert.ok(!existsSync(join(home, 'approved-operations.json')));
  await call('audit', { id });
  const { validation } = await call('validate', { id, previewDigest: preview.previewDigest });
  assert.equal(validation.status, 'passed');
  Object.assign(process.env, { FACTORY_IMPORT_HOME: home, FACTORY_IMPORT_ROOT: root, FACTORY_IMPORT_TARGET: 'main' });
  assert.throws(
    () => checkedEvidence([validation.path], validation.revision, validation.snapshot_tree),
    /Full verification/
  );
  const restarted = await registry(t, join(dir, 'installation'));
  assert.equal((await restarted('list')).validation.input, validation.input);
  return { home, preview, validation };
}

function agent(id, reviewed) {
  return {
    async ready() {},
    async start(_cwd, _sandbox, retain) {
      retain({ status: 'ready', threadId: id });
      return id;
    },
    async call(method) {
      if (method === 'model/list') return { data: [{ id: 'gpt-6.1-sol', displayName: 'Sol' }] };
      if (method === 'thread/read') return { thread: { status: { type: 'idle' } } };
      if (method === 'skills/list') return { data: [] };
      throw Error('Unexpected call ' + method);
    },
    async turn(threadId, cwd, prompt, _schema, _skills, _settings, receipt) {
      receipt.accepted({ threadId, turnId: 'turn-' + id });
      assert.match(prompt, /cat app.txt/);
      assert.equal(text(join(cwd, 'prepared')), reviewed);
      assert.equal(text(join(cwd, file)), reviewed);
      if (id === 'second') assert.equal(status(cwd), '');
      const app = id === 'concurrent' ? 'feature.txt' : 'app.txt';
      writeFileSync(join(cwd, app), id);
      git(cwd, 'add', app, file);
      git(cwd, 'commit', '-qm', 'application change ' + id);
      const tutorialRequirements = [{ id, command: null, reason: 'Text fixture only.' }];
      return ['Updated application.', '```flow-result', JSON.stringify({ tutorialRequirements }), '```'].join('\n');
    },
    close() {},
  };
}

async function work(root, id, reviewed) {
  const service = {
    root,
    lifecycleRuns: {},
    lifecycleTasks: new Map(),
    issueCleanupTasks: new Map(),
    store: { runs: [], connected: new Set(), event() {} },
    issueChats: { tasks: new Map(), active: new Map(), scheduler: { view: () => ({ entries: [] }) }, release() {} },
    ownServer() {},
    guard() {},
  };
  initializeProjectLifecycle(service, readProjectSettings(root).lifecycle);
  const executor = createFlowExecutor(service, { createConnection: () => agent(id, reviewed) });
  const issue = {
    id,
    title: 'Change application',
    content: 'Update app.txt',
    issueNumber: ['first', 'second', 'concurrent'].indexOf(id) + 1,
  };
  const attempt = { id: 'work-' + id, status: 'running', details: [] };
  let workspace;
  try {
    const worked = await executor.run({
      issue,
      attempt,
      block: {
        id: 'block-work',
        kind: 'work',
        skill: null,
        iterations: 1,
        edits: [],
        attempts: [attempt],
        prompt: issue.content,
      },
      flow: {
        issueId: id,
        type: 'feature',
        request: { goal: issue.title, proof: 'Output' },
        target: { branch: 'main', remote: 'origin', base: null },
        blocks: [],
      },
      input: { confirmed: true },
      onWorkspace: (value) => {
        workspace = value;
      },
    });
    const { checkout, base } = workspace;
    const { values } = worked.artifacts;
    assert.equal(values.candidateUncommitted, false);
    assert.equal(values.candidateCommit, head(checkout));
    assert.equal(values.candidateTree, git(checkout, 'rev-parse', 'HEAD^{tree}'));
    assert.equal(status(checkout), '');
    assert.equal(values.candidateBase, base);
    return workspace;
  } finally {
    executor.close();
  }
}

async function reconcile(workspace, candidate, home) {
  const { checkout } = workspace;
  const prior = head(checkout);
  git(checkout, 'merge', '--no-edit', 'origin/main');
  const updated = await checkCandidate(checkout, candidate.head, home);
  assert.notEqual(updated.head, prior);
  assert.ok(checkedEvidence(updated.summaries, candidate.head, updated.tree).length);
  assert.throws(() => checkedEvidence(candidate.summaries, candidate.head, updated.tree));
  assert.equal(git(checkout, 'diff', '--name-only', candidate.head, 'HEAD'), 'feature.txt');
  return { prior, head: updated.head, tree: updated.tree, verification: updated.summaries.map(evidence) };
}

async function divergent({ checkout }, candidate, home) {
  const changed = JSON.stringify({ install: 'touch unexpected', test: 'true' });
  writeFileSync(join(checkout, file), changed);
  git(checkout, 'commit', '-qam', 'different settings');
  assert.throws(() => git(checkout, 'merge', '--no-edit', 'origin/main'));
  assert.equal(git(checkout, 'show', ':2:' + file), changed);
  await assert.rejects(checkCandidate(checkout, candidate.head, home));
  assert.equal(existsSync(join(checkout, 'unexpected')), false);
}

function deliver(origin, { checkout, branch, base }, candidate) {
  git(checkout, 'push', 'origin', 'HEAD:refs/heads/' + branch);
  const diff = git(origin, 'diff', '--name-only', base, branch);
  assert.equal(diff, 'app.txt\n' + file);
  const pr = {
    id: 1,
    url: 'https://example.invalid/pr/1',
    repository: 'garden',
    source: branch,
    target: 'main',
    state: 'open',
  };
  const delivery = { ...pr, pr, candidate: candidate.head, targetRevision: base, tree: candidate.tree };
  const refs = { candidate: git(origin, 'rev-parse', branch), target: head(origin) };
  const observation = {
    ...refs,
    pr,
    mergeable: true,
    reviewsResolved: true,
    capability: { expectedHeadAndTarget: true },
    policy: { trusted: true, required: ['fixture'], source: 'fixture' },
    checks: [{ ...refs, name: 'fixture', state: 'success', tree: candidate.tree }],
  };
  assert.throws(() => requireMergeObservation(delivery, { ...observation, target: candidate.head }), /stale/);
  requireMergeObservation(delivery, observation);
  git(origin, 'update-ref', 'refs/heads/main', refs.candidate, refs.target);
  const tree = git(origin, 'rev-parse', 'HEAD^{tree}');
  assert.equal(head(origin), candidate.head);
  assert.equal(tree, candidate.tree);
  return { provider: 'simulated', diff, revision: head(origin), tree };
}

function evidence(path) {
  const { revision, snapshot_tree, input, status, gaps, checks } = readJson(path);
  return {
    revision,
    snapshot_tree,
    input,
    status,
    gaps,
    checks: checks.map(({ name, command, status, log }) => ({ name, command, status, output: text(log) })),
  };
}

for (const clone of [false, true])
  test((clone ? 'Clone' : 'Open') + ' a project and include settings in first Work', async (t) => {
    const { root, dir, origin, base, before } = repository(t, clone);
    const { home, preview, validation } = await onboard(t, dir, root, clone);
    assert.equal(head(origin), base);
    assert.equal(head(root), base);
    assert.equal(git(origin, 'branch', '--format=%(refname:short)'), 'main');
    const reviewed = preview.contents;
    t.diagnostic(JSON.stringify({ before, after: status(root), base, setup: evidence(validation.path) }));
    const first = await work(root, 'first', reviewed);
    assert.equal(status(root), before);
    assert.equal(first.base, base);
    const candidate = await checkCandidate(first.checkout, base, home);
    assert.ok(checkedEvidence(candidate.summaries, base, candidate.tree).length);
    const concurrent = await work(root, 'concurrent', reviewed);
    assert.equal(concurrent.base, base);
    const delivered = deliver(origin, first, candidate);
    git(root, 'fetch', 'origin');
    const { confirmProjectMerge } = await import('./factory-ui/import-delivery.mjs');
    confirmProjectMerge(root, delivered, {
      candidate: { commit: candidate.head, tree: candidate.tree },
      delivered: { commit: delivered.revision, tree: delivered.tree },
    });
    assert.equal(readJson(join(home, 'approved-operations.json')).pending, false);
    const reconciliation = clone
      ? await divergent(concurrent, candidate, home)
      : await reconcile(concurrent, candidate, home);
    assert.ok(checkedEvidence(candidate.summaries, base, candidate.tree).length);
    const next = await work(root, 'second', reviewed);
    assert.equal(next.base, candidate.head);
    assert.equal(git(next.checkout, 'diff', '--name-only', next.base, 'HEAD'), 'app.txt');
    assert.equal(status(root), before);
    assert.equal(head(root), base);
    const fresh = await registry(t, join(dir, 'new-installation'));
    const rediscovered = await fresh('import', { root: join(dir, 'fresh'), remote });
    assert.equal(rediscovered.settings.test, 'cat app.txt');
    assert.equal(rediscovered.contents, reviewed);
    assert.ok(!rediscovered.validation);
    const validated = await fresh('validate', { id: rediscovered.id, previewDigest: rediscovered.previewDigest });
    assert.equal(validated.validation.status, 'passed');
    assert.equal(validated.validation.revision, candidate.head);
    t.diagnostic(
      JSON.stringify({
        reviewed,
        digest: digest(reviewed),
        verification: candidate.summaries.map(evidence),
        delivered,
        reconciliation: reconciliation ?? 'conflict preserved',
        nextBase: next.base,
        fresh: evidence(validated.validation.path),
        after: status(root),
      })
    );
  });
