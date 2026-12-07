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
      await clickAction(page.locator('#run-block'));
      const { cwd, emit } = await poll(() => activeTurn, Boolean, 'The fixture Work turn did not start.');
      const feedback = page.locator('#graph [data-block="' + block.id + '"] .block-description');
      const inspector = page.locator('#inspector-body');
      const conversation = page.locator('#tab-conversation');
      const progress = inspector.locator('[data-chat-live]');
      const details = progress.locator('[data-chat-commands]');
      const readFeedback = async () => {
        await page.locator('#tab-details').click();
        const summary = await inspector.locator('.block-progress > .detail-copy [data-ai-original]').innerText();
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
      await inspector.locator('.block-progress > .attempt-output').filter({ hasText: message }).waitFor();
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
      writeFileSync(
        join(output, 'codex-block-feedback.json'),
        JSON.stringify(
          {
            provider: 'Fixture Codex events with real local shell output',
            streamedMessage,
            beforeCommand,
            duringCommand,
            afterCommand,
            attemptStatus,
            detailedLog,
          },
          null,
          2
        ) + '\n'
      );
      await screenshot('codex-block-feedback');
      assert.equal(attemptStatus, 'running');
      const expected = { card: message, summary: message };
      assert.deepEqual(streamedMessage, expected, 'Readable feedback as the message streams');
      assert.deepEqual(beforeCommand, expected, 'Readable feedback before the command');
      assert.deepEqual(duringCommand, expected, 'Readable feedback while the command runs');
      assert.deepEqual(afterCommand, expected, 'Readable feedback after the command finishes');
    } finally {
      completion.resolve('The fixture Work block finished.');
      await flows.active.get(issueId)?.task;
      await page.goto(previousUrl);
      await removeBrowserIssue(project, issueId);
    }
  });
}
