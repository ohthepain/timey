import assert from 'node:assert/strict';
import test from 'node:test';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { digest, git } from './factory-ui/common.mjs';
import { bossClosureProof, bossContributionProof } from './factory-ui/boss-batch-proof.mjs';
import { retainCloseDeliveryRecord } from './factory-ui/close-delivery-record.mjs';
import { groupClosureProof } from './factory-ui/flow-group-closure.mjs';
import { deliveryFeatureProof } from './factory-ui/flow-repair-evidence.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { runRetro } from './factory-ui/flow-retro.mjs';
import { exportRetroThread } from './factory-ui/flow-retro-thread.mjs';
import { gitFixture } from './git-fixture.mjs';

function pendingRetro(t) {
  const { root, git } = gitFixture(t, 'retro-deadline-');
  const directory = join(root, '.issues');
  mkdirSync(directory);
  cpSync(new URL('../.issues/triage-labels.md', import.meta.url), join(directory, 'triage-labels.md'));
  const id = '20261113-one';
  const content = `---\nid: ${id}\ntitle: Review issue\nstate: backlog\ncreated: 2026-11-13T12:00:00Z\n---\n\n## Original request\n\nReview the issue.\n`;
  writeFileSync(join(directory, id + '.md'), content);
  git('commit', '--allow-empty', '-qm', 'Fixture');
  const entered = Promise.withResolvers();
  const answer = Promise.withResolvers();
  let closed = false;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = runRetro(
    { root, store: { runs: [], directory } },
    {
      issue: { id, content },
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

function retroFile(path, body) {
  const bytes = typeof body === 'string' ? body : JSON.stringify(body);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return { path, sha256: digest(bytes) };
}

async function deliveryRetro(t, blocks, setup = () => ({})) {
  const { root, git } = gitFixture(t, 'retro-delivery-');
  const issues = join(root, '.issues');
  mkdirSync(issues);
  cpSync(new URL('../.issues/triage-labels.md', import.meta.url), join(issues, 'triage-labels.md'));
  const id = '20261113-one';
  const content = `---\nid: ${id}\ntitle: Review delivery\nstate: backlog\ncreated: 2026-11-13T12:00:00Z\n---\n\n## Original request\n\nReview delivery.\n`;
  writeFileSync(join(issues, id + '.md'), content);
  git('commit', '--allow-empty', '-qm', 'Fixture');
  const service = {
    root,
    store: { runs: [], directory: issues },
    codex: { async ready() {}, async call() {} },
  };
  const flow = { blocks };
  Object.assign(service, await setup({ root, service, flow, id }));
  const result = await runRetro(
    service,
    {
      issue: { id, content },
      flow,
      definition: { prompt: 'Review delivery.' },
      signal: new AbortController().signal,
    },
    () => ({
      async begin() {},
      async ask() {
        return JSON.stringify({ summary: 'Reviewed delivery.', recommendations: [] });
      },
      close() {},
    })
  );
  const { sections } = JSON.parse(readFileSync(result.evidence[0].path));
  return (key) => JSON.parse(readFileSync(sections[key].path));
}

test('Retro exports each recorded repair once with all its command logs and its turn link', async (t) => {
  const attempt = { id: 'merge-attempt', evidence: [] };
  const threadId = 'repair-thread';
  const first = { id: 'repair-1', threadId, turnId: 'repair-turn-1' };
  const second = { id: 'repair-2', threadId, turnId: 'repair-turn-2' };
  const sections = await deliveryRetro(t, [{ kind: 'merge', attempts: [attempt] }], ({ root }) => {
    const directory = join(root, '.issues/factory-ui/flow-evidence', attempt.id);
    const repeated = retroFile(join(directory, 'first.log'), 'First repair command');
    const extra = retroFile(join(directory, 'extra.log'), 'Extra first repair command');
    const retry = retroFile(join(directory, 'retry.log'), 'Second repair command');
    attempt.evidence = [
      ...[[repeated], [repeated, extra], [repeated]].map((logs, index) => ({
        ...retroFile(join(directory, `reference-${index}.json`), { logs }),
        repairTurn: first,
      })),
      { ...retroFile(join(directory, 'retry.json'), { logs: [retry] }), repairTurn: second },
    ];
    return {
      codex: {
        async ready() {},
        async call(method, params) {
          assert.equal(method, 'thread/read');
          assert.equal(params.threadId, threadId);
          return { thread: { turns: [first, second].map(({ turnId }) => ({ id: turnId })) } };
        },
      },
    };
  });
  const repairs = sections('repairs');
  assert.equal(repairs.length, 2);
  const threads = sections('threads');
  const observed = repairs.map(({ attemptId, id, threadId, turnId, logs }) => {
    const turn = threads.find((thread) => thread.id === threadId)?.turns.find((entry) => entry.id === turnId);
    assert.ok(turn);
    assert.ok(turn.attemptIds.includes(attemptId));
    assert.ok(turn.repairAttemptIds.includes(id));
    return {
      attemptId,
      id,
      threadId,
      turnId: turn.id,
      logs: logs.map(({ path }) => readFileSync(path, 'utf8')),
    };
  });
  assert.deepEqual(observed, [
    { attemptId: attempt.id, ...first, logs: ['First repair command', 'Extra first repair command'] },
    { attemptId: attempt.id, ...second, logs: ['Second repair command'] },
  ]);
  t.diagnostic(JSON.stringify(observed));
});

test('Retro recovers an uncertain Merge index and its ordered repair turns without evidence links', async (t) => {
  const id = 'uncertain-attempt';
  const sections = await deliveryRetro(
    t,
    [{ kind: 'merge', attempts: [{ id, status: 'uncertain', evidence: [] }] }],
    ({ root }) => {
      const directory = join(root, '.issues/factory-ui/flow-evidence', id);
      const log = retroFile(join(directory, 'compatibility.log'), 'A retained compatibility assertion failed.');
      retroFile(join(directory, 'repair-index.json'), {
        attemptId: id,
        attempts: [2, 1].map((round) => ({
          round,
          conversation: { threadId: 'repair-thread', turnId: 'repair-turn-' + round },
          failure: { checks: [{ command: ['node', '--test', 'compatibility.check.mjs'], log }] },
        })),
      });
    }
  );
  const [repair] = sections('mergeRepairs');
  assert.equal(repair.attemptId, id);
  assert.deepEqual(
    repair.attempts.map(({ conversation }) => conversation.turnId),
    ['repair-turn-2', 'repair-turn-1']
  );
  const [check] = repair.attempts[0].failure.checks;
  assert.equal(readFileSync(check.log.path, 'utf8'), 'A retained compatibility assertion failed.');
  assert.match(repair.attempts[0].failure.ciUnavailable, /No CI observation/);
  assert.equal(sections('threads')[0].unavailable, true);
  assert.deepEqual(sections('threads')[0].attemptIds, [id]);
  assert.match(sections('mergeTimings')[0].timing.unavailable, /no retained timing/);
});

test('Retro condenses unchanged Boss polling while retaining handoff and unknown intervals', async (t) => {
  const id = 'queued-boss-merge';
  const at = (second) => new Date(Date.UTC(2026, 11, 5, 0, 0, second)).toISOString();
  const interval = (phase, start, finish, details = {}) => ({
    phase,
    startedAt: at(start),
    finishedAt: at(finish),
    ...details,
  });
  const queued = (second, details) => interval('boss-slot-request', second, second, { status: 'queued', ...details });
  const firstOwner = interval('boss-slot-state', 1, 1, { ownerIssue: 'before', changedAt: at(1) });
  const nextOwner = interval('boss-slot-state', 61, 61, { ownerIssue: 'after', changedAt: at(61) });
  const grant = interval('boss-slot-granted', 122, 122);
  const gap = interval('unattributed', 122, 124, { unknown: 'no complete phase observation covers this time' });
  const wait = interval('boss-slot-wait', 1, 122, { elapsedMs: 121_000 });
  const sections = await deliveryRetro(t, [], ({ root, flow }) => {
    const file = retroFile(join(root, '.issues/evidence', 'boss-wait.json'), {
      attemptId: id,
      startedAt: at(0),
      finishedAt: at(124),
      elapsedMs: 124_000,
      intervals: [
        wait,
        firstOwner,
        ...Array.from({ length: 60 }, (_, index) => queued(index + 1)),
        nextOwner,
        ...Array.from({ length: 59 }, (_, index) => queued(index + 61)),
        queued(120, { operation: 'GitHub write or reconciliation' }),
        queued(121, { operation: 'GitHub write or reconciliation' }),
        grant,
        gap,
      ],
    });
    flow.blocks.push({
      kind: 'merge',
      attempts: [{ id, status: 'completed', evidence: [{ ...file, key: 'mergeTiming' }] }],
    });
  });
  const [{ timing }] = sections('mergeTimings');
  const exported = JSON.parse(readFileSync(timing.path, 'utf8'));
  assert.equal(exported.elapsedMs, 124_000);
  assert.deepEqual(exported.bossSlotPolling, {
    queuedRequests: 121,
    firstObservedAt: at(1),
    lastObservedAt: at(121),
  });
  assert.deepEqual(
    exported.intervals.filter(({ phase }) => phase !== 'boss-slot-request'),
    [wait, firstOwner, nextOwner, grant, gap]
  );
  assert.deepEqual(
    exported.intervals.filter(({ phase }) => phase === 'boss-slot-request'),
    [
      { ...queued(1), polling: { queuedRequests: 60, firstObservedAt: at(1), lastObservedAt: at(60) } },
      { ...queued(61), polling: { queuedRequests: 59, firstObservedAt: at(61), lastObservedAt: at(119) } },
      {
        ...queued(120, { operation: 'GitHub write or reconciliation' }),
        polling: { queuedRequests: 2, firstObservedAt: at(120), lastObservedAt: at(121) },
      },
    ]
  );
  t.diagnostic(JSON.stringify(exported));
});

test('Retro follows a Boss contribution receipt to the matching child repair and replay', async (t) => {
  const attemptId = 'child-merge';
  const contribution = { pr: 204, head: 'repaired-commit', revision: 'integrated-commit', tree: 'repaired-tree' };
  const sections = await deliveryRetro(t, [], ({ root, flow, id }) => {
    const issueId = 'child-issue';
    const candidate = { commit: contribution.head, tree: 'repaired-tree' };
    const directory = join(root, '.issues/factory-ui/flow-evidence', attemptId);
    const log = retroFile(join(directory, 'browser.log'), 'Passing focused browser replay.');
    const results = retroFile(join(directory, 'browser.json'), {
      passed: true,
      candidate: { revision: candidate.commit, tree: candidate.tree, clean: true },
      results: [{ name: 'Delivery replay', passed: true }],
    });
    const repairAttemptId = 'prior-child-merge';
    const repairOrigin = {
      attemptId: repairAttemptId,
      round: 1,
      threadId: 'child-thread',
      turnId: 'child-repair-turn',
    };
    const deliveryReceipt = retroFile(join(directory, 'delivery-receipt.json'), {
      candidate,
      browser: { candidate: { head: candidate.commit, tree: candidate.tree }, exit: 0, log, results, repairOrigin },
    });
    const index = retroFile(join(directory, 'prior-repair-index.json'), {
      attemptId: repairAttemptId,
      attempts: [
        {
          round: 1,
          conversation: { threadId: 'child-thread', turnId: 'child-repair-turn' },
          repairedRevision: candidate,
          failure: {
            revision: { commit: 'failed-commit' },
            evidence: [{ path: join(directory, 'missing.log'), sha256: '0'.repeat(64) }],
          },
        },
      ],
    });
    const previous = { id: repairAttemptId, status: 'blocked', evidence: [{ ...index, label: 'Merge repair index' }] };
    const attempt = {
      id: attemptId,
      status: 'completed',
      evidence: [],
      result: { ...contribution, batch: { issue: id }, deliveryReceipt },
    };
    flow.target = { branch: 'dev' };
    flow.bossBatch = 'batch';
    retroFile(join(root, '.issues/git-settings.json'), { provider: 'github', repository: 'owner/repo' });
    return {
      projectStores: {
        coordination: {
          async get() {
            return { value: { batches: [{ id: 'batch', issue: id, included: { [issueId]: contribution } }] } };
          },
        },
        async readIssue() {
          return {
            flow: {
              blocks: [
                {
                  kind: 'merge',
                  attempts: [
                    previous,
                    attempt,
                    {
                      ...attempt,
                      id: 'different-merge',
                      result: { ...attempt.result, revision: 'other-integration' },
                    },
                  ],
                },
              ],
            },
          };
        },
      },
    };
  });
  const [repair] = sections('mergeRepairs');
  assert.equal(repair.contribution.issueId, 'child-issue');
  assert.equal(repair.contribution.pr, 204);
  assert.equal(repair.attemptId, 'prior-child-merge');
  const [round] = repair.attempts;
  assert.equal(round.conversation.turnId, 'child-repair-turn');
  assert.equal(round.failure.revision.commit, 'failed-commit');
  assert.match(round.failure.evidence[0].unavailable, /unavailable/);
  assert.equal(round.replay.candidate.head, round.repairedRevision.commit);
  assert.equal(readFileSync(round.replay.log.path, 'utf8'), 'Passing focused browser replay.');
  assert.equal(sections('deliveryReceipts')[0].reportedRevision, 'integrated-commit');
  const [history] = sections('batchContributions');
  assert.equal(history.attemptId, attemptId);
  assert.equal(history.repairs[0].attemptId, repair.attemptId);
  assert.equal(history.repaired, true);
  assert.match(history.timing.batchToTarget.unknown, /missing/);
});

test('Retro exports each Boss batch repair turn once with its issue links and evidence', async (t) => {
  const attemptId = 'batch-merge';
  const childIds = ['first-child', 'second-child', 'third-child'];
  const missingDigest = '0'.repeat(64);
  const firstTurn = { id: 'batch-repair-1', threadId: 'batch-thread', turnId: 'first-turn' };
  const secondTurn = { id: 'batch-repair-2', threadId: 'batch-thread', turnId: 'second-turn' };
  const childTurn = { id: 'child-repair-1', threadId: 'child-thread', turnId: 'child-turn' };
  let batchId;
  const sections = await deliveryRetro(t, [], ({ root, flow, id }) => {
    batchId = id;
    const directory = join(root, '.issues/factory-ui/flow-evidence', attemptId);
    const log = (name, body) => retroFile(join(directory, name + '.log'), body);
    const turn = (name, repairTurn, logs) => ({
      ...retroFile(join(directory, name + '.json'), { logs }),
      repairTurn,
    });
    const firstLog = log('first', 'First repair log');
    const missing = { path: join(directory, 'missing.log'), sha256: missingDigest };
    const delivery = { pr: 204, revision: 'batch-landing', tested: { commit: 'batch-head', tree: 'batch-tree' } };
    flow.bossBatch = 'batch';
    flow.bossContributions = childIds.map((id, index) => ({
      id,
      pr: 200 + index,
      head: id + '-head',
      revision: id + '-landing',
      tree: id + '-tree',
    }));
    flow.blocks.push({
      kind: 'merge',
      attempts: [
        {
          id: attemptId,
          status: 'completed',
          result: {
            pr: delivery.pr,
            head: delivery.tested.commit,
            revision: delivery.revision,
            batchDelivery: delivery,
            deliveryReceipt: retroFile(join(directory, 'batch-receipt.json'), { candidate: delivery.tested }),
          },
          evidence: [
            turn('first-turn', firstTurn, [firstLog]),
            turn('second-turn', secondTurn, [log('second', 'Second repair log')]),
            turn('first-turn-extra', firstTurn, [firstLog, log('extra', 'Additional repair log'), missing]),
          ],
        },
      ],
    });
    return {
      projectStores: {
        async readIssue(issueId) {
          const { pr, head, revision, tree } = flow.bossContributions.find(({ id }) => id === issueId);
          const deliveryReceipt = retroFile(join(directory, issueId + '-receipt.json'), {
            candidate: { commit: head, tree },
          });
          const evidence =
            issueId === childIds[0] ? [turn('child-turn', childTurn, [log('child', 'Child repair log')])] : [];
          return {
            flow: {
              blocks: [
                {
                  kind: 'merge',
                  attempts: [
                    {
                      id: issueId + '-merge',
                      status: 'completed',
                      result: { pr, head, revision, batch: { issue: id }, deliveryReceipt },
                      evidence,
                    },
                  ],
                },
              ],
            },
          };
        },
      },
    };
  });
  const repairs = sections('repairs');
  const parentRepairs = repairs.filter((repair) => repair.attemptId === attemptId);
  assert.equal(parentRepairs.length, 2);
  assert.deepEqual(
    repairs.map(({ logs, ...repair }) => ({
      ...repair,
      logs: logs.map(({ path, sha256, unavailable }) => {
        if (unavailable) {
          assert.match(unavailable, /unavailable/);
          return { sha256, missing: true };
        }
        assert.equal(digest(readFileSync(path)), sha256);
        return { sha256 };
      }),
    })),
    [
      {
        attemptId,
        ...firstTurn,
        issueIds: [batchId, ...childIds],
        logs: [
          { sha256: digest('First repair log') },
          { sha256: digest('Additional repair log') },
          { sha256: missingDigest, missing: true },
        ],
      },
      {
        attemptId,
        ...secondTurn,
        issueIds: [batchId, ...childIds],
        logs: [{ sha256: digest('Second repair log') }],
      },
      {
        attemptId: 'first-child-merge',
        ...childTurn,
        issueIds: [childIds[0]],
        logs: [{ sha256: digest('Child repair log') }],
      },
    ]
  );
  const histories = sections('batchContributions');
  assert.deepEqual(
    histories.map(({ issueId, batch }) => [issueId, batch.issueId]),
    childIds.map((id) => [id, batchId])
  );
  t.diagnostic(
    JSON.stringify({ repairs, issueLinks: histories.map(({ issueId, batch }) => [issueId, batch.issueId]) })
  );
});

function retainedDelivery(root, number, head, passed) {
  const directory = join(root, '.issues/factory-ui/flow-evidence', String(number));
  const candidate = { commit: head, tree: head + '-tree' };
  const delivered = { commit: 'merge-' + number, tree: candidate.tree };
  const results = retroFile(join(directory, 'results.json'), {
    passed,
    candidate: { revision: head, tree: candidate.tree, clean: true },
    results: [{ name: 'Delivery', passed }],
  });
  const log = retroFile(join(directory, 'browser.log'), String(passed));
  const browser = { candidate: { head, tree: candidate.tree }, exit: passed ? 0 : 1, log, results };
  const deliveryReceipt = retroFile(join(directory, 'delivery-receipt.json'), {
    candidate,
    delivered,
    browser,
    browserReplays: [browser],
    jobs: [{ conclusion: passed ? 'SUCCESS' : 'FAILURE' }],
  });
  const source = join(directory, 'merged-delivery.json');
  return {
    source,
    ...retroFile(source, {
      number,
      head,
      candidateTree: candidate.tree,
      mergeCommit: delivered.commit,
      deliveredMergeRevision: delivered.commit,
      delivered,
      browser,
      deliveryReceipt,
    }),
  };
}

async function saveDeliveryClose({ root, service, flow, id }, order) {
  const source = retainedDelivery(root, 461, 'source', false);
  const current = retainedDelivery(root, 464, 'current', true);
  const evidence = order === 'source first' ? [source, current] : [current, source];
  if (order === 'missing') evidence.shift();
  if (order === 'wrong PR') evidence.splice(0, 1, retainedDelivery(root, 462, 'current', false));
  const accepted_result = { revision: order === 'wrong revision' ? 'other' : 'current', evidence };
  const path = join(root, '.issues', id + '.md');
  writeFileSync(
    path,
    readFileSync(path, 'utf8').replace(
      'state: backlog',
      'state: backlog\naccepted_result: ' + JSON.stringify(accepted_result)
    )
  );
  flow.merged = { pr: 464, head: 'current', revision: 'merge-464' };
  flow.closing = { id: 'closing' };
  const flows = createIssueFlows(service);
  flows.selected = () => ({ id, closed: true, accepted_result });
  flows.read = () => flow;
  flows.githubClaims.acquire = async () => {};
  flows.finishClosureGroup = async () => {};
  flows.store.save = async () => {
    flow.closing.complete = true;
  };
  await flows.advanceClosure(id);
  assert.ok(evidence.includes(source));
  assert.equal(JSON.parse(readFileSync(source.path)).browser.exit, 1);
}

for (const order of ['source first', 'current first', 'missing', 'wrong PR', 'wrong revision']) {
  test('Close and Retro select the accepted delivery with ' + order, async (t) => {
    const close = { kind: 'close', attempts: [] };
    const sections = await deliveryRetro(t, [close], (context) => saveDeliveryClose(context, order));
    const result = sections('closeDelivery');
    const [attempt] = close.attempts;
    t.diagnostic(
      JSON.stringify({
        close: attempt.summary,
        source: attempt.evidence[0]?.source,
        ci: result.issueCI?.jobs,
        pr: result.issueCI?.pr,
        head: result.testedIssueCandidate,
        merge: result.deliveredMergeRevision,
        browser: result.browser?.exit,
        unavailable: result.unavailable,
      })
    );
    if (order !== 'source first' && order !== 'current first') {
      assert.deepEqual(attempt.evidence, []);
      assert.match(attempt.summary, /no matching/i);
      assert.ok(result.unavailable);
      return;
    }
    const saved = JSON.parse(readFileSync(attempt.evidence[0].path));
    assert.equal(saved.number, 464);
    assert.equal(saved.head, 'current');
    assert.equal(saved.deliveredMergeRevision, 'merge-464');
    assert.equal(saved.browser.exit, 0);
    assert.equal(JSON.parse(readFileSync(saved.deliveryReceipt.path)).jobs[0].conclusion, 'SUCCESS');
    assert.deepEqual(JSON.parse(readFileSync(result.manifest.path)), saved);
    assert.equal(result.issueCI.pr, 464);
    assert.equal(result.issueCI.jobs[0].conclusion, 'SUCCESS');
    assert.equal(result.testedIssueCandidate.commit, 'current');
    assert.equal(result.deliveredMergeRevision, 'merge-464');
    assert.equal(result.browser.exit, 0);
  });
}

test('Retro shows the tested issue, delivered batch and observed checkout from legacy Close evidence', async (t) => {
  const close = { id: 'close-attempt', evidence: [] };
  const sections = await deliveryRetro(t, [{ kind: 'close', attempts: [close] }], ({ root }) => {
    const directory = join(root, '.issues/factory-ui/flow-evidence', close.id);
    const candidate = { commit: 'tested-issue', tree: 'issue-tree' };
    const batchCandidate = { commit: 'tested-batch', tree: 'batch-tree' };
    const deliveryReceipt = retroFile(join(directory, 'delivery-receipt.json'), {
      candidate,
      jobs: [{ runId: 'issue-ci' }],
    });
    const manifest = retroFile(join(directory, 'merged-delivery.json'), {
      number: 216,
      head: candidate.commit,
      candidateTree: candidate.tree,
      deliveredMergeRevision: 'issue-integration',
      batchDelivery: { pr: 220, revision: 'batch-landing', tested: batchCandidate },
      observedCheckoutRevision: 'earlier-checkout',
      verificationRerun: false,
      deliveryReceipt,
      checks: [{ detailsUrl: 'batch-ci' }],
    });
    close.evidence.push(manifest);
  });
  const result = sections('closeDelivery');
  assert.deepEqual(result.testedIssueCandidate, { commit: 'tested-issue', tree: 'issue-tree' });
  assert.equal(result.deliveredMergeRevision, 'batch-landing');
  assert.equal(result.observedCheckoutRevision, 'earlier-checkout');
  assert.equal(result.verificationRerun, false);
  assert.equal(result.issueCI.candidate.commit, 'tested-issue');
  assert.equal(result.issueCI.jobs[0].runId, 'issue-ci');
  assert.equal(result.batchCI.candidate.commit, 'tested-batch');
  assert.equal(result.batchCI.checks[0].detailsUrl, 'batch-ci');
  assert.match(result.browser.unavailable, /No retained matching browser/);
});

const fixtureBrowserInput = 'Add a passing browser replay on the batch commit with digest-verified results and logs.';
const fixtureOnlyProof = [
  'Use a receipt fixture with distinct repair, batch, and delivery commits that share one tree.',
  fixtureBrowserInput,
  'Confirm that both Retro and Close export the replay with the batch commit and its actual tree.',
  'Confirm that a different tree, a missing attachment, and an altered attachment each produce a proof gap.',
].join(' ');
const explicitBrowserProof = 'Run the Folder Chat browser scenario on the delivered candidate.';
const fixtureProofCommand = [
  'node',
  '--test',
  '--test-name-pattern=Retro and Close retain browser proof on the batch candidate|Retro retains both browser replays on the batch verification commit|Retro shows the tested issue',
  'scripts/flow-retro.check.mjs',
];

function requestedScopeReceipt(root, keep, mode) {
  const tree = git(root, 'rev-parse', 'HEAD^{tree}');
  const commit = git(root, 'rev-parse', 'HEAD');
  const candidate = { commit, tree };
  const delivered = { commit: git(root, 'commit-tree', tree, '-p', commit, '-m', 'Fixture delivery'), tree };
  const requested = mode === 'fixture-only' ? fixtureOnlyProof : fixtureOnlyProof + ' ' + explicitBrowserProof;
  const log = keep('fixture-command.log', 'The receipt fixture passed.');
  const workProof = { requested, attempts: [{ head: commit, tree, focusedTests: [fixtureProofCommand], file: log }] };
  const data = {
    candidate,
    delivered,
    workProof,
    bossChecks: [{ candidate, log, command: fixtureProofCommand, exit: 0 }],
  };
  const contribution = { id: 'fixture-contribution', ...bossContributionProof(data) };
  assert.ok(!contribution.requirements.some(({ check }) => check === fixtureBrowserInput));
  contribution.requirements.push({ check: fixtureBrowserInput, source: 'requested-browser' });
  data.bossContributions = [contribution];
  if (mode === 'matching replay') data.repairBrowserProof = scopeBrowserProof(keep, candidate, contribution.id);
  return { ...data, featureProof: deliveryFeatureProof(root, data) };
}

function scopeBrowserProof(keep, { commit: sourceCommit, tree: sourceTree }, id) {
  const file = keep('delivered-browser-proof.json', {
    sourceCommit,
    sourceTree,
    sourceDiff: '',
    command: ['node', 'scripts/flow-browser.mjs', '--folder-chat'],
    scenarios: [{ name: 'Folder chat', passed: true }],
    subIssueProof: [id, undefined].map((id) => ({
      id,
      check: explicitBrowserProof,
      status: 'passed',
      observation: 'Folder Chat scenario passed on the verified candidate sharing the delivered tree.',
    })),
  });
  return { sourceCommit, sourceTree, file };
}

test('Boss, Retro and Close keep receipt fixture proof and require an explicit delivered browser replay', async (t) => {
  for (const mode of ['fixture-only', 'missing replay', 'matching replay']) {
    await t.test(mode, async (t) => {
      const merge = { id: 'scope-merge', status: 'completed' };
      const missing = mode === 'missing replay';
      const sections = await deliveryRetro(t, [{ kind: 'merge', attempts: [merge] }], ({ root, flow, id }) => {
        const keep = (name, value) => retroFile(join(root, '.issues/factory-ui/flow-evidence', merge.id, name), value);
        const data = requestedScopeReceipt(root, keep, mode);
        const {
          candidate: { commit: head, tree },
          delivered,
          bossContributions,
        } = data;
        const receipt = keep('delivery-close-receipt.json', data);
        merge.result = { pr: 19, head, revision: delivered.commit, deliveryReceipt: receipt };
        const boss = bossClosureProof(root, receipt, { head, tree }, [...bossContributions, { id: 'conflict-only' }]);
        assert.deepEqual(boss.children[1].requirements, []);
        assert.equal(boss.children[1].outstandingProof, null);
        assert.deepEqual(
          boss.children[0].requirements.map(({ check, status }) => [check, status]),
          [
            [fixtureProofCommand.join(' '), 'satisfied'],
            ...(mode === 'fixture-only' ? [] : [[explicitBrowserProof, missing ? 'unresolved' : 'satisfied']]),
          ]
        );
        const close = groupClosureProof(root, { id }, flow, root);
        assert.equal(close.featureProof.current.status, 'passed');
        assert.equal(close.featureProof.retainedWork[0].file.sha256, data.bossChecks[0].log.sha256);
        assert.deepEqual(
          close.featureProof.outstandingBrowser.map(({ check }) => check),
          missing ? [explicitBrowserProof] : []
        );
        assert.equal(Boolean(close.proofRevisions.deliveryReplayGap), missing);
      });
      const [{ proofRevisions }] = sections('deliveryReceipts');
      assert.deepEqual(proofRevisions.checks, [{ command: fixtureProofCommand, status: 'passed' }]);
      assert.ok(
        proofRevisions.items.some(
          ({ kind, command, status }) =>
            kind === 'focused-command' && status === 'passed' && command.join(' ') === fixtureProofCommand.join(' ')
        )
      );
      assert.deepEqual(
        proofRevisions.outstandingBrowser.map(({ check }) => check),
        missing ? [explicitBrowserProof] : []
      );
      assert.equal(Boolean(proofRevisions.deliveryReplayGap), missing);
    });
  }
});

test('Retro retains both browser replays on the batch verification commit', async (t) => {
  const close = { id: 'close-attempt', evidence: [] };
  const sections = await deliveryRetro(t, [{ kind: 'close', attempts: [close] }], ({ root }) => {
    const directory = join(root, '.issues/factory-ui/flow-evidence', close.id);
    const tree = 'verified-tree';
    const candidate = { commit: '29be4dfa', tree };
    const delivered = { commit: 'delivered-commit', tree };
    const verificationCommit = '2f39f303';
    const browserReplays = ['--manual-close', '--local-notes'].map((selector) => {
      const command = ['node', 'scripts/flow-browser.mjs', selector];
      const results = retroFile(join(directory, selector + '.json'), {
        candidate: { revision: verificationCommit, tree, clean: true },
        results: [{ name: selector, passed: true }],
        command,
        passed: true,
      });
      const log = retroFile(join(directory, selector + '.log'), selector + ' passed');
      return { command, candidate: { head: verificationCommit, tree }, results, log, exit: 0 };
    });
    const fullSuite = { pr: 259, tested: { ...candidate, verificationCommit }, merge: delivered };
    const deliveryReceipt = retroFile(join(directory, 'delivery-receipt.json'), {
      candidate,
      delivered,
      fullSuite,
      browser: browserReplays[0],
      browserReplays,
    });
    const contribution = { commit: 'contribution', tree: 'contribution-tree' };
    close.evidence.push(
      retroFile(join(directory, 'merged-delivery.json'), {
        testedIssueCandidate: contribution,
        delivered,
        batchDelivery: fullSuite,
        batchReceipt: deliveryReceipt,
        batchCI: { pr: 259, candidate, checks: [{ name: 'CI', conclusion: 'SUCCESS' }] },
      })
    );
  });
  const result = sections('closeDelivery');
  assert.deepEqual(result.browser.candidate, { head: '2f39f303', tree: 'verified-tree' });
  const { revisions, items } = result.proofRevisions;
  assert.equal(revisions.batchCandidate.commit, '29be4dfa');
  assert.equal(revisions.verificationCandidate.commit, '2f39f303');
  assert.equal(items.find(({ kind }) => kind === 'batch-ci').source.commit, '29be4dfa');
  assert.equal(result.proofRevisions.deliveryReplayGap, undefined);
  const browser = items.filter(({ kind }) => kind === 'browser');
  assert.equal(browser.length, 2);
  for (const replay of browser) {
    assert.equal(replay.source.commit, '2f39f303');
    assert.equal(replay.relationship, 'same-tree');
    assert.equal(replay.status, 'passed');
    assert.equal(replay.scope, 'boss-batch');
    assert.equal(replay.finalCandidate, true);
    assert.ok(existsSync(replay.evidence[0].exported.path));
  }
});

test('Retro and Close retain browser proof on the batch candidate when the full suite ran on the repair', async (t) => {
  for (const variant of ['mixed revisions', 'different tree', 'missing log', 'altered results']) {
    await t.test(variant, async (t) => {
      const gap = variant !== 'mixed revisions';
      const close = { id: 'close-attempt', evidence: [] };
      const merge = { id: 'merge-attempt', status: 'completed' };
      let candidate;
      const sections = await deliveryRetro(
        t,
        [
          { kind: 'merge', attempts: [merge] },
          { kind: 'close', attempts: [close] },
        ],
        ({ root }) => {
          const directory = join(root, '.issues/factory-ui/flow-evidence', close.id);
          const tree = 'shared-tree';
          candidate = { commit: 'batch-commit', tree };
          const delivered = { commit: 'delivery-commit', tree };
          const fullSuite = { tested: { ...candidate, verificationCommit: 'repair-commit' }, merge: delivered };
          const replayTree = variant === 'different tree' ? 'earlier-tree' : tree;
          const results = retroFile(join(directory, 'results.json'), {
            passed: true,
            candidate: { revision: candidate.commit, tree: replayTree, clean: true },
            results: [{ name: 'Batch replay', passed: true }],
          });
          const log = retroFile(join(directory, 'browser.log'), 'Focused batch replay passed.');
          if (variant === 'missing log') rmSync(log.path);
          if (variant === 'altered results') writeFileSync(results.path, '{}');
          const batchReplay = { candidate: { head: candidate.commit, tree: replayTree }, exit: 0, log, results };
          const repairResults = retroFile(join(directory, 'repair-results.json'), {
            passed: true,
            candidate: { revision: 'repair-commit', tree, clean: true },
            results: [{ name: 'Repair replay', passed: true }],
          });
          const deliveryReceipt = retroFile(join(directory, 'delivery-receipt.json'), {
            candidate,
            delivered,
            fullSuite,
            browserReplays: gap
              ? [batchReplay]
              : [batchReplay, { ...batchReplay, candidate: { head: 'repair-commit', tree }, results: repairResults }],
          });
          merge.result = { head: candidate.commit, revision: delivered.commit, deliveryReceipt };
          close.evidence.push(
            retroFile(join(directory, 'merged-delivery.json'), {
              testedIssueCandidate: candidate,
              delivered,
              batchDelivery: fullSuite,
              deliveryReceipt,
            })
          );
        }
      );
      const [retro] = sections('deliveryReceipts');
      const closeDelivery = sections('closeDelivery');
      const groupReplays = sections('groupVerifications').filter(({ results }) => results);
      assert.deepEqual(
        groupReplays.map(({ finalCandidate }) => finalCandidate),
        gap ? [false] : [true, true]
      );
      for (const [replay, proof] of [
        [retro.finalBrowser, retro.proofRevisions],
        [closeDelivery.browser, closeDelivery.proofRevisions],
      ]) {
        if (gap) {
          assert.match(replay.unavailable, /No retained matching browser replay/);
          assert.match(proof.deliveryReplayGap, /No retained passing browser replay/);
        } else {
          assert.deepEqual(replay.candidate, { head: candidate.commit, tree: candidate.tree });
          assert.equal(readFileSync(replay.log.path, 'utf8'), 'Focused batch replay passed.');
          const { candidate: observed } = JSON.parse(readFileSync(replay.results.path));
          assert.deepEqual(observed, { revision: candidate.commit, tree: candidate.tree, clean: true });
          const [row] = proof.items.filter(({ kind }) => kind === 'browser');
          assert.deepEqual(row.source, candidate);
          assert.equal(row.finalCandidate, true);
          assert.equal(proof.revisions.verificationCandidate.commit, 'repair-commit');
          assert.equal(proof.items.find(({ kind }) => kind === 'batch-ci').source.commit, 'repair-commit');
          assert.equal(row.status, 'passed');
          assert.equal(proof.deliveryReplayGap, undefined);
        }
      }
      t.diagnostic(
        JSON.stringify({
          retro: retro.finalBrowser.candidate ?? retro.finalBrowser.unavailable,
          close: closeDelivery.browser.candidate ?? closeDelivery.browser.unavailable,
        })
      );
    });
  }
});

function standaloneRepairRound(directory, round, variant) {
  const commit = 'repair-' + round;
  const tree = 'tree-' + round;
  const artifact = retroFile(join(directory, 'browser-' + round + '.json'), {
    candidate: { revision: variant === 'wrong revision' ? 'other' : commit, tree, clean: variant !== 'dirty checkout' },
    command: ['node', 'scripts/flow-browser.mjs', '--merge-target-update'],
    results: [{ name: 'Update the target before merge', passed: true }],
    passed: true,
  });
  const log = retroFile(join(directory, 'browser-' + round + '.log'), 'Replay passed.');
  const result = retroFile(join(directory, 'round-' + round + '.json'), {
    evidence: [{ ...artifact, label: 'Recorded operation result' }],
  });
  if (variant === 'invalid digest') writeFileSync(artifact.path, '{}');
  return {
    round,
    failure: { revision: { commit: 'before-' + round, tree: 'before-tree-' + round } },
    repairedRevision: { commit, tree },
    replays: [{ candidate: { head: commit, tree }, results: artifact, log, exit: 0 }],
    result,
  };
}

test('Retro attributes standalone browser results to the repair that ran them', async (t) => {
  for (const variant of ['valid', 'wrong revision', 'dirty checkout', 'invalid digest']) {
    await t.test(variant, async (t) => {
      const merge = { id: 'merge-attempt', status: 'completed', evidence: [] };
      const sections = await deliveryRetro(t, [{ kind: 'merge', attempts: [merge] }], ({ root }) => {
        const directory = join(root, '.issues/factory-ui/flow-evidence', merge.id);
        const first = standaloneRepairRound(directory, 1, variant);
        const last = standaloneRepairRound(directory, 2, 'valid');
        const index = retroFile(join(directory, 'repair-index.json'), { attemptId: merge.id, attempts: [first, last] });
        merge.evidence.push({ ...index, label: 'Merge repair index' });
        merge.result = {
          revision: 'delivered-commit',
          deliveryReceipt: retroFile(join(directory, 'delivery-receipt.json'), {
            candidate: last.repairedRevision,
            delivered: { commit: 'delivered-commit', tree: last.repairedRevision.tree },
          }),
        };
      });
      const [
        {
          attempts: [first, last],
        },
      ] = sections('mergeRepairs');
      assert.equal(last.browserFixture.repairAttemptId, 'merge-attempt-repair-2');
      const [receipt] = sections('deliveryReceipts');
      const fixtures = receipt.proofRevisions.items.filter(({ repairFixture }) => repairFixture);
      if (variant === 'valid') {
        assert.equal(first.browserFixture.sourceCommit, 'repair-1');
        assert.equal(first.replay.candidate.head, 'repair-1');
        assert.deepEqual(first.replay.repairOrigin, { attemptId: merge.id, round: 1 });
        assert.deepEqual(last.replay.repairOrigin, { attemptId: merge.id, round: 2 });
        assert.equal(first.browserFixture.repairAttemptId, 'merge-attempt-repair-1');
        assert.ok(existsSync(first.browserFixture.file.path));
        assert.deepEqual(
          fixtures.map(({ round, status }) => [round, status]),
          [
            [1, 'passed'],
            [2, 'passed'],
          ]
        );
      } else {
        assert.equal(first.browserFixture, undefined);
        assert.deepEqual(
          fixtures.map(({ round }) => round),
          [2]
        );
      }
      assert.equal(fixtures.at(-1).finalCandidate, false);
    });
  }
});

const mergeTargetScenarios = [
  'Update the target before merge',
  'Repair the target conflict before merge',
  'Update without conflicts or target drift',
];

test('Retro exports merge-target results and preserves the unavailable #469 scenario entries', async (t) => {
  const cases = [
    { id: 'matching', status: 'passed' },
    { id: 'failed', status: 'failed' },
    { id: 'missing', status: 'missing' },
    { id: 'mismatched', status: 'different-candidate' },
    { id: 'legacy-469', status: 'unavailable' },
  ];
  const attempts = cases.map(({ id }) => ({ id, status: 'completed' }));
  const sections = await deliveryRetro(t, [{ kind: 'merge', attempts }], ({ root }) => {
    const directory = join(root, '.issues/factory-ui/flow-evidence');
    const candidate = {
      commit: '104b9a40b83c2e5c3384b61272a197f86fe2935b',
      tree: '57eea879be1ec29b896d43cde9bb3d35c3f555ee',
    };
    for (const attempt of attempts) {
      const fixture = mergeTargetFixture(attempt.id, candidate);
      const file = retroFile(join(directory, attempt.id + '-fixture.json'), fixture);
      if (attempt.id === 'missing') rmSync(file.path);
      const receipt = {
        candidate,
        repairBrowserProof: { sourceCommit: candidate.commit, sourceTree: candidate.tree, file },
      };
      attempt.result = {
        revision: candidate.commit,
        deliveryReceipt: retroFile(join(directory, attempt.id + '-receipt.json'), receipt),
      };
    }
  });
  const receipts = sections('deliveryReceipts');
  for (const [index, { status }] of cases.entries()) {
    const [row] = receipts[index].proofRevisions.items.filter(({ kind }) => kind === 'browser');
    assert.equal(row.status, status);
    if (status === 'passed') {
      assert.deepEqual(
        row.scenarios,
        mergeTargetScenarios.map((name) => ({ name, passed: true }))
      );
      assert.ok(existsSync(row.evidence[0].exported.path));
    }
    if (status === 'unavailable') assert.deepEqual(row.scenarios, [{}, {}, {}]);
  }
});

function mergeTargetFixture(id, candidate) {
  return {
    sourceCommit: id === 'mismatched' ? 'earlier-revision' : candidate.commit,
    sourceTree: candidate.tree,
    sourceClean: true,
    sourceDiff: '',
    fixture: 'Browser Merge control with a disposable bare remote and simulated GitHub responses.',
    scenarios: mergeTargetScenarios.map((title) => mergeTargetScenario(id, title)),
  };
}

function mergeTargetScenario(id, title) {
  const result = { head: 'fixture-head', revision: 'fixture-delivery' };
  return id === 'legacy-469' ? { title, result } : { title, name: title, passed: id !== 'failed', result };
}

for (const reversed of [false, true]) {
  test(
    'Boss Close preserves replay revisions with ' + (reversed ? 'reversed' : 'forward') + ' traversal',
    async (t) => {
      const close = { id: 'close-attempt', evidence: [] };
      const candidate = { commit: 'combined', tree: 'combined-tree' };
      const expected = new Map();
      const sections = await deliveryRetro(t, [{ kind: 'close', attempts: [close] }], ({ root }) => {
        const directory = join(root, '.issues/factory-ui/flow-evidence', close.id);
        const children = ['first', 'second'].map((id) => {
          const original = { commit: id, tree: id + '-tree' };
          const file = (name, body, revision) => {
            const ref = retroFile(join(root, '.issues', id, name), body);
            expected.set(ref.path, { revision: revision.commit, tree: revision.tree, sha256: ref.sha256 });
            return ref;
          };
          const work = file('work.log', id, original);
          const screenshot = file('screen.png', id + ' image', candidate);
          const log = file('replay.log', id + ' passed', candidate);
          const results = file(
            'results.json',
            {
              candidate: { revision: candidate.commit, tree: candidate.tree },
              screenshot,
            },
            candidate
          );
          const result = { candidate, exit: 0, evidence: [results, log, screenshot] };
          const evidence = [work, ...result.evidence];
          const requirement = reversed ? { result, evidence } : { evidence, result };
          return { id, sourceCommit: original.commit, sourceTree: original.tree, requirements: [requirement] };
        });
        if (reversed) children.reverse();
        const deliveryRecord = retroFile(join(directory, 'delivery.json'), { testedIssueCandidate: candidate });
        const groupProof = { kind: 'boss-batch', candidate, children };
        close.evidence.push(...retainCloseDeliveryRecord(root, directory, { deliveryRecord, groupProof }));
      });
      const { archive, manifest } = sections('closeDelivery');
      const saved = JSON.parse(readFileSync(manifest.path));
      assert.deepEqual(saved.gaps, []);
      for (const files of [saved.attachments, archive]) {
        assert.equal(files.length, expected.size);
        const actual = new Map(files.map(({ source, revision, tree, sha256 }) => [source, { revision, tree, sha256 }]));
        assert.deepEqual(actual, expected);
      }
      for (const { exported, sha256 } of archive) assert.equal(digest(readFileSync(exported.path)), sha256);
    }
  );
}

test('Retro exports an attached delivered replay alongside the saved Close decision', async (t) => {
  const close = { id: 'close-attempt', evidence: [] };
  const delivered = { commit: 'batch-landing', tree: 'delivered-tree' };
  const decision = { resolution: 'fixed', reason: 'Close with outstanding proof.' };
  const candidate = { commit: 'contribution-work', tree: 'contribution-tree' };
  const outstanding = { check: 'Check the child', status: 'unresolved', candidate };
  const child = { id: 'child', requirements: [outstanding, { ...outstanding, check: 'Check another behavior' }] };
  const childProof = { delivered, proofDecision: decision, children: [child] };
  const sections = await deliveryRetro(t, [{ kind: 'close', attempts: [close] }], ({ root, flow }) => {
    const directory = join(root, '.issues/factory-ui/flow-evidence', close.id);
    close.evidence.push(
      retroFile(join(directory, 'merged-delivery.json'), {
        kind: 'close-delivery',
        version: 1,
        delivered,
        closure: decision,
        childProof,
        attachments: [],
      })
    );
    const log = retroFile(join(directory, 'authorized-replay.log'), 'The delivered check passed.');
    const result = { candidate: delivered, authorizationId: 'approved-child-check', exit: 0, evidence: [log] };
    const requirements = [{ ...outstanding, status: 'satisfied', result }, child.requirements[1]];
    flow.closing = { groupProof: { ...childProof, children: [{ ...child, requirements }] } };
  });
  const result = sections('closeDelivery');
  const saved = JSON.parse(readFileSync(close.evidence[0].path, 'utf8'));
  const exported = JSON.parse(readFileSync(result.manifest.path, 'utf8'));
  assert.deepEqual(saved.childProof, childProof);
  assert.deepEqual(exported.closure, decision);
  assert.deepEqual(exported.childProof.proofDecision, decision);
  const [checked, untouched] = exported.childProof.children[0].requirements;
  assert.equal(checked.status, 'satisfied');
  assert.deepEqual(checked.candidate, candidate);
  assert.deepEqual(checked.result.candidate, delivered);
  assert.deepEqual(untouched, child.requirements[1]);
  assert.deepEqual(exported.gaps, []);
  const [attachment] = result.archive;
  assert.equal(attachment.revision, delivered.commit);
  assert.equal(attachment.tree, delivered.tree);
  assert.equal(readFileSync(attachment.exported.path, 'utf8'), 'The delivered check passed.');
});

for (const mode of ['stacked', 'Boss']) {
  test(`Retro preserves ${mode} Close evidence across a previous single-run closure`, async (t) => {
    const row = { id: 'child', verdict: null, outstandingProof: 'Verify live behavior.' };
    const children = mode === 'Boss' ? [{ id: 'contribution', children: [row] }] : [row];
    const groupProof = { children, proofDecision: { resolution: 'fixed', reason: 'Accepted pending check.' } };
    const attempts = [
      { id: 'previous', closureId: 'old', result: { childProof: [{ id: 'old-child' }] } },
      { id: 'current', closureId: 'new', result: { groupProof } },
    ];
    const sections = await deliveryRetro(t, [{ kind: 'close', attempts }], ({ flow }) => {
      flow.closing = { id: 'new', groupProof };
    });
    assert.deepEqual(sections('groupClosure'), groupProof);
  });
}
