import { finishGitHubCall, readGitHubCalls, startGitHubCall } from './factory-ui/github-call-history.mjs';
import { StrategyProvider } from './factory-ui/strategy-provider.mjs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureFixture } from './factory-capture-fixture.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';

const id = '20261025-existing';
const config = { provider: 'github', repository: 'fixture/repo', remote: 'origin', target: 'dev' };
const repo = { full_name: config.repository };
const open = {
  number: 42,
  html_url: 'https://github.com/fixture/repo/pull/42',
  state: 'open',
  head: { sha: 'candidate', repo },
  base: { ref: 'dev', repo },
};
const merged = {
  ...open,
  state: 'closed',
  merged_at: '2026-12-26T23:10:00Z',
  merge_commit_sha: 'delivered',
};

async function fixture(t) {
  const { root, service } = captureFixture(t);
  writeFileSync(join(root, '.issues/git-settings.json'), JSON.stringify(config));
  const requests = [];
  const world = { pr: open, requests };
  const provider = {
    config,
    async inspect(number) {
      requests.push(number);
      if (world.cli) return world.cli.inspect(number);
      if (world.error) throw world.error;
      return world.pr;
    },
  };
  const calls = [];
  const executor = { run: (...args) => calls.push(args), close() {} };
  const controller = () => createIssueFlows(service, { deliveryOptions: { provider }, executor });
  const flows = controller();
  service.flows = flows;
  const read = () => flows.read(flows.selected(id));
  const initial = read();
  initial.destination = { branch: 'dev', pr: 42 };
  const saved = await flows.store.save(initial, initial.revision);
  const act = (input) => flows.action({ issueId: id, revision: read().revision, ...input });
  return { world, read, saved, act, flows, calls, controller, root };
}

const edit = { action: 'rename-issue', previousTitle: 'Existing issue', title: 'Changed' };
const work = { action: 'start', blockId: 'work' };

test('quota recovery confirms an external merge without accepting the issue or replaying work', async (t) => {
  const { world, read, saved, act, flows, calls } = await fixture(t);
  assert.equal((await flows.observer.observe(saved)).pr.state, 'open');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const retryAt = Date.now() + 30000;
  world.error = Object.assign(Error('GitHub quota exhausted. Retry at ' + new Date(retryAt).toISOString()), {
    code: 'GITHUB_QUOTA',
    retryAt,
  });
  await assert.rejects(act(edit), /quota exhausted.*Retry at/);
  world.pr = merged;
  await assert.rejects(act(work), /Cannot confirm whether this PR merged/);
  const stale = await flows.observer.observe(saved);
  assert.equal(stale.pr.state, 'open');
  assert.equal(stale.remoteRetryAt, retryAt);
  assert.equal(read().merged, undefined);
  assert.equal(flows.selected(id).title, edit.previousTitle);
  world.error = null;
  t.mock.timers.tick(29999);
  assert.deepEqual(world.requests, [42, 42, 42]);
  t.mock.timers.tick(1);
  t.mock.timers.reset();
  await t.waitFor(() => assert.equal(read().merged?.revision, 'delivered'));
  assert.deepEqual(read().merged, {
    pr: 42,
    url: open.html_url,
    head: 'candidate',
    branch: 'dev',
    mergedAt: merged.merged_at,
    revision: 'delivered',
  });
  for (const action of [edit, work, { action: 'start', blockId: 'publish' }, { action: 'continue', blockId: 'merge' }])
    await assert.rejects(act(action), /merged.*read.only/i);
  assert.equal(Boolean(flows.selected(id).closed), false);
  assert.deepEqual(calls, []);
  assert.deepEqual(world.requests, [42, 42, 42, 42]);
});

test('a missing, unrelated or retargeted linked PR cannot authorize Work or record a merge', async (t) => {
  const { world, act, read, calls } = await fixture(t);
  for (const pr of [null, { ...merged, number: 43 }, { ...merged, base: { ref: 'main', repo } }]) {
    world.pr = pr;
    await assert.rejects(act(work), /Cannot confirm whether this PR merged|PR target changed/);
    assert.equal(read().merged, undefined);
  }
  assert.deepEqual(calls, []);
});

