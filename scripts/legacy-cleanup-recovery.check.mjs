import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renameSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gitFixture } from './git-fixture.mjs';
import { projectFlowFixture } from './project-flow-fixture.mjs';
import { digest, writeJson } from './factory-ui/common.mjs';
import { makeBlock } from './factory-ui/flow-store.mjs';
import { inspectFlowRecovery, resumeFlowRecovery } from './factory-ui/flow-fixer.mjs';

const issueId = '20261227T211037687-77c20e9633347aaf';
const attemptId = 'a942b441-f572-4d4e-8ddd-9ed07a135b80';
const operationId = 'finish-' + attemptId;
const branch = 'issue-528';

function workspaceReceipt(checkout, revision, closure) {
  const id = 'workspace-' + digest(checkout).slice(0, 16);
  const item = {
    id,
    kind: 'workspace',
    issueId,
    name: checkout,
    canonicalPath: checkout,
    branch,
    revision,
    chatThreadIds: [],
    chats: [],
    estimatedBytes: null,
    sizeStatus: 'pending',
    state: 'present',
    eligible: true,
    defaultSelected: false,
    reason: null,
  };
  return {
    version: 1,
    issueId,
    closure,
    resolution: 'fixed',
    selected: [id],
    selectedResources: [item],
    preview: { issueId, resources: [item] },
    status: 'complete',
    created: '2026-12-28T05:39:47.200Z',
    updated: '2026-12-28T05:39:48.000Z',
    results: [
      {
        id,
        kind: 'workspace',
        name: checkout,
        status: 'complete',
        reason: 'Issue workspace removed.',
        at: '2026-12-28T05:39:47.900Z',
      },
    ],
  };
}

async function fixture(t) {
  const repo = gitFixture(t, 'legacy-cleanup-');
  const root = realpathSync(repo.root);
  const { git } = repo;
  git('commit', '--allow-empty', '-qm', 'Fixture');
  git('branch', branch);
  const revision = git('rev-parse', branch);
  const checkout = join(root, '.issues/issue-work', issueId);
  git('worktree', 'add', checkout, branch);
  git('worktree', 'remove', checkout);
  const { flows, project, service, issues } = await projectFlowFixture(t, assert.fail, 'files', undefined, {
    root,
    git,
    issue: { id: issueId },
  });
  const current = await project.readIssueReport(issueId);
  const report = current.report.replace(
    'state: backlog',
    'state: closed\nclosure:\n  reason: fixed\n  at: 2026-12-28T05:30:31.853Z'
  );
  await issues.commit({
    issueId,
    report,
    location: current.location,
    expectedRevision: current.revision,
    operationId: 'closed',
  });
  await project.refresh();
  const issue = flows.selected(issueId);
  assert.ok(issue.closed);
  const flow = flows.read(issue);
  const block = makeBlock('cleanup', ['close']);
  flow.blocks.push(block);
  flow.workspace = { checkout, branch };
  flow.closing = { id: 'closure', resolution: 'fixed', branches: [], startedAt: issue.closure.at };
  const saved = await flows.store.save(flow, flow.revision);
  const attempt = {
    id: attemptId,
    kind: 'cleanup',
    closureId: flow.closing.id,
    status: 'running',
    startedAt: '2026-12-28T05:39:47.081Z',
    details: [],
    evidence: [],
    output: '',
  };
  const { owner } = await project.beginAttempt({
    issueId,
    blockId: block.id,
    attempt,
    expectedRevision: saved.revision,
    flow: saved,
    purpose: 'closure',
    operationId: 'attempt-' + attemptId,
  });
  const assignment = {
    id: 'repair',
    issueId,
    blocker: { blockId: block.id, blockKind: block.kind, attemptId, code: 'FLOW_STALLED' },
  };
  service.serverControl = { allow() {} };
  service.fixer = { isHeld: () => false, isIssueHeld: () => false };
  const resume = t.mock.method(flows, 'resumeClosure', () => {});
  const path = join(root, '.issues/factory-ui/flow-evidence', attemptId, 'result.json');
  const cleanup = join(root, '.issues/factory-ui/cleanup', issueId + '.json');
  const record = workspaceReceipt(checkout, revision, issue.closure);
  for (const file of [path, cleanup]) {
    mkdirSync(dirname(file), { recursive: true });
    writeJson(file, record);
  }
  const inspect = () => inspectFlowRecovery(flows, assignment);
  const before = await inspect();
  assert.equal(before.status, 'retryable', before.reason);
  return {
    project,
    git,
    checkout,
    revision,
    record,
    owner,
    path,
    cleanup,
    flows,
    inspect,
    resume,
    recover: () => resumeFlowRecovery(flows, assignment, before),
  };
}

