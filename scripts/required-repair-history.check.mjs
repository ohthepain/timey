import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { previewRequiredRepair, flowClosureArtifact } from './factory-ui/flow-delivery.mjs';
import { gitFixture } from './git-fixture.mjs';
import { advanceRepair, extend, repairFixture } from './required-repair-fixture.mjs';

function fixture(t) {
  const source = gitFixture(t, 'repair-history-');
  const { root } = source;
  const service = { root };
  const folder = join(root, '.issues');
  mkdirSync(folder);
  const workspace = { checkout: root };
  const config = { provider: 'github', remote: 'origin' };
  const flow = {
    type: 'feature',
    blocks: [{ kind: 'verify', attempts: [{ result: {} }] }],
    target: { remote: 'origin' },
  };
  const options = {};
  const ctx = {
    flow,
    block: {},
    attempt: { id: 'close' },
    issue: { id: 'example' },
    signal: new AbortController().signal,
    input: { confirmed: true },
  };
  const state = repairFixture({ workspace, source, ctx, provider: { config }, options });
  source.git('update-ref', 'HEAD', state.original.pr.head.sha);
  writeFileSync(join(folder, 'git-settings.json'), JSON.stringify(options.provider.config));
  const preview = () => previewRequiredRepair(service, ctx.issue, flow, workspace, options);
  const accept = () => flowClosureArtifact(service, ctx, workspace, folder, options);
  return { state, source, preview, accept, flow, options };
}

function operation(resource) {
  const path = resource.replace('repos/ohthepain/timey/', '');
  if (path.endsWith('/logs')) return 'logs';
  if (path.endsWith('/jobs?per_page=100')) return 'jobs';
  return path.split('/')[0];
}

async function reviewPass(f, label, pass, act) {
  const calls = f.state.requests;
  const start = calls.length;
  try {
    return await act();
  } finally {
    const pages = calls.slice(start).map(operation);
    assert.ok(pages.length <= 26);
    console.log(JSON.stringify({ label, pass, requests: pages.length, pages }));
  }
}

async function complete(f, label, act = f.preview, start = 1) {
  for (let pass = start; pass < 40; pass++) {
    try {
      return await reviewPass(f, label, pass, act);
    } catch (error) {
      if (!error.message.includes('Retry Close to continue')) throw error;
    }
  }
  assert.fail('Review did not make progress');
}

for (const length of [32, 33, 137])
  test('Review all ' + length + ' first-parent commits through manual Fixed', async (t) => {
    const f = fixture(t);
    extend(f, length - 4);
    const proof = await complete(f, 'cold-' + length);
    assert.equal(proof.matches.length, 17);
    assert.equal(proof.current, undefined);
    assert.deepEqual(
      proof.subsequent.map((x) => x.sha),
      f.state.later.map((x) => x.pr.merge_commit_sha)
    );
    assert.deepEqual(await complete(f, 'repeat-' + length), proof);
    const artifact = await complete(f, 'accept-' + length, f.accept);
    assert.deepEqual(JSON.parse(readFileSync(artifact.deliveryRecord.path)).requiredRepair, proof);
    f.state.cooldown = true;
    await assert.rejects(complete(f, 'quota-' + length), /cooldown/);
    f.state.cooldown = false;
    assert.deepEqual(await complete(f, 'recovery-' + length), proof);
    f.state.later.at(-1).check.conclusion = 'FAILURE';
    await assert.rejects(complete(f, 'failed-' + length), /Failed checks/);
    f.state.later.at(-1).check.conclusion = 'SUCCESS';
    assert.deepEqual(await complete(f, 'retry-' + length), proof);
    assert.equal(f.state.requests.filter((r) => r.endsWith('/logs')).length, 2);
  });

