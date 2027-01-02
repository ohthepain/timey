import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { revealInboxRow } from './flow-browser-fixture.mjs';
import { flowChromeFixture, issuePage, savedIssue } from './flow-chrome-fixture.mjs';

const output = '.issues/evidence/width';
const message = 'Please check the revised export before merging.';
const draft = 'Prepare the export';
const work = '#graph [data-block="work"]';
const label = '#block-form input[name="label"]';

async function layout(page, width, pane, height = 730) {
  await page.setViewportSize({ width, height });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const visible = await page.evaluate(() => {
    const selectors = ['.sidebar', '#issue-tab-bar', '.inspector'];
    return selectors.filter((selector) => document.querySelector(selector).getClientRects().length);
  });
  const expected = [];
  if (width >= 768 || pane === 'issues') expected.push('.sidebar');
  if (width >= 1200 || pane === 'issue') expected.push('#issue-tab-bar');
  if (width >= 1200 || pane === 'block') expected.push('.inspector');
  assert.deepEqual(visible, expected, width + ' ' + pane);
  const overflow = await page.evaluate(() => {
    const selectors =
      'html,body,#app,.sidebar-content,.flow-main,.inspector,#issue-tab-bar,#inspector-tabs,#inspector-body,#graph-region';
    return [...document.querySelectorAll(selectors)]
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => [el.id || el.className || el.tagName, el.scrollWidth, el.clientWidth]);
  });
  assert.deepEqual(overflow, [], 'Overflow at ' + width + ' ' + JSON.stringify(overflow));
  await page.screenshot({ path: output + '/' + pane + '-' + width + '.png' });
}

async function click(page, selector) {
  const control = page.locator(selector);
  await control.scrollIntoViewIfNeeded();
  const box = await control.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= page.viewportSize().width, selector + ' clipped');
  await control.click();
}

async function access(page, width) {
  await layout(page, width, 'issue');
  await page.locator('#issue-playback').click({ trial: true });
  for (const tab of ['errors', 'settings', 'chat', 'flow']) {
    await click(page, '#issue-tab-' + tab);
    await page.locator('[role="tabpanel"][aria-labelledby="issue-tab-' + tab + '"]').waitFor();
    if (tab === 'chat')
      await page.waitForFunction((text) => document.querySelector('#issue-discuss-draft')?.value === text, message);
  }
  await click(page, work);
  await layout(page, width, 'block');
  await page.locator('#run-block').click({ trial: true });
  for (const tab of ['conversation', 'artifacts', 'details']) {
    await click(page, '#tab-' + tab);
    await page.locator('#inspector-body[aria-labelledby="tab-' + tab + '"]').waitFor();
  }
  if (width < 1200) await click(page, '#back-to-issue');
  else await page.goBack();
  await page.locator('#graph-region').waitFor();
}

function positions(page) {
  return page.evaluate(() => ({
    widths: ['.sidebar', '.inspector'].map((selector) => document.querySelector(selector).clientWidth),
    list: [...document.querySelectorAll('.sidebar-content,#open-issues [data-sidebar-list]')].map((el) => el.scrollTop),
  }));
}

function navigation(page) {
  return page.evaluate(() => [location.href, history.length, performance.timeOrigin]);
}

async function resize(page, issue) {
  const before = await navigation(page);
  const desktop = await positions(page);
  const inspector = page.locator('#inspector-body');
  await inspector.evaluate((el) => {
    el.scrollTop = 60;
  });
  const offset = await inspector.evaluate((el) => el.scrollTop);
  assert.ok(offset > 0);
  for (const [width, height] of [[1200], [1199], [768], [767], [390, 844], [844, 390], [390, 844]]) {
    await layout(page, width, 'block', height);
    assert.equal(await page.locator(label).inputValue(), draft);
    assert.equal(await page.locator('#inspector-block-name').innerText(), issue.label);
    assert.deepEqual(await navigation(page), before);
  }
  const liveOffset = await inspector.evaluate((el) => el.scrollTop);
  const response = await page.request.post(new URL('/api/flow-action', page.url()).href, {
    headers: { origin: new URL(page.url()).origin, 'x-factory-action': 'manual' },
    data: {
      action: 'rename-issue',
      issueId: issue.id,
      revision: issue.revision,
      previousTitle: issue.title,
      title: 'Review export format',
    },
  });
  assert.ok(response.ok(), await response.text());
  await page
    .locator('#issue-title')
    .filter({ hasText: 'Review export format' })
    .waitFor({ state: 'attached', timeout: 10000 });
  assert.equal(await inspector.evaluate((el) => el.scrollTop), liveOffset);
  assert.equal(await page.locator(label).inputValue(), draft);
  await layout(page, 1440, 'block');
  assert.equal(await inspector.evaluate((el) => el.scrollTop), offset);
  assert.deepEqual(await positions(page), desktop);
  assert.deepEqual(await navigation(page), before);
  assert.equal(await page.locator(work).getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator(label).inputValue(), draft);
}

