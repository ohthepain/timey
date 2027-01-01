import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { closeRecordAttachmentReader, retainProofAttachments } from './factory-ui/close-delivery-record.mjs';
import { digest } from './factory-ui/common.mjs';
import { deliveryExplanation } from './factory-ui/delivery-explanation.mjs';
import { publishFlowPR } from './factory-ui/flow-delivery.mjs';
import { writeProjectGitSettings } from './factory-ui/project-git-settings.mjs';
import { sharedReceipt } from './factory-ui/shared-delivery.mjs';

const target = '936b93cb3e95b95800df78603b39afff89f51911';
const updated = '3a3bb2d5297da5f2c09f2b7ed528bb4fa4d6067a';
const baseline = '3512a7c3e79c725911ae20956f38049623f72804';
const config = { provider: 'github', repository: 'test/delivery', target: 'number_2', remote: 'origin' };
const contributions = [
  ['601', '1a9e2db8c5792451689222d05a898a9ab2c5115f', '26e2747e82f5ae1c23228d6fccae24ea2faf0f3f'],
  ['600', '83b80fccf098cf8e5d8dfa11f8d1501d07f5a512', '18fee1f00649f0cbc2b95b032e3591d969df303c'],
  ['602', 'ffc928ffc9a76e49ca74e6ea6cde2c99b6ce4c61', '6bf2c77f38d81479dcce797206c9a621e053e315'],
];
const conflicts = ['scripts/delivery-publication.check.mjs', 'scripts/factory-ui/boss-delivery.mjs'];
const laterConflicts = ['scripts/factory-ui/boss-delivery.mjs', 'scripts/factory-ui/flow-delivery-slot.mjs'];
const source = process.env.SHARED_REPAIR_SOURCE;
const question = 'Should the deadline include queued Work?';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
}

function evidenceDirectory(prefix) {
  const home = resolve('.issues/evidence');
  mkdirSync(home, { recursive: true });
  return mkdtempSync(join(home, prefix));
}

