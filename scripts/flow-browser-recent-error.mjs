import { captureTutorial } from './capture-tutorial.mjs';
import assert from 'node:assert/strict';
import { removeBrowserIssue, writeBrowserIssue } from './flow-browser-fixture.mjs';

export async function recentErrorBrowserChecks({ page, project, service, screenshot }) {
  const id = '20261217-recent-error';
  const message = 'Work failed.';
  await writeBrowserIssue(project, { id, title: 'Review a Work error', body: message });
  try {
    const flow = service.flows.read(service.flows.selected(id));
    const work = flow.blocks.find(({ kind }) => kind === 'work');
    work.attempts.push({ id: 'failed-work', startedAt: new Date().toISOString(), status: 'failed', summary: message });
    await service.flows.store.save(flow, flow.revision);
    await page.goto('/?issue=' + id + '&block=request&tab=details');
    const banner = page.getByRole('region', { name: 'Most recent error' });
    await banner.getByText(message).click();
    assert.equal(await banner.getByRole('link').count(), 0);
    assert.deepEqual(
      await banner.getByRole('button').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label'))),
      ['Dismiss most recent error']
    );
    assert.equal(await page.locator('.block-card[data-block="request"]').getAttribute('aria-pressed'), 'true');
    await screenshot('recent-error-message');
    await page.locator('#issue-tab-errors').click();
    await page
      .locator('#issue-error-list li')
      .filter({ hasText: message })
      .getByRole('button', { name: 'Open block details' })
      .click();
    assert.equal(await page.locator('.block-card[data-block="work"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#tab-details').getAttribute('aria-selected'), 'true');
    await screenshot('error-history-opens-work');
    await checkWidths(page, banner, message, false);
    const longer = 'Work failed while checking the selected issue. '.repeat(10).trim();
    const next = service.flows.read(service.flows.selected(id));
    next.blocks
      .find(({ kind }) => kind === 'work')
      .attempts.push({
        id: 'long-error',
        startedAt: new Date().toISOString(),
        status: 'failed',
        summary: longer,
      });
    await service.flows.store.save(next, next.revision);
    await checkWidths(page, banner, longer, true);
  } finally {
    await page.goto('/');
    await removeBrowserIssue(project, id);
  }
}

async function checkBanner(page, banner, message, wrapping) {
  await banner.getByText(message, { exact: true }).waitFor();
  const control = banner.getByRole('button', { name: 'Dismiss most recent error' });
  const bounds = await banner.evaluate((node) => {
    const rect = (selector) => node.querySelector(selector).getBoundingClientRect();
    const button = rect('button');
    const heading = rect('h2');
    const body = rect('p');
    const range = document.createRange();
    range.selectNodeContents(node.querySelector('p'));
    return {
      aligned: Math.abs(button.y + button.height / 2 - heading.y - heading.height / 2) < 2,
      right: node.getBoundingClientRect().right - button.right,
      separate: heading.right <= button.left && body.right <= button.left,
      rows: range.getClientRects().length,
      gap: body.top - heading.bottom,
    };
  });
  assert.equal(bounds.aligned, true, JSON.stringify(bounds));
  assert.equal(bounds.separate, true, JSON.stringify(bounds));
  assert.ok(bounds.right >= 0 && bounds.right < 20, JSON.stringify(bounds));
  assert.ok(bounds.gap >= 0 && bounds.gap < 12, JSON.stringify(bounds));
  assert.equal(bounds.rows > 1, wrapping, JSON.stringify(bounds));
  await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Dismiss the most recent error.',
      expected: 'The banner closes and focus returns to the selected issue tab.',
      async act() {
        await control.click();
        await banner.waitFor({ state: 'hidden' });
        assert.ok(
          await page.locator('#issue-tabs [aria-selected="true"]').evaluate((node) => document.activeElement === node)
        );
      },
    },
  ]);
}

async function checkWidths(page, banner, message, wrapping) {
  const viewport = page.viewportSize();
  try {
    for (const width of [1440, 640]) {
      await page.setViewportSize({ width, height: 900 });
      await page.reload();
      await checkBanner(page, banner, message, wrapping);
    }
  } finally {
    await page.setViewportSize(viewport);
  }
}
