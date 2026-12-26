import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';

const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');

function mount(automate) {
  const sessions = ['first', 'second'].map((id) => ({
    id,
    status: 'awaiting-input',
    messages: [],
    discussions: [],
    runs: [],
    configuration: { prompt: 'Check retries', instructions: '' },
    durationValue: 4,
    durationUnit: 'weeks',
    destination: 'project',
  }));
  window.sent = [];
  function reply(session, suggestion) {
    const text = suggestion ? 'I found two retries.' : 'The retry log is complete.';
    session.messages.push({ role: 'assistant', text, suggestion });
    session.suggestion = suggestion;
    session.discussions = [{ output: text }];
  }
  reply(sessions[0], 'Which retry started before the first response arrived?');
  reply(sessions[1], '');
  const home = {
    branches: [],
    folders: [],
    project: { name: 'Example' },
    stats: { closureTotals: {}, reporting: { days: [], timeZone: 'UTC' } },
    automateMe: { sessions },
  };
  const adapter = {
    request: async (path) => {
      if (path.startsWith('/api/investigation?')) return structuredClone(sessions.find((s) => path.endsWith(s.id)));
      return structuredClone(home);
    },
    post: async (_, input) => {
      const id = input.id || input.issueId;
      window.sent.push({ id, action: input.action, text: input.message });
      const session = sessions.find((s) => s.id === id);
      reply(
        session,
        [
          'Compare the timestamps in the two attempts.',
          'Which log entry records the timeout?',
          'Check for overlapping attempts.',
        ][window.sent.length - 1] || ''
      );
      return { session: structuredClone(session) };
    },
    changed: () => {},
  };
  if (!automate) {
    const ui = window.createInvestigationIssueUI(adapter);
    const section = document.querySelector('#investigation-page');
    document.body.replaceChildren(section);
    section.querySelector('details:last-child').open = true;
    window.selectReply = (id) => ui.show(id);
    window.lockReply = () => {
      sessions[0].needsApproval = true;
      ui.show('second');
      ui.show('first');
    };
    ui.show('first');
    return;
  }
  const panel = () => ({ setVisible() {}, setAdminVisible() {}, noteTitle: () => '' });
  for (const name of [
    'ProjectDiscuss',
    'BossChat',
    'ProjectNight',
    'ProjectPublish',
    'ProjectReports',
    'ClosureReview',
    'ProjectAdmin',
  ])
    window['create' + name + 'UI'] = panel;
  window.bindAppChatConnection = window.bindFloatingChat = () => {};
  const ui = window.createProjectHomeUI(adapter);
  ui.selectTab('automate');
  ui.setVisible(true);
  window.selectReply = (id) => {
    document.querySelector('#home-automate-dialog').close();
    document.querySelector('[data-session-id="' + id + '"]').click();
  };
}

async function prepare(page, automate) {
  const file = (name) => 'scripts/factory-ui/' + name;
  const html = await readFile(file('flow.html'), 'utf8');
  await page.route('**/*', (route) =>
    route.request().resourceType() === 'document' && route.request().frame() === page.mainFrame()
      ? route.fulfill({
          contentType: 'text/html',
          body: html.replace(/<script\b[^>]*>[\s\S]*?<\/script>|<link\b[^>]*>/g, ''),
        })
      : route.abort()
  );
  await page.goto('https://example.test/');
  for (const name of ['flow', 'project-home', 'project-discuss']) await page.addStyleTag({ path: file(name + '.css') });
  for (const name of [
    'hotkeys-ui',
    'view-state',
    'activity-indicator-ui',
    'ai-text-ui',
    'issue-chat-ui',
    'chat-context-ui',
    'project-discuss-ui',
    'project-home-ui',
    'investigation-issue-ui',
  ])
    await page.addScriptTag({ path: file(name + '.js') });
  await page.evaluate(mount, automate);
  if (automate) await page.locator('[data-session-id="first"]').click();
}

