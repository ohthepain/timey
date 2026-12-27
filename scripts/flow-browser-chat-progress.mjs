import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { appendMessage } from './factory-ui/conversation-store.mjs';
import { initializeProjectLifecycle, readProjectSettings } from './factory-ui/project-settings.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { resolveIssueStorage } from './factory-ui/stores/settings.mjs';
import { assertChatMessageActions, installBroFixture } from './flow-browser-chat-message-actions.mjs';
import { assertUserMessageBox } from './flow-browser-chat-style.mjs';

function command(emit, id, text, output, exitCode = 0) {
  const item = { id, type: 'commandExecution', command: text };
  emit({ method: 'item/started', params: { item } });
  emit({ method: 'item/commandExecution/outputDelta', params: { itemId: id, delta: output } });
  emit({ method: 'item/completed', params: { item: { ...item, exitCode } } });
}

function commentary(emit, id, text) {
  emit({ method: 'item/agentMessage/delta', params: { itemId: id, delta: text } });
  emit({ method: 'item/completed', params: { item: { type: 'agentMessage', id, phase: 'commentary', text } } });
}

async function exerciseMasterProgress({ page, service, project, poll, screenshot }) {
  const folder = 'Shared commentary';
  await service.flows.action({ action: 'create-folder', name: folder });
  const storageProfile = resolveIssueStorage(project).profileId;
  const issueIds = [];
  for (const description of ['Improve input feedback.', 'Keep the selected value.']) {
    const { issue } = await service.flows.action({
      action: 'capture',
      requestId: randomUUID(),
      description,
      type: 'feature',
      folder,
      storageProfile,
    });
    issueIds.push(issue.id);
  }
  const { id: previewId, wording } = await service.flows.action({ action: 'folder-group-preview', folder, issueIds });
  const { issue, flow } = await service.flows.action({
    action: 'folder-group-create',
    requestId: randomUUID(),
    previewId,
    wording,
  });
  const work = flow.blocks.find(({ kind }) => kind === 'work');
  const previous = service.flows.executor;
  const started = Promise.withResolvers();
  const finished = Promise.withResolvers();
  service.flows.executor = {
    async run(context) {
      started.resolve(context.onEvent);
      return finished.promise;
    },
    close() {},
  };
  const panel = page.locator('#master-run-progress');
  const updates = panel.locator('[data-codex-commentary]');
  const sharedStatus = panel.locator('[data-master-delivery]');
  const masterLink = panel.getByRole('link', { name: 'View full progress feed' });
  const [first, second] = issueIds;
  const single = 'Editing Improving input feedback.';
  const both = 'milestone Checking feedback and value retention.';
  const group = 'Verifying Shared delivery checks are running.';
  const expected = { master: [single, both, group], first: [single, both], second: [both] };
  const observe = async (name, phase, expectedStatus) => {
    await poll(
      () => updates.allTextContents(),
      (texts) => texts.length === expected[name].length,
      'Commentary synchronized'
    );
    const commentary = await updates.allTextContents();
    assert.deepEqual(commentary, expected[name]);
    let status;
    if (expectedStatus) {
      status = await sharedStatus.textContent();
      assert.equal(status, expectedStatus);
      assert.equal(await masterLink.getAttribute('href'), '/?issue=' + issue.issueNumber + '#master-run-progress');
    }
    await screenshot('shared-commentary-' + phase + '-' + name);
    return { commentary, status };
  };
  try {
    await service.flows.action({ action: 'start', issueId: issue.id, blockId: work.id, revision: flow.revision });
    const emit = await started.promise;
    await page.goto('/?issue=' + second);
    await sharedStatus.waitFor();
    assert.equal(await sharedStatus.textContent(), 'Running');
    assert.deepEqual(await updates.allTextContents(), []);
    commentary(emit, 'single', `[Progress: Editing] [Issues: ${first}] Improving input feedback.`);
    commentary(emit, 'both', `[Milestone] [Issues: ${first}, ${second}] Checking feedback and value retention.`);
    commentary(emit, 'whole', '[Progress: Verifying] Shared delivery checks are running.');
    const active = { second: await observe('second', 'active', 'Running') };
    await masterLink.click();
    await page.waitForURL('**/?issue=' + issue.issueNumber + '#master-run-progress');
    active.master = await observe('master', 'active');
    await page.goto('/?issue=' + first);
    active.first = await observe('first', 'active', 'Running');
    finished.resolve({ summary: 'Shared Work finished.' });
    await poll(
      () => service.flows.active.has(issue.id),
      (busy) => !busy,
      'Master Work finished'
    );
    await poll(
      () => sharedStatus.textContent(),
      (status) => status === 'Implemented',
      'Master delivery status updated'
    );
    const retained = { first: await observe('first', 'retained', 'Implemented') };
    await page.goto('/?issue=' + second);
    retained.second = await observe('second', 'retained', 'Implemented');
    await masterLink.click();
    await page.waitForURL('**/?issue=' + issue.issueNumber + '#master-run-progress');
    retained.master = await observe('master', 'retained');
    return { active, retained };
  } finally {
    finished.resolve({ summary: 'Fixture cleanup.' });
    service.flows.executor = previous;
  }
}

