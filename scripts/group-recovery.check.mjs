import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { fixture } from './grouping-fixture.mjs';
import { committedChild } from './group-contribution-fixture.mjs';
import { openGrouping } from './factory-ui/group-reservation.mjs';

async function scenario(t, multiple) {
  const f = fixture(t);
  writeFileSync(join(f.root, '.gitignore'), '.issues/\n');
  f.git('add', '.gitignore');
  f.git('commit', '-qm', 'Ignore disposable evidence');
  const flows = f.newFlows(),
    folder = 'Editor';
  await flows.action({ action: 'create-folder', name: folder });
  const ids = [],
    originals = [];
  for (const name of ['Save edits', 'Report failures', 'Preserve cursor'].slice(0, multiple ? 3 : 2)) {
    const { issue, flow } = await flows.action({
      action: 'capture',
      requestId: randomUUID(),
      description: name,
      folder,
    });
    ids.push(issue.id);
    if (name === 'Report failures') continue;
    const { workspace, blocks } = committedChild(flows, issue.id).flow;
    const proof = join(workspace.checkout, '.issues/evidence/proof.json');
    writeFileSync(proof, '{"passed":true}');
    flow.blocks
      .find((b) => b.kind === 'work')
      .attempts.push({ ...blocks[0].attempts[0], id: randomUUID(), startedAt: new Date().toISOString(), proof });
    await flows.store.save({ ...flow, workspace }, flow.revision);
    originals.push({ id: issue.id, workspace, proof, head: f.git('rev-parse', workspace.branch) });
  }
  const preview = await flows.action({ action: 'folder-group-preview', folder, issueIds: ids });
  assert.deepEqual(
    preview.preservation.children.flatMap((c) => c.blockers),
    []
  );
  const create = {
    action: 'folder-group-create',
    previewId: preview.id,
    wording: preview.wording,
    requestId: randomUUID(),
    confirmedRewinds: preview.rewinds,
  };
  return { ...f, flows, ids, originals, create };
}

async function interrupt(t, stage, multiple) {
  const f = await scenario(t, multiple);
  const { flows, create, ids } = f;
  flows.groupingBoundary = (name) => {
    if (name === stage) throw Error('crash at ' + name);
  };
  await assert.rejects(flows.action(create), new RegExp('crash at ' + stage));
  const { op } = await openGrouping(flows, create.requestId);
  assert.ok(existsSync(join(flows.store.directory, 'captures', create.requestId + '.json')));
  unlinkSync(join(flows.groups.previews, create.previewId + '.json'));
  const next = f.newFlows();
  const status = await next.action({ action: 'folder-group-status', childId: ids[0] });
  assert.match(status.error, /crash at/);
  await assert.rejects(next.action({ action: 'discard-work', issueId: ids[0] }), /grouping/);
  t.diagnostic(JSON.stringify({ stage, masterId: op.receipt.id, children: status.children, originals: f.originals }));
  return {
    ...f,
    next,
    masterId: op.receipt.id,
    recover: (recovery) =>
      next.action({ action: 'folder-group-recover', operationId: status.operationId, token: status.token, recovery }),
  };
}

async function checkRetry(t, stage) {
  const { next, ids, masterId, originals, recover, git } = await interrupt(t, stage, stage !== 'before-master');
  const master = await recover('retry');
  assert.equal(master.issue.id, masterId);
  assert.equal(next.issues().filter((i) => i.issue_group).length, 1);
  for (const id of ids) assert.equal(next.groups.masterId(id), masterId);
  assert.deepEqual(
    master.flow.blocks.flatMap((b) => b.attempts),
    []
  );
  const history = await next.action({ action: 'folder-group-history', masterId });
  assert.deepEqual(
    history.map((h) => h.head),
    originals.map((o) => o.head)
  );
  for (const { id, head, workspace, proof } of originals) {
    const flow = next.read(next.selected(id));
    assert.equal(flow.revision, 4);
    assert.equal(readFileSync(proof, 'utf8'), '{"passed":true}');
    assert.equal(git('rev-parse', workspace.branch), head);
    const manifest = master.flow.preservedContributions.find((m) => m.id === id);
    assert.equal(git('rev-parse', manifest.ref), head);
    assert.equal(git('rev-parse', head + '^{tree}'), manifest.tree);
    const file = await next.action({ action: 'folder-group-history', masterId, childId: id, path: proof });
    assert.equal(Buffer.from(file.base64, 'base64').toString(), '{"passed":true}');
    t.diagnostic(JSON.stringify(manifest));
  }
}
for (const stage of [
  'intent',
  'preserved',
  'verified',
  'after-reset',
  'rewound',
  'before-master',
  'created',
  'transferred',
  'attached',
]) {
  test('Retry from ' + stage + ' after restart and preview expiry', (t) => checkRetry(t, stage));
  test('Restore from ' + stage + ' after restart and preview expiry', async (t) => {
    const { recover, next, ids, originals, git } = await interrupt(t, stage, true);
    await recover('restore');
    for (const id of ids) assert.equal(next.groups.masterId(id), null);
    for (const { id, workspace, head, proof } of originals) {
      assert.equal(git('rev-parse', workspace.branch), head);
      assert.equal(readFileSync(proof, 'utf8'), '{"passed":true}');
      assert.equal(
        next
          .read(next.selected(id))
          .blocks.flatMap((b) => b.attempts)
          .at(-1).status,
        'blocked'
      );
    }
  });
}