test('Resume after quota and cover advances and failures across pages', async (t) => {
  const f = fixture(t);
  extend(f, 35);
  await assert.rejects(f.preview(), /Reviewed 36/);
  f.state.cooldown = true;
  await assert.rejects(complete(f, 'quota'), /cooldown/);
  f.state.cooldown = false;
  const first = await complete(f, 'recovery');
  assert.equal(first.subsequent.length, 35);
  extend(f, 3);
  f.state.later[36].check.conclusion = 'FAILURE';
  await assert.rejects(complete(f, 'advance', f.accept), /Failed checks/);
  f.state.later[36].check.conclusion = 'SUCCESS';
  const artifact = await complete(f, 'retry', f.accept);
  const next = JSON.parse(readFileSync(artifact.deliveryRecord.path)).requiredRepair;
  assert.equal(next.targetRevision, f.state.target);
  assert.equal(next.subsequent.length, 38);
});

test('Fixed revalidates the new target after preview and keeps all three attempts', async (t) => {
  const f = fixture(t);
  advanceRepair(f.state, f.source.git, '555d2d98c');
  const preview = await complete(f, 'suite-addition');
  assert.equal(preview.current.matches.length, 17);
  const tip = advanceRepair(f.state, f.source.git, '104e0d4e2');
  const tree = tip.checkout.tree.sha;
  tip.checkout.tree.sha = preview.current.testedTree;
  await assert.rejects(f.accept(), /Tested tree differs/);
  const restarted = fixture(t);
  advanceRepair(restarted.state, restarted.source.git, '555d2d98c');
  await complete(restarted, 'repeat-addition');
  const next = advanceRepair(restarted.state, restarted.source.git, '104e0d4e2');
  const artifact = await complete(restarted, 'advanced-accept', restarted.accept);
  const { requiredRepair: proof } = JSON.parse(readFileSync(artifact.deliveryRecord.path));
  assert.deepEqual(proof.original, preview.original);
  assert.deepEqual(proof.repair, preview.repair);
  assert.deepEqual(proof.current.matches, preview.matches);
  assert.equal(proof.current.merge, next.pr.merge_commit_sha);
  assert.equal(proof.current.testedTree, tree);
  assert.notEqual(proof.current.run, preview.current.run);
});

test('Revalidation reuses immutable logs across quota recovery and manual acceptance', async (t) => {
  const f = fixture(t);
  extend(f, 34);
  advanceRepair(f.state, f.source.git, '104e0d4e2');
  const cold = await complete(f, 'changed-cold');
  assert.deepEqual(await complete(f, 'changed-repeat'), cold);
  const gh = f.options.provider.gh;
  let pages = 0;
  f.options.provider.gh = async (args) => {
    if (args.join(' ').includes('pr1000: pullRequest') && ++pages === 1) f.state.cooldown = true;
    return gh(args);
  };
  await assert.rejects(complete(f, 'changed-quota'), /cooldown/);
  f.state.cooldown = false;
  assert.deepEqual(await complete(f, 'changed-recovery'), cold);
  const artifact = await complete(f, 'changed-accept', f.accept);
  assert.deepEqual(JSON.parse(readFileSync(artifact.deliveryRecord.path)).requiredRepair, cold);
  assert.equal(f.state.requests.filter((r) => r.endsWith('/logs')).length, 3);
});

test('Resume checks previous pages for invalidations after quota', async (t) => {
  const f = fixture(t);
  extend(f, 35);
  await assert.rejects(f.accept(), /Reviewed 36/);
  f.state.cooldown = true;
  await assert.rejects(f.accept(), /cooldown/);
  f.state.cooldown = false;
  f.state.later[15].check.conclusion = 'FAILURE';
  await assert.rejects(f.accept(), /Failed checks/);
});

