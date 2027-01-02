import { withQueueConfiguration } from './flow-browser-queue-configuration.mjs';
import { remoteIssueTools } from './factory-ui/remote-issue-tools.mjs';
import { captureTutorial } from './capture-tutorial.mjs';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock } from 'node:test';
import { stringify } from 'yaml';
import { bossBatchTarget } from './factory-ui/boss-batches.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { revealInboxRow, importBrowserIssues, removeBrowserIssues } from './flow-browser-fixture.mjs';

const holder = '20261208-queue-header-holder';
const fixture = [
  [143, 'Help panel'],
  [98, 'App shortcut'],
  [8, 'Close receipt'],
  [101, 'Theme picker'],
  [112, 'Empty state'],
  [20, 'Search filters'],
  [116, 'Merge summary'],
  [110, 'Sidebar width'],
  [126, 'Workspace'],
  [105, 'Delivery'],
].map(([number, nickname]) => {
  const id = '20261208-queue-header-' + number;
  const metadata = stringify({
    id,
    title: nickname + ' issue report',
    nickname,
    state: 'backlog',
    request_type: 'feature',
    ...(number === 143 && {
      github_issue: { workflow: true, id: 'I_queue_header', number, repository: 'fixture/timey', state: 'open' },
    }),
  });
  const dependency = number === 20 ? '\n## Blocked by\n\n20261208-queue-header-8\n' : '';
  return { id, number, nickname, report: '---\n' + metadata + '---\n\nQueue header fixture.\n' + dependency };
});

function issueId(number) {
  return fixture.find((entry) => entry.number === number).id;
}

function savedBatch(name, number, members, openedAt, outlineColor) {
  return {
    id: 'queue-header-' + name,
    issue: issueId(number),
    branch: 'boss/batch/queue-header-' + name,
    openedAt,
    outlineColor,
    base: null,
    included: {},
    rolledOver: [],
    repairs: [],
    workReservations: Object.fromEntries(members.map((member) => [issueId(member), 'fixture-run'])),
  };
}

function rgb(value) {
  const match = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(value);
  assert.ok(match, value);
  return match.slice(1).map(Number);
}

