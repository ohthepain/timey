import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { removeBrowserIssues } from './flow-browser-fixture.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { registeredProjectStores } from './factory-ui/stores/report-access.mjs';
import { resolveIssueStorage } from './factory-ui/stores/settings.mjs';

const batch = { id: '20261203-included-boss-batch', title: 'Boss batch membership fixture' };
const contributions = Array.from({ length: 101 }, (_, index) => ({
  id: '20261203-included-boss-issue-' + index,
  title: 'Batch contribution ' + (index + 1),
  number: 9100 + index,
}));

async function seedBatch(service, project) {
  await ensureProjectStores(service);
  const stores = registeredProjectStores(project);
  const { storeId, artifactStoreId } = resolveIssueStorage(project);
  const included = [batch, ...contributions];
  for (const { id, title, number } of included) {
    const metadata = stringify({ id, title, state: 'backlog', request_type: 'feature' });
    await stores.importIssue({
      id,
      number,
      report: '---\n' + metadata + '---\n\n' + title + '\n',
      location: 'open',
      storeId,
      artifactStoreId,
      operationId: 'fixture-' + id,
    });
  }
  await stores.refresh({ issueIds: included.map(({ id }) => id) });
  const flow = service.flows.read(service.flows.selected(batch.id));
  flow.bossBatch = 'included-issues-fixture';
  flow.bossContributions = contributions;
  const recorded = await service.flows.store.save(flow, flow.revision);
  return recorded.bossContributions;
}

export async function bossBatchIssuesBrowserChecks({ page, service, project, output, candidate, screenshot }) {
  const recorded = await seedBatch(service, project);
  await page.goto('/?issue=' + batch.id);
  const heading = page.getByRole('heading', { name: 'Included issues', exact: true });
  await heading.waitFor({ state: 'visible' });
  const directUrl = page.url();
  assert.equal(new URL(directUrl).searchParams.has('block'), false);

  const links = page.getByRole('region', { name: 'Included issues', exact: true }).getByRole('link');
  const rendered = await links.evaluateAll((elements) =>
    elements.map((link) => ({
      id: new URL(link.href).searchParams.get('issue'),
      label: link.innerText.trim(),
    }))
  );
  assert.deepEqual(
    rendered,
    recorded.map(({ id, number, title }) => ({ id, label: `#${number} ${title}` }))
  );
  await screenshot('boss-batch-included-issues');

  const destination = contributions.at(-1);
  await links.last().click();
  await page.waitForURL((url) => url.searchParams.get('issue') === destination.id);
  await page.locator('#issue-title').filter({ hasText: destination.title }).waitFor();
  await heading.waitFor({ state: 'hidden' });
  const opened = { url: page.url(), title: await page.title() };
  assert.equal(opened.title, `#${destination.number} - ${destination.title}`);
  await screenshot('boss-batch-included-issue-opened');
  writeFileSync(
    join(output, 'boss-batch-included-issues.json'),
    JSON.stringify({ candidate, batch, directUrl, recorded, rendered, opened }, null, 2) + '\n'
  );
  await page.goto('about:blank', { waitUntil: 'commit' });
  await removeBrowserIssues(
    project,
    [batch, ...contributions].map(({ id }) => id)
  );
}
