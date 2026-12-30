import { bossRunKey } from './boss-run-queue.mjs';
import { blockDefinitionId, deliveryTarget, latestCurrentAttempt } from './flow-block-data.mjs';
import { publicationFacts } from './stores/providers/activity-records.mjs';
import { groupReportMetadata } from './issue-group-metadata.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { readProjectGitSettings } from './project-git-settings.mjs';
import { sameOwner } from './stores/coordination.mjs';

function matchesTarget(flow, scope) {
  const { branch, remote, repository = scope.repository } = deliveryTarget(flow);
  return branch === scope.branch && remote === scope.remote && repository.toLowerCase() === scope.repository;
}
function completedWork(flow, scope) {
  if (!flow?.target) return;
  if ([mergedDelivery(flow), !matchesTarget(flow, scope)].some(Boolean)) return;
  return finishedAttempt(flow);
}
function finishedAttempt(flow) {
  const work = flow.blocks.findLast(({ kind }) => kind === 'work');
  const attempt = work && latestCurrentAttempt(work);
  if (attempt?.status === 'completed') return attempt;
}

function registrationState(flow, metadata, attempt = {}) {
  const merge = flow.blocks.find(({ kind }) => kind === 'merge');
  if ([metadata.issue_group, flow.sourceUnavailable, !merge].some(Boolean)) return 'solo';
  if (blockDefinitionId(merge) !== 'merge') return 'solo';
  if (attempt.status === 'running') return 'registration';
  return 'unknown';
}

function ownershipReason({ owner } = {}, claim = {}, attempt = {}) {
  if ([owner, !sameOwner(owner, claim)].every(Boolean)) return 'ownership';
  if (['uncertain', 'running'].includes(attempt.status) && claim.attemptId !== attempt.id) return 'ownership';
}
function runState({ dependencies = [], state } = {}, attempt = {}, paused) {
  if ([paused, ['stopped', 'stopping'].includes(attempt.status)].some(Boolean)) return 'paused';
  if (dependencies === null) return 'unknown';
  return queueWait(dependencies, state);
}
function queueWait(dependencies, state) {
  if (dependencies.length) return 'dependency';
  if (state === 'queued') return 'run';
}

function publicationReason(flow, report, attempt = {}) {
  const { result = {} } = attempt;
  const { hasPullRequest, waitingReview } = flow.publication ?? publicationFacts(flow);
  if ([hasPullRequest, result.pr].some(Boolean)) return 'existing';
  const metadata = groupReportMetadata(report);
  if ([metadata.state === 'needs-approval', waitingReview].some(Boolean)) return 'approval';
  return registrationState(flow, metadata, attempt);
}
function observationReason({ flow, report }, run, claim, paused) {
  const publish = flow.blocks.find(({ kind }) => kind === 'publish');
  const attempt = latestCurrentAttempt(publish ?? { attempts: [] });

  return (
    ownershipReason(run, claim, attempt) ?? runState(run, attempt, paused) ?? publicationReason(flow, report, attempt)
  );
}

function userPaused(flows, id) {
  return flows?.autoplay?.get(id)?.userPaused;
}
function observations({ issues, claims }, runs, scope, flows) {
  const owners = new Map(claims.map((owner) => [owner.issueId, owner]));
  const tickets = new Map(runs.map((run) => [run.issueId, run]));
  const rows = [];
  for (const issue of issues) {
    const work = completedWork(issue.flow, scope);
    if (!work) continue;
    const id = issue.id;
    const reason = observationReason(issue, tickets.get(id), owners.get(id), userPaused(flows, id));
    const completedAt = Number.isFinite(Date.parse(work.endedAt)) ? new Date(work.endedAt).toISOString() : null;
    rows.push({ issue: id, reason, completedAt });
  }
  return rows;
}

async function openActivity(view) {
  const issues = await view.listCatalogReports({ location: 'open' });
  const flows = await view.records.activityRecords(issues.map(({ id }) => 'flows/' + id));
  return issues.map(({ id, report }, index) => ({ id, report, flow: flows[index]?.value }));
}

function queueState(view) {
  const issues = view.listCatalogReports ? openActivity(view) : view.listIssues({ location: 'open' });
  return Promise.all([issues, view.displayClaims(), view.coordination.get(bossRunKey)]);
}

function readQueue(project) {
  return project.pinnedRead ? project.pinnedRead(queueState) : queueState(project);
}

export async function completedCandidates({ root, projectStores, flows }, { repository, branch }) {
  try {
    const config = readProjectGitSettings(root);
    if (config?.repository.toLowerCase() !== repository.toLowerCase()) return null;
    const [issues, claims, run] = await readQueue(projectStores);
    return observations(
      { issues, claims },
      run?.value.entries ?? [],
      { repository: repository.toLowerCase(), branch, remote: config.remote },
      flows
    );
  } catch {
    return null;
  }
}