function failingCli(root, trace) {
  writeFileSync(
    join(root, 'gh'),
    `#!${process.execPath}
console.error('* Request at 2026-12-26 23:00:00 +0000 UTC');
console.error('* Request to https://api.github.com/repos/fixture/repo/pulls/42');
console.error('> GET /ignored HTTP/1.1');
console.error('> Authorization: fixture-secret');
console.error('* ${trace}');
console.error('* Request took 2ms');
console.log('{"message":"fixture-private-payload"}');
process.exitCode=1;`,
    { mode: 0o700 }
  );
  const provider = new StrategyProvider(root, { ...config, issueId: id });
  provider.credentials = { session: async () => ({ installationId: 555, token: 'fixture-secret' }) };
  return provider;
}

function checkUsage(root) {
  const db = new DatabaseSync(join(root, 'timey/github-calls.sqlite'), { readOnly: true });
  const records = db
    .prepare('SELECT details FROM github_usage ORDER BY id')
    .all()
    .map((row) => JSON.parse(row.details));
  db.close();
  assert.deepEqual(
    records.map((row) => row.category),
    ['timeout', 'dns', 'transport']
  );
  for (const row of records) {
    assert.equal(row.pr, 42);
    assert.equal(row.issueId, id);
    assert.ok(row.diagnostic);
    assert.doesNotMatch(JSON.stringify(row), /fixture-private-payload|fixture-secret/);
  }
}

test('Resume retains individual safe PR failures across refresh, call rotation and restart', async (t) => {
  const { world, act, flows, read, controller, root, calls } = await fixture(t);
  const path = process.env.PATH;
  process.env.PATH = root + ':' + path;
  t.after(() => {
    process.env.PATH = path;
  });
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  });
  const secret = 'fixture-private-payload';
  const retryAt = Date.now() + 60000;
  const cases = [
    ['timeout', 'ETIMEDOUT', /ETIMEDOUT/],
    ['dns', 'no such host ENOTFOUND', /ENOTFOUND/],
    ['transport', 'unknown', /network|transport|connection/i],
    ['quota', { code: 'GITHUB_QUOTA', retryAt, retry: 2 }, /quota|rate limit/i],
    ['permission', { githubStatus: 403 }, /403/],
    ['identity', null, /source|identity|mismatch/i, { ...merged, number: 43 }],
    ['missing', null, /missing|did not return|not found/i, null],
  ];
  for (const [category, details, reason, pr = open] of cases) {
    world.pr = pr;
    world.cli = typeof details === 'string' ? failingCli(root, details) : null;
    world.error = details && Object.assign(Error(secret), details);
    const input = category === 'permission' ? { action: 'continue', blockId: 'merge' } : { action: 'play' };
    await assert.rejects(act(input), reason);
    const record = read().blockingErrors.at(-1);
    t.diagnostic(record.message);
    assert.equal(record.operation, input.action);
    assert.match(record.message, /PR #42/);
    assert.match(record.message, /Resume/i);
    assert.match(record.message, reason);
    assert.ok(Date.parse(record.at));
    assert.equal(record.github.category, category);
    assert.equal(record.github.issueId, id);
    assert.equal(record.github.pr, 42);
    assert.equal(record.github.retry, category === 'quota' ? 2 : 0);
    if (category === 'quota') assert.equal(record.github.retryAt, retryAt);
    assert.ok(record.message.includes(record.github.diagnostic));
    assert.ok(record.message.includes(record.github.guidance));
    assert.doesNotMatch(JSON.stringify(await flows.view(id)), /fixture-private-payload|fixture-secret/);
  }
  assert.deepEqual(calls, []);
  assert.equal(read().blocks.flatMap((b) => b.attempts).length, 0);
  checkUsage(root);
  const original = read().blockingErrors;
  assert.equal(original.length, cases.length);
  world.error = null;
  world.pr = open;
  const refreshed = await flows.view(id, { refresh: true });
  assert.equal(refreshed.lastBlockingError, null);
  flows.close();
  assert.ok(readGitHubCalls().failed);
  for (let n = 0; n < 31; n++)
    finishGitHubCall(startGitHubCall({ operation: 'GET /repos/issues' }), { status: 200, durationMs: 1 });
  const recent = readGitHubCalls().calls;
  assert.equal(recent.length, 30);
  assert.ok(recent.every((c) => !c.error));
  const restarted = controller();
  t.after(() => restarted.close());
  const view = await restarted.view(id);
  assert.equal(view.lastBlockingError, null);
  assert.equal(view.issueErrorHistory.unresolvedCount, 0);
  for (const entry of original) {
    const saved = view.issueErrorHistory.errors.find((e) => e.id === entry.id);
    assert.deepEqual(saved.github, entry.github);
    assert.equal(saved.message, entry.message);
    assert.equal(saved.at, entry.at);
    assert.equal(saved.resolution.status, 'fixed');
  }
});