async function exerciseChat({ page, chat, emit, reopen, waitForApproval, finish, screenshot, name }) {
  const live = chat.locator('.chat-live .SparkleText');
  await live.waitFor();
  await live.evaluate((node) => (window.originalProgressLine = node));
  command(emit, 'search', 'rg references src', 'src/index.js:1');
  await live.filter({ hasText: /^Exploring$/ }).waitFor();
  command(emit, 'miss', 'rg deprecated src', '', 1);
  const liveDetails = chat.locator('.chat-live details');
  await liveDetails.getByText('2 commands').waitFor();
  assert.equal(await live.count(), 1);
  assert.equal(await live.evaluate((node) => node === window.originalProgressLine), true);
  assert.equal(await liveDetails.evaluate((node) => node.open), false);
  assert.equal(await chat.locator('[role=alert]').count(), 0);
  await liveDetails.locator('summary').click();
  const ordered = await liveDetails.locator('code').allTextContents();
  assert.deepEqual(ordered, ['rg references src', 'rg deprecated src']);
  await liveDetails.getByText('src/index.js:1', { exact: true }).waitFor();
  commentary(emit, 'found', '[Milestone] Found the references in the issue entry point.');
  command(emit, 'edit', 'apply_patch issue.js', 'Updated issue.js');
  commentary(emit, 'verify', '[Progress: Verifying] Checking the edited path.');
  command(emit, 'test', 'node --test issue.check.mjs', '1 passed');
  await live.filter({ hasText: /^Verifying · Checking the edited path\.$/ }).waitFor();
  assert.equal(await chat.locator('.discuss-message-body').filter({ hasText: '[Progress:' }).count(), 0);
  assert.equal(await live.count(), 1);
  const milestone = chat.locator('.chat-milestone').filter({ hasText: 'Found the references' });
  await milestone.waitFor();
  assert.equal(await milestone.locator('details').evaluate((node) => node.open), false);
  await page.reload();
  await reopen();
  await live.filter({ hasText: /^Verifying · Checking the edited path\.$/ }).waitFor();
  await milestone.waitFor();
  const animation = await live.evaluate((node) => getComputedStyle(node).animationName);
  assert.equal(animation, 'sparkle-text');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const reducedMotion = await live.evaluate((node) => getComputedStyle(node).animationName);
  assert.equal(reducedMotion, 'none');
  await screenshot(name + '-reduced-motion');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await waitForApproval();
  commentary(emit, 'blocked', '[Blocked] Verification needs a saved approval.');
  await chat.getByRole('alert').filter({ hasText: 'Verification needs a saved approval.' }).waitFor();
  assert.equal(await liveDetails.evaluate((node) => node.open), false);
  await finish();
  const reply = chat.locator('[data-discuss-message]').filter({ hasText: 'Final progress proof reply.' });
  await reply.waitFor();
  assert.equal(
    await reply.locator('.discuss-message-body').getAttribute('data-ai-source'),
    'Final progress proof reply.'
  );
  await live.waitFor({ state: 'detached' });
  const remaining = reply.locator('details.chat-commands');
  assert.equal(await remaining.evaluate((node) => node.open), false);
  await remaining.locator('summary').click();
  const trailing = await remaining.locator('code').allTextContents();
  assert.deepEqual(trailing, ['apply_patch issue.js', 'node --test issue.check.mjs']);
  await remaining.getByText('1 passed', { exact: true }).waitFor();
  await page.reload();
  await reopen();
  await reply.waitFor();
  await milestone.waitFor();
  assert.equal(await live.count(), 0);
  await screenshot(name + '-retained');
  return {
    ordered,
    trailing,
    animation,
    reducedMotion,
    milestones: await chat.locator('.chat-milestone').allTextContents(),
  };
}

