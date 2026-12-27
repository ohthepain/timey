import assert from 'node:assert/strict';
import { initializeProjectLifecycle, readProjectSettings } from './factory-ui/project-settings.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { resolveIssueStorage } from './factory-ui/stores/settings.mjs';
import { test } from 'node:test';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { connectedChatFixture } from './connected-chat-browser-fixture.mjs';
import { captureTutorial } from './capture-tutorial.mjs';

const answer = [
  '**Review the schedule** in the [project guide](https://example.org/guide).',
  'Check the rehearsal time against the calendar before sharing the revised plan. Keep the original notes available so the team can compare both versions.',
  '```js\nconst duration = 45;\n```',
  'The rehearsal room opens fifteen minutes early. Bring the printed parts and allow time to set up the instruments.',
].join('\n\n');

function historyMessage(_, index) {
  const user = index % 2 === 0;
  return {
    id: 'example-' + index,
    role: user ? 'user' : 'assistant',
    status: user ? 'sent' : 'completed',
    createdAt: new Date(Date.UTC(2026, 2, 9, 12, index)).toISOString(),
    text: user ? 'Check phase ' + (1 + index / 2) : answer,
    settings: { model: 'fixture', effort: 'high' },
    attachments: [],
    events: [],
    chatActivity: user ? [] : [{ kind: 'command', command: 'node schedule.js', output: '45 minutes', exitCode: 0 }],
  };
}

async function openHistory(page, service, url) {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(url);
  await page.request.get(url + '/api/project-discuss');
  const store = service.projectDiscuss;
  const { selected } = await store.action({ action: 'create' });
  selected.messages = Array.from({ length: 20 }, historyMessage);
  store.save(selected);
  await page.goto(url + '/?projectTab=discuss&conversation=' + selected.id);
  const log = page.locator('#discuss-messages');
  await log.locator('article').nth(19).waitFor();
  await log.evaluate((node) => (node.scrollTop = 0));
  return { log, store, id: selected.id };
}

function measure(log) {
  const box = log.getBoundingClientRect();
  let visible = 0;
  for (const body of log.querySelectorAll('[data-chat-body]')) {
    if (body.getBoundingClientRect().top >= box.bottom) break;
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    while (walker.nextNode()) {
      const text = walker.currentNode;
      if (text.parentElement.closest('button')) continue;
      for (const match of text.data.matchAll(/\S+/g)) {
        range.setStart(text, match.index);
        range.setEnd(text, match.index + match[0].length);
        const rect = range.getBoundingClientRect();
        if (rect.height && rect.top >= box.top && rect.bottom <= box.bottom) visible++;
      }
    }
  }
  const [first, second] = log.querySelectorAll('article');
  const heading = second.querySelector('.discuss-message-heading');
  const p = second.querySelector('p');
  const { fontSize, lineHeight, marginBottom, marginTop } = getComputedStyle(p);
  const { padding, maxWidth, borderRadius, backgroundColor } = getComputedStyle(second);
  return {
    visible,
    transcriptHeight: log.scrollHeight,
    scrollTop: log.scrollTop,
    fontSize,
    lineHeight,
    marginBottom,
    marginTop,
    padding,
    maxWidth,
    borderRadius,
    backgroundColor,
    gap: second.getBoundingClientRect().top - first.getBoundingClientRect().bottom,
    header: heading.offsetHeight,
    short: first.offsetWidth,
    long: second.offsetWidth,
    log: [box.width, box.height],
    composer: document.querySelector('#discuss-draft').getBoundingClientRect().toJSON(),
  };
}

