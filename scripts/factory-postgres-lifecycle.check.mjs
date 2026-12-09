import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { readPostgresCalls, resetPostgresCalls } from '../src/server/postgres-call-history.mjs';
import { postgresFixture } from './factory-postgres-fixture.mjs';
import { resumeBossRequests } from './factory-ui/boss-chat.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { createProjectStores } from './factory-ui/stores/project-stores.mjs';
import { openIssueStore, openRecordStore } from './factory-ui/stores/providers.mjs';

test('PostgreSQL query counts through issue admission, checkpoints, and completion', async (context) => {
  const output = mkdtempSync(join(tmpdir(), 'timey-postgres-lifecycle-'));
  const cleanup = [() => rmSync(output, { recursive: true, force: true })];
  context.after(async () => {
    for (const close of cleanup) await close();
  });
  process.env.XDG_STATE_HOME = join(output, 'state');
  const connectionString = await postgresFixture(cleanup, output);
  const options = { root: output, projectId: 'lifecycle' };
  const artifacts = await openArtifactStore({ id: 'files', kind: 'files' }, options);
  const config = {
    id: 'lifecycle',
    kind: 'postgres',
    connectionString,
    userEnv: 'FACTORY_LIFECYCLE_FIXTURE_USER',
    passwordEnv: 'FACTORY_LIFECYCLE_FIXTURE_PASSWORD',
  };
  const records = await openRecordStore(config, { ...options, artifacts });
  cleanup.unshift(() => records.close());
  const issueStore = await openIssueStore(config, { ...options, artifacts });
  cleanup.unshift(() => issueStore.close());
  const project = createProjectStores({ ...options, records, artifacts, issueStores: { lifecycle: issueStore } });
  const id = '20261208-lifecycle';
  await project.importIssue({
    id,
    number: 1,
    report: `---\nid: ${id}\ntitle: Query count\nstate: backlog\n---\nWork.\n`,
    flow: { version: 1, issueId: id, revision: 1, blocks: [{ id: 'work', kind: 'work', attempts: [], after: [] }] },
    storeId: config.id,
    operationId: 'import',
  });
  // Match the retained Boss history observed on the affected Factory.
  const db = new pg.Client({ connectionString });
  await db.connect();
  try {
    await db.query(
      `INSERT INTO factory.store_records(project_id,store_id,key,revision,value)
       SELECT $1,$2,'boss/messages/'||i,'fixture',
         '{"encoding":"json","value":{"type":"status-request","outcome":{"summary":"Previously answered"}}}'::jsonb
       FROM generate_series(1,858) AS i`,
      [options.projectId, config.id]
    );
  } finally {
    await db.end();
  }
  const counts = {};
  const measure = async (phase, run) => {
    resetPostgresCalls();
    const result = await run();
    const { reads, writes, unavailable } = readPostgresCalls();
    assert.equal(unavailable, undefined);
    counts[phase] = { reads, writes };
    return result;
  };
  const attempt = { id: 'attempt', output: '' };
  const { owner, flow } = await measure('start', async () => {
    await resumeBossRequests(project.coordination);
    return project.beginAttempt({ issueId: id, blockId: 'work', attempt, expectedRevision: 1, operationId: 'start' });
  });
  await measure('run', async () => {
    for (let tick = 1; tick <= 36; tick++) {
      project.recordProgress(owner, { kind: 'output', text: 'Work in progress.' });
      assert.deepEqual(await project.commands(owner), []);
      if (tick % 3 === 0) await resumeBossRequests(project.coordination);
    }
    await project.flushProgress(owner);
    flow.blocks[0].attempts[0].output = 'Work in progress.';
    await project.saveFlow({ issueId: id, flow, owner, expectedRevision: flow.revision, operationId: 'checkpoint' });
  });
  const completed = await measure('finish', async () => {
    await resumeBossRequests(project.coordination);
    project.recordProgress(owner, { kind: 'output', text: 'Work finished.' });
    await project.flushProgress(owner, { drain: true });
    await project.flushProgress(owner);
    assert.deepEqual(await project.commands(owner), []);
    return project.finishAttempt(owner, { operationId: 'finish', result: { status: 'completed', output: 'Done' } });
  });
  assert.equal(completed.blocks[0].attempts[0].output, 'Done');
  assert.equal((await project.readIssue(id)).flow.blocks[0].attempts[0].status, 'completed');
  assert.equal(await records.get('claims/' + id), null);
  const progress = await records.get(`progress/${id}/${attempt.id}`);
  assert.equal(progress.value.sequence, 37);
  assert.equal(progress.value.chunks.length, 2);
  context.diagnostic(JSON.stringify(counts));
  const phases = Object.values(counts);
  assert.ok(phases.reduce((total, { reads }) => total + reads, 0) <= 180, 'At most 20% of the 900 baseline reads');
  assert.ok(phases.reduce((total, { writes }) => total + writes, 0) <= 11, 'At most 20% of the 57 baseline writes');
});