async function exercise(page, automate) {
  const form = page.locator(automate ? '#home-automate-reply' : '#investigation-discussion-form');
  const draft = form.locator('textarea');
  const hint = form.locator('.discuss-suggestion');
  const send = form.locator('button[type=submit]');
  const expected = [];
  async function check(text) {
    if (text) expected.push({ id: 'first', action: automate ? 'automate-message' : 'investigation-discuss', text });
    assert.deepEqual(await page.evaluate(() => window.sent), expected);
  }
  async function visible() {
    await hint.waitFor();
    assert.equal(await draft.inputValue(), '');
    return hint.innerText();
  }
  await visible();
  await form.scrollIntoViewIfNeeded();
  const tutorial = await captureTutorial('Factory', [
    {
      screen: form,
      control: draft,
      instruction: 'Click the empty reply and press Return.',
      expected: 'The visible prompt sends once and the next reply offers a new prompt.',
      act: async () => {
        const text = await visible();
        await draft.click();
        await draft.press('Enter');
        await check(text);
        assert.notEqual(await visible(), text);
      },
    },
    {
      screen: form,
      control: send,
      instruction: 'Click Send to use the new prompt.',
      expected: 'The prompt sends once without becoming a draft.',
      act: async () => {
        const text = await visible();
        await send.click();
        await check(text);
        assert.notEqual(await visible(), text);
      },
    },
    {
      screen: form,
      control: draft,
      instruction: 'Click the empty reply and press Tab.',
      expected: 'The prompt becomes editable without sending.',
      act: async () => {
        const text = await visible();
        await draft.click();
        await draft.press('Tab');
        assert.equal(await draft.inputValue(), text);
        await check();
      },
    },
  ]);
  const edited = (await draft.inputValue()) + ' Include the IDs.';
  await draft.fill(edited);
  await send.click();
  await check(edited);
  const retained = await visible();
  await draft.fill('My draft');
  assert.ok(await hint.isHidden());
  await page.evaluate(() => window.selectReply('second'));
  await page.waitForFunction(
    () =>
      document.querySelector('#home-automate-messages')?.dataset.sessionId === 'second' ||
      document.querySelector('#investigation-discussions')?.textContent.includes('complete')
  );
  assert.equal(await draft.inputValue(), '');
  assert.ok(await hint.isHidden());
  await draft.press('Enter');
  await send.click();
  await check();
  await page.evaluate(() => window.selectReply('first'));
  await page.waitForFunction(() =>
    [...document.querySelectorAll('textarea')].some((el) => el.value === 'My draft' && !el.disabled)
  );
  assert.equal(await draft.inputValue(), 'My draft');
  await draft.clear();
  assert.equal(await visible(), retained);
  await draft.fill('Just check my saved log.');
  assert.ok(await hint.isHidden());
  await draft.press('Enter');
  await check('Just check my saved log.');
  assert.ok(await hint.isHidden());
  await draft.press('Enter');
  await send.click();
  await check();
  await draft.fill('Show the timestamp.');
  await send.click();
  await check('Show the timestamp.');
  if (automate) assert.ok(await page.locator('#home-automate-apply').isDisabled());
  else {
    await page.evaluate(() => window.lockReply());
    await page.waitForFunction(() =>
      document.querySelector('#investigation-discussions').textContent.includes('complete')
    );
    assert.ok(await send.isDisabled());
  }
  return { tutorial, expected };
}

test('Investigation and Automate me replies preserve drafts and submit only visible text', async (t) => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const walkthroughs = [],
    results = {};
  for (const automate of [false, true]) {
    const name = automate ? 'Automate me' : 'Investigation';
    await t.test(name, async (sub) => {
      const page = await browser.newPage({ viewport: { width: 1100, height: 950 } });
      sub.after(() => page.close());
      page.setDefaultTimeout(4000);
      page.on('pageerror', (error) => sub.diagnostic(error.message));
      await prepare(page, automate);
      const { tutorial, expected } = await exercise(page, automate);
      walkthroughs.push({ ...tutorial, command: ['node', '--test', 'scripts/inline-reply.check.mjs'] });
      results[name] = expected;
    });
  }
  await mkdir('.issues', { recursive: true });
  await writeFile('.issues/inline-reply.json', JSON.stringify({ walkthroughs, results }));
});
