import { captureTutorial } from './capture-tutorial.mjs';
import { pullRequest, review } from './boss-merge-order-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { git } from './factory-ui/common.mjs';
import { writeProjectGitSettings } from './factory-ui/project-git-settings.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { importBrowserIssues } from './flow-browser-fixture.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';

const repository = 'example/demo';
const id = (number) => '20261231-order-' + number;
const at = (time) => '2026-12-31T03:' + time + 'Z';
const candidate = (number) => ({ branch: 'issue-' + number, commit: String(number), tree: String(number) });
const shared = [
  { numbers: [638, 654], pr: 649, state: 'held', queuedAt: at('40:00') },
  { numbers: [626, 623, 655], pr: 650, state: 'paused', queuedAt: at('41:00') },
];

function seed(target, runner) {
  target.deliveries = [];
  target.deliveryGroups = {};
  for (const { numbers, pr, state, queuedAt } of shared) {
    const groupId = 'group-' + pr;
    const members = numbers.map(id);
    const selected = numbers.map((number) => ({
      issue: id(number),
      candidate: candidate(number),
      title: 'Issue ' + number,
      queuedAt,
    }));
    target.deliveryGroups[groupId] = {
      repository,
      branch: 'dev',
      id: groupId,
      members,
      selected,
      leader: members[0],
      retries: 0,
      admittedAt: queuedAt,
      pr: pullRequest(repository, pr),
      selection: { exclusions: [], arrivals: [] },
    };
    for (const row of selected)
      target.deliveries.push({
        ...row,
        runner,
        groupId,
        attempt: row.issue,
        state: row.issue === members[0] ? state : 'member',
      });
  }
  for (const [number, state] of [
    [601, 'paused'],
    [602, 'blocked'],
  ])
    target.deliveries.push({
      issue: id(number),
      title: 'Issue ' + number,
      state,
      attempt: id(number),
      queuedAt: at('39:00'),
    });
}

function resume(number, attempt) {
  return { issueId: id(number), title: 'Issue ' + number, attempt, blockId: 'merge', candidate: candidate(number) };
}

async function verifyMembers(surface, header) {
  for (const { numbers, pr } of shared) {
    const card = surface.locator('[data-merge-issue="' + id(numbers[0]) + '"]');
    if (header) {
      const issues = await card
        .locator('[data-queue-issue]')
        .evaluateAll((nodes) => nodes.map((node) => node.dataset.queueIssue));
      assert.deepEqual(issues, numbers.map(id));
    } else {
      const text = await card.innerText();
      for (const number of numbers) assert.ok(text.includes('Issue ' + number), text);
      assert.ok(text.includes('PR #' + pr), text);
    }
  }
}

async function openHolder(page) {
  const control = page.locator('#factory-queue-strip [data-queue-issue]').first();
  return captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Open the lead issue in the first Merge group marked Slot holder.',
      expected: 'Issue 626 opens while its group holds the slot.',
      async act() {
        await control.click();
        await page.locator('#issue-title').filter({ hasText: 'Issue 626' }).waitFor();
      },
    },
  ]);
}

async function compare(page, boss, url, first, state, frames) {
  const { value } = await boss.store.get(boss.key);
  const holders = value.deliveries.filter((row) => row.state === 'held').map((row) => row.issue);
  assert.deepEqual(
    value.active,
    value.deliveries.filter((row) => row.state === 'held').map((row) => row.attempt)
  );
  assert.deepEqual(holders, state === 'held' ? [id(first)] : []);
  let walkthrough;
  const second = first === 638 ? 626 : 638;
  for (const header of [true, false]) {
    await page.goto(url + (header ? '/?issue=' + id(638) : '/?projectTab=boss'));
    const surface = page.locator(header ? '#factory-queue-strip' : '#boss-targets');
    const cards = surface.locator('[data-merge-issue]');
    await cards.nth(4).waitFor();
    const rows = await cards.evaluateAll((nodes) =>
      nodes.map(({ dataset, innerText }) => ({ issue: dataset.mergeIssue, state: dataset.mergeState, text: innerText }))
    );
    frames.push({ header, holders, rows });
    assert.equal(rows.length, 5);
    assert.deepEqual(
      rows.slice(0, 3).map((row) => [row.issue, row.state]),
      [
        [id(first), state],
        [id(second), 'waiting'],
        [id(603), 'waiting'],
      ]
    );
    assert.match(rows[0].text, state === 'held' ? /slot holder/i : /recover/i);
    if (!header && state === 'recovering') assert.match(rows[2].text, /Blocking operation Factory restart recovery/);
    assert.match(rows[1].text, new RegExp(String(first)));
    assert.match(rows.find((row) => row.issue === id(601)).text, /paused/i);
    assert.match(rows.find((row) => row.issue === id(602)).text, /blocked/i);
    await verifyMembers(surface, header);
    if (header && first === 626) walkthrough = await openHolder(page);
  }
  return walkthrough;
}

