import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolveDeliveryReceipt } from './flow-repair-evidence.mjs';
import { repairRun } from './repair-run.mjs';
import { checkIdentity, inspectRequiredPRChecks } from './strategy-readiness.mjs';
import { digest, git, requireThat, writeJson, readJson } from './common.mjs';

const caches = new WeakMap();
function saveImmutable(cache, resource, body) {
  if (cache.size >= 32) cache.delete(cache.keys().next().value);
  cache.set(resource, { body, sha256: digest(body) });
}
function decode(body, log) {
  return log ? body : JSON.parse(body);
}
function github(service, provider) {
  const cache = caches.get(service) ?? new Map();
  caches.set(service, cache);
  return async (path) => {
    const resource = 'repos/' + provider.config.repository + '/' + path;
    const log = path.endsWith('/logs');
    const saved = cache.get(resource);
    if (saved) {
      requireThat(digest(saved.body) === saved.sha256, 'Changed retained GitHub evidence for ' + path);
      return decode(saved.body, log);
    }
    const body = await provider.gh(['api', resource, ...(log ? ['--allow-escape-sequences'] : [])]);
    if (/^(actions\/jobs\/|git\/commits\/)/.test(path)) saveImmutable(cache, resource, body);
    return decode(body, log);
  };
}

function revision(value) {
  requireThat(/^[a-f0-9]{40}$/.test(value), 'Missing Git revision for repair verification.');
  return value;
}

function originalIdentity(pr, merged, sourceBranch) {
  requireThat(
    pr.number === merged.pr &&
      pr.head.sha === merged.head &&
      pr.head.ref === sourceBranch &&
      pr.merge_commit_sha === merged.revision,
    'Failed checks belong to a different merged candidate.'
  );
}

function requiredSuccess(required, checks, failed) {
  const applicable = checks.filter((check) => check.isRequired);
  for (const check of applicable)
    requireThat(
      (check.conclusion ?? check.state) === 'SUCCESS',
      'Unresolved required check ' + (check.name ?? check.context)
    );
  const matches = required.map((check) => {
    const matching = applicable.filter((item) => checkIdentity(item) === checkIdentity(check));
    requireThat(matching.length === 1, 'Missing or ambiguous required check ' + (check.name ?? check.context));
    return matching[0];
  });
  return matches[required.indexOf(failed)];
}

async function outcome(api, root, pr, check, verdict, shards) {
  const { logs, ...run } = await repairRun(api, pr, check, verdict, shards);
  const { testedCheckout } = await import('./repair-coverage.mjs');
  const checkouts = new Set([...logs.values()].map(testedCheckout));
  requireThat(checkouts.size === 1, 'Factory shards tested different checkouts.');
  const [checkout] = checkouts;
  const commit = await api('git/commits/' + checkout);
  const head = revision(pr.head.sha);
  const merge = revision(pr.merge_commit_sha);
  requireThat(
    commit.sha === checkout && commit.parents.length === 2 && commit.parents[1].sha === head,
    'Tested checkout does not contain the reported PR head.'
  );
  const base = revision(commit.parents[0].sha);
  const testedTree = revision(commit.tree.sha);
  const deliveredTree = git(root, 'rev-parse', merge + '^{tree}');
  const candidateTree = git(root, 'rev-parse', head + '^{tree}');
  requireThat(git(root, 'rev-parse', merge + '^2') === head, 'Delivery does not contain the checked PR head.');
  requireThat(git(root, 'merge-base', base, merge + '^1') === base, 'Tested base is outside target ancestry.');
  requireThat(
    testedTree === (verdict === 'failure' ? candidateTree : deliveredTree),
    'Tested tree differs from the original candidate or delivered repair tree.'
  );
  return {
    logs,
    record: {
      ...run,
      pr: pr.number,
      head,
      base,
      checkout,
      testedTree,
      merge,
      deliveredTree,
      candidateTree,
      mergedAt: pr.merged_at,
    },
  };
}