test('New edits after review prevent every rewind and require a fresh preview', async (t) => {
  const { flows, create, originals, git } = await scenario(t, true);
  const { checkout } = originals[1].workspace;
  writeFileSync(join(checkout, 'later.txt'), 'new work');
  await assert.rejects(flows.action(create), /untracked/);
  for (const original of originals) {
    assert.equal(git('rev-parse', original.workspace.branch), original.head);
    assert.ok(existsSync(original.proof));
  }
  const status = await flows.action({ action: 'folder-group-status', childId: originals[0].id });
  await flows.action({ action: 'folder-group-recover', ...status, recovery: 'restore' });
  assert.equal(readFileSync(join(checkout, 'later.txt'), 'utf8'), 'new work');
});

test('A changed head and missing retained bundle cannot trigger destructive fallback', async (t) => {
  const { flows, create, originals, git } = await scenario(t, false);
  const { workspace, proof, id } = originals[0];
  git('-C', workspace.checkout, 'commit', '--allow-empty', '-qm', 'New commit');
  await assert.rejects(flows.action(create), /changed/);
  assert.equal(git('-C', workspace.checkout, 'log', '-1', '--format=%s'), 'New commit');
  assert.ok(existsSync(proof));
  const status = await flows.action({ action: 'folder-group-status', childId: id });
  await flows.action({ action: 'folder-group-recover', ...status, recovery: 'restore' });
  const f = await interrupt(t, 'verified', false);
  const session = await openGrouping(f.next, f.create.requestId);
  const [manifest] = await session.manifests();
  unlinkSync(join(f.root, '.issues/store-artifacts/grouping/local', manifest.checkpoint.artifact.sha256));
  await assert.rejects(f.recover('retry'), /could not be reconstructed/);
  assert.ok(existsSync(f.originals[0].proof));
  assert.equal(f.git('rev-parse', manifest.branch), manifest.head);
});

test('Restoration resumes without repeating branches or reviving approvals', async (t) => {
  const { next, recover, ids, originals, newFlows } = await interrupt(t, 'attached', true);
  next.groupingBoundary = (name) => {
    if (name === 'restored-child') throw Error('restart restore');
  };
  await assert.rejects(recover('restore'), /restart restore/);
  const last = newFlows();
  const status = await last.action({ action: 'folder-group-status', childId: ids[0] });
  assert.equal(status.canRetry, false);
  await last.action({ action: 'folder-group-recover', ...status, recovery: 'restore' });
  for (const { id } of originals) {
    const flow = last.read(last.selected(id));
    assert.ok(flow.blocks.flatMap((b) => b.attempts).at(-1).invalidatedAt);
    assert.equal(last.groups.masterId(id), null);
  }
});

test('A foreign runner cannot recover local records and concurrent reservations cannot split a group', async (t) => {
  const { flows, create, ids } = await scenario(t, false);
  const ready = Promise.withResolvers(),
    release = Promise.withResolvers();
  flows.groupingBoundary = async (name) => {
    if (name !== 'intent') return;
    ready.resolve();
    await release.promise;
    throw Error('interrupted');
  };
  const pending = assert.rejects(flows.action(create), /interrupted/);
  await ready.promise;
  try {
    await assert.rejects(flows.action({ ...create, requestId: randomUUID() }), /conflict|changed|revision|claim/i);
    const session = await openGrouping(flows, create.requestId);
    session.store.runnerId = 'replacement';
    await assert.rejects(session.take(session.op.token, 'retry'), /original runner/);
    for (const childId of ids)
      assert.equal((await flows.action({ action: 'folder-group-status', childId })).operationId, create.requestId);
  } finally {
    release.resolve();
    await pending;
  }
});
