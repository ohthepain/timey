import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { setTimeout as delay } from 'node:timers/promises';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { bossRunKey } from './factory-ui/boss-run-queue.mjs';
import { checkReadyDelivery } from './factory-ui/flow-delivery-slot.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { inputDigest } from './factory-ui/stores/coordination.mjs';
import { withPostgresAttempt } from './factory-ui/stores/postgres-context.mjs';
import { createProjectStores } from './factory-ui/stores/project-stores.mjs';
import { openIssueStore, openRecordStore } from './factory-ui/stores/providers.mjs';
import { readSnapshot, snapshotIssueIndex } from './factory-ui/stores/snapshots.mjs';
import { fixture } from './postgres-incidents-fixture.mjs';
import { monitorPools } from './postgres-admission-metrics.mjs';

const repository = 'fixture/project';
const branch = 'main';
const candidates = ['first', 'second', 'third'];
const publishers = ['a', 'b', 'c', 'd', 'e'];
const now = () => '2026-12-29T12:00:00.000Z';

function candidate(id) {
  return { branch: id, commit: id, workHead: id, tree: id, workAttempt: 'work-' + id };
}

async function setup(t) {
  const { root, config, admin } = await fixture(t);
  await admin.query('ALTER ROLE runner SET log_duration = on');
  const metrics = monitorPools(t);
  const options = { root, projectId: 'admission' };
  const artifacts = await openArtifactStore({ ...config, id: 'artifacts' }, options);
  const records = await openRecordStore(config, { ...options, artifacts });
  const issues = await openIssueStore({ kind: 'files', id: 'reports' }, options);
  t.after(async () => {
    await records.close();
    await artifacts.close();
    await issues.close();
  });
  const project = createProjectStores({ ...options, records, artifacts, issueStores: { reports: issues } });
  project.coordination.now = now;
  const owners = [];
  let number = 0;
  for (const id of [...candidates, ...publishers, 'merge']) {
    const kind = id === 'merge' ? 'merge' : 'publish';
    const blocks = [{ id: kind, kind, attempts: [], after: [] }];
    if (candidates.includes(id))
      blocks.unshift({
        id: 'work',
        kind: 'work',
        after: [],
        attempts: [
          { id: 'work-' + id, status: 'completed', result: { head: id, tree: id }, output: 'x'.repeat(1050000) },
        ],
      });
    await project.importIssue({
      id,
      number: ++number,
      storeId: 'reports',
      operationId: 'import-' + id,
      report: '---\nid: ' + id + '\ntitle: Fixture\nstate: backlog\n---\nWork.\n',
      flow: { version: 1, issueId: id, revision: 1, blocks, target: { branch }, workspace: { branch: id } },
    });
    if (!candidates.includes(id)) {
      const { owner } = await project.beginAttempt({
        issueId: id,
        blockId: kind,
        attempt: { id: 'attempt-' + id },
        expectedRevision: 1,
        operationId: 'begin-' + id,
      });
      owners.push(owner);
    }
  }
  const entries = candidates.map((issueId) => ({
    id: 'ticket-' + issueId,
    kind: 'route',
    issueId,
    title: issueId,
    state: 'queued',
    runId: 'run-' + issueId,
    runnerId: project.runnerId,
    requestedAt: now(),
    blockId: 'publish',
    revision: 1,
    delivery: { repository, branch, candidate: candidate(issueId) },
  }));
  await project.coordination.commit(
    'queue',
    [{ key: bossRunKey, revision: null }],
    [{ key: bossRunKey, value: { limit: 5, entries } }]
  );
  return { project, metrics, owners, admin };
}

function serviceFor(project) {
  const service = { projectStores: project };
  service.flows = {
    service,
    autoplay: new Map(),
    selected: (id) => snapshotIssueIndex(readSnapshot(project.root)).get(id),
    read: (issue) => issue.flow,
    requireAvailableAction() {},
    requireBlockAdmission() {},
    requireWorkDependencies() {},
    deliveryProvider: () => ({ config: { repository }, findIssueBranchPR: async () => null }),
  };
  return service;
}

function slowSnapshots(t, project) {
  const scope = new AsyncLocalStorage();
  const release = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const arrived = new Set();
  let delayedReads = 0;
  let gateMs = 0;
  const reads = {};
  let refreshes = 0;
  let readMs = 0;
  const arrive = (id) => {
    arrived.add(id);
    if (arrived.size === 10) ready.resolve();
  };
  const refresh = project.refresh.bind(project);
  t.mock.method(project, 'refresh', async (options) => {
    const id = ++refreshes;
    if (id > 10) return refresh(options);
    const result = await scope.run(id, () => refresh(options));
    arrive(id);
    return result;
  });
  const get = project.artifacts.get.bind(project.artifacts);
  t.mock.method(project.artifacts, 'get', async (ref) => {
    const start = performance.now();
    const id = scope.getStore();
    if (id) {
      arrive(id);
      delayedReads++;
      await release.promise;
      gateMs += performance.now() - start;
    }
    const bytes = await get(ref);
    readMs += performance.now() - start;
    reads[ref.sha256] = (reads[ref.sha256] ?? 0) + 1;
    return bytes;
  });
  return {
    ready: ready.promise,
    release: release.resolve,
    report: () => ({ refreshes, reads, readMs, delayedReads, gateMs }),
  };
}

