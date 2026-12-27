import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture, issuePage, savedIssue } from './flow-chrome-fixture.mjs';

async function busyQueue(t, service) {
  const merging = await savedIssue(service, 'delivery');
  const working = await savedIssue(service, 'search');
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
    [working, 'running', 'Working', { executionStatus: 'working' }],
    [
      blocked,
      'queued',
      'Queued',
      { executionStatus: 'waiting-dependency', runWait: { reason: 'Waiting for delivery', dependencies: [working] } },
    ],
    [paused, 'paused', 'Paused', { paused: true, executionStatus: null }],
  ];
  const view = service.flows.view.bind(service.flows);
  t.mock.method(service.flows, 'view', async (...args) => {
    const result = await view(...args);
    result.queueEntries = entries.map(([issue, group]) => [issue.id, group]);
    for (const row of result.issues) {
      const entry = entries.find(([issue]) => issue.id === row.id);
      if (entry) Object.assign(row, entry[3]);
    }
    return result;
  });
  return entries;
}

async function inspectQueue(strip, entries, compact) {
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

test('Queue remembers both layouts and reveals compact details by pointer and keyboard', async (t) => {
  const app = await flowChromeFixture(t);
  const entries = await busyQueue(t, app.service);
  const { page, errors } = await issuePage(app, entries[0][0]);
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
  const expanded = await inspectQueue(strip, entries, false);
  const steps = [true, false].map((compact) => {
    const control = screen.getByRole('button', { name: compact ? 'Compact queue' : 'Expand queue' });
    return {
      screen,
      control,
      instruction: compact ? 'Select Compact queue beside Queue.' : 'Select Expand queue beside Queue.',
      expected: compact
        ? 'Tiles shrink and keep their issue numbers and status.'
        : 'Titles and prerequisite links return.',
      async act() {
        await control.click();
        await inspectQueue(strip, entries, compact);
        await page.reload();
        const sizes = await inspectQueue(strip, entries, compact);
        if (!compact) return assert.deepEqual(sizes, expanded);
        t.diagnostic(JSON.stringify({ expanded, compact: sizes }));
        sizes.forEach(({ width }, i) => assert.ok(width < expanded[i].width));
        await revealDetails(page, strip, entries);
        for (const [issue] of entries.slice(1)) {
          await strip.locator('[data-queue-issue="' + issue.id + '"] [data-queue-number]').click();
          await page.locator('#graph:not([inert])[data-issue="' + issue.id + '"]').waitFor();
        }
        await page.mouse.move(0, 0);
      },
    };
  });
  const recording = await captureTutorial('Factory', steps);
  assert.deepEqual(errors, []);
  writeFileSync(
    join(output, 'proof.json'),
    JSON.stringify({
      walkthroughs: [{ ...recording, command: ['node', '--test', 'scripts/flow-compact-queue-browser.check.mjs'] }],
    })
  );
});
