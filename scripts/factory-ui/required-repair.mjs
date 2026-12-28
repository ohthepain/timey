import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolveDeliveryReceipt } from './flow-repair-evidence.mjs';
import { repairRun } from './repair-run.mjs';
import { checkIdentity, inspectRequiredPRChecks, subsequentPulls } from './strategy-readiness.mjs';
import { digest, git, requireThat, writeJson, readJson } from './common.mjs';
import { entryPull, repairReview, reviewCursor } from './repair-history.mjs';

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

async function checkHistory(root, original, repair, suites) {
  const { checkControls, checkHelpers } = await import('./repair-equivalence.mjs');
  requireThat(
    git(root, 'merge-base', original.merge, repair.head) === original.merge,
    'Original merge is outside repair ancestry.'
  );
  const changed = (from, to, paths) => git(root, 'diff', '--name-only', from, to, '--', ...paths);
  checkControls(root, original.base, original.testedTree);
  checkControls(root, original.testedTree, repair.testedTree);
  checkHelpers(root, original.testedTree, repair.testedTree, suites);
  const paths = changed(original.merge + '^1', original.merge, []).split('\n');
  requireThat(
    changed(repair.merge + '^1', repair.merge, [...suites, ...paths]),
    'Unrelated green PR has no repair changes.'
  );
}

async function targetChanges(root, original, repair, target, matches) {
  const { checkControls, checkSuites } = await import('./repair-equivalence.mjs');
  const suites = [...new Set(matches.map((m) => m.suite))];
  const controls = checkControls(root, repair.merge, target);
  const tests = checkSuites(root, repair.merge, target, suites);
  const paths = git(root, 'diff', '--name-only', original.merge + '^1', original.merge).split('\n');
  preserveChanges(root, original.merge, target, paths);
  preserveChanges(root, repair.merge, target, [...paths, ...suites]);
  return controls || tests;
}

function preserveChanges(root, merge, target, paths) {
  if (merge === target) return;
  for (const [sign, opposite] of [
    ['+', '-'],
    ['-', '+'],
  ]) {
    const changes = patchLines(root, merge + '^1', merge, sign, paths);
    const reversed = patchLines(root, merge, target, opposite, paths);
    rejectReversals(root, merge, sign === '+' ? target : null, changes, reversed);
  }
}

function rejectReversals(root, merge, target, changes, removals) {
  for (const line of changes)
    requireThat(
      !removals.has(line) || retainedLine(root, target, line),
      'Delivery ' + merge + ' may have been reverted in ' + line.split('\0')[0]
    );
}

function retainedLine(root, target, line) {
  const [path, text] = line.split('\0');
  if (!/\w/.test(text)) return true;
  if (!target) return false;
  const source = git(root, 'show', target + ':' + path);
  const statement = text.trim();
  return (
    source.split('\n').some((row) => sameStatement(row.trim(), statement, source)) || extendedReturn(statement, source)
  );
}

function sameStatement(row, statement, source) {
  if (row === statement) return true;
  const guard = /^if \(!(\w+)\) (.+)$/.exec(row);
  return guard?.[2] === statement && source.includes(guard[1] + ' = false');
}