function pauseConfirmation(t) {
  const pending = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const query = pg.Pool.prototype.query;
  t.mock.method(pg.Pool.prototype, 'query', async function (sql, params) {
    const result = await query.call(this, sql, params);
    if (params?.[2] === 'finish-merge/confirm') {
      pending.resolve();
      await proceed.promise;
    }
    return result;
  });
  return { pending: pending.promise, resume: proceed.resolve };
}

function poll(boss, { issueId, attemptId, token }) {
  return withPostgresAttempt(attemptId, 'publish', 'boss-slot-wait', () =>
    boss.pollDelivery({
      issueId,
      attempt: attemptId,
      claim: inputDigest(token),
      blockId: 'publish',
      candidate: candidate(issueId),
    })
  );
}

async function exercise(t, { project, owners, metrics, admin }) {
  const store = project.coordination;
  const service = serviceFor(project);
  const start = Promise.withResolvers();
  const overlap = slowSnapshots(t, project);
  let checking = 0;
  const check = async (ticket) => {
    if (++checking === 5) start.resolve();
    await start.promise;
    return checkReadyDelivery(service, ticket);
  };
  const boss = new BossDelivery(store, repository, branch, undefined, check);
  await boss.setMaxIssuesPerPr(3);
  const log = join(project.root, 'postgres.log');
  const offset = statSync(log).size;
  const merge = owners.pop();
  const save = { operationId: 'finish-merge', result: { status: 'completed', result: { pr: 693, head: 'merged' } } };
  const began = performance.now();
  metrics.start();
  const confirmation = pauseConfirmation(t);
  const saving = withPostgresAttempt(merge.attemptId, 'merge', 'result-evidence-saving', () =>
    project.finishAttempt(merge, save)
  );
  await Promise.race([confirmation.pending, saving.then(() => assert.fail('Missed Merge confirmation'))]);
  const polls = owners.map((owner) => poll(boss, owner));
  const background = publishers.map(async () => {
    await start.promise;
    return project.refresh({ issueIds: candidates });
  });
  const tasks = Promise.allSettled([...polls, ...background]);
  await Promise.race([
    overlap.ready,
    tasks.then((results) => assert.fail(JSON.stringify(results.map((r) => r.reason?.message)))),
    delay(10000, null, { ref: false }).then(() => assert.fail('No overlap')),
  ]);
  const holders = await admin.query(
    "select state,count(*)::int from pg_stat_activity where usename='runner' group by state"
  );
  const unlock = delay(5500).then(overlap.release);
  confirmation.resume();
  const writes = await Promise.allSettled([saving, ...owners.map((owner) => store.owned(owner))]);
  await unlock;
  const results = await tasks;
  const elapsedMs = performance.now() - began;
  const pools = metrics.finish();
  const sqlMs = [
    ...readFileSync(log)
      .subarray(offset)
      .toString()
      .matchAll(/duration: ([\d.]+) ms/g),
  ].reduce((sum, m) => sum + Number(m[1]), 0);
  const errors = [...writes, ...results].filter((r) => r.status === 'rejected').map((r) => r.reason.message);
  const admitted = results.slice(0, 5).filter((r) => r.value?.admitted).length;
  const target = (await store.get(boss.key)).value;
  const groups = Object.values(target.deliveryGroups ?? {}).map((g) => g.members);
  t.diagnostic(
    JSON.stringify({
      elapsedMs,
      pools,
      sqlMs,
      holders: holders.rows,
      ...overlap.report(),
      checking,
      errors,
      admitted,
      groups,
      merge: writes[0].reason?.postgresReason ?? writes[0].status,
    })
  );
  assert.deepEqual(errors, []);
  assert.equal(pools.records.failures + pools.artifacts.failures, 0);
  assert.ok(overlap.report().delayedReads >= 5);
  assert.ok(sqlMs > 0);
  assert.equal(admitted, 1);
  assert.deepEqual(groups[0].slice(1), candidates.slice(0, 2));
  assert.equal(groups.length, 1);
  await project.finishAttempt(merge, save);
  const { flow } = await project.readIssue('merge');
  assert.equal(flow.revision, 3);
  assert.equal(flow.blocks[0].attempts.length, 1);
  assert.deepEqual(flow.blocks[0].attempts[0].result, save.result.result);
  assert.equal(await store.get('claims/merge'), null);
}

test('Publish admission leaves capacity for Merge and ownership checks', async (t) => {
  await exercise(t, await setup(t));
});

test('a changed Work revision loses selection and current members are admitted once', async (t) => {
  const { project, owners } = await setup(t);
  const service = serviceFor(project);
  const store = project.coordination;
  const { flow } = await project.readIssue('first');
  let observations = 0;
  const boss = new BossDelivery(
    store,
    repository,
    branch,
    async () => {
      if (++observations === 1) {
        flow.blocks[0].attempts[0].result.head = 'replacement';
        await project.saveFlow({ issueId: 'first', flow, expectedRevision: 1, operationId: 'replace' });
      }
      return [];
    },
    (ticket) => checkReadyDelivery(service, ticket)
  );
  await boss.setMaxIssuesPerPr(3);
  const owner = owners[0];
  assert.equal((await poll(boss, owner)).admitted, true);
  assert.equal((await poll(boss, owner)).admitted, true);
  const groups = Object.values((await store.get(boss.key)).value.deliveryGroups);
  assert.equal(observations, 2);
  assert.deepEqual(
    groups.map((group) => group.members),
    [['a', 'second', 'third']]
  );
  await boss.checkQueuedMembers(groups[0]);
});
