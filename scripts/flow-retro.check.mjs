import assert from 'node:assert/strict';
import test from 'node:test';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { digest } from './factory-ui/common.mjs';
import { runRetro } from './factory-ui/flow-retro.mjs';
import { exportRetroThread } from './factory-ui/flow-retro-thread.mjs';
import { gitFixture } from './git-fixture.mjs';

function retroFixture(t) {
  const { root, git } = gitFixture(t, 'retro-deadline-');
  const directory = join(root, '.issues');
  mkdirSync(directory);
  cpSync(new URL('../.issues/triage-labels.md', import.meta.url), join(directory, 'triage-labels.md'));
  const id = '20261113-one';
  const content = `---\nid: ${id}\ntitle: Review issue\nstate: backlog\ncreated: 2026-11-13T12:00:00Z\n---\n\n## Original request\n\nReview the issue.\n`;
  writeFileSync(join(directory, id + '.md'), content);
  git('commit', '--allow-empty', '-qm', 'Fixture');
  return { service: { root, store: { runs: [], directory } }, issue: { id, content }, directory };
}

function pendingRetro(t) {
  const { service, issue } = retroFixture(t);
  const entered = Promise.withResolvers();
  const answer = Promise.withResolvers();
  let closed = false;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = runRetro(
    service,
    {
      issue,
      flow: { blocks: [] },
      definition: { prompt: 'Review the issue.' },
      signal: new AbortController().signal,
    },
    () => ({
      async begin() {},
      ask() {
        entered.resolve();
        return answer.promise;
      },
      close() {
        closed = true;
      },
    })
  );
  return { entered: entered.promise, answer, result, closed: () => closed };
}

test('Retro accepts a review that needs more than 90 seconds', async (t) => {
  const retro = pendingRetro(t);
  await retro.entered;
  t.mock.timers.tick(91_000);
  retro.answer.resolve(JSON.stringify({ summary: 'Reviewed the issue.', recommendations: [] }));
  const result = await retro.result;
  assert.equal(result.summary, 'Reviewed the issue.');
  assert.equal(retro.closed(), true);
});

test('Retro closes a stalled review at five minutes and links its exported evidence', async (t) => {
  const retro = pendingRetro(t);
  await retro.entered;
  const failure = assert.rejects(retro.result, (error) => {
    assert.match(error.message, /Retro timed out while reviewing issue history/);
    const index = JSON.parse(readFileSync(error.evidence[0].path, 'utf8'));
    assert.ok(index.sections.report.sha256);
    return true;
  });
  t.mock.timers.tick(299_999);
  await Promise.resolve();
  assert.equal(retro.closed(), false);
  t.mock.timers.tick(1);
  await failure;
  assert.equal(retro.closed(), true);
});

