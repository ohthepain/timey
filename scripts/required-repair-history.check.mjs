import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { previewRequiredRepair, flowClosureArtifact } from './factory-ui/flow-delivery.mjs';
import { gitFixture } from './git-fixture.mjs';
import { extend, repairFixture } from './required-repair-fixture.mjs';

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

async function complete(f, label, act = f.preview) {
  for (let pass = 1; pass < 40; pass++) {
    const calls = f.state.requests;
    const start = calls.length;
    try {
      return await act();
    } catch (error) {
      if (!error.message.includes('Retry Close to continue')) throw error;
    } finally {
      const pages = calls.slice(start).map(operation);
      assert.ok(pages.length <= 26);
      console.log(JSON.stringify({ label, pass, pages }));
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

test('Protect workflow at the reported boundary and the saved destination', async (t) => {
  const f = fixture(t);
  for (const target of ['5474d7596eca4ed1bd21af9ba3814bcdac429ba6', '3603b7c16bbd4ae2fbadbb7979987af21225605f']) {
    f.state.target = target;
    await assert.rejects(f.preview(), /verification commands changed.*verify.mjs/);
    await assert.rejects(f.accept(), /verification commands changed.*verify.mjs/);
  }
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
