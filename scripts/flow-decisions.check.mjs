import assert from 'node:assert/strict';
import test from 'node:test';
import {
  flowDecisions,
  recordedDecision,
  requireStackDecision,
  confirmedDecisions,
} from './factory-ui/flow-decisions.mjs';

function flow(...attempts) {
  return { blocks: [{ id: 'scope', kind: 'investigate', attempts }] };
}

test('a newly blocked custom flow keeps one request across retry and reload until the current attempt is answered', () => {
  const first = { id: 'first', status: 'blocked', summary: 'Should we import or archive past records?' };
  const saved = flow(first);
  const [initial] = flowDecisions(saved);
  const retry = { ...first, id: 'retry' };
  const restarted = JSON.parse(JSON.stringify(flow(first, retry)));
  const pending = flowDecisions(restarted);
  assert.equal(pending.length, 1);
  assert.deepEqual(flowDecisions(flow(first, { id: 'retry', status: 'running' })), [initial]);
  assert.equal(pending[0].id, initial.id);
  assert.equal(pending[0].attemptId, 'retry');
  assert.equal(pending[0].visual, false);
  assert.deepEqual(flowDecisions(flow(first, { ...retry, decisionAnswer: { answer: 'Archive' } })), []);
  assert.deepEqual(flowDecisions(flow(first, { ...retry, invalidatedAt: 'now' })), []);
  assert.deepEqual(flowDecisions(flow(first, { ...retry, status: 'completed' })), []);
});

test('a worker decision can name only active children in the current scope', () => {
  const children = ['one', 'two', 'three', 'four'].map((id) => ({ id, title: id }));
  children[3].detachedAt = 'yesterday';
  const decision = {
    question: 'Which navigation control should open the editor?',
    subject: 'Edit',
    options: ['Tab', 'Button'],
    recommendation: 'Use the button because it starts an action.',
    visual: true,
    childIds: ['two', 'three', 'four', 'foreign'],
  };
  const attempt = {
    id: 'run',
    status: 'blocked',
    summary: 'Navigation requirements disagree.',
    groupIssueIds: ['one', 'two', 'four'],
    ...recordedDecision({ blocker: 'human-input', decision }),
  };
  const [request] = flowDecisions(flow(attempt), { issue_group: { children } });
  assert.deepEqual(request.children, [children[1]]);
  assert.deepEqual(request.options, decision.options);
  assert.equal(request.question, decision.question);
  assert.equal(request.recommendation, decision.recommendation);
  assert.equal(request.visual, true);
});

test('technical failures and dedicated approvals stay outside decision chat', () => {
  for (const attempt of [
    { summary: 'Build failed with exit status 1' },
    { summary: 'No human input required. Connection reset.' },
    { summary: 'GitHub is waiting for a required review on this PR.' },
    { summary: 'User input needed for plan approval', blocker: 'human-input' },
    { summary: 'Please choose whether to approve the candidate' },
    { summary: 'Human decision needed', result: { humanInput: { kind: 'branch-conflict' } } },
    { summary: 'Human input needed', blocker: 'permission-denied' },
  ])
    assert.deepEqual(flowDecisions(flow({ id: 'test', status: 'blocked', ...attempt })), []);
});

test('stacked work surfaces the child decision to the master before repair or detachment', () => {
  const child = { id: '359', title: 'Below dashboard' };
  const peer = { id: '366', title: 'Alongside review' };
  const master = { issue_group: { children: [child, peer] } };
  const failure = { id: 'attempt', status: 'blocked', summary: 'Build failed' };
  requireStackDecision(child, failure, master);
  const attempt = {
    ...failure,
    summary:
      'Conflicting placements for Below dashboard and Alongside review. Choose between a card or a box below the dashboard.',
  };
  assert.throws(
    () => requireStackDecision(child, attempt, master),
    (error) => {
      const [question] = flowDecisions(
        flow({ ...failure, ...recordedDecision(error), summary: error.message }),
        master
      );
      assert.deepEqual(question.children, [child, peer]);
      const saved = flow({ ...failure, decisionAnswer: { ...question, answer: 'Both' } });
      for (const key of [child.id, peer.id])
        assert.deepEqual(
          confirmedDecisions(saved, key).map((d) => d.answer),
          ['Both']
        );
      assert.deepEqual(confirmedDecisions(saved, 'unrelated'), []);
      return true;
    }
  );
});

test('number references exclude detached children and ambiguous references request clarification', () => {
  const children = [
    { id: 'first', issueNumber: 359, title: 'Editor' },
    { id: 'second', issueNumber: 366, title: 'Editor' },
    { id: 'third', issueNumber: 3590, title: 'Export', detachedAt: 'yesterday' },
  ];
  const request = (summary) =>
    flowDecisions(flow({ id: 'attempt', status: 'blocked', summary: 'Conflicting requirements for ' + summary }), {
      issue_group: { children },
    })[0];
  assert.deepEqual(request('#3590 and #366').children, [{ id: 'second', title: 'Editor' }]);
  assert.deepEqual(
    request('first and second').children.map((c) => c.id),
    ['first', 'second']
  );
  for (const summary of ['Editor', '#359 and #999', 'two children']) {
    const decision = request(summary);
    assert.equal(decision.clarifyScope, true);
    assert.deepEqual(decision.children, []);
  }
});
