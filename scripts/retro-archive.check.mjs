import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createSharedIssueQueue } from './factory-ui/shared-issue-queue.mjs';
import { createSharedIssueGit } from './factory-ui/shared-issue-git.mjs';
import { captureFixture } from './factory-capture-fixture.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { createProjectDiscussTools } from './factory-ui/project-discuss-tools.mjs';
import { decideIssueAndCleanup } from './factory-ui/http.mjs';
import { FactoryUI } from './factory-test-service.mjs';
import { requestData } from './factory-ui/flow-block-data.mjs';
import { storedIssuePath, moveStoredIssue } from './factory-ui/issue-report-storage.mjs';
import { issueHasActiveWork } from './factory-ui/issue-cleanup.mjs';

function controls(service) {
  const flows = (service.flows = createIssueFlows(service, {
    executor: {
      close() {},
      run() {
        assert.fail('Unexpected execution');
      },
    },
  }));
  return createProjectDiscussTools(service, {
    flows: () => flows,
    closeIssue: (input, proof) => decideIssueAndCleanup(service, input, proof),
  }).invoke;
}
async function fixture(t) {
  const { root, git, service } = captureFixture(t);
  git('branch', 'dev');
  const invoke = controls(service);
  await service.flows.action({ action: 'create-folder', name: 'Retro items', topLevel: true });
  const numbers = {};
  const ids = {};
  for (const number of [502, 503, 490, 491]) {
    const { issue } = await service.flows.capture({
      requestId: crypto.randomUUID(),
      description: 'Bug ' + number + '\n\nKeep  spacing & **wording**.',
      type: 'bug',
      folder: 'Retro items',
      needsApproval: true,
    });
    numbers[issue.id] = number;
    ids[number] = issue.id;
  }
  writeFileSync(join(root, '.issues/issue-numbers.json'), JSON.stringify({ version: 1, next: 504, issues: numbers }));
  const pairs = [];
  for (const number of [502, 490]) {
    const issueId = ids[number];
    const {
      issues: [source],
    } = await invoke('issues_list', { issueId });
    const { revision, reportBasis, state, issueNumber, issueType, originalPrompt } = source;
    assert.equal(state, 'needs-approval');
    assert.equal(issueNumber, number);
    assert.equal(issueType, 'bug');
    assert.equal(issueHasActiveWork(service, issueId), false);
    console.log({ issueId, issueNumber, state, issueType, originalPrompt, idle: true });
    const close = {
      action: 'close',
      issueId,
      reference: '#' + number,
      revision,
      reportBasis,
      absorbed: true,
      resolution: 'duplicate',
      details: 'Fully absorbed into /?issue=' + (number + 1),
    };
    pairs.push({ source, close, target: ids[number + 1] });
  }
  return { root, git, service, invoke, pairs };
}

function archive(pairs) {
  return {
    action: 'archive',
    issueNumbers: pairs.map(({ source }) => source.issueNumber),
    absorptions: pairs.map(({ close: { issueId, revision, reportBasis }, target }) => ({
      issueId,
      revision,
      reportBasis,
      targetId: target,
      absorbed: true,
    })),
  };
}
async function archivedInput(invoke, { close }) {
  const {
    issues: [{ revision, reportBasis, closureReasons }],
  } = await invoke('issues_list', { location: 'archive', issueId: close.issueId });
  assert.ok(closureReasons.some((choice) => choice.id === 'duplicate'));
  return { ...close, revision, reportBasis };
}

function verify(service, { source, target, close }, closed) {
  const issue = service.flows.selected(source.id);
  assert.equal(issue.issueNumber, source.issueNumber);
  assert.equal(issue.location, 'archive');
  assert.equal(issue.id, source.id);
  assert.equal(service.flows.selected(target).location, 'open');
  assert.ok(issue.content.includes('\n' + source.originalPrompt + '\n'));
  assert.equal(requestData(service.flows.read(issue)).wording, source.originalPrompt);
  for (const location of ['open', 'closed'])
    assert.equal(existsSync(storedIssuePath(service.root, source.id, location)), false);
  assert.equal(issue.closure_history?.length ?? 0, closed ? 1 : 0);
  if (closed) {
    assert.equal(issue.closure.reason, 'duplicate');
    assert.equal(issue.closure.details, close.details);
    assert.deepEqual(issue.closure_history, [issue.closure]);
  } else assert.equal(issue.closure, undefined);
  console.log({
    id: issue.id,
    number: issue.issueNumber,
    location: issue.location,
    originalTextEqual: true,
    history: issue.closure_history ?? [],
  });
}
async function closeOne(invoke, pair) {
  const input = await archivedInput(invoke, pair);
  const result = await invoke('issue_dispose', input);
  assert.equal(result.status, 'closed');
  assert.equal(result.issueId, input.issueId);
  console.log({ absorbed: input.absorbed, closure: result.closure });
}

