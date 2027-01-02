import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { sharedQueue } from './factory-ui/shared-queue.mjs';
import { deliveryManifest } from './factory-ui/shared-delivery.mjs';
import { inputDigest } from './factory-ui/stores/coordination.mjs';
import { flowChromeFixture, issuePage, savedIssue } from './flow-chrome-fixture.mjs';

function fixture(ids) {
  const [leader, second, third] = ids;
  const pr = { pr: 45, head: 'test-head', url: 'https://github.com/example/demo/pull/45' };
  const selected = ids.map((issue) => ({ issue, candidate: { commit: issue, tree: issue } }));
  const group = { id: 'delivery', repository: 'example/demo', branch: 'dev', leader, members: ids, selected };
  const target = {
    branch: 'dev',
    repository: 'example/demo',
    queue: [],
    active: [],
    writes: {},
    deliveries: selected.map((item) => ({ ...item, state: 'waiting' })),
  };
  const publication = { ...pr, sharedDelivery: deliveryManifest(group) };
  const headerFlows = new Map(
    ids.map((issueId) => [
      issueId,
      {
        issueId,
        revision: 9,
        destination: { ...pr, branch: 'dev' },
        blocks: [
          { kind: 'publish', attempts: [{ status: 'completed', result: publication }] },
          { kind: 'merge', attempts: [] },
        ],
      },
    ])
  );
  const queues = { headerFlows, mergeTargets: new Map([['dev', target]]) };
  const service = { projectStores: { coordination: { get: async () => ({ value: target, revision: 11 }) } } };
  const flows = {
    service,
    autoplay: new Map(),
    active: new Map(),
    mergeResumes: new Map(),
    selected: (id) => ({ id }),
    read: (issue) => headerFlows.get(issue.id),
    sharedRetry: (_, flow) => flow.blocks[1].attempts.at(-1),
    requireActionOwnership: async () => {},
    runCapacity: { queue: () => ({ find: async () => null }) },
    observer: {
      observe: async () => ({ pr: { number: 45, head: pr.head, url: pr.url, branch: 'dev', state: 'open' } }),
    },
  };
  return {
    group,
    target,
    flows,
    queues,
    leader,
    second,
    third,
    pr,
    attempts: (id) => headerFlows.get(id).blocks[1].attempts,
  };
}

async function start(t) {
  const base = await flowChromeFixture(t);
  const issues = [];
  for (const name of ['blue', 'green', 'orange']) issues.push(await savedIssue(base.service, name));
  const ids = issues.map((issue) => issue.id);
  const data = fixture(ids);
  const { flows } = base.service;
  const view = flows.view.bind(flows);
  t.mock.method(flows, 'view', async (...args) => {
    const result = await view(...args);
    for (const row of result.issues) {
      if (row.id === data.leader) row.humanInput = data.input;
    }
    if (result.issues.length === ids.length)
      result.sharedGroups = await sharedQueue(data.flows, data.queues, result.issues);
    return result;
  });
  const { page, errors } = await issuePage(base, issues[0]);
  const screen = page.locator('#factory-queue-strip');
  const frames = [];
  async function stage(label, status, order = [1, 2, 3]) {
    await page.reload();
    const card = screen.locator('[data-shared-group]').first();
    await card.getByText(status, { exact: false }).first().waitFor();
    assert.deepEqual(
      await card.locator('[data-queue-number]').allInnerTexts(),
      order.map((n) => '#' + n)
    );
    assert.equal(await card.locator('a').first().locator('b').innerText(), 'Lead');
    if (label !== 'resume') assert.equal(await card.getByRole('button').count(), 0);
    frames.push({
      label,
      text: await screen.innerText(),
      image: (await screen.screenshot({ type: 'jpeg' })).toString('base64'),
    });
  }
  return { data, page, screen, frames, stage, errors };
}

