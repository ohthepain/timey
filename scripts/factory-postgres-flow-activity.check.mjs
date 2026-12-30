import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { postgresFixture } from './factory-postgres-fixture.mjs';
import { openRecordStore, openIssueStore } from './factory-ui/stores/providers.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { createProjectStores } from './factory-ui/stores/project-stores.mjs';
import { bossRunQueue, bossRunKey } from './factory-ui/boss-run-queue.mjs';
import { readActivityQueue } from './factory-ui/issue-activity.mjs';
import { completedCandidates } from './factory-ui/delivery-observations.mjs';
import { writeProjectGitSettings } from './factory-ui/project-git-settings.mjs';
import { membershipKey } from './factory-ui/issue-memberships.mjs';

const scope = { repository: 'fixture/project', branch: 'main' };
const claim = { issueId: 'q1', runnerId: 'remote', attemptId: 'publish', token: 'fixture' };
const ids = Array.from({ length: 8 }, (_, i) => 'q' + i);
const endedAt = '2026-12-01T01:00:00.000Z';
const membership = { targetIssueId: 'q1', position: 0, issueId: 'q0' };
function history(issueId) {
  return {
    issueId,
    revision: 1,
    target: { ...scope, remote: 'origin' },
    blocks: [
      {
        kind: 'work',
        id: 'work',
        attempts: [
          { id: 'old', status: 'failed', summary: 'x'.repeat(1024 * 1024) },
          { id: 'done', status: 'completed', endedAt },
        ],
      },
      {
        kind: 'publish',
        id: 'publish',
        attempts: ['q1', 'q4'].includes(issueId) ? [{ id: 'publish', status: 'running' }] : [],
      },
      { kind: 'merge', id: 'merge', attempts: [] },
    ],
    ...(issueId === 'q2' && { workspace: { pr: 42 } }),
    ...(issueId === 'q3' && {
      retiredBlocks: [
        { kind: 'merge', attempts: [{ id: 'merged', status: 'completed', result: { pr: 42, revision: 'done' } }] },
      ],
    }),
  };
}
async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'flow-activity-'));
  const cleanup = [() => rmSync(root, { recursive: true, force: true })];
  t.after(async () => {
    for (const close of cleanup) await close();
  });
  const connectionString = await postgresFixture(cleanup, root);
  const config = { id: 'fixture', kind: 'postgres', connectionString };
  const options = { root, projectId: 'queue' };
  const artifacts = await openArtifactStore({ id: 'files', kind: 'files' }, options);
  const records = await openRecordStore(config, { ...options, artifacts });
  const reports = await openIssueStore({ ...config, id: 'reports' }, { ...options, artifacts });
  cleanup.unshift(
    () => records.close(),
    () => reports.close()
  );
  const projectStores = createProjectStores({ ...options, records, artifacts, issueStores: { reports } });
  writeProjectGitSettings(root, { provider: 'github', repository: scope.repository, remote: 'origin' });
  const writes = [
    { key: 'claims/q1', value: claim },
    { key: bossRunKey, value: { entries: [{ issueId: 'q1', owner: claim, state: 'queued' }] } },
    { key: membershipKey('q0'), value: { memberships: [membership] } },
  ];
  for (const [i, id] of [...ids, 'writer', 'other'].entries()) {
    const report = id === 'q0' ? '---\nissue_group:\n  sequential: true\n---\n' : '---\nstate: backlog\n---\n';
    await reports.commit({
      issueId: id,
      operationId: 'create-' + id,
      expectedRevision: null,
      report,
      location: 'open',
    });
    writes.push(
      { key: 'catalog/' + id, value: { id, state: 'active', number: i + 1, storeId: 'reports' } },
      { key: 'flows/' + id, value: ids.includes(id) ? history(id) : { issueId: id, revision: 1, blocks: [] } }
    );
  }
  await records.commit({ operationId: 'seed', writes, expected: writes.map(({ key }) => ({ key, revision: null })) });
  return { root, projectStores, artifacts, connectionString };
}

function trace(t, artifacts) {
  let bytes = 0;
  let postgresBytes = 0;
  const checkouts = [];
  const starts = new Map();
  const emit = pg.Pool.prototype.emit;
  t.mock.method(pg.Pool.prototype, 'emit', function (event, ...args) {
    if (event === 'acquire')
      starts.set(args[0], { time: performance.now(), bytes: args[0].connection.stream.bytesRead });
    if (event === 'release') {
      const client = args[1];
      const start = starts.get(client);
      postgresBytes += client.connection.stream.bytesRead - start.bytes;
      checkouts.push(performance.now() - start.time);
    }
    return emit.call(this, event, ...args);
  });
  const get = artifacts.get.bind(artifacts);
  t.mock.method(artifacts, 'get', async (ref) => {
    const body = await get(ref);
    bytes += body.length;
    return body;
  });
  return async (name, read) => {
    const loop = monitorEventLoopDelay({ resolution: 1 });
    loop.enable();
    await delay(3);
    bytes = 0;
    postgresBytes = 0;
    checkouts.length = 0;
    const start = performance.now();
    await read();
    const elapsed = performance.now() - start;
    await delay(3);
    loop.disable();
    const metrics = {
      name,
      bytes,
      postgresBytes,
      elapsed,
      maxCheckout: Math.max(...checkouts),
      maxDelay: loop.max / 1e6,
    };
    assert.ok(metrics.maxCheckout > 0);
    t.diagnostic(JSON.stringify(metrics));
    return bytes;
  };
}