test('numbered Retro batch archives before Duplicate closure and recovers independently after restart', async (t) => {
  const { root, service, invoke, pairs } = await fixture(t);
  const batch = archive(pairs);
  const { results } = await invoke('issue_archive', batch);
  console.log(results);
  assert.deepEqual(
    results.map((item) => item.status),
    ['archived', 'archived']
  );
  for (const pair of pairs) verify(service, pair, false);
  await closeOne(invoke, pairs[0]);
  verify(service, pairs[0], true);
  service.close();
  const restarted = new FactoryUI(root);
  t.after(() => restarted.close());
  const retry = controls(restarted);
  console.log('Restarted after first closure, before second closure');
  const wrong = archive(pairs);
  wrong.absorptions[0].targetId = pairs[1].target;
  const mismatch = await retry('issue_archive', wrong);
  assert.equal(mismatch.results[0].status, 'failed');
  assert.equal(mismatch.results[1].alreadyArchived, true);
  const repeated = await retry('issue_archive', batch);
  assert.ok(repeated.results.every((item) => item.alreadyArchived));
  verify(restarted, pairs[0], true);
  verify(restarted, pairs[1], false);
  for (const pair of pairs) {
    await closeOne(retry, pair);
    verify(restarted, pair, true);
  }
  assert.equal(restarted.store.runs.filter((run) => run.kind === 'decision').length, 2);
});
test('Close looks up the archived source', async (t) => {
  const {
    root,
    invoke,
    pairs: [{ close }],
  } = await fixture(t);
  moveStoredIssue(root, close.issueId, 'open', 'archive');
  await assert.rejects(invoke('issue_dispose', close), /authorization/);
});

test('Archive distinguishes ineligible and missing reports and refuses unauthorized, stale and active requests', async (t) => {
  const { service, invoke, pairs } = await fixture(t);
  const pair = pairs[0],
    id = pair.source.id;
  const before = service.flows.selected(id);
  const batch = archive([pair]);
  const { results } = await invoke('issue_archive', { action: 'archive', issueIds: [id, '20261101-missing'] });
  assert.match(results[0].error, /Close this issue first/);
  assert.match(results[1].error, /report is missing/);
  console.log(results);
  await assert.rejects(invoke('issue_dispose', pair.close), /open or closed copy/);
  await assert.rejects(
    invoke('issue_archive', { ...batch, absorptions: [{ ...batch.absorptions[0], absorbed: false }] })
  );
  for (const change of [{ revision: 555 }, { reportBasis: '0'.repeat(64) }, { targetId: '20261025-existing' }]) {
    const attempt = await invoke('issue_archive', { ...batch, absorptions: [{ ...batch.absorptions[0], ...change }] });
    assert.match(attempt.results[0].error, /changed|idle Retro/);
  }
  service.lifecycleTasks.set(id, {});
  const active = await invoke('issue_archive', archive(pairs));
  service.lifecycleTasks.delete(id);
  assert.match(active.results[0].error, /operation/);
  assert.equal(active.results[1].status, 'archived');
  assert.deepEqual(service.flows.selected(id), before);
  assert.ok(!existsSync(storedIssuePath(service.root, id, 'archive')));
});