test('Retro exports stacked child repairs from saved Work', async (t) => {
  const { service, issue, directory } = retroFixture(t);
  const folder = join(directory, 'factory-ui', 'flow-evidence', 'stack-work');
  mkdirSync(folder, { recursive: true });
  const retain = (name, content) => {
    const path = join(folder, name);
    writeFileSync(path, content);
    return { path, sha256: digest(content) };
  };
  const firstLog = retain('first-focus.log', 'Interaction check failed on the original tree.\n');
  const focusedLog = retain('repair-focus.log', 'Interaction check passed on the repaired tree.\n');
  const repairBrowser = retain('repair-browser.json', '{"scenario":"project-discuss","status":"passed"}\n');
  const focusedBrowser = retain('focused-browser.json', '{"scenario":"project-discuss","head":"repair-head"}\n');
  const commands = [['node', 'scripts/flow-browser.mjs', '--project-discuss']];
  const firstIntegration = { status: 'failed', head: 'original-head', base: 'stack-base', log: firstLog.path };
  const finalCandidate = { head: 'final-head', tree: 'final-tree', base: 'stack-base' };
  const stackedRun = retain(
    'stacked-run.json',
    JSON.stringify({
      children: [
        {
          id: 'linked-child',
          base: 'stack-base',
          work: { attempt: 'child-work', head: 'original-head' },
          firstIntegration,
          repair: {
            attempt: 'child-repair',
            head: 'repair-head',
            threadId: 'child-thread',
            turnId: 'repair-turn',
            evidence: [{ ...repairBrowser, label: 'Browser artifact' }],
          },
          focused: {
            status: 'passed',
            attempt: 'child-repair',
            head: 'repair-head',
            tree: 'repaired-tree',
            base: 'stack-base',
            commands,
            log: focusedLog.path,
            evidence: [{ ...focusedBrowser, label: 'Browser artifact' }],
          },
          integration: { status: 'passed', base: 'stack-base', head: 'repair-head', revision: 'integrated-child' },
        },
        {
          id: 'historical-child',
          base: 'integrated-child',
          work: { attempt: 'historical-work', head: 'historical-head' },
          repair: { attempt: 'historical-repair', head: 'historical-repair-head' },
          focused: {
            status: 'passed',
            base: 'integrated-child',
            head: 'historical-repair-head',
            tree: 'final-tree',
          },
          integration: {
            status: 'passed',
            base: 'integrated-child',
            head: 'historical-repair-head',
            revision: 'final-head',
          },
        },
      ],
      suites: [{ status: 'passed', head: 'final-head' }],
    })
  );
  service.codex = {
    async ready() {},
    async call(method, request) {
      assert.equal(method, 'thread/read');
      assert.deepEqual(request, { threadId: 'child-thread', includeTurns: true });
      return { thread: { turns: [{ id: 'repair-turn', items: [] }] } };
    },
  };
  const attempt = {
    id: 'stack-work',
    status: 'completed',
    result: finalCandidate,
    artifacts: { files: { proof: stackedRun } },
    evidence: [firstLog, focusedLog],
  };
  const result = await runRetro(
    service,
    {
      issue,
      flow: { blocks: [{ kind: 'work', label: 'Work', attempts: [attempt] }] },
      definition: { prompt: 'Review the stack.' },
      signal: new AbortController().signal,
    },
    () => ({
      async begin() {},
      async ask(input) {
        const { sections } = JSON.parse(input);
        const readSection = (name) => JSON.parse(readFileSync(sections[name].path, 'utf8'));
        const stacks = readSection('stackedRepairs');
        assert.equal(stacks.length, 1);
        const [stack] = stacks;
        assert.deepEqual(readSection('repairs'), []);
        const attempts = readSection('attempts');
        assert.equal(stack.attemptId, attempts[0].id);
        assert.deepEqual(stack.source, attempts[0].artifacts.files.proof);
        assert.deepEqual(stack.finalCandidate, finalCandidate);
        assert.equal(stack.suites[0].head, finalCandidate.head);
        const [linked, historical] = stack.children;
        assert.equal(linked.id, 'linked-child');
        assert.equal(linked.work.attempt, 'child-work');
        assert.equal(linked.work.head, linked.firstIntegration.head);
        assert.equal(linked.repair.attempt, 'child-repair');
        assert.equal(linked.repair.turnAssociation, 'recorded');
        const threads = readSection('threads');
        assert.equal(threads.length, 1);
        const [thread] = threads;
        assert.equal(linked.repair.threadId, thread.id);
        assert.equal(linked.repair.turnId, thread.turns[0].id);
        assert.deepEqual(thread.turns[0].attemptIds, [linked.repair.attempt]);
        assert.equal(historical.id, 'historical-child');
        assert.equal(historical.repair.attempt, 'historical-repair');
        assert.equal(historical.repair.turnAssociation, 'unavailable');
        assert.equal(historical.focused.attempt, historical.repair.attempt);
        assert.equal(historical.integration.base, linked.integration.revision);
        assert.equal(historical.integration.head, historical.focused.head);
        assert.equal(historical.integration.revision, stack.finalCandidate.head);
        assert.equal(historical.focused.tree, stack.finalCandidate.tree);
        assert.equal(linked.focused.attempt, linked.repair.attempt);
        assert.equal(linked.focused.head, linked.repair.head);
        assert.equal(linked.focused.tree, 'repaired-tree');
        assert.deepEqual(linked.focused.commands, commands);
        assert.deepEqual(linked.integration, {
          status: 'passed',
          base: 'stack-base',
          head: 'repair-head',
          revision: 'integrated-child',
        });
        const readCopy = (reference) => {
          const bytes = readFileSync(reference.exported.path, 'utf8');
          assert.equal(digest(bytes), reference.exported.sha256);
          return bytes;
        };
        const observed = {
          firstLog: readCopy(linked.firstIntegration.log),
          focusedLog: readCopy(linked.focused.log),
          repairBrowser: readCopy(linked.repair.evidence[0]),
          focusedBrowser: readCopy(linked.focused.evidence[0]),
        };
        assert.equal(observed.firstLog, 'Interaction check failed on the original tree.\n');
        assert.equal(observed.focusedLog, 'Interaction check passed on the repaired tree.\n');
        assert.deepEqual(JSON.parse(observed.repairBrowser), { scenario: 'project-discuss', status: 'passed' });
        assert.deepEqual(JSON.parse(observed.focusedBrowser), { scenario: 'project-discuss', head: 'repair-head' });
        assert.equal(linked.repair.evidence[0].sha256, repairBrowser.sha256);
        assert.equal(linked.focused.evidence[0].sha256, focusedBrowser.sha256);
        const proof = process.env.TIMEY_RETRO_PROOF;
        if (proof) {
          mkdirSync(dirname(proof), { recursive: true });
          const coverage =
            'Saved Work and Codex fixture. Fixture locators expire. Observed attachment bytes are inline.';
          const exportProof = JSON.stringify({ coverage, attempts, stacks, threads, observed }, null, 2);
          writeFileSync(proof, exportProof.replaceAll(service.root, '<fixture>') + '\n');
        }
        return JSON.stringify({ summary: 'Reviewed the stacked Work record.', recommendations: [] });
      },
      close() {},
    })
  );
  assert.equal(result.summary, 'Reviewed the stacked Work record.');
});

