import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture, issuePage, savedIssue } from './flow-chrome-fixture.mjs';

async function busyQueue(t, service) {
  const merging = await savedIssue(service, 'delivery');
  const holding = await savedIssue(service, 'review');
  const waiting = [];
  for (const name of ['publish', 'docs', 'tests']) waiting.push(await savedIssue(service, name));
  const working = await savedIssue(service, 'search');
  const nextWorker = await savedIssue(service, 'design');
  const nextQueued = await savedIssue(service, 'login');
  const blocked = await savedIssue(service, 'filters');
  const paused = await savedIssue(service, 'settings');
  const entries = [
    [
      merging,
      'merging',
      'Verifying',
      {
        activity: { code: 'verification', label: 'Verifying' },
        github: { number: 42, url: 'https://github.com/fixture/timey/issues/42' },
        queueBatch: { name: 'Blue batch', color: 'rgb(66, 149, 189)' },
      },
    ],
    [holding, 'holding', 'Waiting to merge', {}],
    ...waiting.map((issue) => [
      issue,
      'waiting-merge',
      'Waiting for Merge capacity',
      { activity: { code: 'merge-capacity', label: 'Waiting for Merge capacity' } },
    ]),
    [working, 'running', 'Working', { executionStatus: 'working' }],
    [nextWorker, 'running', 'Working', { executionStatus: 'working' }],
    [
      blocked,
      'queued',
      'Queued',
      { executionStatus: 'waiting-dependency', runWait: { reason: 'Waiting for delivery', dependencies: [working] } },
    ],
    [nextQueued, 'queued', 'Queued', { executionStatus: 'waiting-dependency' }],
    [paused, 'paused', 'Paused', { paused: true, executionStatus: null }],
  ];
  const numbers = [91, 12, 230001, 84, 32, 7, 88, 14, 52, 44];
  const view = service.flows.view.bind(service.flows);
  t.mock.method(service.flows, 'view', async (...args) => {
    const result = await view(...args);
    result.queueEntries = [...entries.slice(5), ...entries.slice(0, 5)].map(([issue, group]) => [issue.id, group]);
    for (const row of result.issues) {
      const i = entries.findIndex(([issue]) => issue.id === row.id);
      if (i !== -1) Object.assign(row, entries[i][3], { issueNumber: numbers[i] });
    }
    return result;
  });
  return { entries, numbers };
}

