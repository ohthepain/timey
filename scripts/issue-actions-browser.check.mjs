import assert from 'node:assert/strict';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture, savedIssue, issuePage } from './flow-chrome-fixture.mjs';

async function crowdedIssue(t) {
  const fixture = await flowChromeFixture(t);
  const issue = await savedIssue(fixture.service, 'delivery');
  const view = await issuePage(fixture, issue);
  await view.page.route('**/api/flow?*', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    if (json.issue?.id === issue.id && json.flow) {
      const block = json.flow.blocks.at(-1);
      Object.assign(block, { kind: 'merge', label: 'Merge', attempts: [{ id: 'active', status: 'running' }] });
      json.issue.localOwner = true;
      json.autoplay = { mode: 'idle', userPaused: true };
      json.environment = { ...json.environment, merge: { conflicts: [] } };
      json.destination.pr = { number: 512, url: 'https://github.com/example/project/pull/512' };
    }
    await route.fulfill({ response, json });
  });
  await view.page.reload();
  await view.page.locator('#issue-pr-label').waitFor();
  return view;
}

async function checkLayout(page, width, rows) {
  await page.setViewportSize({ width: width === 1000 ? 1632 : 980, height: 960 });
  await page.waitForFunction((expected) => document.querySelector('.flow-main').offsetWidth === expected, width);
  const row = page.locator('.issue-playback');
  const frame = await row.boundingBox();
  const meta = await page.locator('#issue-flow-meta').boundingBox();
  const tabs = await page.locator('#issue-tabs').boundingBox();
  assert.ok(meta.y + meta.height <= frame.y && frame.y + frame.height <= tabs.y);
  assert.equal(frame.x, meta.x);
  const controls = await row.locator('button:visible,select:visible,summary:visible').evaluateAll((nodes) =>
    nodes.map((node) => {
      const { left, right, top, bottom } = node.getBoundingClientRect();
      return {
        label: node.selectedOptions?.[0].text ?? node.innerText.trim(),
        left,
        right,
        top,
        bottom,
        clipped: node.scrollWidth > node.clientWidth,
      };
    })
  );
  assert.deepEqual(
    controls.map((c) => c.label),
    ['Resume', 'Pause Merge', 'Merge in progress', 'Close', 'PR#512', 'Delete issue', 'Issue report']
  );
  let previous;
  let lines = 0;
  for (const control of controls) {
    assert.ok(!control.clipped && control.right <= frame.x + frame.width, JSON.stringify(control));
    if (!previous || control.top >= previous.bottom) {
      assert.equal(control.left, frame.x);
      lines++;
    } else assert.ok(control.left >= previous.right);
    previous = control;
  }
  assert.equal(lines, rows);
  assert.ok(await row.evaluate((node) => node.scrollWidth <= node.clientWidth));
  return controls;
}

async function checkTools(page, visible) {
  const menu = await page.locator('#issue-flow-menu').boundingBox();
  const wand = await page.locator('#rebuild-flow').boundingBox();
  assert.equal(Boolean(menu), visible);
  assert.equal(Boolean(wand), visible);
  if (!visible) return;
  const graph = await page.locator('#graph-scroll').boundingBox();
  assert.ok(menu.x + menu.width <= wand.x && Math.abs(menu.y - wand.y) < 4);
  assert.ok(Math.max(menu.y + menu.height, wand.y + wand.height) <= graph.y);
}

function switchTab(page, tab, expected) {
  const control = page.locator('#issue-tab-' + tab);
  return {
    screen: page.locator('.flow-main'),
    control,
    instruction: 'Select ' + (tab === 'chat' ? 'Chat' : 'Flow') + '.',
    expected,
    async act() {
      await control.click();
      assert.equal(await control.getAttribute('aria-selected'), 'true');
      await checkTools(page, tab === 'flow');
    },
  };
}

test('Issue actions wrap above every tab and flow controls stay above the diagram', async (t) => {
  const { page, errors } = await crowdedIssue(t);
  await checkLayout(page, 1000, 1);
  await checkTools(page, true);
  const pr = page.locator('#issue-pr-label');
  const screen = page.locator('.flow-main');
  await captureTutorial('Factory', [
    {
      screen,
      control: pr,
      instruction: 'Open the PR menu above the tabs.',
      expected: 'Open and Approve link to the pull request and its files.',
      async act() {
        await pr.click();
        const url = 'https://github.com/example/project/pull/512';
        for (const [name, href] of [
          ['Open', url],
          ['Approve', url + '/files'],
        ]) {
          const link = page.locator('#issue-pr-menu').getByRole('link', { name });
          await link.waitFor();
          assert.equal(await link.getAttribute('href'), href);
        }
      },
    },
  ]);
  await pr.click();
  const controls = await checkLayout(page, 440, 2);
  await captureTutorial('Factory', [
    switchTab(page, 'chat', 'Issue actions stay above Chat. The flow picker and Rebuild flow disappear.'),
  ]);
  assert.deepEqual(await checkLayout(page, 440, 2), controls);
  await page.locator('#open-issue-report').click();
  const report = page.locator('#issue-report-dialog');
  await report.getByText('Inspect delivery').waitFor();
  await report.getByRole('button', { name: 'Close' }).click();
  for (const tab of ['errors', 'annotations', 'settings']) {
    await page.locator('#issue-tab-' + tab).click();
    await checkTools(page, false);
    assert.deepEqual(await checkLayout(page, 440, 2), controls);
  }
  await captureTutorial('Factory', [
    switchTab(page, 'flow', 'The flow picker and Rebuild flow appear together above the diagram.'),
    {
      screen,
      control: page.locator('#issue-flow-menu'),
      instruction: 'Open the current flow.',
      expected: 'The menu marks the selected flow.',
      async act() {
        await page.locator('#issue-flow-menu').click();
        await page.locator('#issue-flow-options [aria-current="true"]').waitFor();
      },
    },
  ]);
  assert.deepEqual(await checkLayout(page, 440, 2), controls);
  assert.deepEqual(errors, []);
});