test('Merge queue and Boss follow shared delivery ownership through delayed restart and handoff', async (t) => {
  const { service, server, browser } = await flowChromeFixture(t);
  writeProjectGitSettings(service.root, { provider: 'github', repository, remote: 'origin' });
  git(service.root, 'update-ref', 'refs/remotes/origin/dev', 'HEAD');
  const { coordination } = await ensureProjectStores(service);
  await importBrowserIssues(
    service.root,
    [638, 654, 626, 623, 655, 601, 602, 603].map((number) => ({
      id: id(number),
      number,
      report: `---\nid: ${id(number)}\ntitle: Issue ${number}\nstate: backlog\n---\n\nDelivery example\n`,
    }))
  );
  const boss = new BossDelivery(coordination, repository, 'dev');
  const page = await browser.newPage({ viewport: { width: 1600, height: 1100 } });
  page.setDefaultTimeout(8000);
  const frames = [];
  const check = (first, state) =>
    compare(page, boss, 'http://127.0.0.1:' + server.address().port, first, state, frames);
  let clock = '47:25';
  t.mock.method(coordination, 'now', () => at(clock));
  await boss.update((target) => seed(target, coordination.runnerId));
  assert.ok(await boss.admission(id(638), id(638)));
  await boss.finish(id(638), { paused: true, restart: true });
  await boss.releaseDelivery(id(638), { restart: true });
  clock = '48:38';
  const later = resume(626, 'later');
  assert.equal(await boss.requestDelivery(later), false);
  assert.equal(await boss.admission(id(603), 'third'), false);
  clock = '48:46';
  await boss.recover(id(638));
  const original = resume(638, 'resume-' + coordination.now());
  clock = '49:08';
  assert.equal(await boss.requestDelivery(later), false);
  await check(638, 'recovering');
  clock = '49:32';
  assert.equal(await boss.requestDelivery(original), true);
  assert.ok(await boss.admission(id(638), original.attempt));
  await check(638, 'held');
  await boss.finish(original.attempt, { paused: true });
  await boss.releaseDelivery(original.attempt);
  await review(boss, original, 649);
  assert.equal(await boss.requestDelivery(later), true);
  assert.ok(await boss.admission(id(626), later.attempt));
  const returned = resume(638, 'older');
  assert.equal(await boss.requestDelivery(returned), false);
  assert.equal(await boss.admission(id(638), returned.attempt, at('40:00')), false);
  const walkthrough = await check(626, 'held');
  await boss.finish(later.attempt, { paused: true });
  await boss.releaseDelivery(later.attempt);
  await review(boss, later, 650);
  assert.equal(await boss.requestDelivery(returned), true);
  assert.ok(await boss.admission(id(638), returned.attempt));
  assert.equal(await boss.requestDelivery(resume(626, 'later-again')), false);
  await check(638, 'held');
  mkdirSync('.issues/evidence', { recursive: true });
  writeFileSync(
    '.issues/evidence/boss-merge-order-browser.json',
    JSON.stringify(
      {
        frames,
        walkthroughs: [{ ...walkthrough, command: ['node', '--test', 'scripts/boss-merge-order-browser.check.mjs'] }],
      },
      null,
      2
    )
  );
});
