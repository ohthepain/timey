import assert from 'node:assert/strict';
import { removeBrowserIssue, writeBrowserIssue } from './flow-browser-fixture.mjs';

export async function recentErrorBrowserChecks({ page, project, service, screenshot }) {
  const id = '20261217-recent-error';
  const message = 'The fixture Work check failed.';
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
  } finally {
    await page.goto('/');
    await removeBrowserIssue(project, id);
  }
}