async function preserveTabs(page) {
  await click(page, '#tab-artifacts');
  const before = await navigation(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#tab-artifacts[aria-selected="true"]').waitFor();
  await page.setViewportSize({ width: 1440, height: 730 });
  await page.locator('#tab-artifacts[aria-selected="true"]').waitFor();
  assert.deepEqual(await navigation(page), before);
  await click(page, '#tab-details');
  await page.goBack();
  await click(page, '#issue-tab-chat');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#issue-tab-chat[aria-selected="true"]').waitFor();
  await page.waitForFunction((text) => document.querySelector('#issue-discuss-draft')?.value === text, message);
  await click(page, '#issue-tab-flow');
}

async function phone(page, row) {
  await layout(page, 390, 'issue');
  await click(page, '#back-to-issues');
  await layout(page, 390, 'issues');
  await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  const { list } = await positions(page);
  assert.ok(list.some((n) => n > 0));
  const screen = page.locator('body');
  function step(control, instruction, expected, target) {
    return {
      screen,
      control,
      instruction,
      expected,
      act: async () => {
        await control.click();
        await page.locator(target).waitFor();
        if (target === work) await page.locator(work).scrollIntoViewIfNeeded();
      },
    };
  }
  const tutorial = await captureTutorial('Factory', [
    step(row, 'Open the issue.', 'Flow fills the screen.', work),
    step(page.locator(work), 'Select Work.', 'The block inspector opens.', label),
    step(page.locator('#back-to-issue'), 'Go back to the issue.', 'Flow returns.', work),
    step(page.locator('#back-to-issues'), 'Return to Issues.', 'The list returns to the same position.', '.sidebar'),
  ]);
  assert.deepEqual((await positions(page)).list, list);
  await writeFile(output + '/tutorial.json', JSON.stringify(tutorial));
  await row.click();
  await page.locator(work).click();
  await page.goBack();
  await page.locator(work).waitFor();
  await page.goBack();
  await row.waitFor();
  assert.deepEqual((await positions(page)).list, list);
  await page.goForward();
  await page.locator(work).waitFor();
  await page.goForward();
  await page.locator(label).waitFor();
}

test('Factory keeps issue and block context across desktop, tablet and phone navigation', async (t) => {
  await mkdir(output, { recursive: true });
  const fixture = await flowChromeFixture(t);
  const issues = [];
  for (let index = 1; index <= 14; index++) issues.push(await savedIssue(fixture.service, 'export-format-' + index));
  const issue = issues[5];
  const { page, errors } = await issuePage(fixture, issues[0]);

  await page.setViewportSize({ width: 1440, height: 730 });
  await page.locator('#sidebar-resizer').press('ArrowRight');
  await page.locator('#inspector-resizer').press('ArrowLeft');
  const row = await revealInboxRow(page, issue);
  await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  const { list } = await positions(page);
  assert.ok(list.some((n) => n > 0));
  await row.click();
  await page.locator('#graph[data-issue="' + issue.id + '"]').waitFor();
  const issueUrl = page.url();
  await page.locator('#issue-tab-chat').click();
  await page.locator('#issue-discuss-draft').fill(message);
  await page.locator('#issue-tab-flow').click();
  await page.locator(work).click();
  await page.locator(label).fill(draft);
  const blockUrl = page.url();
  await resize(page, issue);
  assert.deepEqual((await positions(page)).list, list);
  await preserveTabs(page);
  for (const width of [1200, 1199, 768, 767, 390]) await access(page, width);
  await phone(page, row);
  await page.goto(issueUrl);
  await page.locator(work).waitFor();
  await layout(page, 390, 'issue');
  await page.goto(blockUrl);
  await page.locator(label).waitFor();
  await layout(page, 390, 'block');
  await click(page, '#back-to-issue');
  await page.locator(work).waitFor();
  await click(page, '#show-issues');
  await row.waitFor();
  await click(page, '#project-tab-issues');
  await page.locator('#project-issues iframe').waitFor();
  assert.deepEqual(errors, []);
});
