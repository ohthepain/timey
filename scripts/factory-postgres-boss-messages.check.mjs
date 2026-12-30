import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { readPostgresCalls } from '../src/server/postgres-call-history.mjs';
import { postgresFixture } from './factory-postgres-fixture.mjs';
import { discussChatIndex } from './factory-ui/project-discuss.mjs';
import { bossMessages } from './factory-ui/boss-chat.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { openRecordStore } from './factory-ui/stores/providers.mjs';

test('Boss polling reads matching messages without paging the history', async (context) => {
  const output = mkdtempSync(join(tmpdir(), 'timey-postgres-boss-messages-'));
  const cleanup = [() => rmSync(output, { recursive: true, force: true })];
  context.after(async () => {
    for (const close of cleanup) await close();
  });
  process.env.XDG_STATE_HOME = join(output, 'state');
  const connectionString = await postgresFixture(cleanup, output);
  const projectId = 'boss-message-fixture';
  const storeId = 'fixture';
  const options = { root: output, projectId };
  const artifacts = await openArtifactStore({ id: 'files', kind: 'files' }, options);
  const records = await openRecordStore({ id: storeId, kind: 'postgres', connectionString }, { ...options, artifacts });
  cleanup.unshift(() => records.close());
  const db = new pg.Client({ connectionString });
  await db.connect();
  cleanup.unshift(() => db.end());
  await db.query(
    `INSERT INTO factory.store_records(project_id,store_id,key,revision,value)
     SELECT $1,$2,'boss/messages/'||i,'fixture',jsonb_build_object('encoding','json','value',
       jsonb_build_object('id',i::text, 'type','status-request',
         'scope',jsonb_build_object('issueId',CASE WHEN i IN (1,2) THEN 'selected' ELSE 'other' END),
         'message',jsonb_build_object('createdAt','2026-01-01'),
         'outcome',CASE WHEN i=1 THEN NULL ELSE '{"status":"reported"}'::jsonb END))
     FROM generate_series(1,857) AS i`,
    [projectId, storeId]
  );
  const retained = {
    id: '858',
    type: 'status-request',
    scope: { issueId: 'selected' },
    message: { createdAt: '2026-01-01' },
  };
  const ref = await artifacts.put({ body: Buffer.from(JSON.stringify(retained)), mediaType: 'application/json' });
  await db.query(
    "INSERT INTO factory.store_records(project_id,store_id,key,revision,value) VALUES($1,$2,'boss/messages/858','fixture',$3)",
    [projectId, storeId, { encoding: 'artifact', ref }]
  );
  const store = createCoordination(records);
  const legacyView = { list: store.list.bind(store) };
  const scope = { kind: 'issue', issueId: 'selected' };
  const before = readPostgresCalls().reads;
  const previous = await bossMessages(legacyView, scope);
  const oldReads = readPostgresCalls().reads - before;
  const next = await bossMessages(store, scope);
  const newReads = readPostgresCalls().reads - before - oldReads;
  assert.deepEqual(next, previous);
  assert.deepEqual(
    next.map(({ id }) => id),
    ['1', '2', '858']
  );
  assert.equal((await bossMessages(store)).length, 858);
  assert.deepEqual(
    (await store.listBossMessages({ pendingStatus: true })).map(({ value }) => value.id),
    ['1', '858']
  );
  const discuss = {
    directory: join(output, 'chats'),
    options: {},
    service: { projectStores: { coordination: store } },
  };
  const inbox = () => discussChatIndex(discuss);
  const list = context.mock.method(store, 'listBossMessages');
  await inbox();
  await inbox();
  assert.equal(list.mock.callCount(), 1);
  await db.query(
    `UPDATE factory.store_records SET revision='changed',
      value=jsonb_set(value,'{value}', $3::jsonb)
      WHERE project_id=$1 AND store_id=$2 AND key='boss/messages/1'`,
    [
      projectId,
      storeId,
      {
        id: '1',
        type: 'reply',
        scope: { issueId: 'new' },
        message: { id: 'question', createdAt: '2026-02-01', role: 'assistant', status: 'completed', needsInput: true },
      },
    ]
  );
  assert.equal((await inbox()).find((row) => row.kind === 'boss').input.id, 'question');
  assert.equal(list.mock.callCount(), 2);
  assert.equal(oldReads, 55);
  assert.equal(newReads, 1);
  context.diagnostic(`Boss addressed-message reads for 858 retained messages: ${oldReads} before, ${newReads} after`);
});
