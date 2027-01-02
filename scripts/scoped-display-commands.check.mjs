import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { postgresFixture } from './factory-postgres-fixture.mjs';
import { createProjectStores } from './factory-ui/stores/project-stores.mjs';
import { openRecordStore } from './factory-ui/stores/providers.mjs';

test('scoped displays read ordered stop requests in one command SELECT', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'factory-commands-'));
  const cleanup = [() => rm(root, { recursive: true, force: true })];
  t.after(async () => {
    for (const close of cleanup) await close();
  });
  const connectionString = await postgresFixture(cleanup, root);
  const options = { root, projectId: 'display', runnerId: 'runner', issueStores: {} };
  const records = await openRecordStore({ id: 'coordination', kind: 'postgres', connectionString }, options);
  cleanup.unshift(() => records.close());
  const ids = Array.from({ length: 25 }, (_, i) => 'issue-' + i);
  const writes = ids.slice(1).flatMap((issueId) =>
    ['Z', 'a'].map((id) => ({
      key: 'commands/' + issueId + '/' + id,
      value: { issueId, id, status: 'requested' },
    }))
  );
  await records.commit({ operationId: 'seed', writes, expected: writes.map(({ key }) => ({ key, revision: null })) });
  const project = createProjectStores({ ...options, records });
  const fallback = createProjectStores({
    ...options,
    records: {
      readSnapshot: (read) => records.readSnapshot((reader) => read({ ...reader, listNamespaces: undefined })),
    },
  });
  const { mock } = t.mock.method(pg.Client.prototype, 'query');
  const commandReads = () =>
    mock.calls.filter(
      ({ arguments: [sql, args] }) =>
        sql.trimStart().startsWith('SELECT') && [args[2]].flat().some((key) => key.startsWith('commands/'))
    ).length;
  for (const size of [9, 15, 25]) {
    const issueIds = ids.slice(0, size).reverse();
    mock.resetCalls();
    const expected = await fallback.snapshot({ issueIds });
    assert.equal(commandReads(), size);
    assert.deepEqual(
      expected.commands.map((c) => c.issueId),
      issueIds.slice(0, -1).flatMap((id) => [id, id])
    );
    mock.resetCalls();
    const snapshot = await project.snapshot({ issueIds });
    assert.equal(commandReads(), 1);
    assert.deepEqual(snapshot.commands, expected.commands);
  }
});
