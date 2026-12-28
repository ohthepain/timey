import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { gitFixture, configureFixtureBranch } from './git-fixture.mjs';
import { committedChild } from './group-contribution-fixture.mjs';
import { ensureProjectStores, closeProjectStores } from './factory-ui/stores/runtime.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { groupingStatus, openGrouping } from './factory-ui/group-reservation.mjs';
import { recoverGrouping, preservedHistory } from './factory-ui/group-recovery.mjs';

async function runner(t, { root, git }, remote) {
  git('remote', 'add', 'metadata', remote);
  mkdirSync(join(root, '.issues'), { recursive: true });
  writeFileSync(
    join(root, '.issues/stores.json'),
    JSON.stringify({
      version: 2,
      mode: 'remote',
      projectId: 'group-runner',
      coordination: 'metadata',
      artifacts: 'metadata',
      profileDefault: 'files',
      profiles: [{ id: 'files', label: 'Standard', issueStore: 'metadata', artifactStore: 'metadata' }],
      stores: [{ id: 'metadata', kind: 'git', label: 'Metadata', remote: 'metadata', branch: 'records' }],
    })
  );
  const service = {
    root,
    lifecycleRuns: {},
    lifecycleTasks: new Map(),
    store: { runs: [], connected: new Set() },
    issueChats: { active: new Map() },
    ownServer() {},
  };
  await ensureProjectStores(service, { fresh: true });
  const flows = createIssueFlows(service, {
    observer: {
      async observe() {
        return {};
      },
    },
    executor: {
      run() {
        assert.fail('Master must remain idle');
      },
      close() {},
    },
  });
  service.flows = flows;
  t.after(async () => {
    flows.close();
    await closeProjectStores(service);
  });
  return flows;
}
async function startChild(flows, folder, description) {
  const { issue, flow } = await flows.action({
    action: 'capture',
    folder,
    description,
    requestId: randomUUID(),
    storageProfile: 'files',
  });
  const child = committedChild(flows, issue.id);
  flow.workspace = child.flow.workspace;
  flow.workspaceRunnerId = flows.service.projectStores.runnerId;
  flow.blocks
    .find((b) => b.kind === 'work')
    .attempts.push({ id: randomUUID(), startedAt: new Date().toISOString(), ...child.flow.blocks[0].attempts[0] });
  assert.equal(flow.sourceCheckpoint, undefined);
  await flows.store.save(flow, flow.revision);
  return issue.id;
}
function interruption(flows, stage) {
  flows.groupingBoundary = (name) => {
    if (name === stage) throw Error('Interrupt ' + name);
  };
}

async function race(t, a, b, id) {
  const status = await groupingStatus(a, id);
  const stale = await openGrouping(a, status.operationId);
  const attempts = await Promise.all([a, b].map((flows) => openGrouping(flows, status.operationId)));
  const results = await Promise.allSettled(attempts.map((session) => session.take(status.token, 'retry')));
  t.diagnostic(JSON.stringify(results.map((r) => r.status)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  await assert.rejects(stale.guard(), /ownership changed/);
  return groupingStatus(b, id);
}
test('A replacement runner reconstructs blocked Work and finishes the same master after losing the original runner', async (t) => {
  const remote = gitFixture(t, 'shared-group-records-');
  const first = gitFixture(t, 'group-source-');
  const replacement = gitFixture(t, 'group-replacement-');
  configureFixtureBranch(first.root);
  writeFileSync(join(first.root, '.gitignore'), '.issues/\n');
  first.git('add', '.');
  first.git('commit', '-qm', 'Shared source');
  first.git('branch', '-M', 'dev');
  replacement.git('fetch', first.root, 'dev');
  replacement.git('switch', '-c', 'dev', 'FETCH_HEAD');
  const a = await runner(t, first, remote.root);
  const folder = 'Inbox';
  const ids = [];
  for (const name of ['Library', 'Preview']) ids.push(await startChild(a, folder, name));
  const preview = await a.action({ action: 'folder-group-preview', issueIds: ids, folder });
  assert.deepEqual(
    preview.preservation.children.flatMap((c) => c.blockers),
    []
  );
  const requestId = randomUUID();
  interruption(a, 'rewound');
  await assert.rejects(
    a.action({
      action: 'folder-group-create',
      previewId: preview.id,
      requestId,
      wording: preview.wording,
      confirmedRewinds: preview.rewinds,
    }),
    /Interrupt rewound/
  );
  const reservation = await openGrouping(a, requestId);
  const manifests = await reservation.manifests();
  assert.equal(manifests.length, 2);
  const b = await runner(t, replacement, remote.root);
  assert.notEqual(a.service.projectStores.runnerId, b.service.projectStores.runnerId);
  const current = await race(t, a, b, ids[0]);
  for (const { head } of manifests) assert.throws(() => replacement.git('cat-file', '-e', head));
  const offline = join(remote.root, 'offline');
  renameSync(first.root, offline);
  assert.equal(existsSync(first.root), false);
  interruption(b, 'created');
  await assert.rejects(recoverGrouping(b, { ...current, recovery: 'retry' }), /Interrupt created/);
  b.groupingBoundary = undefined;
  const result = await recoverGrouping(b, { ...(await groupingStatus(b, ids[0])), recovery: 'retry' });
  assert.equal(result.issue.id, reservation.op.receipt.id);
  assert.deepEqual(
    result.grouping.children.map((c) => c.id),
    ids
  );
  assert.equal(result.flow.pendingGroupingCleanup.length, 1);
  assert.equal(await groupingStatus(b, ids[0]), null);
  for (const { id, head, tree, evidence } of manifests) {
    assert.equal(replacement.git('rev-parse', head + '^{tree}'), tree);
    const path = evidence.files.find((f) => f.path.endsWith('run.log')).path;
    const { base64 } = await preservedHistory(b, { masterId: result.issue.id, childId: id, path });
    assert.equal(Buffer.from(base64, 'base64').toString(), 'Shared test log');
  }
  t.diagnostic(JSON.stringify({ master: result.issue.id, pending: result.flow.pendingGroupingCleanup, manifests }));
});