test('retrospective exports retain ordered tool calls, outcomes, and public permission decisions', () => {
  const exported = exportRetroThread(
    'thread',
    {
      createdAt: 1,
      turns: [
        {
          id: 'turn',
          startedAt: 2,
          completedAt: 9,
          status: 'completed',
          items: [
            { id: 'message', type: 'agentMessage', text: 'Checking the fixture.', createdAt: 3 },
            {
              id: 'audit',
              type: 'commandExecution',
              command: 'node audit.mjs',
              aggregatedOutput: 'new warning',
              exitCode: 1,
              startedAt: 4,
            },
            {
              id: 'restriction',
              type: 'commandExecution',
              command: 'node browser.mjs',
              aggregatedOutput: 'listen EPERM',
              exitCode: 1,
            },
            {
              id: 'approval',
              type: 'autoApprovalReview',
              review: { status: 'approved', rationale: 'Local temporary server.', internalReasoning: 'private' },
              timestamp: 5,
            },
            {
              id: 'fixture',
              type: 'mcpToolCall',
              arguments: { fixture: 'old' },
              result: { error: 'fixture mismatch' },
            },
            {
              id: 'passing',
              type: 'dynamicToolCall',
              tool: 'test',
              arguments: {},
              content: [{ type: 'text', text: 'checks passed' }],
              timestamp: 8,
            },
          ],
        },
      ],
    },
    [{ id: 'attempt', result: { threadId: 'thread', turnId: 'turn' } }]
  );
  assert.deepEqual(exported.attemptIds, ['attempt']);
  const turn = exported.turns[0];
  assert.deepEqual(turn.attemptIds, ['attempt']);
  assert.equal(turn.attemptAssociation, 'recorded-turn-id');
  assert.deepEqual(
    turn.items.map((item) => item.id),
    ['message', 'audit', 'restriction', 'approval', 'fixture', 'passing']
  );
  assert.deepEqual(
    turn.items.map((item) => item.timestamp),
    [3, 4, null, 5, null, 8]
  );
  assert.deepEqual(
    turn.items.map((item) => item.sequence),
    [0, 1, 2, 3, 4, 5]
  );
  assert.equal(turn.items[1].aggregatedOutput, 'new warning');
  assert.equal(turn.items[2].aggregatedOutput, 'listen EPERM');
  assert.deepEqual(turn.items[3].review, { status: 'approved', rationale: 'Local temporary server.' });
  assert.equal(turn.permissionDecisions, 'recorded');
  assert.equal(turn.items[4].result.error, 'fixture mismatch');
  assert.equal(turn.items[5].content[0].text, 'checks passed');
});

