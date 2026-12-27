import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './factory-ui/common.mjs';
import { createFlowExecutor } from './factory-ui/flow-executor.mjs';
import { initializeProjectLifecycle, readProjectSettings } from './factory-ui/project-settings.mjs';
import { installBrowserHumanInput, removeBrowserIssue, writeBrowserIssue } from './flow-browser-fixture.mjs';
import { withBrowserScenarioFixture } from './flow-browser-scenario-fixture.mjs';

const issueId = '20261207-codex-feedback';
const messageParts = ['I found the relevant check', ' and will run it now.'];
const message = messageParts.join('');
const command = "printf '%s\\n' 'The fixture check passed.'";
const response =
  'The fixture Work block finished.\n```flow-result\n' +
  JSON.stringify({
    tutorialRequirements: [{ id: issueId, command: null, reason: 'The simulated Work turn only emits feedback.' }],
  }) +
  '\n```';
const earlierOutput = 'Output retained from the earlier fixture attempt.';
const milestone = 'The check passed. I am saving the result.';

async function checkCompletedProgress({ page, saved, flows, block, inspector, commentaryTab, screenshot }) {
  const completed = saved();
  const attempts = completed.blocks.find(({ id }) => id === block.id).attempts;
  const latest = attempts.at(-1);
  assert.equal(latest.status, 'completed', latest.summary);
  assert.match(latest.summary, /The fixture Work block finished\./);
  const commentary = inspector.getByRole('tabpanel', { name: 'Codex commentary' });
  await commentary.getByText(latest.summary, { exact: true }).waitFor();
  const completedCommentary = await commentary.innerText();
  assert.ok(completedCommentary.startsWith(latest.summary));
  assert.ok(completedCommentary.includes(message));
  assert.ok(completedCommentary.includes(milestone));
  await commentaryTab.scrollIntoViewIfNeeded();
  await screenshot('block-progress-commentary-completed');

  attempts.unshift({
    id: 'earlier-fixture-attempt',
    status: 'failed',
    startedAt: '2026-12-07T00:00:00Z',
    endedAt: '2026-12-07T00:01:00Z',
    summary: 'The earlier fixture attempt failed.',
    output: earlierOutput,
  });
  await flows.store.save(completed, completed.revision);
  await page.reload();

  const fullOutputTab = inspector.getByRole('tab', { name: 'Full output' });
  await commentaryTab.press('ArrowRight');
  await inspector.getByRole('tab', { name: 'Full output', selected: true }).waitFor();
  assert.equal(await fullOutputTab.evaluate((tab) => tab === document.activeElement), true);
  const fullOutput = inspector.getByRole('tabpanel', { name: 'Full output' });
  await fullOutput.getByText('The earlier fixture attempt failed.', { exact: true }).waitFor({ state: 'hidden' });
  await fullOutput.getByText('1 earlier attempt', { exact: true }).click();
  await fullOutput.getByText(earlierOutput, { exact: true }).waitFor();
  await fullOutput.getByRole('button', { name: 'Full shared attempt log' }).waitFor();
  const detailedOutput = await fullOutput.innerText();
  assert.match(detailedOutput, /Attempt 2/);
  assert.ok(detailedOutput.includes(latest.summary));
  await screenshot('block-progress-full-output');

  const other = completed.blocks.find(({ kind }) => kind === 'publish');
  const navigate = async (label) => {
    const observations = [];
    for (const { id, label: blockLabel } of [other, block]) {
      await page.locator('#graph [data-block="' + id + '"]').click();
      const selected = inspector.getByRole('tab', { name: label, selected: true });
      await selected.waitFor();
      const selectedBlock = await page.locator('#inspector-block-name').innerText();
      assert.equal(selectedBlock, blockLabel);
      observations.push({ block: selectedBlock, tab: await selected.innerText() });
    }
    return observations;
  };
  const fullOutputAcrossBlocks = await navigate('Full output');
  await commentaryTab.click();
  const commentaryAcrossBlocks = await navigate('Codex commentary');
  return {
    savedSummary: latest.summary,
    completedCommentary,
    detailedOutput,
    fullOutputAcrossBlocks,
    commentaryAcrossBlocks,
  };
}

