import { readinessPoll } from './flow-merge-wait.mjs';
import { requireThat } from './common.mjs';
import { repairableBlocker, strategyDelay } from './strategy-repair.mjs';
import { observePRReview, requiredPRReview } from './flow-human-input.mjs';
import { ciSuiteNames } from '../verify-ci-suites.mjs';

const readinessQuery = `
  query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        headRefOid
        baseRefName
        baseRefOid
        baseRef { target { oid } }
        mergeable
        mergeStateStatus
        reviewDecision
        autoMergeRequest { enabledAt }
        mergeQueueEntry { id }
        commits(last: 1) {
          nodes {
            commit {
              statusCheckRollup {
                contexts(first: 100, after: $endCursor) {
                  pageInfo { hasNextPage endCursor }
                  nodes {
                    __typename
                    ... on CheckRun {
                      isRequired(pullRequestNumber: $number)
                      name status conclusion detailsUrl startedAt completedAt
                      checkSuite {
                        status
                        app { slug }
                        workflowRun { runAttempt createdAt workflow { name } }
                      }
                    }
                    ... on StatusContext {
                      isRequired(pullRequestNumber: $number)
                      context state targetUrl createdAt
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

const mergeStateErrors = new Map([
  [
    'BEHIND',
    () =>
      repairableBlocker(
        'target-outdated',
        'GitHub requires the PR to be up to date. Fetch and merge the latest target branch.'
      ),
  ],
  [
    'DIRTY',
    () => repairableBlocker('target-conflict', 'The PR conflicts with the target. Resolve the merge conflicts.'),
  ],
  ['UNKNOWN', () => pendingMergeability('GitHub is still calculating PR merge readiness.')],
]);

function repositoryMatches(pr, repository) {
  return [pr.base?.repo?.full_name, pr.head?.repo?.full_name].every((name) => name === repository);
}

function assertIdentity(pr, config, branch, head) {
  requireThat(repositoryMatches(pr, config.repository), 'The PR belongs to a different repository.');
  requireThat(pr.base.ref === config.target, 'The PR target changed. No handoff or merge was recorded.');
  requireThat(
    pr.head.ref === branch && pr.head.sha === head,
    'The PR branch, target or candidate changed. No handoff or merge was recorded.'
  );
}

function assertMergeability(pr) {
  if (pr.merged_at) return;
  if (pr.mergeable === false)
    throw repairableBlocker(
      'target-conflict',
      'The issue PR conflicts with the target. Fetch and merge the target, resolving conflicts.'
    );
  if (pr.mergeable === null) throw pendingMergeability('GitHub is still calculating PR mergeability.');
}

function assertState(pr) {
  requireThat(pr.state === 'open' || pr.merged_at, 'The issue PR was closed without merging.');
  if (pr.draft)
    throw repairableBlocker('pr-draft', 'The issue PR must be non-draft. Complete the work and mark it ready.');
  assertMergeability(pr);
  requireThat(!pr.auto_merge, 'Disable auto-merge before Full Stop handoff.');
}

async function readReadinessPages(provider, number) {
  const [owner, name] = provider.config.repository.split('/');
  return JSON.parse(
    await provider.gh([
      'api',
      'graphql',
      '-f',
      'query=' + readinessQuery,
      '-f',
      'owner=' + owner,
      '-f',
      'name=' + name,
      '-F',
      'number=' + number,
      '--paginate',
      '--slurp',
    ])
  );
}

function checkedObservation(observation, head, target) {
  requireThat(observation?.baseRefOid, 'The GitHub PR readiness observation is missing.');
  requireThat(
    observation.headRefOid === head && observation.baseRefName === target,
    'The PR head or target changed while checking readiness. Refresh before merging.'
  );
  requireThat(!observation.autoMergeRequest, 'Remove this PR from auto-merge before handoff.');
  requireThat(!observation.mergeQueueEntry, 'Remove this PR from the merge queue before handoff.');
  return observation;
}

function assertBlockedPR(view, checks, waitForChecks) {
  if (view.reviewDecision === 'CHANGES_REQUESTED')
    throw repairableBlocker(
      'review-findings',
      'Address the actual requested review changes on this PR, preserving any human decision that cannot be resolved technically.'
    );
  if (view.reviewDecision === 'REVIEW_REQUIRED') throw requiredPRReview();
  const required = checks.filter((check) => check.isRequired);
  assertPassingChecks(required);
  if (!waitForChecks)
    throw Error('GitHub reports that this PR is blocked. Open the PR to see the outstanding merge requirements.');
  if (!required.length) throw pendingReadiness('Waiting for required GitHub checks to appear.');
  throw pendingMergeability('Required checks passed. Waiting for GitHub to clear the merge block.');
}

export function checkIdentity(check) {
  const source = check.checkSuite ? checkSuiteSource(check.checkSuite) : legacyCheckSource(check);
  return [check.__typename, check.name ?? check.context, source].join(':');
}

function checkSuiteSource({ workflowRun, app }) {
  return [workflowRun?.workflow?.name, app?.slug].join(':');
}

function legacyCheckSource({ workflowName, app }) {
  return workflowName ?? app?.slug;
}

function checkTime(check) {
  return Date.parse(check.startedAt ?? check.createdAt ?? '1970-01-01');
}

function isNewer(check, previous) {
  if (!previous) return true;
  return checkTime(check) >= checkTime(previous);
}

export function latestChecks(checks) {
  const latest = new Map();
  for (const check of checks) {
    const key = checkIdentity(check);
    if (isNewer(check, latest.get(key))) latest.set(key, check);
  }
  return [...latest.values()];
}

function pendingCheck(check) {
  return check.__typename === 'StatusContext'
    ? ['PENDING', 'EXPECTED'].includes(check.state)
    : check.status !== 'COMPLETED';
}

function failedCheck(check) {
  if (pendingCheck(check)) return false;
  return check.__typename === 'StatusContext'
    ? check.state !== 'SUCCESS'
    : !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(check.conclusion);
}

function describeCheck(check) {
  const name = check.name ?? check.context;
  return name + ': ' + [check.detailsUrl, check.targetUrl, check.conclusion, check.state].find(Boolean);
}

export function assertChecks(checks) {
  if (!checks.length) throw pendingReadiness('Required PR checks have not appeared yet.');
  assertPassingChecks(checks);
}

async function checkHandoffReview(pr, view, canBypassReview) {
  if (view.reviewDecision === 'CHANGES_REQUESTED')
    throw repairableBlocker('review-findings', 'Address the requested review changes before handoff.');
  if (pr.merged_at || view.reviewDecision !== 'REVIEW_REQUIRED') return false;
  requireThat(await canBypassReview(), 'The PR is waiting for required human review.');
  return true;
}

async function assertHandoffReadiness(pr, view, checks, canBypassReview) {
  const reviewBypass = await checkHandoffReview(pr, view, canBypassReview);
  assertChecks(checks);
  const allowed = reviewBypass ? ['CLEAN', 'BLOCKED'] : ['CLEAN'];
  if (pr.merged_at || allowed.includes(view.mergeStateStatus)) return;
  throw repairableBlocker(
    'target-outdated',
    'GitHub reports unfinished checks, conflicts or an out-of-date branch. Fetch and merge the latest target branch.'
  );
}

function assertPassingChecks(checks) {
  const failed = checks.filter(failedCheck);
  if (failed.length) throw failedChecksError(failed);
  const pending = checks.filter(pendingCheck);
  if (pending.length)
    throw pendingReadiness('PR checks are pending: ' + pending.map((check) => check.name ?? check.context).join(', '));
}

function failedChecksError(checks) {
  return Object.assign(
    repairableBlocker(
      'ci-failure',
      'PR checks are pending or failed. Failed checks: ' + checks.map(describeCheck).join(', ')
    ),
    {
      githubChecks: checks.map((check) => ({
        name: check.name ?? check.context,
        url: check.detailsUrl ?? check.targetUrl,
      })),
    }
  );
}

function assertRequiredChecks(checks) {
  assertPassingChecks(checks.filter((check) => check.isRequired));
}

function pendingReadiness(message) {
  return Object.assign(Error(message), { code: 'STRATEGY_PENDING' });
}

function pendingMergeability(message) {
  return Object.assign(pendingReadiness(message), { mergeabilityPending: true });
}

function observedMergeState(view) {
  if (view.mergeable === 'CONFLICTING' || view.mergeStateStatus === 'DIRTY') return 'DIRTY';
  return destinationAdvanced(view) ? 'BEHIND' : view.mergeStateStatus;
}

function destinationAdvanced({ baseRef, baseRefOid }) {
  const tip = baseRef?.target?.oid ?? baseRefOid;
  return tip !== baseRefOid;
}

function assertMergeState(view, checks, waitForChecks) {
  const state = observedMergeState(view);
  if (['CLEAN', 'HAS_HOOKS', 'UNSTABLE'].includes(state)) return assertRequiredChecks(checks);
  if (state === 'BLOCKED') assertBlockedPR(view, checks, waitForChecks);
  const blocker = mergeStateErrors.get(state);
  throw blocker ? blocker() : Error('GitHub has not reported this PR ready to merge.');
}

function readinessResult(pr, head, target, checks) {
  const result = { number: pr.number, url: pr.html_url, head, target, checks };
  if (pr.merged_at) {
    requireThat(pr.merge_commit_sha, 'The merged PR has no confirmed merge revision.');
    Object.assign(result, {
      merged: true,
      merge: { url: pr.html_url, revision: pr.merge_commit_sha, branch: pr.base.ref, mergedAt: pr.merged_at },
    });
  }
  return result;
}

function assertMergeReadiness(live, checks, head, waitForChecks, expected) {
  try {
    assertMergeState(live, checks, waitForChecks);
    assertBatchCheck(expected, checks);
  } catch (error) {
    error.observedChecks = checks;
    if (error.code === 'STRATEGY_PENDING' && waitForChecks) throw pendingVerification(error, checks, head, expected);
    throw error;
  }
}

function pendingVerification(error, checks, head, expected) {
  error.pendingNames = checks
    .filter(pendingCheck)
    .map((check) => check.name ?? check.context)
    .filter(Boolean);
  error.ciProgress = verificationProgress(checks, head);
  if (!canRepairPendingVerification(error, expected)) return error;
  const failed = checks.filter(isFailedVerificationJob);
  if (!failed.length) return error;
  return Object.assign(failedChecksError(failed), {
    earlyVerificationFailure: true,
    observedChecks: checks,
    pendingChecks: error,
  });
}

function canRepairPendingVerification(error, expected = { workflow: 'Verify' }) {
  return !error.mergeabilityPending && expected.workflow === 'Verify';
}

function verificationProgress(checks, head) {
  return {
    head,
    completedSuites: completedVerificationSuites(checks),
    earlyChecksRunning: checks.some(
      (check) => check.name === 'Early checks' && check.status === 'IN_PROGRESS' && isVerifySuite(check)
    ),
  };
}

function isFailedVerificationJob(check) {
  return [
    ciSuiteNames.has(check.name),
    check.status === 'COMPLETED',
    ['FAILURE', 'TIMED_OUT'].includes(check.conclusion),
    check.detailsUrl,
    isVerifySuite(check),
  ].every(Boolean);
}

function completedVerificationSuites(checks) {
  return checks
    .filter((check) => ciSuiteNames.has(check.name) && check.status === 'COMPLETED')
    .filter((check) => ['SUCCESS', 'FAILURE', 'TIMED_OUT'].includes(check.conclusion))
    .filter(isVerifySuite)
    .map(({ name }) => name);
}

function isVerifySuite(check) {
  return check.checkSuite && checkSuiteSource(check.checkSuite) === 'Verify:github-actions';
}

export async function inspectReadiness(provider, pr, branch, head, canBypassHandoffReview, waitForChecks = false) {
  assertIdentity(pr, provider.config, branch, head);
  assertState(pr);
  const { live, checks } = await observeReadiness(provider, pr.number, head);
  if (canBypassHandoffReview) await assertHandoffReadiness(pr, live, checks, canBypassHandoffReview);
  else if (!pr.merged_at) assertMergeReadiness(live, checks, head, waitForChecks, provider.config.batchCheck);
  return readinessResult(pr, head, live.baseRefOid, checks);
}

function assertBatchCheck(expected, checks) {
  if (!expected) return;
  const check = checks.find((entry) => matchesBatchCheck(entry, expected));
  if (!check) throw pendingReadiness('Waiting for required ' + expected.name + ' on the batch PR.');
  if (wrongBatchConclusion(check))
    throw repairableBlocker('ci-failure', expected.name + ' did not finish with a successful result.');
  assertPassingChecks([check]);
}

function matchesBatchCheck(entry, expected) {
  return (
    entry.isRequired &&
    entry.name === expected.name &&
    entry.checkSuite &&
    checkSuiteSource(entry.checkSuite) === expected.workflow + ':github-actions'
  );
}

function wrongBatchConclusion(check) {
  return !pendingCheck(check) && check.conclusion !== 'SUCCESS';
}

export async function inspectRequiredPRChecks(provider, number, head, verifyRepair) {
  const { live, checks } = await observeReadiness(provider, number, head);
  const targetRevision = live.baseRef?.target?.oid;
  requireThat(targetRevision, 'GitHub did not resolve the current target branch for the merged PR.');
  const required = checks.filter((check) => check.isRequired);
  const failed = required.filter(failedCheck);
  if (repairableFailure(failed, verifyRepair)) {
    assertPassingChecks(required.filter((check) => check !== failed[0]));
    const requiredRepair = await verifyRepair({ targetRevision, required, failed: failed[0] });
    requireThat(requiredRepair?.matches?.length, 'Failed checks have no verified repair.');
    return { targetRevision, checks, requiredRepair };
  }
  assertPassingChecks(required);
  return { targetRevision, checks };
}

function repairableFailure(failed, verifyRepair) {
  return verifyRepair && failed.length === 1 && failed[0].conclusion === 'FAILURE' && failed[0].detailsUrl;
}

async function observeReadiness(provider, number, head) {
  const pages = await readReadinessPages(provider, number);
  const observations = pages.map(({ data }) =>
    checkedObservation(data?.repository?.pullRequest, head, provider.config.target)
  );
  const live = observations.at(-1);
  requireThat(live, 'The GitHub PR readiness observation is missing.');
  observePRReview(provider.reviewRoot, provider.config.repository, number, live.reviewDecision, live.headRefOid);
  return { live, checks: latestChecks(observations.flatMap(observedChecks)) };
}

function observedChecks(observation) {
  return observation.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? [];
}

function pendingObservation(error, deadline) {
  return error.code === 'STRATEGY_PENDING' && Date.now() < deadline;
}

export async function waitStrategyReadiness(service, record, observe) {
  const deadline = readinessDeadline(service);
  const poll = readinessPoll(5000);
  for (;;) {
    try {
      return await observe();
    } catch (error) {
      await strategyDelay(service, record, readinessDelay(error, deadline, poll));
    }
  }
}

function readinessDeadline(service) {
  return Date.now() + (service.strategyReadinessTimeout ?? 15 * 60 * 1000);
}

function readinessDelay(error, deadline, poll) {
  if (error.code === 'GITHUB_QUOTA') return Math.max(1, error.retryAt - Date.now());
  if (!pendingObservation(error, deadline)) throw error;
  return Math.min(poll(error), deadline - Date.now());
}