async function checkpoint(project, issueId, n) {
  const flow = await project.saveFlow({
    issueId,
    flow: { issueId, blocks: [], progress: n },
    expectedRevision: n,
    operationId: issueId + '-' + n,
  });
  assert.equal(flow.revision, n + 1);
}
async function queue(service) {
  const rows = await completedCandidates(service, scope);
  assert.deepEqual(
    rows,
    ids
      .filter((id) => id !== 'q3')
      .map((issue) => ({
        issue,
        completedAt: endedAt,
        reason: { q0: 'solo', q1: 'run', q2: 'existing', q4: 'ownership' }[issue] ?? 'unknown',
      }))
  );
}
async function status({ projectStores }) {
  const view = await readActivityQueue({ projectStores }, bossRunQueue(projectStores.coordination));
  assert.deepEqual(view.remoteClaims.get('q1'), claim);
  assert.equal(view.remote.get('q1').revision, 1);
}
async function refresh(project) {
  const result = await project.refresh();
  assert.deepEqual(result.issues[0].memberships, [membership]);
  assert.equal(result.issues[0].flow.blocks[0].attempts[0].summary.length, 1024 * 1024);
}
test('Postgres delivery queue, remote status and warm refresh preserve Flow details under concurrent checkpoints', async (t) => {
  const service = await fixture(t);
  const project = service.projectStores;
  await refresh(project);
  const measure = trace(t, service.artifacts);
  let revision = 1;
  async function concurrent(name, read) {
    const n = revision++;
    const bytes = await measure(name, () =>
      Promise.all([read(), checkpoint(project, 'writer', n), checkpoint(project, 'other', n)])
    );
    assert.equal(bytes, 0);
  }
  for (let n = 0; n < 5; n++) {
    await concurrent('queue', () => queue(service));
    await concurrent('status', () => status(service));
    await concurrent('refresh', () => refresh(project));
  }
  for (const id of ['writer', 'other']) assert.equal((await project.readIssue(id)).flow.revision, 16);
  assert.ok(
    (await measure('detail', async () => assert.deepEqual((await project.readIssue('q0')).flow, history('q0')))) >
      1024 * 1024
  );
  await checkRefresh(service, measure);
  await checkFallback(service, measure);
  await checkDecisions(service, measure);
});

async function checkFallback(service, measure) {
  const client = new pg.Client({ connectionString: service.connectionString });
  await client.connect();
  try {
    await client.query(`UPDATE factory.store_records SET value=value-'activity' WHERE key='flows/q0'`);
    await client.query(
      `UPDATE factory.store_records SET value=jsonb_set(value,'{activity,revision}','999') WHERE key='flows/q1'`
    );
  } finally {
    await client.end();
  }
  const missing = await measure('missing and stale', () => queue(service));
  assert.ok(missing > 2 * 1024 * 1024 && missing < 3 * 1024 * 1024);
  assert.equal(await measure('repeat legacy queue', () => queue(service)), 0);
  assert.equal(await measure('remote fallback', () => status(service)), 0);
}
async function checkDecisions({ projectStores: project, connectionString }, measure) {
  const save = (issueId, expectedRevision) =>
    project.saveFlow({
      issueId,
      expectedRevision,
      operationId: 'edit-' + issueId,
      flow: { ...history(issueId), note: 'new' },
    });
  await assert.rejects(save('q3', 1), { code: 'STORE_MERGED' });
  await assert.rejects(save('q1', 1), { code: 'STORE_CLAIMED' });
  await assert.rejects(save('q2', 0), { code: 'STORE_CONFLICT' });
  await save('q0', 1);
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query("UPDATE factory.store_records SET value=value-'activity' WHERE key='flows/q0'");
  } finally {
    await client.end();
  }
  const [updated] = await project.records.activityRecords(['flows/q0']);
  assert.equal(updated.value.revision, 2);
  const bytes = await measure('changed', async () => {
    const snapshot = await project.refresh({ issueIds: ['q0'] });
    const master = snapshot.issues.find((issue) => issue.id === 'q0');
    assert.equal(master.flow.note, 'new');
    assert.deepEqual(master.memberships, [{ ...membership, targetIssueId: 'q2' }]);
    assert.deepEqual(snapshot.claims, [claim]);
  });
  assert.ok(bytes > 1024 * 1024 && bytes < 2 * 1024 * 1024);
}

async function checkRefresh({ root, projectStores }, measure) {
  const path = join(root, '.issues/flows/q0/flow.json');
  writeFileSync(path, JSON.stringify({ issueId: 'q0', blocks: [], revision: 1 }));
  const key = membershipKey('q0');
  const { revision } = await projectStores.records.get(key);
  const updated = { ...membership, targetIssueId: 'q2' };
  await projectStores.records.commit({
    operationId: 'membership',
    expected: [{ key, revision }],
    writes: [{ key, value: { memberships: [updated] } }],
  });
  const bytes = await measure('membership change', async () => {
    const snapshot = await projectStores.refresh({ issueIds: ['q0'] });
    assert.deepEqual(snapshot.issues.find((issue) => issue.id === 'q0').memberships, [updated]);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), history('q0'));
  });
  assert.equal(bytes, 0);
}
