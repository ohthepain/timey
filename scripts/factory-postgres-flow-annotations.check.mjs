import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readPostgresCalls } from '../src/server/postgres-call-history.mjs';
import { postgresFixture } from './factory-postgres-fixture.mjs';
import { issueAnnotations } from './factory-ui/issue-annotations.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { openRecordStore } from './factory-ui/stores/providers.mjs';

test('opening the Flow sidebar batches annotations, incoming references, and memberships', async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'timey-postgres-flow-annotations-'));
  const cleanup = [() => rmSync(root, { recursive: true, force: true })];
  context.after(async () => {
    for (const close of cleanup) await close();
  });
  process.env.XDG_STATE_HOME = join(root, 'state');
  const connectionString = await postgresFixture(cleanup, root);
  const options = { root, projectId: 'flow-annotation-fixture' };
  const artifacts = await openArtifactStore({ id: 'files', kind: 'files' }, options);
  const records = await openRecordStore(
    { id: 'fixture', kind: 'postgres', connectionString },
    { ...options, artifacts }
  );
  cleanup.unshift(() => records.close());
  const coordination = createCoordination(records);
  const visible = ['selected', 'selected_combined', ...Array.from({ length: 244 }, (_, index) => 'issue-' + index)];
  const offscreen = 'selectedXcombined';
  const createdAt = '2026-01-01';
  const label = { issueId: visible[0], id: 'label', type: 'label', label: 'blocked', createdAt };
  const membership = {
    id: 'master',
    type: 'contains-sub-issue',
    issueId: visible[0],
    targetIssueId: visible[1],
    createdAt,
  };
  const reference = { id: 'reference', type: 'reference', issueId: offscreen, targetIssueId: visible[1], createdAt };
  const writes = [
    { key: 'issue-annotations/' + visible[0] + '/label', value: label },
    { key: 'issue-annotations/' + offscreen + '/label', value: { ...label, issueId: offscreen } },
    { key: 'issue-incoming/' + visible[1] + '/reference', value: reference },
    { key: 'catalog/' + visible[1], value: { membership } },
  ];
  await coordination.commit(
    'fixture',
    writes.map(({ key }) => ({ key, revision: null })),
    writes
  );
  const legacyView = {
    readSnapshot: (read) => records.readSnapshot(({ list, get }) => read({ list, get })),
  };
  const service = (records) => ({ root, projectStores: { coordination: createCoordination(records) } });
  const before = readPostgresCalls().reads;
  const old = await issueAnnotations(service(legacyView)).view(visible);
  const previous = readPostgresCalls().reads - before;
  const current = await issueAnnotations(service(records)).view(visible);
  const next = readPostgresCalls().reads - before - previous;
  assert.deepEqual(current, old);
  assert.deepEqual(current.records, [label]);
  assert.deepEqual(current.incoming.get(visible[1]), [reference, membership]);
  assert.equal(current.incoming.size, visible.length);
  context.diagnostic(`PostgreSQL reads for ${visible.length} visible issues: ${previous} → ${next}`);
  assert.equal(next, 2);
});
