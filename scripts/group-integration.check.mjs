import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitFixture } from './git-fixture.mjs';
import { seedContribution } from './group-contribution-fixture.mjs';
import { integrateGroupWork } from './factory-ui/group-integration.mjs';

async function integrationFixture(t, ...children) {
  const { root, git } = gitFixture(t, 'group-integration-');
  writeFileSync(join(root, '.gitignore'), '.issues/\n');
  git('add', '.gitignore');
  git('commit', '-m', 'Original baseline');
  git('branch', '-M', 'dev');
  const service = { root, lifecycleRuns: {}, lifecycleTasks: new Map(), store: { runs: [] } };
  const sources = [];
  for (const child of children) sources.push(await seedContribution({ service }, ...child));
  git('commit', '--allow-empty', '-m', 'Actual delivery baseline');
  const workspace = { base: git('rev-parse', 'HEAD'), branch: 'master-work', checkout: root };
  git('switch', '-c', workspace.branch);
  const ctx = {
    issue: { issue_group: { children: sources.map(({ id }) => ({ id })) } },
    flow: { preservedContributions: sources },
    attempt: {},
    signal: new AbortController().signal,
  };
  const run = (guard = () => {}) => integrateGroupWork(service, structuredCloneContext(), workspace, guard);
  function structuredCloneContext() {
    return { ...ctx, flow: JSON.parse(JSON.stringify(ctx.flow)) };
  }
  return { root, git, workspace, run, ctx };
}

test('Retry between contributions picks up the original master commit in reviewed order', async (t) => {
  const { git, workspace, run, ctx } = await integrationFixture(
    t,
    ['second'],
    ['first'],
    ['duplicate', 'first.txt', 'first']
  );
  let steps = 0;
  await assert.rejects(
    run(() => {
      if (++steps === 2) throw Error('Interrupted');
    }),
    /Interrupted/
  );
  const firstCommit = git('rev-parse', 'HEAD');
  const receipt = await run();
  assert.equal(receipt.baseline, workspace.base);
  assert.equal(receipt.contributions[0].commit, firstCommit);
  assert.equal(receipt.contributions.at(-1).applied, true);
  assert.deepEqual(
    receipt.contributions.map((entry) => entry.id),
    ['second', 'first', 'duplicate']
  );
  assert.deepEqual(await run(), receipt);
  assert.equal(git('rev-list', '--count', workspace.base + '..HEAD'), '2');
  assert.equal(git('diff', '--name-only', workspace.base, 'HEAD'), 'first.txt\nsecond.txt');
  assert.equal(git('rev-parse', 'HEAD^{tree}'), receipt.contributions.at(-1).result);
  ctx.attempt.workIssueIds = ['first'];
  await assert.rejects(run(), /Select all/);
  t.diagnostic(JSON.stringify(receipt));
});

test('Overlapping contributions stop without conflict markers or a second commit', async (t) => {
  const { root, git, workspace, run } = await integrationFixture(t, ['one'], ['two', 'one.txt']);
  await assert.rejects(run(), /overlapping changes for two/);
  await assert.rejects(run(), /overlapping changes for two/);
  assert.equal(git('rev-list', '--count', workspace.base + '..HEAD'), '1');
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(readFileSync(join(root, 'one.txt'), 'utf8'), 'one');
});