export async function chatProgressBrowserChecks({ page, service, project, poll, screenshot, output, clickAction }) {
  initializeProjectLifecycle(service, { digest: readProjectSettings(project).lifecycle.digest });
  await ensureProjectStores(service);
  const previous = service.flows.executor;
  const flowDone = Promise.withResolvers();
  let flow;
  let needsInput = false;
  service.flows.executor = {
    async run(context) {
      flow = context;
      return flowDone.promise;
    },
    approvals() {
      return needsInput
        ? [{ requestId: 'verify', blockId: flow.block.id, attemptId: flow.attempt.id, params: {} }]
        : [];
    },
    close() {},
  };
  const results = {};
  try {
    const { issue } = await service.flows.action({
      action: 'capture',
      requestId: randomUUID(),
      description: 'Record semantic developer activity in the issue conversation.',
      storageProfile: resolveIssueStorage(project).profileId,
    });
    const saved = service.flows.read(service.flows.selected(issue.id));
    const block = saved.blocks.find(({ kind }) => kind === 'work');
    await service.flows.action({ action: 'start', issueId: issue.id, blockId: block.id, revision: saved.revision });
    await poll(() => flow, Boolean, 'Issue work started');
    const reopen = async () => {
      await page.locator('#tab-conversation').click();
    };
    await page.goto('/?issue=' + issue.id + '&block=' + block.id);
    await reopen();
    results.issue = await exerciseChat({
      page,
      screenshot,
      reopen,
      name: 'issue-chat',
      chat: page.locator('#inspector-body'),
      emit: flow.onEvent,
      waitForApproval: async () => {
        needsInput = true;
        service.flowChanges.notify('flow', issue.id);
        await page.locator('#issue-input-continue').waitFor();
      },
      finish: async () => {
        needsInput = false;
        flowDone.resolve({ summary: 'Final progress proof reply.' });
      },
    });
    await poll(() => !service.flows.active.has(issue.id), Boolean, 'Issue work released its claim');
    const userNote = 'Retain the completed progress with this note.';
    const noteField = page.locator('#comment-form [name="comment"]');
    await noteField.fill(userNote);
    const newMessage = 'A saved response arrived while the comment was being drafted.';
    appendMessage(project, issue.id, { id: randomUUID(), kind: 'response', role: 'assistant', body: newMessage });
    service.flowChanges.notify('flow', issue.id);
    await page.locator('#inspector-body').getByText(newMessage, { exact: true }).waitFor();
    assert.equal(
      await noteField.inputValue(),
      userNote,
      'Live updates to the issue conversation must preserve the comment draft.'
    );
    await clickAction(page.locator('#comment-form button[type="submit"]'));
    results.blockUserBox = await assertUserMessageBox(page.locator('#inspector-body'), userNote);
    await screenshot('block-conversation-user-message');
    const source = 'Final progress proof reply.';
    const rewritten = 'This reply confirms the work finished.';
    const calls = installBroFixture(service, project, new Map([[source, rewritten]]));
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    results.blockMessageActions = await assertChatMessageActions({
      page,
      log: page.locator('#inspector-body [data-chat-history]'),
      prompt: userNote,
      source,
      laterReply: newMessage,
      rewritten,
      poll,
      screenshot,
      name: 'block-conversation',
    });
    assert.deepEqual(
      calls.map(({ text }) => text),
      [source]
    );
  } finally {
    flowDone.resolve({ summary: 'Fixture cleanup.' });
    service.flows.executor = previous;
  }
  results.sharedMaster = await exerciseMasterProgress({ page, service, project, poll, screenshot });
  const discussionDone = Promise.withResolvers();
  let discuss;
  service.projectDiscuss?.close();
  service.projectDiscuss = null;
  service.projectDiscussOptions = {
    skills: async () => [],
    createProvider: () => ({
      async turn(_session, _message, context) {
        discuss = context;
        return discussionDone.promise;
      },
      close() {},
    }),
  };
  try {
    const response = await page.request.post('/api/project-discuss-action', {
      data: { action: 'create', requestId: randomUUID() },
      headers: { Origin: new URL(page.url()).origin, 'X-Factory-Action': 'manual' },
    });
    const { selected, error } = await response.json();
    assert.ok(response.ok(), error);
    await page.goto('/?projectTab=discuss&conversation=' + selected.id);
    await page.locator('#discuss-draft:not(:disabled)').fill('Follow the activity');
    await page.locator('#discuss-send').click();
    await poll(() => discuss, Boolean, 'Project Discuss response started');
    results.discuss = await exerciseChat({
      page,
      screenshot,
      name: 'project-discuss-chat',
      reopen: async () => {},
      chat: page.locator('#discuss-messages'),
      emit: discuss.event,
      waitForApproval: async () => {
        discuss.event({
          method: 'ui/approval',
          params: {
            requestId: 'verify',
            method: 'item/commandExecution/requestApproval',
            params: { command: 'Review fixture verification' },
          },
        });
        await page.locator('#discuss-approvals').getByText('Review fixture verification').waitFor();
      },
      finish: async () =>
        discussionDone.resolve({
          text: '[Progress: Verifying] Checking the edited path.\nFinal progress proof reply.',
        }),
    });
  } finally {
    discussionDone.resolve({ text: 'Fixture cleanup.' });
    writeFileSync(join(output, 'chat-progress.json'), JSON.stringify(results, null, 2) + '\n');
  }
}
