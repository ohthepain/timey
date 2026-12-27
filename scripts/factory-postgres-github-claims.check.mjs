import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { postgresFixture } from './factory-postgres-fixture.mjs';
import { githubRunClaimFixture } from './github-run-claim-fixture.mjs';
import { GitHubRunClaims } from './factory-ui/github-workflow-claims.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { openRecordStore } from './factory-ui/stores/providers.mjs';

const issue = { id: 'local', github_issue: { workflow: true, id: 'node', repository: 'fixture/repo' } };
const old = () => new Date(0).toISOString();

async function runners(t) {
  const root = mkdtempSync(join(tmpdir(), 'timey-postgres-claims-'));
  const cleanup = [() => rmSync(root, { recursive: true, force: true })];
  t.after(async () => {
    for (const close of cleanup) await close();
  });
  process.env.XDG_STATE_HOME = join(root, 'state');
  const connectionString = await postgresFixture(cleanup, root);
  const github = githubRunClaimFixture();
  async function instance() {
    const records = await openRecordStore(
      { id: 'shared', kind: 'postgres', connectionString },
      { root, projectId: 'fixture' }
    );
    cleanup.unshift(() => records.close());
    const claims = new GitHubRunClaims({
      projectStores: { coordination: createCoordination(records) },
      flows: { active: new Map(), autoplay: new Map(), closureTasks: new Map(), overnight: { owns: () => false } },
      githubIssueFolders: { client: () => github },
    });
    cleanup.unshift(() => claims.close());
    return claims;
  }
  return { github, first: await instance(), second: await instance() };
}

test('Two runners share one PostgreSQL claim through pause, takeover and protected delivery', async (t) => {
  const { github, first, second } = await runners(t);
  const contenders = [first, second];
  const results = await Promise.allSettled(contenders.map((runner, i) => runner.acquire(issue, 'run' + i, 'route')));
  const index = results.findIndex((result) => result.status === 'fulfilled');
  assert.notEqual(index, -1);
  assert.equal(results[1 - index].reason.code, 'GITHUB_RUN_CLAIM_HELD');
  const winner = contenders[index];
  const other = contenders[1 - index];
  const held = winner.local(issue);
  const original = held.oid;
  winner.service.flows.autoplay.set(issue.id, { mode: 'paused' });
  winner.service.projectStores.coordination.now = old;
  await winner.heartbeat(issue, held);
  assert.notEqual(held.oid, original);
  assert.equal((await other.inspect(issue)).claim.activity, 'paused');
  assert.equal(await github.readRunClaim('node'), null);
  other.service.projectStores.coordination.now = old;
  const replacement = await other.acquire(issue, 'replacement', 'route');
  await assert.rejects(winner.authorizeDelivery(issue), { code: 'GITHUB_RUN_CLAIM_HELD' });
  await assert.rejects(winner.release(issue), { code: 'GITHUB_RUN_CLAIM_HELD' });
  await other.authorizeDelivery(issue);
  assert.equal((await winner.inspect(issue)).claim.oid, replacement.oid);
  await assert.rejects(winner.acquire(issue, 'late', 'route'), /held by run/);
  await other.release(issue);
  assert.equal((await winner.inspect(issue)).claim, null);
  assert.equal(await github.readRunClaim('node'), null);
});

test('Existing branches require reviewed recovery and a database failure never creates a branch', async (t) => {
  const { github, first } = await runners(t);
  const branch = await github.acquireRunClaim('node', { runId: 'old', activity: 'running', observedAt: old() });
  await assert.rejects(first.acquire(issue, 'new', 'route'), /Review Ownership/);
  assert.equal((await first.inspect(issue)).claim.oid, branch.oid);
  await first.clear(issue, { oid: branch.oid, confirmed: true }, async () => {});
  assert.equal(await github.readRunClaim('node'), null);
  first.service.projectStores.coordination.get = async () => {
    throw Error('Database offline');
  };
  await assert.rejects(first.acquire(issue, 'new', 'route'), /Database offline/);
  assert.equal(await github.readRunClaim('node'), null);
});
