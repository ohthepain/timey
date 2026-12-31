import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { deliveryFixture } from './factory-workflow-fixture.mjs';
import { git } from './factory-ui/common.mjs';
import { readQueue } from './factory-ui/data.mjs';
import { deleteIssueWorktree, worktreeCleanupService } from './factory-ui/issue-cleanup.mjs';
import { FactoryUI } from './factory-ui/service.mjs';

test('a reviewed checkout survives loss of ownership before detachment', async (t) => {
  const { queue } = deliveryFixture(t);
  const service = new FactoryUI(queue.root);
  t.after(() => service.close());
  service.ownServer = () => {};
  service.codex.ready = async () => {};
  const { id, issueNumber } = readQueue(queue.root).issues[0];
  const checkout = join(realpathSync(queue.root), '.issues/issue-work', id);
  const branch = 'codex/issue-' + issueNumber;
  queue.git('worktree', 'add', '-b', branch, checkout, 'HEAD');
  const scoped = Object.create(service);
  scoped.authorizeCleanup = async () => {
    throw Error('Claim transferred');
  };
  const cleanup = worktreeCleanupService(scoped, id, { checkout, branch });
  const expected = deleteIssueWorktree(cleanup, { issueId: id });
  await assert.rejects(deleteIssueWorktree(cleanup, { issueId: id, expected }), /Claim transferred/);
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), expected.revision);
});
