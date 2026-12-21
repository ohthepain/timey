import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { DesignShares } from './design-shares.mjs';

const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');

function session() {
  const versions = ['alpha', 'bravo', 'unshared'].map((id) => ({
    id,
    html: 'private project source',
    simulated: ['tempo'],
    instructions: 'private conversation',
    capture: { image: 'private screenshot' },
    records: ['private customer'],
    edits: { 'body > h1:nth-child(1)': { text: 'private heading', x: 5, y: 4 } },
    design: {
      accent: id === 'alpha' ? '#336699' : '#443388',
      actions: [{ kind: 'write', label: 'private name', target: 'private account' }],
    },
  }));
  return { id: 'operator-session', design: { versions } };
}
function review(url, path = '/review', body) {
  const headers = { Authorization: 'Bearer ' + new URL(url).hash.slice(1) };
  return fetch(new URL(path, url), { headers, method: body ? 'POST' : 'GET', body });
}

async function restrict(url) {
  const data = await (await review(url)).json();
  assert.deepEqual(
    data.versions.map((v) => v.id),
    ['alpha', 'bravo']
  );
  assert.doesNotMatch(JSON.stringify(data), /private|unshared|operator-session/);
  for (const path of [
    '/api/project-discuss',
    '/api/project-discuss-action',
    '/src/App.tsx',
    '/api/issues',
    '/review/unshared',
    '/api/operator',
    '/api/user',
  ]) {
    assert.equal((await review(url, path)).status, 403);
  }
  assert.equal(
    (await review(url, '/review', JSON.stringify({ id: 'unshared', element: '', comment: 'no' }))).status,
    403
  );
  assert.equal((await fetch(new URL('/review', url))).status, 403);
}
async function annotate(page) {
  const tool = page.getByLabel('Tool');
  await page.getByRole('button', { name: '+', exact: true }).click();
  assert.equal(await page.getByLabel('Sample tempo').inputValue(), '121');
  assert.equal(await page.locator('#demo h2').evaluate((el) => el.style.translate), '5px 4px');
  await page.getByRole('button', { name: 'Add sample' }).click();
  await page.getByText('New sample').waitFor();
  await tool.selectOption('Select element');
  await page.getByRole('button', { name: 'Add sample' }).click();
  assert.equal(await page.locator('#rows li').count(), 2);
  await page.getByLabel('Comment').fill('Move this action');
  await page.getByRole('button', { name: 'Send feedback' }).click();
  await page.getByText('Feedback sent').waitFor();
  await page.getByLabel('Version').selectOption('bravo');
  await tool.selectOption('Draw box');
  const rect = await page.locator('#demo').boundingBox();
  await page.mouse.move(rect.x + 20, rect.y + 20);
  await page.mouse.down();
  await page.mouse.move(rect.x + 160, rect.y + 96);
  await page.mouse.up();
  await page.getByText('Area selected').waitFor();
  await page.getByLabel('I prefer this alternative').check();
  await mkdir('.issues/evidence', { recursive: true });
  await page.screenshot({ path: '.issues/evidence/design-restricted.png' });
  await page.getByRole('button', { name: 'Send feedback' }).click();
  await page.getByText('Feedback sent').waitFor();
}
test('isolated review allows demonstration feedback and denies unshared data and operator actions', async (t) => {
  const shares = new DesignShares();
  t.after(() => shares.close());
  const owner = session();
  const input = { command: 'share', minutes: 30, ids: ['alpha', 'bravo'] };
  await shares.action(owner, input, 'ada');
  const [link] = shares.list(owner.id);
  assert.equal(link.actor, 'ada');
  assert.deepEqual(shares.list('other'), []);
  await restrict(link.url);
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(link.url);
  await annotate(page);
  const [first, second] = shares.list(owner.id)[0].feedback;
  assert.match(first.element, /BUTTON Add sample/);
  assert.equal(first.comment, 'Move this action');
  assert.equal(first.id, 'alpha');
  assert.ok(second.preferred && second.box.width > 0 && second.box.height > 0);
  assert.equal(second.id, 'bravo');
  await shares.action(owner, { command: 'revoke', shareId: link.id }, 'ada');
  assert.equal((await review(link.url)).status, 403);
  await page.getByText(/Review unavailable/).waitFor({ timeout: 8000 });
});

test('an independent link expires even when nobody revokes it', async (t) => {
  const shares = new DesignShares();
  t.after(() => shares.close());
  const owner = session();
  await shares.action(owner, { command: 'share', minutes: 1, ids: ['alpha'] });
  const [link] = shares.list(owner.id);
  assert.equal((await review(link.url)).status, 200);
  t.mock.method(Date, 'now', () => link.expires);
  assert.equal((await review(link.url)).status, 403);
  assert.equal(shares.list(owner.id)[0].url, null);
});
