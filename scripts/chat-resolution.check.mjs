import assert from 'node:assert/strict';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { ProjectDiscuss, discussChatIndex } from './factory-ui/project-discuss.mjs';
import { updateStoredIssueMetadata } from './factory-ui/issue-report-storage.mjs';
import { makeBlock } from './factory-ui/flow-store.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

function question(id, text, extras = {}) {
  return {
    id,
    role: 'assistant',
    status: 'completed',
    text,
    needsInput: true,
    createdAt: '2026-12-23T12:00:00Z',
    ...extras,
  };
}

async function fixture(t) {
  const { service, server, browser } = await flowChromeFixture(t);
  const issue = await savedIssue(service, 'retry');
  const answers = [];
  const discuss = new ProjectDiscuss(service, {
    flows: () => service.flows,
    createProvider: () => ({ answer: (_, id) => answers.push(id), close() {} }),
  });
  service.projectDiscuss = discuss;
  const session = discuss.createSession(
    'issue-' + issue.id,
    {},
    { ownership: { kind: 'issue', issueId: issue.id }, title: 'Merge retry' }
  );
  discuss.save(session);
  const change = (callback) => discuss.change(session.id, callback);
  const pending = async () => (await discussChatIndex(discuss)).find((chat) => chat.id === session.id)?.input?.id;
  const flow = service.flows.read(service.flows.selected(issue.id));
  const merge = makeBlock('merge', [flow.blocks.at(-1).id]);
  merge.attempts.push({ id: 'json', status: 'blocked', summary: 'JSON parse error', endedAt: '2026-12-23T11:59:00Z' });
  flow.blocks.push(merge);
  const save = async () => {
    flow.revision = (await service.flows.store.save(flow, flow.revision)).revision;
  };
  await save();
  return { service, server, browser, issue, discuss, session, answers, change, pending, flow, merge, save };
}

async function move({ projectStores: stores }, issueId, location) {
  const state = await stores.readIssue(issueId);
  await stores.saveIssue({
    issueId,
    report: state.report,
    location,
    expectedRevision: state.revision,
    purpose: 'storage',
    operationId: 'fixture-' + location,
  });
  await stores.refresh({ issueIds: [issueId] });
}

const retry = question('retry', 'Should I resume **Merge** or investigate the JSON error?');

test('396: successful Merge retry clears a historical request before closure and through reload', async (t) => {
  const { service, server, browser, issue, change, pending, merge, save } = await fixture(t);
  change((s) => s.messages.push(retry));
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?projectTab=boss');
  const chat = page.locator('#sidebar-chat-list').getByRole('link', { name: 'Merge retry' });
  const control = page.locator('#sidebar-chat-list').getByRole('button', { name: 'Needs input' });
  await control.waitFor();
  await captureTutorial(
    'Factory',
    [
      {
        screen: page.locator('body'),
        control,
        instruction: 'Open Needs input to read the Merge question.',
        expected: 'The question stays flagged until the retry succeeds.',
        async act() {
          await control.click();
          await page.locator('[data-discuss-message="retry"]:visible').waitFor();
          await control.waitFor();
          assert.equal(await pending(), 'retry');
        },
      },
    ],
    '20261224T144130731-b6fe28f6db0f6df0'
  );
  merge.attempts.push({
    id: 'retry-success',
    status: 'completed',
    summary: 'Merged PR #480',
    endedAt: '2026-12-23T12:01:00Z',
  });
  await save();
  await control.waitFor({ state: 'detached' });
  assert.equal(service.flows.selected(issue.id).closed, false);
  assert.equal(await pending(), undefined);
  const fresh = new ProjectDiscuss(service, { flows: () => service.flows });
  assert.equal((await discussChatIndex(fresh))[0].input, undefined);
  await move(service, issue.id, 'closed');
  assert.equal(service.flows.selected(issue.id).closed, true);
  await page.reload();
  await chat.waitFor({ state: 'detached' });
  assert.equal(await control.count(), 0);
});

test('conversational answers, independent questions, external decisions and archival', async (t) => {
  const { change, pending, service, issue, merge, save } = await fixture(t);
  const ask = question('independent', 'Which color?');
  change((s) => s.messages.push(ask));
  assert.equal(await pending(), 'independent');
  change((s) =>
    s.messages.push(question('done', 'Done', { needsInput: false, recommendations: [{ prompt: 'Another task?' }] }))
  );
  assert.equal(await pending(), undefined);
  change((s) => s.messages.push(ask, retry));
  assert.equal(await pending(), 'retry');
  merge.attempts[0].decisionAnswer = { answeredAt: '2026-12-23T12:02:00Z', answer: 'Retry' };
  await save();
  assert.equal(await pending(), 'independent');
  change((s) => s.messages.push({ role: 'user', text: 'Blue' }));
  assert.equal(await pending(), undefined);
  change((s) =>
    s.messages.push(question('workflow', 'Continue?', { inputBlock: merge.id, createdAt: '2026-12-23T12:03:00Z' }))
  );
  assert.equal(await pending(), 'workflow');
  await move(service, issue.id, 'archive');
  assert.equal(service.flows.selected(issue.id).location, 'archive');
  assert.equal(await pending(), undefined);
});

test('opening chat, replies and unrelated progress preserve pending approval controls', async (t) => {
  const { browser, server, discuss, session, change, pending, answers, flow, save } = await fixture(t);
  change((s) => s.messages.push(question('permission-context', 'Checking the example.', { needsInput: false })));
  change((s) => s.approvals.push({ requestId: 'permission', params: { reason: 'Read the example?' } }));
  discuss.active.set(session.id, { controller: new AbortController(), issueDecisionRequests: new Map() });
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?projectTab=boss');
  const flag = page.locator('#sidebar-chat-list').getByRole('button', { name: 'Needs input' });
  await flag.click();
  const control = page.locator('[data-discuss-approval="permission"][data-decision="allow"]:visible');
  await control.waitFor().catch(async (error) => {
    t.diagnostic(page.url() + ' ' + (await page.locator('body').innerText()).slice(-1600));
    throw error;
  });
  change((s) =>
    s.messages.push({
      role: 'user',
      id: 'answer',
      text: 'Hello',
      createdAt: new Date().toISOString(),
      status: 'completed',
    })
  );
  flow.blocks[1].attempts.push({ id: 'progress', status: 'completed', endedAt: new Date().toISOString() });
  await save();
  assert.equal(await pending(), 'permission');
  await control.scrollIntoViewIfNeeded();
  await captureTutorial(
    'Factory',
    [
      {
        screen: page.locator('body'),
        control,
        instruction: 'Choose Allow once for the example.',
        expected: 'The permission request and its flag disappear.',
        async act() {
          await control.click();
          await control.waitFor({ state: 'detached' });
          await flag.waitFor({ state: 'detached' });
          assert.deepEqual(answers, ['permission']);
        },
      },
    ],
    '20261224T144130731-b6fe28f6db0f6df0'
  );
});

test('Issue approval survives an ordinary reply and clears when approved outside Discuss', async (t) => {
  const { service, issue, change, pending } = await fixture(t);
  const { flows } = service;
  await updateStoredIssueMetadata(service.root, flows.selected(issue.id), { state: 'needs-approval' });
  change((s) =>
    s.messages.push(question('approve', 'Please approve the issue.'), { role: 'user', text: 'What changed?' })
  );
  assert.equal(await pending(), 'approve');
  await flows.action({
    action: 'approve-issue',
    issueId: issue.id,
    revision: flows.read(flows.selected(issue.id)).revision,
  });
  assert.equal(await pending(), undefined);
});