async function history(root, merge, target, api, branch) {
  requireThat(
    git(root, 'merge-base', merge, target) === merge,
    'Original delivery is outside current target ancestry.'
  );
  const commits = git(root, 'log', '--first-parent', '-33', '--format=%H %s', merge + '..' + target)
    .split('\n')
    .filter(Boolean);
  requireThat(commits.length <= 32, 'Target history exceeds the 32 commit repair lookup limit.');
  const pulls = await api(
    'pulls?state=closed&base=' + encodeURIComponent(branch) + '&sort=updated&direction=desc&per_page=100'
  );
  const merged = new Map(pulls.filter((item) => item.merged_at).map((item) => [item.merge_commit_sha, item.number]));
  return commits
    .map((line) => {
      const [sha] = line.split(' ');
      const pr = Number(/Merge pull request #(\d+) /.exec(line)?.[1]);
      return { sha, pr: merged.get(sha) ?? pr };
    })
    .reverse();
}

function validatePull(pr, config, entry, original) {
  requireThat(pr.base.ref === config.target, 'Repair belongs to another target.');
  requireThat(
    pr.number === entry.pr &&
      pr.merge_commit_sha === entry.sha &&
      pr.state === 'closed' &&
      Date.parse(pr.merged_at) > Date.parse(original.merged_at),
    'Cannot confirm later merged PR #' + entry.pr
  );
  requireThat(
    [pr.base, pr.head].every((side) => side.repo.full_name === config.repository),
    'Repair belongs to another repository or target.'
  );
}

const controls = [
  '.github/workflows/test.yml',
  '.github/actions/verify-suite',
  'scripts/verify.mjs',
  'scripts/verify-ci-suites.mjs',
];

function checkHistory(root, original, repair, target, suites) {
  requireThat(
    git(root, 'merge-base', original.merge, repair.head) === original.merge,
    'Original merge is outside repair ancestry.'
  );
  const changed = (from, to, paths) => git(root, 'diff', '--name-only', from, to, '--', ...paths);
  requireThat(
    !changed(original.base, original.testedTree, controls) &&
      !changed(original.testedTree, repair.testedTree, controls),
    'The trusted workflow or verification commands changed.'
  );
  requireThat(
    !changed(repair.merge, target, [...controls, ...suites]),
    'The repair or tested coverage changed on the target.'
  );
  const paths = changed(original.merge + '^1', original.merge, []).split('\n');
  requireThat(
    changed(repair.merge + '^1', repair.merge, [...suites, ...paths]),
    'Unrelated green PR has no repair changes.'
  );
  preserveChanges(root, original.merge, target, paths);
  preserveChanges(root, repair.merge, target, [...paths, ...suites]);
}

function preserveChanges(root, merge, target, paths) {
  if (merge === target) return;
  for (const [sign, opposite] of [
    ['+', '-'],
    ['-', '+'],
  ]) {
    const changes = patchLines(root, merge + '^1', merge, sign, paths);
    const reversed = patchLines(root, merge, target, opposite, paths);
    rejectReversals(merge, changes, reversed);
  }
}

function rejectReversals(merge, changes, removals) {
  for (const line of changes)
    requireThat(
      !removals.has(line) || !/\w/.test(line.split('\0')[1]),
      'Delivery ' + merge + ' may have been reverted in ' + line.split('\0')[0]
    );
}

function patchLines(root, base, head, sign, paths) {
  const lines = new Set();
  let file;
  for (const line of git(root, 'diff', '-U0', base, head, '--', ...paths)
    .split('\n')
    .filter((row) => !/^([+]{3}|-{3}) /.test(row))) {
    if (line.startsWith('diff --git ')) file = line.split(' b/').at(-1);
    else if (line.startsWith(sign)) lines.add(file + '\0' + line.slice(1));
  }
  return lines;
}

async function laterChecks(provider, entry, pr, state) {
  const { targetRevision, checks } = await inspectRequiredPRChecks(provider, entry.pr, pr.head.sha);
  requireThat(targetRevision === state.targetRevision, 'Target changed while reviewing repairs.');
  const check = requiredSuccess(state.required, checks, state.failed);
  return { check, checks: checks.filter((item) => item.isRequired) };
}

async function compareDelivery(context, pr, check) {
  const { root, api, original, state } = context;
  const repair = await outcome(api, root, pr, check, 'success', original.record.shards);
  requireThat(repair.record.workflow === original.record.workflow, 'Verify workflow identity changed.');
  const trees = { original: original.record.testedTree, repair: repair.record.testedTree };
  const { compareCoverage } = await import('./repair-coverage.mjs');
  const readSource = (side, path) => git(root, 'show', trees[side] + ':' + path);
  const matches = original.record.shards.flatMap((job) =>
    compareCoverage(original.logs.get(job.shard), repair.logs.get(job.shard), readSource, job)
  );
  const distinct = new Set(matches.map(({ suite, test }) => suite + '\0' + test));
  requireThat(distinct.size === matches.length, 'Ambiguous failure across Factory shards.');
  const suites = [...new Set(matches.map((match) => match.suite))];
  checkHistory(root, original.record, repair.record, state.targetRevision, suites);
  return { repair: repair.record, matches };
}

function repairFailure(error, result, entry) {
  if (result || error.code === 'GITHUB_QUOTA') throw error;
  return 'PR #' + entry.pr + ' cannot verify repair. ' + error.message;
}

async function discover(context, pr, entries) {
  const { provider, api, state } = context;
  let result;
  let reason = 'No later merged PR verified the failed required check.';
  const subsequent = [];
  for (const entry of entries.filter((item) => item.pr)) {
    const later = await api('pulls/' + entry.pr);
    validatePull(later, provider.config, entry, pr);
    try {
      const { check, checks } = await laterChecks(provider, entry, later, state);
      if (result) subsequent.push({ ...entry, checks });
      else result = { ...(await compareDelivery(context, later, check)), checks };
    } catch (error) {
      reason = repairFailure(error, result, entry);
    }
  }
  requireThat(result, reason);
  verifySubsequentHistory(entries, result);
  return { ...result, subsequent };
}
function verifySubsequentHistory(entries, result) {
  const index = entries.findIndex((entry) => entry.sha === result.repair.merge);
  for (const entry of entries.slice(index + 1))
    requireThat(entry.pr, 'Unverified subsequent target commit ' + entry.sha);
}

function historyRoot(service, workspace, target) {
  for (const root of [workspace.checkout, service.root]) {
    try {
      if (git(root, 'rev-parse', '--verify', target + '^{commit}') === target) return root;
    } catch {
      continue;
    }
  }
  throw Error('The current target commit ' + target + ' is unavailable in local Git history.');
}

function repairPath(service, provider, merged) {
  const key = digest(
    JSON.stringify([provider.config.repository, provider.config.target, merged.pr, merged.head, merged.revision])
  );
  return join(service.root, '.issues/evidence', 'required-repair-' + key + '.json');
}

export function retainRequiredRepair(service, provider, merged, delivered) {
  if (!merged) return;
  const path = repairPath(service, provider, merged);
  const proof = delivered.requiredRepair;
  if (existsSync(path)) return validateRetainedRepair(path, delivered);
  if (!proof) return;
  mkdirSync(join(service.root, '.issues/evidence'), { recursive: true });
  writeJson(path, proof);
}

function validateRetainedRepair(path, delivered) {
  const proof = delivered.requiredRepair;
  const { sha256, ...saved } = readJson(path);
  requireThat(digest(JSON.stringify(saved)) === sha256, 'Retained repair evidence changed.');
  if (!proof) {
    requiredSuccess(saved.required, delivered.checks, saved.required[0]);
    delivered.priorRequiredRepair = { ...saved, sha256 };
    return;
  }
  verifyRetainedLogs(saved, proof);
}

function retainedShards(run) {
  return run.shards ?? [run];
}

function verifyRetainedLogs(saved, proof) {
  const original = new Map(retainedShards(saved.original).map((job) => [job.shard, job.logSha256]));
  requireThat(original.size === proof.original.shards.length, 'The failed Factory shards changed.');
  for (const { shard, logSha256 } of proof.original.shards)
    requireThat(original.get(shard) === logSha256, 'The original failure evidence changed.');
  for (const { shardJob, logSha256 } of retainedShards(saved.repair)) {
    const current = proof.repair.shards.find((job) => job.shardJob === shardJob);
    if (current) requireThat(logSha256 === current.logSha256, 'The repair evidence changed.');
  }
}

function verifyReceipt(service, flow, merged, original) {
  const receipt = resolveDeliveryReceipt(service.root, flow, { ...merged, tree: original.candidateTree });
  if (receipt.file) requireThat(receipt.data, receipt.unavailable);
  if (merged.tree)
    requireThat(merged.tree === original.candidateTree, 'The retained issue tree differs from the candidate.');
}

export async function verifySubsequentRepair(service, provider, workspace, flow, merged, pr, state) {
  originalIdentity(pr, merged, workspace.sourceBranch);
  requireThat(
    pr.head.repo?.full_name === provider.config.repository,
    'The failed PR head belongs to another repository.'
  );
  const root = historyRoot(service, workspace, revision(state.targetRevision));
  const api = github(service, provider);
  const entries = await history(root, revision(merged.revision), state.targetRevision, api, pr.base.ref);
  const original = await outcome(api, root, pr, state.failed, 'failure');
  verifyReceipt(service, flow, merged, original.record);
  const result = await discover({ root, api, provider, state, original }, pr, entries);
  const evidence = {
    repository: provider.config.repository,
    target: pr.base.ref,
    targetRevision: state.targetRevision,
    original: original.record,
    required: state.required,
    ...result,
  };
  return { ...evidence, sha256: digest(JSON.stringify(evidence)) };
}
