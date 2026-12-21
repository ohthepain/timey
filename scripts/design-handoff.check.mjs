import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { digest } from './factory-ui/common.mjs';
import { captureFixture } from './factory-capture-fixture.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { issueDependencies } from './factory-ui/data.mjs';
import { submitDesignHandoff } from './design-handoff.mjs';

function item(title, fields = {}) {
  return {
    title,
    id: title,
    requestId: randomUUID(),
    criteria: 'Check ' + title,
    dependencies: [],
    selected: true,
    status: 'pending',
    ...fields,
  };
}

test('handoff recovers original capture, links an existing issue, and retains runnable evidence after chat deletion', async (t) => {
  const { root, git, service } = captureFixture(t);
  git('branch', 'dev');
  const flows = createIssueFlows(service, {
    observer: { observe: async () => ({}) },
    executor: { run: () => assert.fail('Started implementation'), close() {} },
  });
  const first = item('Controls');
  const update = item('Practice', { existingIssueId: '20261025-existing', dependencies: [first.id] });
  const skipped = item('Excluded', { selected: false });
  const proposal = {
    id: 'proposal',
    approvalId: 'approval',
    relatedIssues: [{ id: update.existingIssueId, revision: digest(flows.selected(update.existingIssueId).content) }],
    status: 'confirmed',
    items: [first, update, skipped],
  };
  const approval = {
    id: 'approval',
    versionId: 'chosen',
    rationale: 'Reduce spacing',
    scope: 'context',
    scopeDescription: 'Practice',
    unaffected: 'Library',
    version: { instructions: 'Compact controls', html: '<button>Play</button>' },
  };
  const chat = join(root, 'chat.json');
  writeFileSync(chat, JSON.stringify({ design: { proposal, approvals: [approval] } }));
  const read = () => JSON.parse(readFileSync(chat, 'utf8'));
  let interrupt = true;
  function worker() {
    return {
      read,
      change(_id, fn) {
        const session = read();
        fn(session);
        writeFileSync(chat, JSON.stringify(session));
      },
      service,
      options: {
        flows: () => ({
          selected: (id) => flows.selected(id),
          capture: async (input) => {
            const result = await flows.capture(input);
            if (interrupt) {
              interrupt = false;
              throw Error('Fixture lost the creation response');
            }
            return result;
          },
        }),
      },
    };
  }
  const submit = () => submitDesignHandoff(worker(), 'chat', 'proposal');
  const configPath = join(root, '.issues/stores.json');
  writeFileSync(configPath, 'invalid');
  await submit();
  assert.match(read().design.proposal.error, /evidence could not be verified/i);
  assert.equal(read().design.proposal.items[0].status, 'pending');
  unlinkSync(configPath);
  await submit();
  assert.deepEqual(
    read().design.proposal.items.map((i) => i.status),
    ['uncertain', 'pending', 'pending']
  );
  await submit();
  await submit();
  const saved = read().design.proposal;
  assert.equal(saved.status, 'completed');
  const issueId = saved.items[0].issueId;
  const created = await flows.view(issueId);
  assert.equal(created.flow.captureId, first.requestId);
  assert.ok(created.flow.blocks.every((b) => b.attempts.length === 0));
  assert.equal(created.issues.filter((i) => i.title === 'Controls').length, 1);
  assert.ok(!created.issues.some((i) => i.title === 'Excluded'));
  const report = flows.selected(update.existingIssueId).content;
  assert.deepEqual(issueDependencies(report, [issueId]), [issueId]);
  assert.equal(report.split('Design handoff request: ').length, 2);
  unlinkSync(chat);
  const retrieved = execFileSync(
    process.execPath,
    [resolve('scripts/design-handoff.mjs'), join(root, '.issues', update.existingIssueId + '.md'), approval.versionId],
    { cwd: root, encoding: 'utf8' }
  );
  assert.deepEqual(JSON.parse(retrieved), approval);
});