function extendedReturn(statement, source) {
  const fields = /^return \{ (.+) \};$/.exec(statement)?.[1].split(', ');
  if (!fields) return false;
  return [...source.matchAll(/^ *return \{ (.+) \};$/gm)].some(([, value]) => {
    const names = value.split(', ');
    const existing = names.filter((name) => fields.includes(name));
    const additions = names.filter((name) => !fields.includes(name));
    return existing.join(', ') === fields.join(', ') && additions.every((name) => /^\w+$/.test(name));
  });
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

async function laterChecks(provider, number, head, state, review) {
  const { targetRevision, checks } = await inspectRequiredPRChecks(provider, number, head, undefined, review);
  if (targetRevision !== state.targetRevision)
    throw Object.assign(Error('Target changed while reviewing repairs.'), { targetChanged: true });
  const check = requiredSuccess(state.required, checks, state.failed);
  return { check, checks: checks.filter((item) => item.isRequired) };
}

async function compareDelivery(context, pr, check) {
  const { root, api, original } = context;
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

  return { repair: repair.record, matches };
}

async function subsequentPage({ provider, state, api }, pr, review) {
  const entries = review.entries.slice(review.index, review.index + 16);
  if (!entries.length) return;
  for (const entry of entries) {
    if (!entry.pr) await entryPull(api, entry);
    requireThat(entry.pr, 'Unverified subsequent target commit ' + entry.sha);
  }
  const observations = await subsequentPulls(provider, entries, review);
  const page = entries.map(({ sha, pr: number }, i) => {
    const { checks, targetRevision, mergedAt } = observations[i];
    requireThat(targetRevision === state.targetRevision, 'Target changed while reviewing repairs.');
    requireThat(Date.parse(mergedAt) > Date.parse(pr.merged_at), 'Cannot confirm later merged PR #' + number);
    requiredSuccess(state.required, checks, state.failed);
    return { sha, pr: number, checks };
  });
  review.subsequent.push(...page);
  review.index += page.length;
}

async function candidates(context, pr, review) {
  const end = Math.min(review.index + 8, review.entries.length);
  while (review.index < end) {
    const entry = review.entries[review.index];
    const later = await entryPull(context.api, entry);
    if (later) {
      validatePull(later, context.provider.config, entry, pr);
      await tryRepair(context, entry, later, review);
    }
    review.index++;
    if (later) break;
  }
}

async function tryRepair(context, entry, later, review) {
  try {
    const { check, checks } = await laterChecks(context.provider, entry.pr, later.head.sha, context.state, review);

    const result = await compareDelivery(context, later, check);
    const suites = [...new Set(result.matches.map((m) => m.suite))];
    await checkHistory(context.root, context.original.record, result.repair, suites);
    review.result = { ...result, checks };
    review.history.start = review.index;
  } catch (error) {
    if (review.history.start === review.index) throw error;
    recordFailure(error, review, entry);
  }
}

function recordFailure(error, review, entry) {
  if (['GITHUB_QUOTA', 'CHECK_PAGE'].includes(error.code) || error.targetChanged) throw error;
  const reason = 'PR #' + entry.pr + ' cannot verify repair. ' + error.message;
  review.reason ??= reason;
}

async function refreshRepair(context, review) {
  const { repair, checks } = review.result;
  const current = await laterChecks(context.provider, repair.pr, repair.head, context.state, review);
  if (JSON.stringify(current.checks) !== JSON.stringify(checks)) {
    finishReview(review);
    throw Error('Required repair checks changed. Retry Close to verify the new run.');
  }
}

async function reviewPages(context, pr, review) {
  if (review.result) await refreshRepair(context, review);
  else await candidates(context, pr, review);
  if (!review.result) return;
  await checkTarget(context, review);
  for (let page = 0; page < 2; page++) await subsequentPage(context, pr, review);
}

async function checkTarget(context, review) {
  const { repair, matches } = review.result;
  review.revalidate ??= await targetChanges(
    context.root,
    context.original.record,
    repair,
    context.state.targetRevision,
    matches
  );
}

function confirmationScope(review, index) {
  review.confirmations ??= new Map();
  if (!review.confirmations.has(index)) review.confirmations.set(index, {});
  return review.confirmations.get(index);
}

async function confirmEarlierPages({ provider, state }, review, earlier) {
  // Only pages collected on a previous pass need a fresh observation.
  const width = Math.max(32, Math.ceil(earlier / 8));
  for (let i = 0; i < earlier; i += width) {
    const entries = review.subsequent.slice(i, Math.min(i + width, earlier));
    const scope = confirmationScope(review, i);
    const live = await subsequentPulls(provider, entries, scope);
    live.forEach(({ checks, targetRevision }, index) => {
      requireThat(targetRevision === state.targetRevision, 'Target changed while reviewing repairs.');
      if (JSON.stringify(checks) !== JSON.stringify(entries[index].checks)) {
        finishReview(review);
        throw Error('Required checks changed on PR #' + entries[index].pr + '. Retry Close to review the new run.');
      }
    });
  }
}

async function discover(context, pr, review) {
  requireThat(!review.busy, 'Repair review already in progress. Retry Close.');
  review.busy = true;
  try {
    const earlier = review.subsequent.length;
    await reviewPages(context, pr, review);
    if (review.index < review.entries.length)
      throw Error(
        'Reviewed ' + review.index + ' of ' + review.entries.length + ' target commits. Retry Close to continue.'
      );
    await confirmEarlierPages(context, review, earlier);
    if (review.revalidate) await verifyCurrent(context, pr, review);
    return finishReview(review);
  } finally {
    review.busy = false;
  }
}

async function verifyCurrent(context, originalPR, review) {
  const entry = review.subsequent.at(-1);
  requireThat(entry?.sha === context.state.targetRevision, 'Missing verified PR for the current target tree.');
  const pr = await entryPull(context.api, entry);
  validatePull(pr, context.provider.config, entry, originalPR);
  const check = requiredSuccess(context.state.required, entry.checks, context.state.failed);
  const { repair, matches } = await compareDelivery(context, pr, check);
  const live = await laterChecks(context.provider, entry.pr, pr.head.sha, context.state, review);
  requireThat(
    JSON.stringify(live.checks) === JSON.stringify(entry.checks),
    'Target checks changed during repair verification.'
  );
  review.result.current = { ...repair, matches };
}

function finishReview(review) {
  const { result, subsequent, reason } = review;
  review.index = review.history.start ?? 0;
  review.result = undefined;
  review.revalidate = undefined;
  review.checkPages = undefined;
  review.confirmations = undefined;
  review.subsequent = [];
  review.reason = undefined;
  requireThat(result, reason ?? 'No later merged PR verified the failed required check.');
  return { ...result, subsequent };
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
  compareDigests(saved.repair, proof.repair);
  if (saved.current && proof.current) compareDigests(saved.current, proof.current);
}
function compareDigests(saved, proof) {
  for (const { shardJob, logSha256 } of retainedShards(saved)) {
    const current = proof.shards.find((job) => job.shardJob === shardJob);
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

  const original = await outcome(api, root, pr, state.failed, 'failure');
  verifyReceipt(service, flow, merged, original.record);
  const history = repairReview(service, provider, original.record, state);
  const review = reviewCursor(root, history, revision(merged.revision), workspace.preview);
  const result = await discover({ root, api, provider, state, original }, pr, review);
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