test('Close rejects stale, unapproved, mislinked, busy and unpublished archives without changing the report', async (t) => {
  const { service, invoke, pairs } = await fixture(t);
  const pair = pairs[0],
    id = pair.source.id;
  const batch = archive([pair]);
  const owner = service.ownServer;
  service.ownServer = () => {
    throw Error('Wrong owner');
  };
  await assert.rejects(invoke('issue_archive', batch), /Wrong owner/);
  service.ownServer = owner;
  assert.equal((await invoke('issue_archive', batch)).results[0].status, 'archived');
  const before = service.flows.selected(id);
  const input = await archivedInput(invoke, pair);
  for (const change of [
    { revision: 999 },
    { reportBasis: '0'.repeat(64) },
    { details: '/?issue=491' },
    { details: 'Missing link' },
    { reference: '#490' },
    { resolution: 'fixed' },
    { absorbed: undefined },
  ]) {
    await assert.rejects(
      invoke('issue_dispose', { ...input, ...change }),
      /changed|Link the authorized|No issue matches|Duplicate/
    );
  }
  service.issueCleanupTasks.set(id, {});
  await assert.rejects(invoke('issue_dispose', input), /operation/);
  service.issueCleanupTasks.delete(id);
  service.sharedIssues = { storageStatus: () => ({ status: 'review' }) };
  await assert.rejects(invoke('issue_dispose', input), /pending/);
  assert.match((await invoke('issue_archive', batch)).results[0].error, /pending/);
  service.sharedIssues = null;
  service.serverControl = {
    allow() {
      throw Error('Paused');
    },
  };
  await assert.rejects(invoke('issue_dispose', input), /Paused/);
  service.serverControl = null;
  assert.deepEqual(service.flows.selected(id), before);
});

test('Investigation goes directly to Archive and back while an ordinary closed report archives', async (t) => {
  const { service, invoke, root } = await fixture(t);
  const { issue } = await service.flows.capture({
    requestId: crypto.randomUUID(),
    type: 'investigation',
    description: 'Check timing',
    folder: 'Retro items',
  });
  const closed = '20261102-done';
  mkdirSync(join(root, '.issues/closed'), { recursive: true });
  writeFileSync(
    storedIssuePath(root, closed, 'closed'),
    '---\nid: ' + closed + '\ntitle: Done\nstate: closed\n---\n\nDone.\n'
  );
  const { results } = await invoke('issue_archive', { action: 'archive', issueIds: [issue.id, closed] });
  assert.deepEqual(
    results.map((item) => item.status),
    ['archived', 'archived']
  );
  assert.equal(service.flows.selected(closed).location, 'archive');
  assert.equal(service.flows.selected(issue.id).closure, undefined);
  const restored = await invoke('issue_archive', { action: 'restore', issueIds: [issue.id] });
  assert.equal(restored.results[0].status, 'restored');
  assert.equal(service.flows.selected(issue.id).location, 'open');
  assert.equal(service.flows.selected(issue.id).closure, undefined);
});

function publishFixture({ service, root, git, pairs }) {
  const remote = join(root, '.issues/origin.git');
  git('init', '--bare', '-q', remote);
  git('remote', 'add', 'origin', remote);
  writeFileSync(
    join(root, 'factory.config.json'),
    JSON.stringify({ sharedIssueQueue: true, sharedIssueQueueBranch: 'issue-queue', sharedIssueQueueDirect: true })
  );
  writeFileSync(
    join(root, '.issues/git-settings.json'),
    JSON.stringify({ provider: 'github', repository: 'example/timey', remote: 'origin', target: 'dev' })
  );
  const paths = [
    '.issues/issue-numbers.json',
    ...pairs.slice(0, 1).flatMap(({ source, target }) => [source.id, target].map((id) => '.issues/' + id + '.md')),
  ];
  const writer = createSharedIssueGit({ root });
  const seed = writer.commit(
    git('rev-parse', 'HEAD'),
    paths.map((path) => [path, readFileSync(join(root, path), 'utf8')]),
    'Seed Retro queue'
  );
  git('push', '-q', 'origin', seed + ':refs/heads/issue-queue');
  function push(commit, destination, claim, head) {
    git('push', '--force-with-lease=' + destination + ':' + head, 'origin', commit + ':' + destination);
    return { commit, releasedClaim: claim };
  }
  service.sharedIssues = createSharedIssueQueue(service, { pushClaim: push, pushDirect: push });
  assert.ok(service.sharedIssues);
}

test('shared removal is published before local Duplicate closure and an unpublished sibling stays open', async (t) => {
  const f = await fixture(t);
  publishFixture(f);
  const { service, invoke, git, pairs } = f;
  const { results } = await invoke('issue_archive', archive(pairs));
  console.log(results);
  assert.equal(results[0].status, 'published', results[0].error);
  assert.match(results[1].error, /unpublished/);
  assert.equal(service.flows.selected(pairs[1].source.id).location, 'open');
  verify(service, pairs[0], false);
  await closeOne(invoke, pairs[0]);
  verify(service, pairs[0], true);
  const names = git('ls-tree', '-r', '--name-only', 'origin/issue-queue', '.issues');
  assert.ok(!names.includes(pairs[0].source.id));
  assert.ok(names.includes(pairs[0].target));
});
