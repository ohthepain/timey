import assert from 'node:assert/strict';
import { captureTutorial } from './capture-tutorial.mjs';
import { removeBrowserIssue, writeBrowserIssue } from './flow-browser-fixture.mjs';

export async function checkErrorDismissal(page, control, instruction, running) {
  const banner = page.locator('#most-recent-error');
  await banner.waitFor();
  const message = await page.locator('#recent-error-message').textContent();
  await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction,
      expected: running
        ? 'The block starts and the previous error disappears.'
        : 'The banner disappears. Errors keeps the failure.',
      async act() {
        await control.click();
        await banner.waitFor({ state: 'hidden' });
        if (!running)
          assert.ok(
            await page.locator('#issue-tabs [aria-selected="true"]').evaluate((node) => document.activeElement === node)
          );
        if (running)
          await page
            .locator('#graph .block-card:has(.block-status.running) .block-label')
            .filter({ hasText: new RegExp('^' + running + '$') })
            .waitFor();
      },
    },
  ]);
  const url = page.url();
  for (const reopen of [false, true]) {
    if (reopen) {
      await page.goto('/');
      await page.goto(url);
    } else await page.reload();
    await page.locator('#issue-tab-errors').click();
    await page.locator('#issue-error-list li').filter({ hasText: message }).first().waitFor();
    assert.equal(await banner.isVisible(), false);
    await page.locator('#issue-tab-flow').click();
  }
}

async function checkBanner(banner, wrapped) {
  assert.equal(await banner.getByRole('heading').count(), 0);
  const button = await banner.getByRole('button').boundingBox();
  const label = await banner.getByText('Error:', { exact: true }).boundingBox();
  const box = await banner.boundingBox();
  const right = box.x + box.width - button.x - button.width;
  assert.ok(right >= 0 && right < 20, `Dismiss button is ${right}px from the right edge`);
  assert.ok(button.y >= box.y);
  assert.ok(button.y - box.y < 20);
  const lines = await banner.locator('p').evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const rows = new Map();
    for (const { x, y, right } of range.getClientRects()) {
      if (!rows.has(y)) rows.set(y, { x, y, right });
      rows.get(y).right = Math.max(rows.get(y).right, right);
    }
    return [...rows.values()];
  });
  assert.equal(lines.length > 1, wrapped);
  assert.ok(label.x + label.width <= lines[0].x && lines[0].x - label.x - label.width < 12);
  assert.ok(Math.abs(button.y - lines[0].y) < 5 && Math.abs(label.y - lines[0].y) < 5);
  assert.ok(lines.every((line) => line.x === lines[0].x));
  assert.ok(lines.every((line) => line.right <= button.x));
}

async function rejectResume(page) {
  await page.route('**/api/flow-action', (route) => route.fulfill({ json: { error: 'Fixture refused to resume.' } }), {
    times: 1,
  });
  await page.locator('#issue-playback[data-playback-mode="resume"]').click();
  await page.locator('#error-banner').getByText('Fixture refused to resume.').waitFor();
  await page.locator('#most-recent-error').waitFor();
  await page.locator('#dismiss-error').click();
}

export async function recentErrorBrowserChecks({ page, project, service, screenshot }) {
  const id = '20261217-recent-error';
  const message = 'Work failed.';
  await writeBrowserIssue(project, { id, title: 'Review a Work error', body: message });
  try {
    const issue = service.flows.selected(id);
    const addFailure = async (key, summary) => {
      const flow = service.flows.read(issue);
      const work = flow.blocks.find(({ kind }) => kind === 'work');
      work.attempts.push({ id: key, startedAt: new Date().toISOString(), status: 'failed', summary });
      await service.flows.store.save(flow, flow.revision);
    };
    await addFailure('failed-work', message);
    await page.goto('/?issue=' + id + '&block=request&tab=details');
    const banner = page.getByRole('region', { name: 'Most recent error' });
    await banner.getByText(message).click();
    assert.equal(await banner.getByRole('link').count(), 0);
    assert.deepEqual(
      await banner.getByRole('button').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label'))),
      ['Dismiss most recent error']
    );
    assert.equal(await page.locator('.block-card[data-block="request"]').getAttribute('aria-pressed'), 'true');
    await checkBanner(banner, false);
    await screenshot('recent-error-message');
    await rejectResume(page);
    await checkErrorDismissal(page, banner.getByRole('button'), 'Dismiss the Work error with ×.');
    await addFailure('repeat-work', message);
    await page.reload();
    await banner.getByText(message).waitFor();
    await page.locator('#issue-tab-errors').click();
    const failures = page.locator('#issue-error-list li').filter({ hasText: message });
    await failures.nth(1).waitFor();
    assert.equal(await failures.count(), 2);
    await failures.first().getByRole('button', { name: 'Open block details' }).click();
    assert.equal(await page.locator('.block-card[data-block="work"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#tab-details').getAttribute('aria-selected'), 'true');
    await screenshot('error-history-opens-work');
    await checkWidths(page, banner, message, addFailure, screenshot);
  } finally {
    await page.goto('/');
    await removeBrowserIssue(project, id);
  }
}

async function checkWidths(page, banner, message, addFailure, screenshot) {
  const viewport = page.viewportSize();
  try {
    for (const width of [1440, 640]) {
      await page.setViewportSize({ width, height: 900 });
      const longer = 'Work failed while checking the selected issue. '.repeat(10).trim();
      for (const summary of [message, longer]) {
        const wrapping = summary === longer;
        await addFailure(`work-${width}-${wrapping}`, summary);
        await page.reload();
        await banner.getByText(summary, { exact: true }).waitFor();
        await checkBanner(banner, wrapping);
        await screenshot(`recent-error-${width}-wrapped-${wrapping}`);
        await checkErrorDismissal(page, banner.getByRole('button'), 'Dismiss the Work error with ×.');
      }
    }
  } finally {
    await page.setViewportSize(viewport);
  }
}