function replay(t) {
  const root = evidenceDirectory('shared-pr-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, 'issue');
  git(root, 'init', '-q', checkout);
  writeFileSync(
    join(checkout, '.git/objects/info/alternates'),
    git(process.cwd(), 'rev-parse', '--path-format=absolute', '--git-path', 'objects') + '\n'
  );
  const run = (...args) => git(checkout, ...args);
  run('bundle', 'unbundle', resolve('scripts/fixtures/shared-600.bundle'));
  run('config', 'user.name', 'Fixture');
  run('config', 'user.email', 'fixture@example.invalid');
  run('remote', 'add', 'origin', 'git@github.com:test/delivery.git');
  const selected = contributions.map(([issue, commit, tree]) => {
    assert.equal(run('rev-parse', commit + '^{tree}'), tree);
    return {
      issue,
      title: run('show', '-s', '--format=%s', commit),
      candidate: { commit, tree, workHead: commit, branch: 'issue-' + issue },
    };
  });
  const [leader, , last] = selected;
  assert.equal(run('show', '-s', '--format=%P', updated), leader.candidate.commit + ' ' + target);
  assert.equal(run('rev-parse', updated + '^{tree}'), 'c3172147c07937c817f6626a861b8b96b31b3ad1');
  assert.equal(run('show', '-s', '--format=%P', baseline), updated + ' ' + last.candidate.commit);
  const group = {
    id: 'aa3a74eb-f8c3-43d4-9f1e-2ca09b8af196',
    leader: leader.issue,
    assemblyStep: {
      commit: leader.candidate.commit,
      tree: leader.candidate.tree,
      target,
      resultTree: run('rev-parse', updated + '^{tree}'),
    },
    repository: config.repository,
    branch: leader.candidate.branch,
    selected,
    members: selected.map((i) => i.issue),
    conflicts: {},
  };
  run('checkout', '-qb', group.branch, updated);
  writeProjectGitSettings(root, config);
  const workspace = { checkout, base: target, branch: group.branch };
  const block = { kind: 'publish', id: 'publish', attempts: [] };
  const ctx = {
    issue: { id: leader.issue, title: leader.title },
    attempt: { id: 'publish-601' },
    signal: new AbortController().signal,
    block,
    input: { automaticPublication: true },
    onProgress() {},
    flow: {
      issueId: leader.issue,
      workspace,
      target: { branch: config.target, remote: config.remote },
      blocks: [
        { kind: 'work', attempts: [{ status: 'completed', result: { head: leader.candidate.commit } }] },
        block,
        { kind: 'merge', attempts: [] },
      ],
    },
  };
  return { root, run, workspace, ctx, group };
}

function app(events, group) {
  const repo = { full_name: config.repository };
  let pr;
  return {
    config,
    credentials: { session: async () => ({ slug: 'factory' }) },
    gh: async () => config.target + '\t' + target,
    findIssueBranchPR: async () => pr,
    inspect: async () => pr,
    async publish(work, sha, { title, body }) {
      events.push(['publish', sha]);
      assert.equal(body.includes(contributions[1][1]), group.members.includes('600'));
      pr = {
        number: 617,
        html_url: 'https://github.com/test/delivery/pull/617',
        title,
        user: { login: 'factory[bot]' },
        state: 'open',
        head: { ref: group.branch, sha, repo },
        base: { ref: config.target, repo },
      };
      return pr;
    },
  };
}

function resolvePaths(checkout, paths, issue) {
  for (const path of paths) {
    const stages = [2, 1, 3].map((i) => {
      const file = join(git(checkout, 'rev-parse', '--absolute-git-dir'), 'stage-' + i);
      writeFileSync(file, git(checkout, 'show', ':' + i + ':' + path) + '\n');
      return file;
    });
    const output = source
      ? git(source, 'show', (issue === '600' && path === conflicts[1] ? 'HEAD:' : ':') + path)
      : git(checkout, 'merge-file', '--union', '-p', ...stages);
    writeFileSync(join(checkout, path), output + '\n');
  }
  if (!source) git(checkout, 'apply', '--unidiff-zero', resolve('scripts/fixtures/shared-' + issue + '.patch'));
  git(checkout, 'add', '--', ...paths);
}

async function publish(t, evidence) {
  const { root, run, workspace, ctx, group } = replay(t);
  const events = [];
  const calls = [];
  const decision = Boolean(evidence);
  let saved = false;
  const options = {
    provider: app(events, group),
    deliverySlot: async () => {},
    shared: {
      group,
      update: async (patch) => {
        Object.assign(group, patch);
        const record = patch.assemblyRepairs?.['600'];
        if (record?.question && !saved) {
          assert.deepEqual(events, []);
          assert.equal(record.question, question);
          assert.deepEqual(record.evidence, evidence);
          assert.equal(run('rev-parse', 'HEAD'), updated);
          saved = true;
        }
      },
    },
    async execute({ command, args, cwd }) {
      assert.equal(command, 'git');
      if (args[0] !== 'push') return git(cwd, ...args);
      events.push(['push', args[2].split(':')[0]]);
    },
    resolveBranchConflicts(paths, revision, { workspace: { checkout } }) {
      calls.push([...paths].sort());
      const [issue, commit] = contributions[calls.length];
      assert.deepEqual(calls.at(-1), issue === '600' ? conflicts : laterConflicts);
      assert.equal(revision, commit);
      assert.equal(git(checkout, 'rev-parse', 'HEAD'), run('rev-parse', 'HEAD'));
      assert.notEqual(checkout, workspace.checkout);
      if (decision) return { blocker: 'human-input', question, evidence };
      resolvePaths(checkout, paths, issue);
      return { resolved: true };
    },
  };
  const { result } = await publishFlowPR({ root, projectStores: {}, guard() {} }, ctx, workspace, root, options);
  const { head } = result;
  const tree = run('rev-parse', head + '^{tree}');
  const revision = run('commit-tree', tree, '-p', target, '-p', head, '-m', 'Protected merge');
  const parents = [{ sha: target }, { sha: head }];
  const receipt = await sharedReceipt(
    { config, gh: async () => JSON.stringify({ sha: revision, tree: { sha: tree }, parents }) },
    workspace,
    group,
    { ...result, target, revision }
  );
  const history = deliveryExplanation({ ...group, receipt });
  t.diagnostic(
    JSON.stringify({ events, calls, conflicts: group.conflicts, receipt, history, repairs: group.assemblyRepairs })
  );
  assert.equal(result.pr, 617);
  assert.deepEqual(events, [
    ['push', head],
    ['publish', head],
  ]);
  assert.equal(run('status', '--porcelain'), '');
  assert.equal(receipt.tree, tree);
  assert.deepEqual(receipt.sharedDelivery.members, decision ? ['601', '602'] : ['601', '600', '602']);
  assert.deepEqual(calls, decision ? [conflicts] : [conflicts, laterConflicts]);
  assert.equal(saved, decision);
  assert.deepEqual(history.members, receipt.sharedDelivery.members);
  assert.deepEqual(history.selected, ['601', '600', '602']);
  assert.deepEqual(
    history.omissions.map((x) => x.issue),
    decision ? ['600'] : []
  );
  return { run, tree, group, workspace };
}

test('PR 617 retains both scheduler contributions and the history contribution', async (t) => {
  const { run, workspace, tree } = await publish(t);
  assert.equal(tree, '12f5982c756cd093c307e97ca7dee36eb82c090d');
  const checks = run('show', 'HEAD:' + conflicts[0]);
  assert.match(checks, /automatic fill releases the only Run worker/);
  assert.match(checks, /two runners select queued Work in order/);
  assert.equal(run('show', '-s', '--format=%P', 'HEAD^1'), updated + ' ' + contributions[1][1]);
  const appended =
    'automatic fill|existing PRs and mandatory|two runners select|Publish-only registration|stale Work|a selected member';
  const env = { ...process.env, TMPDIR: join(workspace.checkout, '.issues') };
  delete env.NODE_TEST_CONTEXT;
  for (const [count, ...args] of [
    [3, resolve('scripts/shared-scheduler.check.mjs')],
    [6, '--test', '--test-name-pattern=' + appended, conflicts[0]],
  ]) {
    const output = execFileSync(process.execPath, args, { cwd: workspace.checkout, env, encoding: 'utf8' });
    t.diagnostic(output);
    assert.ok(output.includes('pass ' + count), output);
  }
});

test('unanswered #600 leaves only #601 and #602 in the PR', async (t) => {
  const directory = evidenceDirectory('shared-decision-');
  const path = join(directory, 'answer.log');
  writeFileSync(path, question);
  const { tree, group, workspace } = await publish(t, [{ key: 'log', path, sha256: digest(question) }]);
  assert.equal(tree, 'a0f340f7a977f243edd93e6363b48603e3ff9753');
  assert.ok(group.conflicts['600']);
  t.after(() => {
    assert.equal(existsSync(workspace.checkout), false);
    const repair = group.assemblyRepairs['600'];
    assert.equal(repair.question, question);
    const index = retainProofAttachments(process.cwd(), undefined, directory, 'attempts-attachments.json', repair);
    const manifest = JSON.parse(readFileSync(index.path, 'utf8'));
    assert.deepEqual(manifest.gaps, []);
    const log = closeRecordAttachmentReader(directory, manifest)(repair.evidence[0]);
    assert.equal(log.status, 'verified');
    assert.equal(log.bytes.toString(), question);
    t.diagnostic(JSON.stringify(index));
  });
});

function guardScenario(t) {
  const example = replay(t);
  const { root, workspace, ctx, group, run } = example;
  const events = [];
  const controller = new AbortController();
  ctx.signal = controller.signal;
  const options = {
    provider: app(events, group),
    deliverySlot: async () => {},
    shared: { group, update: async (patch) => Object.assign(group, structuredClone(patch)) },
    execute: async ({ args }) => {
      assert.equal(args[0], 'push');
      events.push(['push', args[2]]);
    },
  };
  const publish = () => publishFlowPR({ root, projectStores: {}, guard() {} }, ctx, workspace, root, options);
  const unchanged = () => {
    assert.equal(run('rev-parse', 'HEAD'), updated);
    assert.equal(run('status', '--porcelain'), '');
    assert.deepEqual(events, []);
  };
  return { ...example, options, publish, events, controller, unchanged };
}

for (const scenario of ['outside staging', 'exhausted attempts', 'changed member ownership', 'worker commit']) {
  test('isolate ' + scenario + ' and publish the later contribution once', async (t) => {
    const { options, publish, events, group, run, unchanged } = guardScenario(t);
    let calls = 0;
    options.resolveBranchConflicts = (paths, target, { attempt, workspace: { checkout }, requirements }) => {
      unchanged();
      assert.equal(attempt, ++calls);
      assert.deepEqual(
        requirements.map((item) => item.issue),
        ['601', '600']
      );
      if (scenario === 'exhausted attempts') return { status: 'blocked', summary: 'Unresolved' };
      resolvePaths(checkout, paths, '600');
      if (scenario === 'outside staging') {
        writeFileSync(join(checkout, 'unrelated'), 'unexpected');
        git(checkout, 'add', 'unrelated');
      }
      if (scenario === 'worker commit') git(checkout, 'commit', '--no-edit');
      return {};
    };
    options.authorizeMembers = async (members = group.members) => {
      if (scenario === 'changed member ownership' && calls && members.includes('600')) throw Error('competing owner');
    };
    const { result } = await publish();
    assert.equal(calls, scenario === 'exhausted attempts' ? 3 : 1);
    assert.deepEqual(group.members, ['601', '602']);
    assert.equal(run('rev-parse', result.head + '^{tree}'), 'a0f340f7a977f243edd93e6363b48603e3ff9753');
    assert.equal(run('status', '--porcelain'), '');
    assert.deepEqual(
      events.map((entry) => entry[0]),
      ['push', 'publish']
    );
    const reasons = {
      'outside staging': /outside the conflicted files/,
      'exhausted attempts': /stopped after 3 attempts/,
      'changed member ownership': /competing owner/,
      'worker commit': /MERGE_HEAD/,
    };
    assert.match(group.conflicts['600'], reasons[scenario]);
    t.diagnostic(group.conflicts['600']);
  });
}

test('lost leader cannot adopt and restart reuses the saved repair', async (t) => {
  const { options, group, events, publish, run, unchanged, ctx } = guardScenario(t);
  let owner = true;
  options.deliverySlot = async () => assert.ok(owner, 'lost ownership');
  const update = options.shared.update;
  options.shared.update = async (patch) => {
    await update(patch);
    if (patch.assemblyRepairs?.['600']?.result) owner = false;
  };
  const calls = [];
  options.resolveBranchConflicts = (paths, target, { workspace: { checkout } }) => {
    calls.push(target);
    resolvePaths(checkout, paths, target === contributions[1][1] ? '600' : '602');
    return {};
  };
  await assert.rejects(publish(), /lost ownership/);
  unchanged();
  const saved = group.assemblyRepairs['600'].result.commit;
  owner = true;
  options.shared.update = update;
  ctx.attempt.id = 'restarted';
  const { result } = await publish();
  assert.equal(run('rev-parse', result.head + '^1'), saved);
  assert.deepEqual(
    calls,
    contributions.slice(1).map((row) => row[1])
  );
  assert.deepEqual(
    events.map((row) => row[0]),
    ['push', 'publish']
  );
  assert.equal(ctx.flow.blocks[0].attempts.length, 1);
});

test('cancelling the leader during repair prevents adoption and publication', async (t) => {
  const { options, publish, unchanged, controller } = guardScenario(t);
  options.resolveBranchConflicts = (paths, target, { workspace: { checkout } }) => {
    resolvePaths(checkout, paths, '600');
    controller.abort();
    return {};
  };
  await assert.rejects(publish(), { name: 'AbortError' });
  unchanged();
});
