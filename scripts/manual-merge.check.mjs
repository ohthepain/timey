import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { factoryGitFixture } from './git-fixture.mjs';
import { startBossRuntime } from './factory-ui/boss-runtime.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { newFlow } from './factory-ui/flow-store.mjs';
import { closeProjectStores, ensureProjectStores } from './factory-ui/stores/runtime.mjs';

const repository = 'ohthepain/timey';
const branch = 'number_2';
const config = { provider: 'github', target: branch, repository, remote: 'origin' };
const published = '7296121b1'.padEnd(40, '0');
const head = '73230779fc4251725d5f7d4841e7d0533e1df139';
const mergedAt = '2026-12-27T01:51:57Z';
const revisions = {
  533: 'e100cef448bd514e13d3cb97f26186ae97008b19',
  551: '807263a3c3fa2bb76664a19a4385b0087d5096cb',
  552: 'a'.repeat(40),
};
function receipt(pr) {
  return {
    pr,
    url: 'https://github.com/' + repository + '/pull/' + pr,
    head,
    branch,
    mergedAt,
    revision: revisions[pr],
  };
}
function github(pr, merged = true) {
  const repo = { full_name: repository };
  return {
    number: pr,
    html_url: receipt(pr).url,
    head: { ref: 'issue-' + pr, sha: head, repo },
    base: { ref: branch, repo },
    state: merged ? 'closed' : 'open',
    merged,
    merged_at: merged ? mergedAt : null,
    merge_commit_sha: merged ? revisions[pr] : null,
  };
}
async function seed(stores, id, pr) {
  const report =
    '---\nid: ' +
    id +
    '\ntitle: ' +
    id +
    '\nstate: backlog\ncreated: 2026-12-25T00:00:00Z\n---\n\n## Original request\n\nVerify delivery.\n';
  const flow = newFlow(
    { id, title: id, content: report, request_type: 'bug' },
    { remote: 'origin', branch, base: null }
  );
  const url = receipt(pr).url;
  flow.destination = { branch, pr, url };
  flow.workspace = { branch: 'issue-' + pr };
  flow.blocks
    .find((b) => b.kind === 'publish')
    .attempts.push({ id: 'published', status: 'completed', result: { pr, url, target: branch, head: published } });
  if (pr === 551) {
    flow.merged = receipt(pr);
    flow.blocks
      .find((b) => b.kind === 'merge')
      .attempts.push({ id: 'failed-ci', status: 'blocked', summary: 'Required test failed.' });
  }
  await stores.importIssue({ id, report, flow, storeId: 'files', operationId: 'import-' + id });
}
async function fixture(t, provider, issues) {
  const { root, git } = factoryGitFixture(t, 'manual-merge-', branch);
  git('commit', '-qm', 'Fixture');
  mkdirSync(join(root, '.issues'), { recursive: true });
  writeFileSync(join(root, '.issues/git-settings.json'), JSON.stringify(config));
  const service = {
    root,
    lifecycleRuns: {},
    lifecycleTasks: new Map(),
    store: { runs: [], connected: new Set() },
    issueChats: { active: new Map() },
    ownServer() {},
    serverControl: { status: () => ({ phase: 'idle' }) },
  };
  const stores = await ensureProjectStores(service, { fresh: true });
  for (const [id, pr] of issues) await seed(stores, id, pr);
  await stores.refresh();
  const executions = [];
  async function open() {
    const runtime = { ...service };
    const peer = await ensureProjectStores(runtime, { display: true });
    peer.coordination.now = stores.coordination.now;
    t.after(() => closeProjectStores(runtime));
    const flows = createIssueFlows(runtime, {
      deliveryOptions: { provider: { config, ...provider } },
      executor: { run: async () => executions.push('run'), close() {} },
    });
    t.after(() => flows.close());
    return flows;
  }
  t.after(() => closeProjectStores(service));
  return { service, stores, open, executions };
}
async function checkpoint(flows) {
  const runtime = flows.service;
  const stop = startBossRuntime(runtime, () => flows, true);
  try {
    for (let i = 0; i < 500 && runtime.bossBusy(); i++) await delay(5);
    assert.equal(runtime.bossBusy(), false);
  } finally {
    stop();
  }
}
test('automatic manual merge discovery across runners and restart', async (t) => {
  let seconds = 0;
  const log = [];
  const provider = {
    inspect: async (pr) => {
      const outcome = pr === 533 || seconds >= 180 ? 'merged' : seconds >= 120 ? 'quota' : 'open';
      log.push([seconds, 'inspect', pr, outcome]);
      if (outcome === 'quota')
        throw Object.assign(Error('GitHub rate limit'), { code: 'GITHUB_QUOTA', retryAt: epoch + 180000 });
      return github(pr, outcome === 'merged');
    },
    gh: async ([, path]) => {
      log.push([seconds, 'compare', path.split('/compare/')[1], 'ahead']);
      return JSON.stringify({ status: 'ahead', behind_by: 0 });
    },
  };
  const epoch = Date.parse(mergedAt);
  const { stores, open, executions } = await fixture(t, provider, [
    ['473-issue', 533],
    ['497-issue', 551],
    ['500-issue', 552],
  ]);
  stores.coordination.now = () => new Date(epoch + seconds * 1000).toISOString();
  let runners = [await open(), await open()];
  const queue = runners[0].runCapacity.queue();
  for (const issueId of ['473-issue', '500-issue', 'unrelated'])
    await queue.request({ issueId, kind: 'route', blockId: 'merge', runId: issueId });
  await runners[0].runCapacity.grant(queue, await queue.find('unrelated'));
  const unrelated = await queue.find('unrelated');
  assert.equal(unrelated.state, 'queued');
  assert.match(unrelated.reason, /Cannot check prerequisites/);
  const read = async (id) => (await stores.readIssue(id)).flow;
  const original = await read('473-issue');
  const blocked = await read('497-issue');
  const samples = [];
  for (seconds = 0; seconds <= 240; seconds += 15) {
    if (seconds === 150) {
      for (const runner of runners) runner.close();
      runners = [await open(), await open()];
    }
    await Promise.all(runners.map((r) => checkpoint(r)));
    for (const runner of runners) await runner.badgedList({ issues: runner.issues() });
    samples.push([seconds, !!(await read('473-issue')).merged, !!(await read('500-issue')).merged]);
  }
  t.diagnostic(JSON.stringify({ log, samples }));
  const saved = await read('473-issue');
  assert.deepEqual(saved.merged, receipt(533));
  assert.equal(saved.revision, original.revision + 1);
  assert.deepEqual(saved.blocks, original.blocks);
  assert.deepEqual(await read('497-issue'), blocked);
  assert.deepEqual((await read('500-issue')).merged, receipt(552));
  assert.deepEqual(await queue.find('unrelated'), unrelated);
  for (const id of ['473-issue', '500-issue']) {
    assert.equal(await queue.find(id), undefined);
    const flows = runners[0];
    assert.equal(flows.selected(id).closed, false);
    await flows.requireResolved(id);
    await assert.rejects(flows.requireEditableIssue(id), /read.only/);
    const result = await flows.badgedList({ issues: [flows.selected(id)] });
    assert.equal(result.issues[0].status, 'resolved');
  }
  assert.deepEqual(executions, []);
  assert.equal(log.filter((row) => row[2] === 533).length, 1);
  assert.deepEqual(
    log.filter((row) => row[1] === 'inspect'),
    [
      [0, 'inspect', 533, 'merged'],
      [15, 'inspect', 552, 'open'],
      [75, 'inspect', 552, 'open'],
      [135, 'inspect', 552, 'quota'],
      [180, 'inspect', 552, 'merged'],
    ]
  );
  assert.equal(log.filter((row) => row[1] === 'compare').length, 4);
  assert.ok(!log.some(([at]) => at > 135 && at < 180));
  assert.ok(!log.some(([at]) => at > 180));
});