async function verifyLayout(page, log, project) {
  const tools = log.locator('summary').first();
  await tools.waitFor();
  const screen = page.locator('body');
  const [message] = await log.locator('article').all();
  const bounds = () =>
    log
      .locator('article,.discuss-message-heading')
      .evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect().toJSON()));
  const original = await bounds();
  const copy = message.locator('[data-chat-copy]');
  await message.hover();
  await copy.click();
  await copy.and(page.getByLabel('Copied', { exact: true })).waitFor();
  assert.deepEqual(await bounds(), original);
  await page.mouse.move(0, 0);
  await message.focus();
  await page.keyboard.press('Tab');
  assert.ok(await copy.evaluate((n) => n === document.activeElement && n.checkVisibility({ opacityProperty: true })));
  assert.deepEqual(await bounds(), original);
  const touch = await page
    .context()
    .browser()
    .newPage({ hasTouch: true, viewport: page.viewportSize(), permissions: ['clipboard-write'] });
  await touch.goto(page.url());
  const touchMessage = touch.locator('#discuss-messages article').last();
  await touchMessage.locator('[data-chat-body]').tap();
  await touchMessage.locator('[data-chat-menu-copy]').tap();
  await touchMessage.locator('[data-chat-message-menu]').waitFor({ state: 'hidden' });
  await touch.close();
  await page.mouse.move(0, 0);
  const folded = await log.evaluate(measure);
  await page.screenshot({ path: join(project, 'folded.png') });
  assert.deepEqual(await log.evaluate(measure), folded);
  const tutorial = await captureTutorial(
    'Factory',
    [
      {
        screen,
        control: tools,
        instruction: 'Open the command below the reply.',
        expected: 'The command and its output appear below the code sample.',
        act: async () => {
          await tools.click();
          await log.getByText('45 minutes', { exact: true }).first().waitFor();
        },
      },
    ],
    '20261223T192852986-9941290d4d5495d6'
  );
  assert.equal(await log.locator('p a').first().getAttribute('href'), 'https://example.org/guide');
  await log.locator('pre code').first().waitFor();
  const metrics = await log.evaluate(measure);
  await page.screenshot({ path: join(project, 'layout.png') });
  console.log(project, metrics);
  assert.deepEqual(await log.evaluate(measure), metrics);
  assert.equal(metrics.fontSize, '14px');
  assert.equal(metrics.lineHeight, '21px');
  assert.equal(metrics.header, 20);
  assert.equal(metrics.gap, 6);
  assert.equal(metrics.maxWidth, '88%');
  assert.ok(metrics.short < metrics.long);
  return { metrics: { folded, expanded: metrics }, tutorial };
}

function progress(event, text) {
  const item = { type: 'agentMessage', id: text, phase: 'commentary', text: '[Progress: Review] ' + text };
  event({ method: 'item/completed', params: { item } });
}

async function backgroundIssue(service, project, done) {
  initializeProjectLifecycle(service, { digest: readProjectSettings(project).lifecycle.digest });
  await ensureProjectStores(service);
  const flows = service.flows;
  const running = Promise.withResolvers();
  flows.executor = {
    run(context) {
      running.resolve(context);
      return done.promise;
    },
    close() {},
  };
  const { issue } = await flows.action({
    action: 'capture',
    requestId: crypto.randomUUID(),
    description: 'Check the stage lighting',
    startingRef: 'refs/heads/dev',
    storageProfile: resolveIssueStorage(project).profileId,
  });
  const saved = flows.read(flows.selected(issue.id));
  const block = saved.blocks.find((b) => b.kind === 'work');
  await flows.action({ action: 'start', issueId: issue.id, blockId: block.id, revision: saved.revision });
  const context = await running.promise;
  progress(context.onEvent, 'Checking lights');
  return () =>
    flows
      .read(flows.selected(issue.id))
      .blocks.find((b) => b.id === block.id)
      .attempts.at(-1).status;
}