async function selection({ data, page, screen, stage }) {
  const { target, group, pr, leader, second } = data;
  const queued = target.deliveries.pop();
  for (const [i, item] of target.deliveries.entries()) item.queuedAt = '2026-12-29T00:00:0' + i + 'Z';
  data.queues.runRequests = new Map([
    [
      queued.issue,
      {
        id: 'ticket',
        issueId: queued.issue,
        kind: 'route',
        state: 'queued',
        requestedAt: '2026-12-29T00:00:02Z',
        delivery: { repository: group.repository, branch: group.branch, candidate: queued.candidate },
      },
    ],
  ]);
  await stage('waiting', 'Provisional');
  data.queues.runRequests.clear();
  target.deliveries.push(queued);
  target.deliveries.reverse();
  await stage('lead change', 'Provisional', [3, 2, 1]);
  target.deliveries.reverse();
  target.deliveryGroups = { delivery: group };
  for (const slot of target.deliveries)
    Object.assign(slot, { groupId: group.id, state: slot.issue === leader ? 'held' : 'member' });
  await stage('selected', 'Selected');
  group.members = [leader, second];
  group.conflicts = { [data.third]: 'Conflict' };
  await stage('conflict', 'excluded', [1, 2]);
  delete group.conflicts;
  group.members = group.selected.map((item) => item.issue);
  group.pr = pr;
  await stage('regrouped', 'Waiting to merge');
  const member = screen.locator('[data-queue-issue]').nth(1);
  assert.equal(await member.getAttribute('href'), '/?issue=2');
  assert.equal(await member.getAttribute('data-queue-issue'), second);
  assert.equal(await screen.getByText('PR #45').getAttribute('href'), pr.url);
  const tooltip = page.locator('#factory-queue-tooltip');
  await member.hover();
  assert.equal(await tooltip.innerText(), 'Switch to green');
  await page.mouse.move(0, 0);
  await screen.locator('[data-queue-issue]').first().focus();
  await page.keyboard.press('Tab');
  assert.equal(await tooltip.innerText(), 'Switch to green');
}

async function paused({ data, page, screen, stage }) {
  const { target, attempts, leader } = data;
  target.deliveries[0].state = 'paused';
  attempts(leader).push({ status: 'blocked', summary: 'Retry interrupted validation.' });
  data.input = { kind: 'pr-review', blockId: 'merge', message: 'Approval required' };
  await stage('approval', 'Review PR #1');
  assert.equal(await screen.getByText('Review PR #1').getAttribute('href'), data.pr.url);
  delete data.input;
  attempts(leader)[0].stopRequested = true;
  await stage('stop', 'Inspect stop');
  delete attempts(leader)[0].stopRequested;
  await stage('resume', 'Merge blocked');
  const control = screen.getByRole('button', { name: 'Resume #1' });
  let request;
  await page.route('**/api/flow-action', async (route) => {
    request = route.request().postDataJSON();
    data.group.mergeIntent = {};
    await route.fulfill({ json: { accepted: true } });
  });
  return captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Resume the paused lead from the shared PR in Queue.',
      expected: 'The group stays together while Factory checks merge status. Resume disappears.',
      async act() {
        await control.click();
        await screen.getByText('Merge unconfirmed', { exact: false }).waitFor();
        assert.equal(await control.count(), 0);
        assert.deepEqual(request, {
          action: 'play',
          issueId: leader,
          revision: 9,
          sharedResume: { id: 'delivery', targetRevision: 11 },
        });
      },
    },
  ]);
}

async function recovery({ data, stage, page, screen }) {
  const { group, flows, target, attempts, leader, second, third } = data;
  flows.service.sharedRecoveryActive = () => true;
  await stage('checking', 'Checking GitHub');
  flows.service.sharedRecoveryActive = () => false;
  group.recovery = { status: 'unreachable', reason: 'Connection lost' };
  await stage('offline', 'Check connectivity');
  flows.service.sharedRecoveryScheduled = () => true;
  await stage('retry', 'Retry scheduled');
  group.recovery = { status: 'mismatch', reason: 'Parent differs' };
  await stage('mismatch', 'Merge evidence differs');
  target.deliveryGroups = {};
  target.deliveries = [];
  target.deliveryArchive = { [inputDigest([leader, leader])]: group.id };
  const done = { status: 'completed', result: data.pr };
  attempts(leader).push(done);
  await stage('merged', '1/3 confirmed');
  attempts(second).push({ id: 'active', status: 'running', recoveringDelivery: group.id });
  flows.active.set(second, { attemptId: 'active' });
  await stage('recovering', 'Recovering #2');
  attempts(second).push({ status: 'failed', summary: 'Verification failed' });
  attempts(third).push(done);
  await stage('member failure', 'Inspect Merge #2');
  attempts(second).push(done);
  await page.reload();
  await page.locator(`.issue-row[data-issue="${second}"]`).first().waitFor({ state: 'attached' });
  assert.equal(await screen.locator('[data-shared-group]').count(), 0);
  const rows = group.members.map((id) => ({ id, status: 'merged' }));
  assert.deepEqual(await sharedQueue(flows, data.queues, rows), []);
  assert.deepEqual(target.deliveryArchive, { [inputDigest([leader, leader])]: group.id });
}