test('manual merge discovery waits for claims and retries a failed receipt save', async (t) => {
  let now = Date.parse(mergedAt);
  let calls = 0;
  const { stores, open } = await fixture(
    t,
    {
      inspect: async (pr) => {
        calls++;
        return github(pr);
      },
      gh: async () => JSON.stringify({ status: 'ahead', behind_by: 0 }),
    },
    [['473-issue', 533]]
  );
  stores.coordination.now = () => new Date(now).toISOString();
  const flows = await open();
  const owner = { issueId: '473-issue', runnerId: 'other', attemptId: 'work', token: 'claim' };
  await stores.coordination.acquire(owner, 'claim-work');
  await checkpoint(flows);
  assert.equal(calls, 0);
  await stores.coordination.release(owner, 'release-work');
  const { flow } = await stores.readIssue(owner.issueId);
  flow.blocks
    .find((b) => b.kind === 'merge')
    .attempts.push({ id: 'another-runner', status: 'blocked', summary: 'Waiting for approval.' });
  const newer = await stores.saveFlow({
    issueId: owner.issueId,
    flow,
    expectedRevision: flow.revision,
    operationId: 'other-runner-save',
  });
  now += 60000;
  await checkpoint(flows);
  assert.equal(calls, 0);
  assert.equal(flows.read(flows.selected(owner.issueId)).revision, newer.revision);
  now += 60000;
  const save = flows.store.save.bind(flows.store);
  flows.store.save = () => {
    throw Error('Storage unavailable');
  };
  await checkpoint(flows);
  assert.equal((await stores.readIssue(owner.issueId)).flow.merged, undefined);
  assert.match(flows.deliveryObservations.get(owner.issueId).warning, /Storage unavailable.*retry/);
  flows.store.save = save;
  now += 60000;
  await checkpoint(flows);
  assert.deepEqual((await stores.readIssue(owner.issueId)).flow.merged, receipt(533));
  assert.equal(calls, 2);
  assert.deepEqual((await stores.readIssue(owner.issueId)).flow.blocks, newer.blocks);
});
