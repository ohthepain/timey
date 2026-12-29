import { previewRequiredRepair, flowClosureArtifact } from './factory-ui/flow-delivery.mjs';
import { gitFixture } from './git-fixture.mjs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { git } from './factory-ui/common.mjs';
import { StrategyProvider } from './factory-ui/strategy-provider.mjs';

function readiness(item, target) {
  const pullRequest = {
    number: item.pr.number,
    mergedAt: item.pr.merged_at,
    mergeCommit: { oid: item.pr.merge_commit_sha },
    headRepository: { nameWithOwner: item.pr.head.repo.full_name },
    headRefOid: item.pr.head.sha,
    baseRefName: item.pr.base.ref,
    baseRefOid: item.pr.base.sha,
    baseRef: { target: { oid: target } },
    commits: {
      nodes: [
        {
          commit: {
            oid: item.pr.head.sha,
            statusCheckRollup: {
              contexts: { pageInfo: { hasNextPage: false }, nodes: [item.check, ...(item.other ?? [])] },
            },
          },
        },
      ],
    },
  };
  return pullRequest;
}

function resources(items) {
  const paths = new Map();
  for (const item of items) {
    const { pr, run, jobs, checkout, log } = item;
    paths.set('pulls/' + pr.number, pr);
    if (!run) continue;
    const shard = jobs.jobs.find((job) => job.name === 'Non-browser tests 1');
    paths.set('actions/runs/' + run.id, run);
    paths.set('actions/runs/' + run.id + '/attempts/1/jobs?per_page=100', jobs);
    paths.set('actions/jobs/' + shard.id + '/logs', log);
    if (item.secondLog) {
      const second = jobs.jobs.find((job) => job.name === 'Non-browser tests 2');
      paths.set('actions/jobs/' + second.id + '/logs', item.secondLog);
    }
    paths.set('git/commits/' + checkout.sha, checkout);
  }
  return paths;
}

function graphql(items, args, target) {
  const byNumber = (number) =>
    readiness(
      items.find((item) => item.pr.number === Number(number)),
      target
    );
  const field = args.find((value) => value.startsWith('number='));
  if (field) return JSON.stringify({ data: { repository: { pullRequest: byNumber(field.slice(7)) } } });
  const repository = {};
  for (const [, number] of args.join(' ').matchAll(/pr(\d+): pullRequest/g))
    repository['pr' + number] = byNumber(number);
  return JSON.stringify({ data: { repository } });
}

function fixtureGitHub(state, args) {
  const [command, resource] = args;
  state.requests.push(resource);
  if (state.cooldown) throw Object.assign(Error('Shared GitHub cooldown'), { code: 'GITHUB_QUOTA' });
  if (command === 'pr') {
    assert.equal(resource, 'view');
    return JSON.stringify({ files: [{ path: 'scripts/factory-ui/flow-service.mjs' }] });
  }
  const items = [state.original, state.repair, ...state.later];
  if (resource === 'graphql') {
    return graphql(items, args, state.target);
  }
  assert.equal(command, 'api');
  const path = resource.slice(('repos/' + state.original.pr.base.repo.full_name + '/').length);
  if (path.startsWith('commits/'))
    return JSON.stringify(items.map((item) => item.pr).filter((pr) => path.includes(pr.merge_commit_sha)));
  if (path.startsWith('compare/')) return JSON.stringify({ status: 'ahead', behind_by: 0 });
  const result = resources(items).get(path);
  assert.ok(result, 'Unavailable history for ' + path);
  return typeof result === 'string' ? result : JSON.stringify(result);
}

export function repairFixture(f, change = () => {}) {
  const state = JSON.parse(readFileSync(new URL('./fixtures/required-repair.json', import.meta.url)));
  state.requests = [];
  state.later = [];
  const objects = git(process.cwd(), 'rev-parse', '--path-format=absolute', '--git-path', 'objects');
  writeFileSync(join(f.workspace.checkout, '.git/objects/info/alternates'), objects + '\n');
  change(state, f.source.git);
  state.target ??= state.repair.pr.merge_commit_sha;
  const { pr } = state.original;
  const provider = new StrategyProvider(f.workspace.checkout, {
    ...f.provider.config,
    repository: pr.base.repo.full_name,
    target: pr.base.ref,
  });
  provider.gh = async (args) => fixtureGitHub(state, args);
  f.options.provider = provider;
  f.workspace.branch = pr.head.ref;
  f.workspace.base = pr.base.sha;
  f.ctx.flow.target.branch = pr.base.ref;
  f.ctx.flow.issueId = pr.head.ref.split('issue-').at(-1);
  f.ctx.flow.merged = { pr: pr.number, head: pr.head.sha, revision: pr.merge_commit_sha, mergedAt: pr.merged_at };
  Object.assign(f.ctx.flow.blocks[0].attempts[0].result, {
    head: pr.head.sha,
    tree: state.original.checkout.tree.sha,
    base: pr.base.sha,
  });
  return state;
}

export function extend({ state, source }, count) {
  for (let i = 0; i < count; i++) {
    const later = structuredClone(state.repair);
    const number = 1000 + state.later.length;
    const message = 'Merge pull request #' + number + ' from example';
    state.target = source.git('commit-tree', later.checkout.tree.sha, '-p', state.target, '-m', message);
    later.pr.number = number;
    later.pr.merge_commit_sha = state.target;
    state.later.push(later);
  }
}

// Give a disposable merge its own passing run and checkout on the supplied tree.
export function advanceRepair(state, runGit, revision) {
  const later = structuredClone(state.repair);
  const { pr, run, jobs, checkout } = later;
  const number = 2000 + state.later.length;
  pr.number = number;
  pr.base.sha = state.target;
  const tree = runGit('rev-parse', revision + '^{tree}');
  pr.head.sha = runGit('commit-tree', tree, '-p', state.target, '-m', 'Unrelated additions');
  const merge = (message) => runGit('commit-tree', tree, '-p', state.target, '-p', pr.head.sha, '-m', message);
  pr.merge_commit_sha = merge('Merge pull request #' + number + ' from fixture');
  run.head_sha = pr.head.sha;
  run.id += number;
  run.pull_requests = [{ number }];
  for (const job of jobs.jobs) {
    job.run_id = run.id;
    job.head_sha = pr.head.sha;
    job.id += number * 100;
  }
  const gate = jobs.jobs.find((job) => job.name === 'test');
  later.check.detailsUrl =
    'https://github.com/' + pr.base.repo.full_name + '/actions/runs/' + run.id + '/job/' + gate.id;
  later.checkout = {
    sha: merge('Test checkout'),
    tree: { sha: tree },
    parents: [{ sha: state.target }, { sha: pr.head.sha }],
  };
  later.log = later.log.replaceAll(checkout.sha, later.checkout.sha);
  state.target = pr.merge_commit_sha;
  state.later.push(later);
  return later;
}

export function historyFixture(t) {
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