test('Resumed Fixed acceptance blocks an earlier failed check until it recovers', async (t) => {
  const f = fixture(t);
  extend(f, 40);
  const { later, target } = f.state;
  const label = 'resumed-acceptance';
  const pages = [];
  const { provider } = f.options;
  const gh = provider.gh;
  provider.gh = async (args) => {
    const raw = await gh(args);
    if (args[1] === 'graphql') {
      const repository = JSON.parse(raw).data.repository;
      if (!repository.pullRequest) pages.push(Object.values(repository).map((pr) => pr.number));
    }
    return raw;
  };

  await assert.rejects(reviewPass(f, label, 1, f.accept), /Reviewed 36 of 44/);
  const numbers = later.map(({ pr }) => pr.number);
  assert.deepEqual(pages, [numbers.slice(0, 16), numbers.slice(16, 32)]);
  pages.length = 0;

  later[0].check.conclusion = 'FAILURE';
  await assert.rejects(reviewPass(f, label, 2, f.accept), /Failed checks: test/);
  assert.ok(pages.flat().includes(numbers[0]));
  assert.equal(f.state.target, target);
  const records = readdirSync(join(f.source.root, '.issues'), { recursive: true });
  assert.deepEqual(
    records.filter((file) => /(acceptance|merged-delivery|required-repair-[^/]+)\.json$/.test(file)),
    []
  );

  later[0].check.conclusion = 'SUCCESS';
  const artifact = await complete(f, label, f.accept, 3);
  const { requiredRepair } = JSON.parse(readFileSync(artifact.deliveryRecord.path));
  assert.equal(requiredRepair.targetRevision, target);
  assert.deepEqual(
    requiredRepair.subsequent,
    later.map(({ pr, check }) => ({ sha: pr.merge_commit_sha, pr: pr.number, checks: [check] }))
  );
});

test('Reject a different recorded candidate before discovering repairs', async (t) => {
  const f = fixture(t);
  f.flow.merged.head = f.state.repair.pr.head.sha;
  await assert.rejects(f.preview(), /different merged candidate/);
  await assert.rejects(f.accept(), /different merged candidate/);
});

test('Acceptance rechecks an earlier page after preview and detects a target move during discovery', async (t) => {
  const f = fixture(t);
  extend(f, 40);
  await assert.rejects(f.preview(), /Reviewed 36/);
  f.state.later[0].check.conclusion = 'FAILURE';
  await assert.rejects(f.accept(), /Failed checks/);
  f.state.later[0].check.conclusion = 'SUCCESS';
  extend(f, 1);
  const { provider } = f.options;
  const gh = provider.gh;
  provider.gh = async (args) => {
    if (args.includes('number=493')) extend(f, 1);
    return gh(args);
  };
  await assert.rejects(f.accept(), /Target changed/);
  provider.gh = gh;
  const artifact = await complete(f, 'advanced', f.accept);
  assert.equal(JSON.parse(readFileSync(artifact.deliveryRecord.path)).requiredRepair.subsequent.length, 42);
});

test('Required pages resume through original, repair and subsequent checks without dropping failures', async (t) => {
  const f = fixture(t);
  extend(f, 3);
  const { provider } = f.options;
  const gh = provider.gh;
  const seen = new Set();
  provider.gh = async (args) => {
    const raw = await gh(args);
    if (args[1] !== 'graphql') return raw;
    assert.ok(!args.includes('--paginate'));
    const data = JSON.parse(raw);
    for (const pr of Object.values(data.data.repository)) {
      if (seen.has(pr.number)) continue;
      seen.add(pr.number);
      pr.commits.nodes[0].commit.statusCheckRollup.contexts = {
        nodes: [],
        pageInfo: { hasNextPage: true, endCursor: 'more' },
      };
    }
    return JSON.stringify(data);
  };
  f.state.later[2].check.conclusion = 'FAILURE';
  await assert.rejects(complete(f, 'paged'), /Failed checks/);
  assert.equal(seen.size, 5);
});

test('Resume discovery before the repair and reuse the verified location', async (t) => {
  const f = fixture(t);
  const { repair } = f.state;
  const { git } = f.source;
  let parent = git('rev-parse', repair.pr.merge_commit_sha + '^1');
  for (let i = 0; i < 18; i++)
    parent = git('commit-tree', parent + '^{tree}', '-p', parent, '-m', 'Before repair ' + i);
  f.state.target = git(
    'commit-tree',
    repair.checkout.tree.sha,
    '-p',
    parent,
    '-p',
    repair.pr.head.sha,
    '-m',
    'Verified repair'
  );
  repair.pr.merge_commit_sha = f.state.target;
  const proof = await complete(f, 'discovery');
  assert.equal(proof.repair.merge, f.state.target);
  const calls = f.state.requests.length;
  assert.deepEqual(await complete(f, 'discovery-repeat'), proof);
  assert.equal(f.state.requests.slice(calls).filter((p) => p.includes('/commits/')).length, 0);
});
