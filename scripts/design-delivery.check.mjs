import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { readStoreConfig } from './factory-ui/stores/config.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { deliveryReport } from './design-delivery.mjs';

const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');
function controls(width, works) {
  return `<!doctype html><style>button{appearance:none;border:0;background:#3255aa;color:white;height:44px;font:16px system-ui;width:${width}px}@media(max-width:480px){button{width:50%}}</style><button onclick="${works ? "this.textContent='Stop'" : ''}">Play</button>`;
}

async function retained(root) {
  const { projectId } = readStoreConfig(root, { persistIdentity: true });
  const store = await openArtifactStore({ id: 'files', kind: 'files' }, { projectId, root });
  const approval = {
    id: 'original',
    versionId: 'pinned',
    version: { id: 'pinned', html: controls(120, true), simulated: ['Audio'], missing: ['Device unavailable'] },
  };
  const ref = await store.put({ body: JSON.stringify(approval) });
  return ['---', 'id: practice', '---', 'Approved design evidence', '```json', JSON.stringify(ref), '```'].join('\n');
}

async function renderReview(t) {
  const builder = createRequire(require.resolve('vite/package.json'))('esbuild');
  const script = await builder.build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
      import { createRoot } from 'react-dom/client';
      import { DeliveryReview } from './src/components/DeliveryReview';
      const design={
        versions:[{id:'newer',html:'Later experiment'}],
        approvals:[{id:'original',versionId:'pinned'},{id:'next',versionId:'newer'}],
        previousProposals:[{approvalId:'original',status:'completed',items:[{issueId:'practice',title:'Transport'}]}]
      };
      createRoot(document.body).render(<DeliveryReview design={design} draft={text=>document.title=text}/>);`,
    },
    bundle: true,
    write: false,
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addScriptTag({ content: script.outputFiles[0].text });
  return page;
}

function scenario() {
  let width = 180,
    works = false;
  const observe = (frame) => frame.locator('button').textContent();
  return {
    viewports: [
      { width: 390, height: 450 },
      { width: 1000, height: 600 },
    ],
    steps: [
      { name: 'Ready', selector: 'button', observe },
      {
        name: 'Play',
        selector: 'button',
        act: async (frame) => {
          await frame.locator('button').click();
          await frame.page().mouse.move(0, 0);
        },
        observe,
      },
    ],
    open: (page) => page.setContent(controls(width, works)),
    correct: () => {
      works = true;
      return 'Connected the play handler.';
    },
    finish: () => {
      width = 120;
    },
    engineering: () => ({
      revision: 'demo',
      reuse: 'Reused responsive button styling',
      replacements: 'Connected the click handler',
      tests: 'Play changes to Stop',
      simulations: ['Audio output'],
    }),
  };
}

async function load(page, value) {
  await page
    .getByLabel('Delivery report')
    .setInputFiles({ name: 'review.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)) });
}

test('review compares the issue pin after edits and keeps correction and acceptance separate', async (t) => {
  await mkdir('.issues/evidence', { recursive: true });
  const root = await mkdtemp('.issues/evidence/delivery-');
  const report = await retained(root);
  const demo = scenario();
  await assert.rejects(deliveryReport(root, report, 'newer', demo), /no retained evidence/);
  const partial = await deliveryReport(root, report, 'pinned', demo);
  assert.match(partial.initial.join('\n'), /Layout differs/);
  assert.match(partial.initial.join('\n'), /Appearance differs/);
  assert.match(partial.initial.join('\n'), /Behavior differs/);
  assert.ok(partial.rows[0].differences.length === 0);
  assert.match(partial.rows[2].differences.join(' '), /Layout differs/);
  assert.doesNotMatch(JSON.stringify(partial.rows), /Behavior differs/);
  const page = await renderReview(t);
  await load(page, { ...partial, versionId: 'newer' });
  await page.getByRole('alert').waitFor();
  await load(page, partial);
  await page.getByText('Connected the play handler.').waitFor();
  assert.equal(await page.locator('img').count(), 8);
  await page.getByText(/Device unavailable/).waitFor();
  await page.getByText(/Audio output/).waitFor();
  await page.screenshot({ path: join(root, 'remaining.png'), fullPage: true });
  await page.getByLabel('Correction request').fill('Reduce the width');
  await page.getByText('Draft correction request').click();
  assert.match(await page.title(), /practice.*pinned.*Reduce the width/s);
  demo.finish();
  const final = await deliveryReport(root, report, 'pinned', demo);
  await writeFile(join(root, 'final.json'), JSON.stringify(final));
  assert.deepEqual(final.initial, []);
  await load(page, final);
  await page.getByText(/No differences detected in these checks/).waitFor();
  await page.getByText(/Final acceptance is yours/).waitFor();
  assert.equal(await page.getByRole('button', { name: /accept/i }).count(), 0);
  await page.screenshot({ path: join(root, 'matched.png'), fullPage: true });
  await writeFile(join(root, 'comparison.json'), JSON.stringify(partial));
  console.log('Delivery comparison evidence', root);
});