function luminance(channels) {
  const [red, green, blue] = channels.map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(first, second) {
  const values = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

function queueRows(strip) {
  return strip.getByRole('link').evaluateAll((links) =>
    links.map((link) => {
      const style = getComputedStyle(link);
      const background = getComputedStyle(link.closest('#factory-queue-strip').parentElement).backgroundColor;
      const title = link.querySelector('[data-queue-title]');
      const nickname = title.querySelector('[data-queue-nickname]');
      const status = link.querySelector('[data-queue-status]');
      const logo = title.querySelector('svg[aria-label="GitHub issue"]');
      return {
        id: link.dataset.queueIssue,
        reference: new URL(link.href).searchParams.get('issue'),
        number: link.querySelector('[data-queue-number]').innerText,
        nickname: nickname.innerText,
        status: status.innerText,
        statusOnLeft: status.getBoundingClientRect().right <= title.getBoundingClientRect().left,
        githubLogoAfterTitle: logo ? logo.getBoundingClientRect().left >= nickname.getBoundingClientRect().right : null,
        color: style.borderTopColor,
        width: style.borderTopWidth,
        style: style.borderTopStyle,
        background,
      };
    })
  );
}

function verifyOutlines(rows) {
  const colorAt = (number) => rows.find((row) => row.id === issueId(number)).color;
  const delivery = colorAt(8);
  const workspace = colorAt(101);
  const neutral = colorAt(20);
  assert.equal(delivery, colorAt(116));
  assert.equal(workspace, colorAt(110));
  const workspaceRgb = rgb(workspace);
  const distance = Math.hypot(...rgb(delivery).map((channel, index) => channel - workspaceRgb[index]));
  assert.ok(distance >= 64, `Batch outline RGB distance: ${distance}`);
  assert.notEqual(delivery, neutral);
  assert.notEqual(workspace, neutral);
  assert.equal(neutral, colorAt(112));
  const neutralRgb = rgb(neutral);
  assert.ok(Math.max(...neutralRgb) - Math.min(...neutralRgb) <= 40, 'Neutral outline uses a low-saturation gray');
  for (const color of [delivery, workspace]) {
    assert.ok(rgb(color).reduce((sum, channel) => sum + channel, 0) >= 345, color);
  }
  for (const row of rows) {
    assert.equal(row.style, 'solid');
    assert.equal(row.width, '2px');
    assert.ok(contrast(rgb(row.color), rgb(row.background)) >= 3, JSON.stringify(row));
  }
  return { delivery, workspace, neutral, background: rows[0].background };
}

async function observeScroll(page, strip, screenshot) {
  const geometry = () =>
    strip.evaluate((element) => {
      const strip = element.getBoundingClientRect();
      const links = [...element.querySelectorAll('a')];
      const first = links[0].getBoundingClientRect();
      const last = links.at(-1).getBoundingClientRect();
      return {
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        scrollLeft: element.scrollLeft,
        right: strip.right,
        lastRight: last.right,
        sameRow: links.every((link) => link.getBoundingClientRect().top === first.top),
      };
    });
  const start = await geometry();
  assert.equal(start.scrollLeft, 0);
  assert.ok(start.sameRow);
  assert.ok(start.scrollWidth > start.clientWidth && start.lastRight > start.right);
  await strip.hover();
  await page.mouse.wheel(start.scrollWidth, 0);
  await page.waitForFunction(() => {
    const strip = document.querySelector('#factory-queue-strip');
    return strip.scrollWidth - strip.clientWidth - strip.scrollLeft <= 1;
  });
  const end = await geometry();
  assert.ok(end.scrollLeft > 0 && end.lastRight <= end.right + 1);
  await screenshot('queue-header-scrolled');
  await strip.evaluate((element) => (element.scrollLeft = 0));
  return { start, end };
}

async function observeBatchName(page, strip, screenshot) {
  const tile = strip.getByRole('link').filter({ hasText: 'Close receipt' });
  const tooltip = page.locator('#factory-queue-tooltip').filter({ hasText: 'Delivery issue report' });
  const readTooltip = async () => {
    await tooltip.waitFor();
    const snapshot = await tile.evaluate((link) => ({
      text: document.getElementById('factory-queue-tooltip').innerText,
      description: document.getElementById(link.getAttribute('aria-describedby'))?.textContent,
    }));
    assert.equal(snapshot.description, snapshot.text);
    assert.match(
      snapshot.text,
      /^Delivery issue report\nWaiting for Run capacity\nWaiting for Run capacity\. · Position 3 (?:\d+:)?[0-5]\d:[0-5]\d$/
    );
    return snapshot;
  };
  await tile.hover();
  const { text: hover } = await readTooltip();
  await screenshot('queue-header-hover');
  await page.mouse.move(0, 0);
  await tooltip.waitFor({ state: 'hidden' });
  await strip.getByRole('link').nth(1).focus();
  await page.keyboard.press('Tab');
  const { text: focus, description } = await readTooltip();
  assert.equal(await tile.evaluate((link) => document.activeElement === link), true);
  await screenshot('queue-header-keyboard');
  await page.keyboard.press('Escape');
  await tooltip.waitFor({ state: 'hidden' });
  return { hover, focus, description, dismissedWithEscape: true };
}

async function checkMergePositions({ service, page, strip, coordination, run, session, output, screenshot }) {
  const boss = new BossDelivery(coordination, 'test/fixture', 'queue-header-fixture');
  const request = (number) => boss.admission(issueId(number), 'merge-' + number);
  const history = {};
  const observe = async (event, expected) => {
    service.flowChanges.notify('inbox');
    const snapshot = await page.waitForFunction((expected) => {
      const entries = [...document.querySelectorAll('[data-queue-issue]')].map((link) => {
        const number = link.querySelector('[data-queue-number]').innerText;
        const position = link.querySelector('[data-queue-position]')?.innerText;
        const working = link.querySelector(
          '[data-activity="unconfirmed"], [data-activity="implementation"], [data-activity="running"]'
        );
        return (position || (working ? 'Working' : '')) + number;
      });
      return entries.join() === expected.join() && entries;
    }, expected);
    history[event] = await snapshot.jsonValue();
    assert.deepEqual(history[event], expected);
    await screenshot('queue-' + event);
  };
  await run.configure(3);
  for (const number of [98, 110]) {
    const id = issueId(number);
    assert.ok(await run.grant(await run.find(id), session));
    const flow = service.flows.read(service.flows.selected(id));
    const work = flow.blocks.find(({ kind }) => kind === 'work');
    work.attempts.push({ id: 'work-' + number, status: 'running', startedAt: '2026-12-08T11:10:00Z', result: {} });
    await service.flows.store.save(flow, flow.revision);
  }
  const running = ['Working#98', 'Working#110'];
  const runs = [...running, '#143', '#8', '#112', '#20', '#116', '#126', '#105'];
  try {
    assert.ok(await request(20));
    assert.equal(await request(8), false);
    assert.equal(await request(116), false);
    await observe('mixed', ['M#20', 'M1#8', 'M2#116', ...running, '#143', '#112', '#126', '#105']);
    const control = strip.locator('[data-queue-issue]').first();
    await captureTutorial(
      'Factory',
      [
        {
          screen: page.locator('#factory-queue-row'),
          control,
          instruction: 'Open the issue marked M. M1 and M2 show which issues are next.',
          expected: 'The issue holding the delivery slot opens.',
          async act() {
            await control.click();
            await page.locator('#issue-title').filter({ hasText: 'Search filters' }).waitFor();
          },
        },
      ],
      undefined,
      process.env.TIMEY_FOCUSED_TEST_OUTPUT || output
    );
    await boss.finish('merge-20');
    await observe('completed', ['M1#8', 'M2#116', ...running, '#143', '#112', '#20', '#126', '#105']);
    assert.ok(await request(8));
    await observe('promoted', ['M#8', 'M1#116', ...running, '#143', '#112', '#20', '#126', '#105']);
    await boss.finish('merge-8', { paused: true });
    await observe('paused', ['M1#116', ...running, '#143', '#8', '#112', '#20', '#126', '#105']);
    assert.ok(await request(116));
    await observe('resumed', ['M#116', ...running, '#143', '#8', '#112', '#20', '#126', '#105']);
    await boss.finish('merge-116', { paused: true, uncertain: true });
    await observe('failed', runs);
  } finally {
    for (const number of [20, 8, 116]) await boss.finish('merge-' + number);
  }
  await checkBatchFinal({ service, coordination, run, session, observe, page, strip, output, running, screenshot });
  writeFileSync(join(output, 'queue-positions.json'), JSON.stringify(history));
}

async function checkUnavailableRuns(service, coordination, strip, screenshot) {
  const other = new BossDelivery(coordination, 'test/fixture', 'queue-header-fixture');
  const capacity = service.flows.runCapacity;
  const queue = capacity.queue();
  const unavailable = mock.method(capacity, 'queue', () => ({
    ...queue,
    async read() {
      throw Error('Run queue unavailable');
    },
  }));
  try {
    assert.ok(await other.admission(issueId(8), 'other-holder'));
    assert.equal(await other.admission(issueId(116), 'other-first'), false);
    assert.equal(await other.admission(issueId(105), 'other-second'), false);
    await other.finish('other-holder');
    service.flowChanges.notify('inbox');
    await strip.getByText('#98', { exact: true }).waitFor({ state: 'detached' });
    await strip
      .locator('[data-queue-issue="' + issueId(105) + '"] [data-queue-position]')
      .waitFor({ state: 'attached' });
    await screenshot('queue-unavailable');
    const position = (number) =>
      strip
        .locator('[data-queue-issue="' + issueId(number) + '"] [data-queue-position]')
        .evaluateAll((items) => items[0]?.getAttribute('aria-label') ?? null);
    const final = strip.locator('[data-queue-issue="' + issueId(126) + '"]');
    assert.ok(await final.isVisible());
    assert.equal(await final.locator('[data-queue-position]').count(), 0);
    assert.equal(await position(116), 'Waiting for Merge slot 1');
    assert.equal(await position(105), 'Waiting for Merge slot 2');
  } finally {
    unavailable.mock.restore();
    for (const attempt of ['other-holder', 'other-first', 'other-second']) await other.finish(attempt);
  }
}

async function checkBatchFinal({
  service,
  coordination,
  run,
  session,
  observe,
  page,
  strip,
  output,
  running,
  screenshot,
}) {
  const boss = new BossDelivery(coordination, 'test/fixture', bossBatchTarget);
  const batch = savedBatch('workspace', 126, [143, 112], '2026-12-08T11:00:00Z', [66, 149, 189]);
  await boss.update((target) => {
    target.batches = [{ ...batch, issueReady: true, stoppedAttempt: 'previous-final' }];
  });
  const finalize = () => boss.admission(batch.issue, 'workspace-final', undefined, batch.id);
  const child = () => boss.admission(issueId(112), 'child-112');
  const rest = ['#143', '#8', '#20', '#116'];
  try {
    assert.ok(await boss.admission(issueId(143), 'child-143'));
    await boss.finish('child-143', { result: { revision: 'first' } });
    await run.request(
      { issueId: issueId(112), blockId: 'work', batchTarget: bossBatchTarget, createdBy: session },
      await run.find(issueId(112))
    );
    assert.equal(await finalize(), false);
    await observe('pending-work', [...running, ...rest, '#126', '#105', '#112']);
    await checkUnavailableRuns(service, coordination, strip, screenshot);
    await observe('recovered-pending', [...running, ...rest, '#126', '#105', '#112']);
    assert.ok(await boss.admission(issueId(20), 'slot-holder'));
    assert.equal(await child(), false);
    await boss.finish('slot-holder');
    await observe('blocked-final', ['M1#112', ...running, ...rest, '#126', '#105']);
    const control = strip.locator('[data-queue-issue]').first();
    await captureTutorial(
      'Factory',
      [
        {
          screen: page.locator('#factory-queue-row'),
          control,
          instruction: 'Open the child marked M1. Its batch, Workspace, waits without a number.',
          expected: 'Empty state opens as the next eligible merge.',
          async act() {
            await control.click();
            await page.locator('#issue-title').filter({ hasText: 'Empty state' }).waitFor();
          },
        },
      ],
      undefined,
      process.env.TIMEY_FOCUSED_TEST_OUTPUT || output
    );
    assert.equal(await finalize(), false);
    assert.ok(await child());
    await observe('child-merging', ['M#112', ...running, ...rest, '#126', '#105']);
    await boss.finish('child-112', { result: { revision: 'second' } });
    await run.cancel(issueId(112));
    await observe('eligible-final', ['M1#126', ...running, ...rest, '#105']);
    for (const { id } of fixture) await run.cancel(id);
    await run.cancel(holder);
    assert.deepEqual((await run.read()).entries, []);
    await observe('empty-queue', ['M1#126']);
    assert.ok(await finalize());
    await observe('final-merging', ['M#126']);
  } finally {
    for (const attempt of ['child-143', 'slot-holder', 'child-112', 'workspace-final']) await boss.finish(attempt);
  }
}

async function checkPrerequisiteRead({ flows }, run, page, strip, screenshot) {
  const capacity = flows.runCapacity;
  const id = issueId(20);
  const source = issueId(8);
  const ticket = await run.request({ issueId: id, kind: 'route', createdBy: capacity.session });
  await capacity.grant(run, ticket);
  const tile = strip.locator('[data-queue-issue="' + id + '"]');
  const sidebar = await revealInboxRow(page, { id });
  await tile.getByText('Waiting for #8', { exact: true }).waitFor();
  await strip.locator('[data-prerequisite="' + source + '"]').waitFor({ state: 'attached' });
  const read = flows.read.bind(flows);
  const delivery = mock.method(flows, 'read', (issue, ...args) => {
    const flow = read(issue, ...args);
    return issue.id === source ? { ...flow, merged: { pr: 8, revision: 'delivered' } } : flow;
  });
  const stores = flows.service.projectStores;
  const refresh = stores.refresh.bind(stores);
  const failure = mock.method(stores, 'refresh', async (options) => {
    if (options?.issueIds?.includes(source)) throw Error('Coordination unavailable');
    return refresh(options);
  });
  try {
    try {
      await capacity.grant(run, await run.find(id));
    } finally {
      failure.mock.restore();
    }
    assert.equal((await run.find(id)).state, 'queued');
    const tools = remoteIssueTools(flows.service, { flows: () => flows });
    const status = await tools.issue_status.run({ issueId: id });
    const list = await tools.issues_list.run({ location: 'open', issueId: id });
    for (const { activity } of [status.issue, list.issues[0]]) {
      assert.equal(activity.freshness, 'unconfirmed');
      assert.equal(activity.blocker, undefined);
      assert.match(activity.detail, /Cannot check prerequisites/);
    }
    await tile.getByText('Activity unconfirmed', { exact: true }).waitFor();
    await sidebar
      .locator('[role=tooltip][data-activity="unconfirmed"]')
      .filter({ hasText: 'Activity unconfirmed' })
      .first()
      .waitFor({ state: 'attached' });
    for (const area of [strip, page.locator('#open-issues')]) {
      assert.equal(await area.locator('[data-prerequisite="' + source + '"], [data-activity-blocker]').count(), 0);
      assert.doesNotMatch(await area.textContent(), /Waiting for #8\b/);
    }
    await screenshot('queue-unconfirmed');
    assert.equal((await capacity.grant(run, await run.find(id))).state, 'granted');
  } finally {
    delivery.mock.restore();
  }
}

async function clearFixtureRunMessages(coordination) {
  const ids = new Set([holder, ...fixture.map(({ id }) => id)]);
  const messages = await coordination.list('boss/messages/', ({ key, revision, value }) => {
    if (value.type === 'run-slot-request' && ids.has(value.scope.issueId)) return { key, revision };
  });
  if (messages.length)
    await coordination.commit(
      'queue-header-cleanup/' + crypto.randomUUID(),
      messages,
      messages.map(({ key }) => ({ key, value: null }))
    );
}

export async function queueHeaderBrowserChecks({ page, service, project, screenshot, output, candidate }) {
  const { coordination } = await ensureProjectStores(service);
  const boss = new BossDelivery(coordination, 'test/fixture', bossBatchTarget);
  const { value = {} } = (await coordination.get(boss.key)) ?? {};
  const { managed = false, batches: priorBatches = [] } = value;
  const run = bossRunQueue(coordination);
  const { limit } = await run.read();
  const session = service.flows.runCapacity.session;
  const themePicker = issueId(101);
  const viewport = page.viewportSize();
  const batches = [
    {
      ...savedBatch('delivery', 105, [8, 116], '2026-12-08T10:00:00Z', [206, 93, 120]),
      sealedAt: '2026-12-08T11:00:00Z',
    },
    savedBatch('workspace', 126, [101, 110], '2026-12-08T11:00:00Z', [66, 149, 189]),
  ];
  await importBrowserIssues(project, fixture);
  try {
    await boss.update((target) => {
      target.managed = true;
      target.batches = batches;
    });
    await run.configure(1);
    assert.ok(await run.grant(await run.request({ issueId: holder, createdBy: session }), session));
    for (const { id, nickname } of fixture.filter(({ id }) => id !== themePicker)) {
      await run.request({ issueId: id, title: nickname, createdBy: session });
    }

    await page.setViewportSize({ width: 1150, height: 900 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto('/?issue=' + themePicker);
    const strip = page.locator('#factory-queue-strip');
    const updatedTile = strip.getByRole('link').filter({ hasText: 'Theme picker' });
    await revealInboxRow(page, { id: themePicker });
    await strip.getByRole('link').filter({ hasText: 'Help panel' }).waitFor();
    assert.equal(await updatedTile.count(), 0, 'An unstarted issue belongs only in the sidebar.');
    await page.locator('#issue-playback[data-playback-mode="start"]').click();
    await updatedTile.getByText('Waiting for Run capacity', { exact: true }).waitFor();
    assert.equal((await run.find(themePicker)).state, 'queued');
    assert.equal(await strip.evaluate((node) => !!node.closest('.factory-header')), true);

    const darkRows = await queueRows(strip);
    assert.deepEqual(
      darkRows.map(({ id, reference, number, nickname, status }) => ({ id, reference, number, nickname, status })),
      [...fixture.filter(({ id }) => id !== themePicker), fixture.find(({ id }) => id === themePicker)].map(
        ({ id, number, nickname }) => ({
          id,
          reference: String(number),
          number: '#' + number,
          nickname,
          status: 'Waiting for Run capacity',
        })
      )
    );
    assert.ok(darkRows.every(({ statusOnLeft }) => statusOnLeft));
    assert.deepEqual(
      darkRows.map(({ githubLogoAfterTitle }) => githubLogoAfterTitle),
      darkRows.map(({ id }) => (id === issueId(143) ? true : null))
    );
    const dark = verifyOutlines(darkRows);
    await screenshot('queue-header-dark');
    const scroll = await observeScroll(page, strip, screenshot);
    const tooltip = await observeBatchName(page, strip, screenshot);

    await page.emulateMedia({ colorScheme: 'light' });
    const light = verifyOutlines(await queueRows(strip));
    assert.equal(dark.background, 'rgb(39, 39, 39)');
    assert.deepEqual(light, { ...dark, background: 'rgb(255, 255, 255)' });
    await screenshot('queue-header-light');

    await updatedTile.focus();
    assert.ok(await strip.evaluate((element) => element.scrollLeft > 0));
    await page.reload();
    await updatedTile.getByText('Waiting for Run capacity', { exact: true }).waitFor();
    assert.equal(await strip.evaluate((element) => element.scrollLeft), 0);
    const refreshed = verifyOutlines(await queueRows(strip));
    assert.deepEqual(refreshed, light);
    const stored = (await coordination.get(boss.key)).value.batches.map(({ id, outlineColor }) => ({
      id,
      outlineColor,
    }));
    assert.deepEqual(
      stored.map(({ outlineColor }) => outlineColor),
      [rgb(dark.delivery), rgb(dark.workspace)]
    );
    assert.equal(await service.flows.runCapacity.cancel(themePicker), true);
    await updatedTile.waitFor({ state: 'detached' });
    await revealInboxRow(page, { id: themePicker });
    await checkMergePositions({ service, page, strip, coordination, run, session, output, screenshot });
    await withQueueConfiguration({ page, project, root: process.cwd() }, () =>
      checkPrerequisiteRead(service, run, page, strip, screenshot)
    );
    writeFileSync(
      join(output, 'queue-header-proof.json'),
      JSON.stringify(
        { candidate, darkRows, dark, light, scroll, tooltip, refreshed, stored, removedAfterCancel: true },
        null,
        2
      ) + '\n'
    );
  } finally {
    await page.goto('about:blank', { waitUntil: 'commit' });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize(viewport);
    for (const { id } of fixture) await run.cancel(id);
    await run.cancel(holder);
    await run.configure(limit);
    await clearFixtureRunMessages(coordination);
    await boss.update((target) => {
      target.managed = managed;
      target.batches = priorBatches;
    });
    await removeBrowserIssues(
      project,
      fixture.map(({ id }) => id)
    );
  }
}