test('Queue follows a shared PR from provisional selection through recovery', async (t) => {
  const run = await start(t);
  await selection(run);
  const tutorial = await paused(run);
  await recovery(run);
  assert.deepEqual(run.errors, []);
  mkdirSync('.issues/evidence', { recursive: true });
  const command = ['node', '--test', 'scripts/shared-queue-browser.check.mjs'];
  writeFileSync(
    '.issues/evidence/shared-queue.json',
    JSON.stringify({ frames: run.frames, walkthroughs: [{ ...tutorial, command }] })
  );
});

test('delivered groups release issues for independent review after a sibling is archived', async () => {
  const { flows, queues, target, group, attempts, pr } = fixture(['lead', 'open', 'archived']);
  target.deliveries = [];
  target.deliveryArchive = { [inputDigest(['lead', 'lead'])]: group.id };
  queues.headerFlows.delete('archived');
  const rows = ['lead', 'open'].map((id) => ({ id, status: 'merged' }));
  const done = { status: 'completed', result: pr };
  attempts('lead').push(done);
  attempts('open').push({ status: 'failed', summary: 'Verification failed' });
  const [pending] = await sharedQueue(flows, queues, rows);
  assert.deepEqual(pending.members, ['lead', 'open']);
  assert.equal(pending.status, 'Merged · 1/2 confirmed · Merge failed');
  assert.equal(pending.affected, 'open');
  attempts('open').push(done);
  assert.deepEqual(await sharedQueue(flows, queues, rows), []);
  queues.headerFlows.set('archived', { blocks: [] });
  rows.push({ id: 'archived', status: 'closed' });
  assert.deepEqual(await sharedQueue(flows, queues, rows), []);
});

const recoveredGroups = [
  {
    number: 666,
    lead: '689',
    member: '682',
    published: 'b5ea801a',
    head: '126898c2',
    revision: '3d740dc7',
    mergedAt: '2026-12-31T22:20:32Z',
  },
  {
    number: 667,
    lead: '690',
    member: '692',
    published: '24b48955',
    head: '24b48955',
    revision: '20c3c3bc',
    mergedAt: '2026-12-31T22:41:08Z',
  },
];

function recoveredGroup({ number, lead, member, published, head, revision, mergedAt }) {
  const { flows, queues, target, group, attempts } = fixture([lead, member]);
  target.deliveries = [];
  target.deliveryArchive = { [inputDigest([lead, lead])]: group.id };
  const publication = {
    pr: number,
    url: 'https://github.com/example/demo/pull/' + number,
    head: published,
    sharedDelivery: deliveryManifest(group),
  };
  for (const flow of queues.headerFlows.values()) flow.blocks[0].attempts[0].result = publication;
  const delivery = { ...publication, head, revision, mergedAt };
  const leadFlow = queues.headerFlows.get(lead);
  const blocked = { status: 'blocked', summary: 'GitHub merge pending. Check the original PR in Boss.' };
  attempts(lead).push({ ...blocked });
  attempts(member).push({ status: 'completed', result: delivery });
  const rows = [lead, member].map((id) => ({ id, status: 'resolved', delivered: true }));
  const queue = () => sharedQueue(flows, queues, rows);
  return { leadFlow, queue, delivery, blocked };
}

for (const example of recoveredGroups) {
  test('PR #' + example.number + ' clears automatically after the blocked lead delivery is recovered', async () => {
    const { leadFlow, queue, delivery, blocked } = recoveredGroup(example);
    const [before] = await queue();
    assert.equal(before.status, 'Merged · 1/2 confirmed · Merge blocked');
    assert.equal(before.affected, example.lead);
    leadFlow.merged = structuredClone(delivery);
    assert.deepEqual(await queue(), []);
    assert.deepEqual(await queue(), []);
    assert.deepEqual(leadFlow.blocks[1].attempts, [blocked]);
    for (const change of [
      { pr: 999 },
      { url: 'other' },
      { revision: null },
      { mergedAt: null },
      { sharedDelivery: { ...delivery.sharedDelivery, id: 'other' } },
      { sharedDelivery: { ...delivery.sharedDelivery, selected: [] } },
    ]) {
      leadFlow.merged = { ...delivery, ...change };
      assert.deepEqual(await queue(), [before]);
    }
  });
}