export async function codexFeedbackBrowserCheck({
  page,
  service,
  project,
  root,
  poll,
  screenshot,
  output,
  clickAction,
}) {
  const previousUrl = page.url();
  await withBrowserScenarioFixture({ project, service }, async () => {
    initializeProjectLifecycle(service, { digest: readProjectSettings(project).lifecycle.digest });
    installBrowserHumanInput(project, root);
    await writeBrowserIssue(service, {
      id: issueId,
      title: 'Keep Codex feedback visible during commands',
      body: 'Keep the commentary on the Work card while the command runs.',
    });
    const flows = service.flows;
    const saved = () => flows.read(flows.selected(issueId));
    const flow = saved();
    const block = flow.blocks.find(({ kind }) => kind === 'work');
    block.skill = null;
    block.skillExplicit = true;
    flow.startingPoint = { commit: git(project, 'rev-parse', 'dev'), name: 'dev', ref: 'refs/heads/dev' };
    await flows.store.save(flow, flow.revision);
    const threadId = 'codex-feedback-thread';
    const completion = Promise.withResolvers();
    let activeTurn;
    flows.executor = createFlowExecutor(service, {
      createConnection({ onEvent }) {
        return {
          async start(_cwd, _sandbox, retain) {
            retain({ status: 'ready', threadId });
            return threadId;
          },
          async turn(_thread, cwd, _prompt, _schema, _skills, _settings, receipt) {
            receipt.accepted({ threadId, turnId: 'codex-feedback-turn' });
            activeTurn = { cwd, emit: (method, params) => onEvent({ method, params: { threadId, ...params } }) };
            return completion.promise;
          },
          close() {},
        };
      },
      verifyWork: async () => ({ evidence: [] }),
    });
    try {
      await page.goto('/?issue=' + issueId + '&block=' + block.id);
      const inspector = page.locator('#inspector-body');
      const commentaryTab = inspector.getByRole('tab', { name: 'Codex commentary' });
      const commentary = inspector.getByRole('tabpanel', { name: 'Codex commentary' });
      const defaultTab = inspector.getByRole('tab', { name: 'Codex commentary', selected: true });
      await defaultTab.waitFor();
      const defaultSelectedTab = await defaultTab.innerText();
      await clickAction(page.locator('#run-block'));
      const { cwd, emit } = await poll(() => activeTurn, Boolean, 'The fixture Work turn did not start.');
      const feedback = page.locator('#graph [data-block="' + block.id + '"] .block-description');
      const conversation = page.locator('#tab-conversation');
      const progress = inspector.locator('[data-chat-live]');
      const details = progress.locator('[data-chat-commands]');
      const readFeedback = async () => {
        await page.locator('#tab-details').click();
        const summary = await commentary.getByText(message, { exact: true }).innerText();
        const card = await feedback.innerText();
        await conversation.click();
        return { card, summary };
      };
      const openLog = async () => {
        const disclosure = details.locator('summary');
        await disclosure.waitFor();
        if (!(await details.evaluate((node) => node.open))) await disclosure.click();
      };
      await page.locator('#tab-details').click();
      const messageId = 'codex-feedback-message';
      for (const delta of messageParts) emit('item/agentMessage/delta', { itemId: messageId, delta });
      await commentary.getByText(message, { exact: true }).waitFor();
      await commentaryTab.scrollIntoViewIfNeeded();
      await screenshot('block-progress-commentary-running');
      const streamedMessage = await readFeedback();
      emit('item/completed', { item: { id: messageId, type: 'agentMessage', phase: 'commentary', text: message } });
      await progress.getByText(message, { exact: false }).waitFor();
      const beforeCommand = await readFeedback();

      const item = { id: 'fixture-command', type: 'commandExecution', command };
      emit('item/started', { item: { ...item, status: 'inProgress' } });
      await openLog();
      await details.getByText(command, { exact: true }).waitFor();
      const duringCommand = await readFeedback();

      const commandOutput = execFileSync('/bin/sh', ['-c', command], { cwd, encoding: 'utf8' });
      emit('item/commandExecution/outputDelta', { itemId: item.id, delta: commandOutput });
      emit('item/completed', {
        item: { ...item, status: 'completed', exitCode: 0, aggregatedOutput: commandOutput },
      });
      await openLog();
      await details.getByText('Exit code 0', { exact: true }).waitFor();
      await details.getByText(commandOutput.trim(), { exact: true }).waitFor();
      const detailedLog = await details.innerText();
      const afterCommand = await readFeedback();
      await openLog();
      const attemptStatus = saved()
        .blocks.find(({ id }) => id === block.id)
        .attempts.at(-1).status;
      await screenshot('codex-block-feedback');
      await page.locator('#tab-details').click();
      await inspector.getByRole('tab', { name: 'Full output' }).click();
      const liveOutput = inspector.getByRole('tabpanel', { name: 'Full output' });
      await liveOutput.locator('pre').filter({ hasText: message }).waitFor();
      await commentaryTab.click();
      emit('item/completed', {
        item: { id: 'fixture-milestone', type: 'agentMessage', phase: 'commentary', text: '[Milestone] ' + milestone },
      });
      await commentary.getByText(milestone, { exact: true }).waitFor();
      completion.resolve(response);
      await flows.active.get(issueId)?.task;
      const completedProgress = await checkCompletedProgress({
        page,
        saved,
        flows,
        block,
        inspector,
        commentaryTab,
        screenshot,
      });
      writeFileSync(
        join(output, 'codex-block-feedback.json'),
        JSON.stringify(
          {
            provider: 'Fixture Codex events with real local shell output',
            defaultSelectedTab,
            streamedMessage,
            beforeCommand,
            duringCommand,
            afterCommand,
            attemptStatus,
            detailedLog,
            ...completedProgress,
          },
          null,
          2
        ) + '\n'
      );
      assert.equal(attemptStatus, 'running');
      const expected = { card: message, summary: message };
      assert.deepEqual(streamedMessage, expected, 'Readable feedback as the message streams');
      assert.deepEqual(beforeCommand, expected, 'Readable feedback before the command');
      assert.deepEqual(duringCommand, expected, 'Readable feedback while the command runs');
      assert.deepEqual(afterCommand, expected, 'Readable feedback after the command finishes');
    } finally {
      completion.resolve(response);
      await flows.active.get(issueId)?.task;
      await page.goto(previousUrl);
      await removeBrowserIssue(project, issueId);
    }
  });
}