test('retrospective exports mark missing timing, ownership, tool results, and permission decisions', () => {
  const attempts = ['first', 'second'].map((id) => ({ id, result: { threadId: 'thread' } }));
  const exported = exportRetroThread(
    'thread',
    {
      turns: [
        {
          id: 'turn',
          items: [
            { id: 'pending', type: 'commandExecution', command: 'node check.mjs', status: 'inProgress' },
            { id: 'approval', type: 'autoApprovalReview', review: { status: 'inProgress' } },
            { id: 'reason', type: 'reasoning', text: 'private reasoning' },
            { id: 'unknown', type: 'futureTool', payload: 'unsupported' },
          ],
        },
      ],
    },
    attempts
  );
  const turn = exported.turns[0];
  assert.deepEqual(exported.attemptIds, ['first', 'second']);
  assert.deepEqual(turn.attemptIds, []);
  assert.equal(turn.attemptAssociation, 'unavailable');
  assert.equal(turn.startedAt, null);
  assert.equal(turn.permissionDecisions, 'unavailable');
  assert.equal(turn.items[0].outcomeAvailability, 'unavailable');
  assert.equal(turn.items[2].text, undefined);
  assert.equal(turn.items[3].payload, undefined);
  assert.ok(turn.items[3].unavailable);
});

test('retrospective exports redact tool arguments, outcomes, and unavailable diagnostics', () => {
  const exported = exportRetroThread('thread', {
    turns: [
      {
        items: [
          {
            type: 'dynamicToolCall',
            arguments: { text: 'Bearer test-secret-value' },
            content: [{ text: 'api_key=private-key' }],
          },
        ],
      },
    ],
  });
  assert.equal(exported.turns[0].items[0].arguments.text, 'Bearer [redacted]');
  assert.equal(exported.turns[0].items[0].content[0].text, 'api_key=[redacted]');
  const unavailable = exportRetroThread(
    'thread',
    null,
    [{ id: 'attempt', result: { threadId: 'thread' } }],
    'History unavailable'
  );
  assert.equal(unavailable.unavailable, true);
  assert.equal(unavailable.unavailableReason, 'History unavailable');
  assert.deepEqual(unavailable.attemptIds, ['attempt']);
  assert.equal(exportRetroThread('thread', null, [], 'Bearer hidden-value').unavailableReason, 'Bearer [redacted]');
});

test('retrospective exports retain archived public messages and separate call outputs', () => {
  const exported = exportRetroThread('thread', {
    turns: [
      {
        items: [
          {
            type: 'message',
            role: 'assistant',
            content: [
              { type: 'output_text', text: 'Checking.' },
              { type: 'reasoning_text', text: 'private' },
            ],
          },
          {
            type: 'function_call',
            call_id: 'call',
            name: 'exec',
            arguments: '{"cmd":"check"}',
            timestamp: '2026-11-21T15:35:00Z',
          },
          { type: 'function_call_output', call_id: 'call', output: 'passed', timestamp: '2026-11-21T15:35:01Z' },
          { type: 'message', role: 'system', content: [{ type: 'text', text: 'private instructions' }] },
        ],
      },
    ],
  });
  const items = exported.turns[0].items;
  assert.deepEqual(items[0].content, [{ type: 'output_text', text: 'Checking.' }]);
  assert.equal(items[1].call_id, items[2].call_id);
  assert.equal(items[2].output, 'passed');
  assert.equal(items[3].content, undefined);
});