async function inspectQueue(strip, { entries, numbers }, compact) {
  await strip
    .locator('[data-queue-number]')
    .nth(numbers.length - 1)
    .waitFor();
  assert.deepEqual(
    await strip.locator('[data-queue-number]').allTextContents(),
    numbers.map((n) => '#' + n)
  );
  assert.deepEqual(await strip.locator('[data-queue-position]').allTextContents(), ['M', 'M1', 'M2', 'M3']);
  assert.equal(await strip.locator('[data-queue-position]').first().getAttribute('aria-label'), 'Currently merging');
  const sizes = [];
  for (const [issue, , status, fields] of entries) {
    const tile = strip.locator('[data-queue-issue="' + issue.id + '"]');
    await tile.waitFor();
    assert.equal(await tile.getByText(issue.title, { exact: true }).isVisible(), !compact);
    assert.equal(await tile.locator('[data-queue-status]').innerText(), status);
    assert.match(await tile.locator('[data-queue-number]').innerText(), /^#\d+$/);
    if (fields.github) {
      assert.ok(await tile.locator('svg[aria-label="GitHub issue"]').isVisible());
      assert.equal(await tile.evaluate((link) => getComputedStyle(link).borderTopColor), fields.queueBatch.color);
    }
    const { width, height } = await tile.boundingBox();
    sizes.push({ status, width, height });
  }
  assert.equal(
    await strip.locator('[data-run-wait]').filter({ hasText: 'Waiting for delivery' }).isVisible(),
    !compact
  );
  assert.equal(await strip.locator('[data-prerequisite]').isVisible(), !compact);
  return sizes;
}

async function revealDetails(page, strip, entries) {
  const tooltip = page.locator('#factory-queue-tooltip');
  for (const keyboard of [false, true]) {
    if (keyboard) {
      await page.mouse.move(0, 0);
      await strip.focus();
    }
    for (const [issue, , , fields] of entries) {
      const tile = strip.locator('[data-queue-issue="' + issue.id + '"]');
      if (keyboard) {
        await page.keyboard.press('Tab');
        assert.ok(await tile.evaluate((link) => link.matches(':focus')));
      } else await tile.hover();
      await tooltip.waitFor();
      const text = await tooltip.innerText();
      assert.ok(text.includes(issue.title), text);
      if (fields.runWait) {
        assert.ok(text.includes(fields.runWait.reason), text);
        assert.ok(text.includes(fields.runWait.dependencies[0].title), text);
      }
      if (fields.queueBatch) assert.ok(text.includes(fields.queueBatch.name), text);
    }
  }
}

async function recordLayout(screen, strip, prefix) {
  const { tiles, overflow, left, right } = await strip.evaluate((list) => {
    const bounds = list.getBoundingClientRect();
    const tiles = Array.from(list.querySelectorAll('[data-queue-issue]'), (link) => {
      const { left, right, top, bottom } = link.getBoundingClientRect();
      return { number: link.querySelector('[data-queue-number]').innerText, left, right, top, bottom };
    });
    return {
      tiles,
      overflow: list.scrollWidth - list.clientWidth,
      left: bounds.left,
      right: Math.min(innerWidth, bounds.right),
    };
  });
  assert.equal(overflow, 0);
  const rows = [...Map.groupBy(tiles, (tile) => tile.top).values()];
  if (prefix)
    assert.deepEqual(
      rows.slice(0, prefix.length).map((row) => row.length),
      prefix
    );
  for (const [index, row] of rows.entries()) {
    const reverse = index % 2 === 1;
    if (index) {
      const last = rows[index - 1].at(-1);
      const edge = reverse ? 'right' : 'left';
      assert.ok(row[0].top >= last.bottom);
      assert.ok(Math.abs(row[0][edge] - last[edge]) < 1, JSON.stringify(rows));
    }
    for (const [i, tile] of row.entries()) {
      assert.ok(tile.left >= left && tile.right <= right, JSON.stringify(tile));
      if (i) assert.ok(reverse ? tile.right < row[i - 1].left : tile.left > row[i - 1].right);
    }
  }
  return { rows, overflow, png: (await screen.screenshot()).toString('base64') };
}

async function exerciseWrapping(page, screen, strip, service, entries) {
  const resize = async (width, prefix) => {
    await page.setViewportSize({ width, height: 960 });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    return recordLayout(screen, strip, prefix);
  };
  const single = await resize(1920);
  assert.equal(single.rows.length, 1);
  assert.ok(new Set(single.rows[0].map((tile) => tile.right - tile.left)).size > 1);
  const partial = await resize(1040);
  assert.equal(partial.rows.length, 2);
  assert.ok(partial.rows[1].length < partial.rows[0].length);
  const narrow = await resize(610);
  assert.ok(narrow.rows.length >= 3);
  await revealDetails(page, strip, entries);
  await page.keyboard.press('Escape');
  const [first, second, , fourth, fifth] = single.rows[0];
  const pairWidth = Math.max(second.right - first.left, fifth.right - fourth.left);
  const inset =
    610 -
    (await strip.evaluate((list) => {
      const style = getComputedStyle(list);
      return list.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    }));
  const turnWidth = Math.ceil(inset + pairWidth);
  const turn = await resize(turnWidth, [2, 1, 2]);
  await revealDetails(page, strip, entries);
  await page.keyboard.press('Escape');
  const before = await resize(1248);
  const queued = entries.find(([, , status, fields]) => status === 'Queued' && !fields.runWait);
  const status = strip.locator('[data-queue-issue="' + queued[0].id + '"] [data-queue-status]');
  const original = queued[3];
  const label = 'Waiting for Run capacity';
  queued[3] = { executionStatus: 'waiting-run', activity: { code: 'run-capacity', label } };
  service.flowChanges.notify('inbox');
  await status.filter({ hasText: label }).waitFor();
  assert.equal(await status.innerText(), label);
  const live = await recordLayout(screen, strip);
  assert.ok(live.rows[0].length < before.rows[0].length);
  await revealDetails(page, strip, entries);
  await page.keyboard.press('Escape');
  queued[3] = original;
  service.flowChanges.notify('inbox');
  await status.filter({ hasText: 'Queued' }).waitFor();
  await page.setViewportSize({ width: 1040, height: 960 });
  return { single, partial, narrow, turn, turnWidth, before, live };
}

test('Queue remembers both layouts and reveals compact details by pointer and keyboard', async (t) => {
  const app = await flowChromeFixture(t);
  const queue = await busyQueue(t, app.service);
  const { entries } = queue;
  const { page, errors } = await issuePage(app, entries[0][0]);
  await page.setViewportSize({ width: 1040, height: 960 });
  const screen = page.locator('#factory-queue-row');
  const strip = page.locator('#factory-queue-strip');
  const output = process.env.TIMEY_FOCUSED_TEST_OUTPUT || '.issues/evidence/compact-queue';
  mkdirSync(output, { recursive: true });
  const button = screen.getByRole('button', { name: 'Compact queue' });
  await button.waitFor();
  const label = await screen.getByText('Queue', { exact: true }).boundingBox();
  const box = await button.boundingBox();
  assert.ok(
    box.x >= label.x + label.width - 1 &&
      box.x - label.x - label.width < 16 &&
      Math.abs(box.y + box.height / 2 - label.y - label.height / 2) < 5
  );
  assert.equal(await button.evaluate((el) => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
  const expanded = await inspectQueue(strip, queue, false);
  let layouts;
  const steps = [true, false].map((compact) => {
    const control = screen.getByRole('button', { name: compact ? 'Compact queue' : 'Expand queue' });
    return {
      screen,
      control,
      instruction: compact ? 'Select Compact queue beside Queue.' : 'Select Expand queue beside Queue.',
      expected: compact
        ? 'Follow the first row to the right. The lone tile spans the next row, so start the third row on the left.'
        : 'Titles and prerequisite links return.',
      async act() {
        await control.click();
        await inspectQueue(strip, queue, compact);
        await page.reload();
        const sizes = await inspectQueue(strip, queue, compact);
        if (!compact) {
          assert.deepEqual(sizes, expanded);
          assert.ok(await strip.evaluate((list) => list.scrollWidth > list.clientWidth));
          return;
        }
        t.diagnostic(JSON.stringify({ expanded, compact: sizes }));
        sizes.forEach(({ width }, i) => assert.ok(width < expanded[i].width));
        layouts = await exerciseWrapping(page, screen, strip, app.service, entries);
        for (const [issue] of entries.slice(1)) {
          await strip.locator('[data-queue-issue="' + issue.id + '"] [data-queue-number]').click();
          await page.locator('#graph:not([inert])[data-issue="' + issue.id + '"]').waitFor();
        }
        await page.mouse.move(0, 0);
        await page.setViewportSize({ width: layouts.turnWidth, height: 960 });
      },
    };
  });
  const recording = await captureTutorial('Factory', steps);
  assert.deepEqual(errors, []);
  writeFileSync(
    join(output, 'proof.json'),
    JSON.stringify({
      layouts,
      order: queue.numbers,
      positions: ['M', 'M1', 'M2', 'M3'],
      statuses: entries.map((entry) => entry[2]),
      walkthroughs: [{ ...recording, command: ['node', '--test', 'scripts/flow-compact-queue-browser.check.mjs'] }],
    })
  );
});
