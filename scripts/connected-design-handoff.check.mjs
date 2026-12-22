import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { connectedChatFixture, openFromFactory } from './connected-chat-browser-fixture.mjs';
import { initializeFolderSettings } from './factory-ui/issue-folder-settings.mjs';
import { git } from './factory-ui/common.mjs';

const words = 'Make these controls more compact. Put everything in a single row and show me two alternatives. Go.';
const combine = 'Use the layout from A, but keep the icons from B.';
const options = [
  { title: 'A', heading: 'Compact row', layout: 'row', buttonSize: 'compact', icons: 'text' },
  { title: 'B', heading: 'Transport symbols', layout: 'columns', buttonSize: 'compact', icons: 'symbols' },
];
function respond(message) {
  if (message.text === combine) {
    const [a, b] = message.designContext;
    return { text: 'Combined controls', design: { ...a.design, icons: b.design.icons } };
  }
  return { text: 'Two alternatives', designs: options };
}
function speechFixture() {
  window.SpeechRecognition = class {
    start() {}
    stop() {
      this.onresult({ results: [[{ transcript: window.testDictation }]] });
      this.onend();
    }
    abort() {}
  };
}
async function practiceData(context) {
  await context.route('**/src/services/moduleService.ts*', async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has('original')) return route.continue();
    url.searchParams.set('original', '1');
    const data = {
      id: 'milestone',
      title: 'Practice',
      beats: [
        {
          id: 'beat',
          name: 'Practice beat',
          moduleId: 'milestone',
          beatNotes: Array.from({ length: 8 }, (_, index) => ({
            id: 'note-' + index,
            index,
            barNum: 0,
            beatNum: Math.floor(index / 2),
            divisionNum: index % 2,
            subDivisionNum: 0,
            numSubDivisions: 1,
            noteString: 'kick',
            duration: 8,
            velocity: 100,
            microtiming: 0,
          })),
        },
      ],
    };
    return route.fulfill({
      contentType: 'application/javascript',
      body:
        'export * from ' +
        JSON.stringify(url.href) +
        ';export const getModuleByIdServerFn=async()=>' +
        JSON.stringify([data]) +
        '[0]',
    });
  });
}
async function checkNotation(page) {
  const ink = await page
    .locator('.notation svg')
    .first()
    .evaluate(async (svg) => {
      const image = new Image();
      image.src = document.querySelector('.factory-screen-dialog image').getAttribute('href');
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      const { x, y, width, height } = svg.getBoundingClientRect();
      const pixels = ctx.getImageData(x, y, width, Math.min(height, innerHeight - y)).data;
      return pixels.filter((v, i) => i % 4 === 0 && v < 100).length;
    });
  assert.ok(ink > 100, 'Shared preview includes staff lines');
}
async function selectTransport(page) {
  const transport = page.locator('.transport-controls');
  const box = await transport.boundingBox();
  assert.ok(box);
  await page.getByRole('button', { name: 'Select components' }).waitFor();
  await page.getByRole('button', { name: 'Preview screen' }).waitFor();
  await page.keyboard.press('Alt+s');
  await page.getByRole('button', { name: 'Preview sharing' }).click();
  await checkNotation(page);
  await page.getByRole('button', { name: 'Back to page' }).click();
  const svg = await page.getByLabel('Screen selection area').boundingBox();
  const point = (x, y) => [svg.x + (x / 1440) * svg.width, svg.y + (y / 900) * svg.height];
  await page.mouse.move(...point(box.x, box.y));
  await page.mouse.down();
  await page.mouse.move(...point(box.x + box.width, box.y + box.height), { steps: 4 });
  await page.mouse.up();
  await page.getByRole('button', { name: /Remove Play #/ }).waitFor();
  await page.getByRole('button', { name: 'Add reference' }).click();
}
function reports(project) {
  const path = join(project, '.issues');
  return readdirSync(path)
    .filter((n) => /^\d.*\.md$/.test(n))
    .map((n) => readFileSync(join(path, n), 'utf8'));
}
async function reviewApproval(app, project) {
  await app.getByText('Review for approval', { exact: true }).click();
  await app.getByLabel('Change scope').selectOption('context');
  await app
    .getByText(/View affected screen/)
    .first()
    .click();
  await app.getByLabel('Agreed scope').fill('Primary transport on Practice');
  await app.getByLabel('Unaffected cases').fill('Sequence and device settings');
  await app.getByLabel('Approval rationale').fill('Keep all controls visible in one row');
  await app.getByRole('button', { name: 'Approve design', exact: true }).click();
  const prepare = app.getByRole('button', { name: 'Create issues', exact: true });
  const problem = app.getByRole('alert').filter({ hasText: /error|failed|unavailable|choose|review/i });
  await prepare.or(problem).first().waitFor({ timeout: 45000 });
  assert.equal(await problem.count(), 0, await problem.allTextContents().then((messages) => messages.join(' ')));
  assert.equal(reports(project).length, 0);
  await prepare.click();
  await app.getByRole('button', { name: 'Cancel handoff' }).click();
  await app.getByText('Handoff cancelled.').waitFor();
  assert.equal(reports(project).length, 0);
  await prepare.click();
  const split = app.getByRole('button', { name: 'Split proposal' });
  const titles = app.getByLabel('Issue title', { exact: true });
  await split.first().click();
  await titles.nth(1).fill('Compact labels');
  await app.getByLabel('Combine into').nth(1).selectOption({ index: 1 });
  await split.first().click();
  await titles.nth(1).fill('Excluded presentation change');
  await app.getByLabel('Include proposal').nth(1).uncheck();
  await titles.first().fill('Compact Practice transport');
  await app.getByRole('button', { name: 'Save breakdown' }).click();
  await app.getByRole('button', { name: 'Confirm reviewed changes' }).click();
  await app.waitForFunction(
    () =>
      document.querySelector('[aria-label="Reviewed breakdown"]')?.textContent.includes('completed') &&
      !Array.from(document.querySelectorAll('button')).some((b) => b.textContent === 'Resume handoff'),
    null,
    { timeout: 45000 }
  );
  assert.ok(
    reports(project).some(
      (report) => report.includes('Compact Practice transport') && report.includes('Approved design evidence')
    )
  );
}
test('dictated Practice alternatives combine into a pinned, reviewed idle issue', async (t) => {
  const f = await connectedChatFixture(t, respond);
  initializeFolderSettings(f.project);
  git(f.project, 'fetch', '--quiet', '--depth=1', process.cwd(), process.env.VITE_FACTORY_REVISION);
  writeFileSync(
    join(f.project, '.issues/factory-ui/project-app.json'),
    JSON.stringify({ url: new URL('/module/milestone', f.appUrl).href })
  );
  await practiceData(f.context);
  await f.context.addInitScript(speechFixture);
  const factory = await f.context.newPage();
  await factory.goto(f.url + '/?projectTab=discuss');
  await factory.locator('#discuss-new').click();
  factory.on('response', async (response) => {
    if (response.url().endsWith('/api/project-discuss-action') && response.status() >= 400)
      console.error('Factory action failed', response.request().postDataJSON()?.command, await response.text());
  });
  const sent = [];
  factory.on('request', (req) => {
    if (req.url().endsWith('/api/project-discuss-action') && req.postDataJSON()?.action === 'send')
      sent.push(req.postDataJSON().text);
  });
  const app = await openFromFactory(factory);
  await app.getByText('Practice beat', { exact: true }).waitFor();
  await app.locator('.module-page .score-row').first().click();
  await selectTransport(app);
  await app.evaluate((text) => (window.testDictation = text), words);
  await app.keyboard.down('Alt');
  await app.keyboard.press('KeyD');
  await app.keyboard.up('Alt');
  await app.locator('.transport-controls').getByRole('button', { name: 'Play', exact: true }).waitFor();
  f.reply.resolve();
  const versions = app.getByLabel('Design version', { exact: true });
  await versions.locator('option').nth(2).waitFor({ state: 'attached' });
  assert.deepEqual(sent, [words.replace(/ Go\.$/, '')]);
  await app
    .getByLabel('Prototype notifications')
    .getByText(/ · B$/)
    .waitFor();
  assert.equal(await app.getByLabel('Prototype notifications').locator('p').count(), 2);
  await app.getByRole('button', { name: 'Dismiss notifications' }).click();
  await versions.selectOption({ index: 1 });
  await app.getByLabel('Compare with').selectOption({ index: 1 });
  const button = (name) => app.getByRole('button', { name, exact: true });
  await button('Open comparison').click();
  const frames = app.getByLabel('Prototype comparison').locator('iframe');
  for (const frame of await frames.all()) {
    await frame.contentFrame().getByRole('button', { name: 'Play', exact: true }).click();
    await frame.contentFrame().getByRole('button', { name: 'Stop', exact: true }).click();
  }
  await app.screenshot({ path: join(f.project, 'alternatives.png') });
  await button('Return to app').click();
  await app.getByLabel('Project Chat message').fill(combine);
  await button('Send').click();
  await versions.selectOption({ index: 3 });
  const chosen = await versions.inputValue();
  await app.reload();
  await versions.locator('option').nth(3).waitFor({ state: 'attached' });
  assert.equal(await versions.inputValue(), chosen);
  await reviewApproval(app, f.project);
  await app.screenshot({ path: join(f.project, 'approved-handoff.png') });
  const issue = reports(f.project)[0];
  assert.match(issue, /state: backlog/);
  assert.match(issue, /context · Primary transport on Practice/);
  assert.match(issue, /Unaffected: Sequence and device settings/);
  assert.ok(issue.includes('Approved version: ' + chosen));
  await button('Retry').click();
  await versions.locator('option').nth(4).waitFor({ state: 'attached' });
  assert.equal(reports(f.project)[0], issue);
  assert.equal(reports(f.project).length, 1);
  writeFileSync(
    join(f.project, 'handoff-review.json'),
    JSON.stringify({ version: chosen, submissions: sent, originalReports: 0, finalReports: 1, report: issue }, null, 2)
  );
  console.log('Milestone evidence', JSON.stringify({ chosen, project: f.project }));
});
