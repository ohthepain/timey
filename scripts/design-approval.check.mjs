import assert from 'node:assert/strict';
import { test } from 'node:test';
import { designApprovalAction } from './design-approval.mjs';

function fixture() {
  const version = {
    id: 'approved',
    html: '<p>Ready</p>',
    source: { page: '/practice' },
    capture: {
      image: 'original',
      members: [1],
      elements: [
        { id: 1, component: 'Transport' },
        { id: 2, component: 'Tempo' },
      ],
    },
    instructions: 'Use one row',
    design: { actions: [{ label: 'Play', target: 'playing' }] },
  };
  const approval = { id: 'approval', version, scopeDescription: 'on Practice' };
  const session = { id: 'chat', design: { versions: [version], approvals: [approval] } };
  const discuss = {
    options: {
      flows: () => ({
        issues: () => [{ id: 'existing', title: 'Practice controls', content: '## Original request\nChange controls' }],
      }),
    },
    change(id, fn) {
      assert.equal(id, session.id);
      fn(session);
    },
  };
  return { session, act: (input) => designApprovalAction(discuss, session, input, 'operator') };
}
test('impact review checks the selected members and distinct pages', async () => {
  const { session, act } = fixture();
  const source = session.design.versions[0];
  session.design.versions.push({ ...source, id: 'another', capture: { ...source.capture, members: [2] } });
  const selection = {
    command: 'approve',
    ids: ['approved'],
    scope: 'app',
    scopeDescription: 'Transport',
    rationale: 'Consistent controls',
    unaffected: 'Settings',
  };
  await assert.rejects(act({ ...selection, impactIds: ['approved', 'another'] }), /shared component/);
  await assert.rejects(act({ ...selection, impactIds: ['approved', 'approved'] }), /different app pages/);
});
test('ambiguous scope needs clarification and each approval pins the reviewed impact', async () => {
  const { session, act } = fixture();
  const first = session.design.versions[0];
  session.design.versions.push({ ...first, id: 'other', source: { page: '/library' } });
  const request = {
    command: 'approve',
    ids: [first.id],
    scopeDescription: 'Transport',
    rationale: 'Consistency',
    unaffected: 'Settings',
  };
  await assert.rejects(act(request), /Choose the scope/);
  for (const [scope, impactIds] of [
    ['instance', []],
    ['context', [first.id]],
    ['app', [first.id, 'other']],
  ]) {
    await act({ ...request, scope, impactIds });
    const record = session.design.approvals.at(-1);
    assert.equal(record.scope, scope);
    assert.equal(record.actor, 'operator');
    assert.equal(record.unaffected, 'Settings');
    assert.deepEqual(
      record.impact.map((item) => item.versionId),
      impactIds
    );
  }
});
test('review keeps item request IDs stable, rejects stale revisions and cancels before any writes', async () => {
  const { session, act } = fixture();
  await act({ command: 'prepare', approvalId: 'approval' });
  const proposal = session.design.proposal;
  assert.equal(proposal.items.length, 2);
  assert.equal(proposal.relatedIssues[0].excerpt, 'Change controls');
  const [layout, play] = proposal.items;
  const requestId = layout.requestId;
  await act({
    command: 'save-proposal',
    proposalId: proposal.id,
    revision: 1,
    items: [
      { ...layout, title: 'Layout only', existingIssueId: 'existing', dependencies: [play.id] },
      { ...play, selected: false },
    ],
  });
  assert.equal(proposal.items[0].requestId, requestId);
  await assert.rejects(act({ command: 'confirm-proposal', proposalId: proposal.id, revision: 1 }), /Reopen/);
  await assert.rejects(act({ command: 'confirm-proposal', proposalId: proposal.id, revision: 2 }), /excluded/);
  await act({ command: 'cancel-proposal', proposalId: proposal.id, revision: 2 });
  assert.equal(proposal.status, 'cancelled');
  assert.equal(proposal.decisions.at(-1).actor, 'operator');
});

test('operators share design history and start a fresh provider connection when continuing another operator’s design', async (t) => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { ProjectDiscuss } = await import('./factory-ui/project-discuss.mjs');
  const { openAiOperator } = await import('./factory-ui/openai-operator.mjs');
  const { readStoreConfig } = await import('./factory-ui/stores/config.mjs');
  const root = await mkdtemp(join(tmpdir(), 'design-operators-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, '.env'), 'FACTORY_OPENAI_API_KEY=disposable');
  const calls = [];
  const service = { root, ownServer() {} };
  const discuss = new ProjectDiscuss(service, {
    modelSettings: () => ({
      defaults: { model: 'codex', effort: 'high' },
      models: [{ id: 'codex' }],
      efforts: ['high'],
    }),
    createProvider: () => ({
      async turn(session, message) {
        calls.push({ threadId: session.threadId, connection: message.executionConnection });
        return { text: 'Ready' };
      },
      close() {},
    }),
  });
  t.after(() => discuss.close());
  const alice = { operatorId: 'alice', browserId: 'browser-a' };
  const bob = { operatorId: 'bob', browserId: 'browser-b' };
  const { selected } = await openAiOperator.run(alice, () =>
    discuss.action({ action: 'create', requestId: 'design-created' })
  );
  const id = selected.id;
  const { session } = fixture();
  const projectId = readStoreConfig(root).projectId;
  discuss.change(id, (saved) =>
    Object.assign(saved, {
      design: session.design,
      mode: 'Design',
      threadId: 'private-thread',
      executionConnection: { operatorId: 'alice', projectId, credentialRef: 'private' },
    })
  );
  const action = (fields) => openAiOperator.run(bob, () => discuss.action({ conversationId: id, ...fields }));
  const fork = await action({ action: 'design', command: 'duplicate', clientId: 'copy' });
  assert.equal(fork.selected.design.creator, 'bob');
  assert.equal(fork.selected.executionConnection, undefined);
  service.reviewMode = 'preview';
  await assert.rejects(action({ action: 'design', command: 'prepare', approvalId: 'approval' }), /live project/);
  delete service.reviewMode;
  discuss.change(id, (saved) => {
    saved.executionConnection.projectId = 'different-project';
  });
  await assert.rejects(action({ action: 'close' }), /another project/);
  await assert.rejects(
    action({ action: 'design', command: 'share', ids: ['approved'], minutes: 30 }),
    /another project/
  );
  await assert.rejects(
    action({ action: 'design', command: 'save-guidelines', revision: 0, notes: { color: 'Indigo' } }),
    /another project/
  );
  assert.equal(discuss.library.read().revision, 0);
  discuss.change(id, (saved) => {
    saved.executionConnection.projectId = projectId;
  });
  await action({ action: 'design', command: 'save-guidelines', revision: 0, notes: { color: 'Indigo' } });
  assert.equal(discuss.library.read().actor, 'bob');
  await action({ action: 'send', clientId: 'continue', text: 'Continue the shared design' });
  await discuss.active.get(id)?.task;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].threadId, undefined);
  assert.equal(calls[0].connection.operatorId, 'bob');
  assert.notEqual(calls[0].connection.credentialRef, 'private');
  await openAiOperator.run(alice, () => discuss.action({ action: 'close', conversationId: id }));
  assert.ok(discuss.read(id).closedAt);
});