async function checkResponse(page, project, started, finish) {
  await page.getByLabel('Floating Factory chat', { exact: true }).click();
  const panel = page.getByLabel('Factory Project Chat', { exact: true });
  const button = (name) => panel.getByRole('button', { name, exact: true });
  await button('Expand').click();
  const log = panel.getByRole('log');
  await log.getByText('Check phase 1', { exact: false }).first().waitFor();
  await log.evaluate((node) => (node.scrollTop = 93));
  await page.waitForFunction(() => document.querySelector('.timey-chat-history').scrollTop === 93);
  const position = async () => assert.equal(await log.evaluate((n) => n.scrollTop), 93);
  const status = panel.locator('.chat-response');
  const states = [];
  async function observe(text) {
    await status.filter({ hasText: text }).waitFor();
    const box = await status.boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= 900 && box.width > 0);
    states.push(await status.innerText());
    await panel.screenshot({ path: join(project, 'response-' + states.length + '.png') });
  }
  const input = panel.getByLabel('Project Chat message');
  await observe('Reply complete');
  await input.fill('Review the plan');
  const acknowledge = Promise.withResolvers();
  await page.route('**/api/project-discuss-action', async (route) => {
    if (route.request().postDataJSON().action === 'send') await acknowledge.promise;
    await route.continue();
  });
  const send = button('Send');
  const animations = () => status.evaluate((node) => node.getAnimations({ subtree: true }).length);
  const tutorial = await captureTutorial(
    'Factory',
    [
      {
        screen: panel,
        control: send,
        instruction: 'Send a request with the conversation scrolled up.',
        expected: 'Thinking… appears immediately while the reply is pending.',
        act: async () => {
          await send.click();
          await observe('Thinking');
          assert.ok(await animations());
        },
      },
    ],
    '20261223T190306161-babf41f058627c3f'
  );
  acknowledge.resolve();
  const { event } = await started;
  await position();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await observe('Thinking');
  assert.equal(await animations(), 0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  progress(event, 'Checking dates');
  await observe('Working · Checking dates');
  await position();
  await button('Collapse').click();
  await observe('Checking dates');
  progress(event, 'Reading notes');
  await observe('Reading notes');
  event({
    method: 'ui/approval',
    params: { requestId: 'demo', method: 'item/commandExecution/requestApproval', params: { command: 'Review notes' } },
  });
  await observe('Waiting for input');
  await button('Factory Chat').click();
  await observe('Waiting for input');
  await position();
  finish.resolve({ text: 'The plan is ready.' });
  await observe('Reply complete');
  await position();
  return { tutorial, states, observe, send, input };
}

test('Factory shows compact history and follows the floating reply through each state', async (t) => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const cancelling = Promise.withResolvers();
  const { context, service, reply, url, project } = await connectedChatFixture(t, async (message, session, turn) => {
    if (message.text === 'Fail') throw Error('Fixture failure');
    if (message.text === 'Cancel') {
      cancelling.resolve();
      return new Promise((resolve) => turn.signal.addEventListener('abort', () => resolve({ text: '' })));
    }
    started.resolve(turn);
    return finish.promise;
  });
  reply.resolve();
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await context.newPage();
  const { log, store, id } = await openHistory(page, service, url);
  const layout = await verifyLayout(page, log, project);
  const done = Promise.withResolvers();
  const background = await backgroundIssue(service, project, done);
  let result;
  try {
    result = await checkResponse(page, project, started.promise, finish);
    assert.equal(background(), 'running');
  } finally {
    done.resolve({ summary: 'Lights checked.' });
    finish.resolve({ text: 'Fixture cleanup.' });
  }
  await result.input.fill('Cancel');
  await result.send.click();
  await result.observe('Thinking');
  await cancelling.promise;
  await store.action({ action: 'stop', conversationId: id });
  await result.observe('Cancelled');
  await store.action({ action: 'resume', conversationId: id });
  await result.input.fill('Fail');
  await result.send.click();
  await result.observe('Failed');
  const history = page.getByLabel('Factory Project Chat', { exact: true }).getByRole('log');
  await history.getByRole('alert').filter({ hasText: 'Fixture failure' }).waitFor();
  const command = ['node', '--test', 'scripts/factory-chat-display.check.mjs'];
  const walkthroughs = [layout.tutorial, result.tutorial].map((recording) => ({ ...recording, command }));
  writeFileSync(
    join(project, 'proof.json'),
    JSON.stringify({ walkthroughs, metrics: layout.metrics, states: result.states })
  );
});