test('#528 confirms the original Cleanup once and preserves its branch', async (t) => {
  const { project, git, revision, record, path, cleanup, recover, resume, checkout } = await fixture(t);
  const trace = join(dirname(path), 'git.log');
  const previous = process.env.GIT_TRACE;
  process.env.GIT_TRACE = trace;
  t.after(() => {
    if (previous === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = previous;
  });
  const sha256 = digest(readFileSync(path));
  assert.equal(digest(readFileSync(cleanup)), sha256);
  t.diagnostic('Disposable receipt pair SHA-256 ' + sha256);
  assert.deepEqual(await recover(), { status: 'confirmed', operationId, attemptId });
  const { flow } = await project.readIssue(issueId);
  const attempts = flow.blocks.at(-1).attempts;
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].id, attemptId);
  assert.equal(attempts[0].status, 'completed');
  assert.deepEqual(attempts[0].result, record);
  assert.equal(attempts[0].evidence[0].sha256, sha256);
  assert.equal(await project.coordination.get('claims/' + issueId), null);
  assert.equal(resume.mock.callCount(), 1);
  await recover();
  assert.deepEqual((await project.readIssue(issueId)).flow, flow);
  assert.equal(git('rev-parse', branch), revision);
  assert.ok(!git('worktree', 'list', '--porcelain').includes(checkout));
  const commands = readFileSync(trace, 'utf8');
  assert.match(commands, /worktree list/);
  assert.doesNotMatch(commands, /worktree (remove|prune)|branch -[dD]|update-ref -d/);
  assert.equal(digest(readFileSync(cleanup)), sha256);
});

const changes = {
  'mismatched receipts': ({ path }) => writeFileSync(path, '\n', { flag: 'a' }),
  'changed closure': ({ record }) => (record.closure.at = '2026-12-27T01:00:00Z'),
  'changed selection': ({ record }) => record.selected.push('local-branch'),
  'incomplete result': ({ record }) => (record.results[0].status = 'checking'),
  'recreated workspace': ({ checkout }) => mkdirSync(checkout),
  'stale Git registration': ({ git, checkout }) => {
    git('worktree', 'add', checkout, branch);
    renameSync(checkout, checkout + '-moved');
  },
  'a conflicting saved effect': ({ project }) => {
    const key = 'attempt-effects/' + attemptId;
    return project.coordination.commit(
      'effect',
      [{ key, revision: null }],
      [{ key, value: { identity: 'different' } }]
    );
  },
  'a changed report closure': async ({ project }) => {
    const current = await project.readIssueReport(issueId);
    await project.issueStore(current.storeId).commit({
      issueId,
      location: current.location,
      expectedRevision: current.revision,
      operationId: 'reclosed',
      report: current.report.replace('05:30:31', '05:30:32'),
    });
  },
  'wrong issue': ({ record }) => (record.issueId = 'other'),
  'changed claim': async ({ project, owner }) => {
    const key = 'claims/' + issueId;
    const claim = await project.coordination.get(key);
    await project.coordination.commit(
      'replace',
      [{ key, revision: claim.revision }],
      [{ key, value: { ...owner, token: 'replacement' } }]
    );
  },
  Pause: ({ flows }) => flows.autoplay.set(issueId, { userPaused: true }),
  Stop: ({ project, owner }) =>
    project.requestStop({ issueId, attemptId, ownerToken: owner.token, operationId: 'stop-cleanup' }),
};
for (const [name, change] of Object.entries(changes)) {
  test('#528 refuses recovery after ' + name, async (t) => {
    const f = await fixture(t);
    const original = structuredClone(f.record);
    await change(f);
    if (JSON.stringify(original) !== JSON.stringify(f.record)) {
      writeJson(f.path, f.record);
      writeJson(f.cleanup, f.record);
    }
    assert.notEqual((await f.inspect()).status, 'retryable');
    await f.recover();
    assert.equal(await f.project.coordination.get('operations/' + operationId), null);
    assert.equal((await f.project.readIssue(issueId)).flow.blocks.at(-1).attempts[0].status, 'running');
    assert.equal(f.resume.mock.callCount(), 0);
    assert.equal(f.git('rev-parse', branch), f.revision);
  });
}
