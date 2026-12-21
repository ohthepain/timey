import { readSnapshot } from './stores/snapshots.mjs';
import { registeredProjectStores } from './stores/report-access.mjs';
import { clarificationLifecycle } from './clarify-policy.mjs';
import { validateAssembledStart } from '../issue-delivery-records.mjs';
import { readPriorities, priorityView } from './priorities.mjs';
import { closureReasons } from './closure-reasons.mjs';
import { issueInputs } from '../factory-inputs.mjs';
import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { factory } from '../factory-ledger.mjs';
import { digest, git, requireThat } from './common.mjs';
import { readImplementationOrder } from './implementation-order.mjs';
import { queueReportPaths, sharedIssueQueueEnabled } from './shared-issue-config.mjs';
import { queueIssueNumbers } from './issue-numbers.mjs';
import { listStoredIssues } from './issue-report-storage.mjs';
import { readIssueFolders } from './issue-folders.mjs';
import { FileReadCache } from './file-read-cache.mjs';

const names = {
  'ready-for-grilling': 'Clarify',
  'ready-for-repro': 'Investigate',
  'ready-to-prototype': 'Prototype',
  'ready-to-fix': 'Implement',
  'ready-to-verify': 'Verify',
  'ready-for-commit': 'Commit',
  'ready-to-close': 'Final review',
  closed: 'Closed',
};
const stages = new FileReadCache(
  (content) =>
    content
      .split('\n')
      .map((line) => line.split('|').map((x) => x.replaceAll('`', '').trim()))
      .filter((c) => names[c[1]] || c[1] === 'custom')
      .map((c) => ({ role: c[1], state: c[2], next: c[3], exit: c[4], name: names[c[1]] || c[2] })),
  1024 * 1024
);

function lifecycle(root) {
  return stages.read(join(root, '.issues/triage-labels.md'));
}
export function closedIssueState(root) {
  return existsSync(join(root, '.issues/triage-labels.md'))
    ? lifecycle(root).find((stage) => stage.role === 'closed')?.state
    : 'closed';
}
function references(content, heading, ids) {
  const section = content.match(new RegExp(`^## ${heading}\\s*\\n([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, 'm'))?.[1] || '';
  return ids.filter((id) => section.includes(id));
}
export const issueDependencies = (content, ids) => references(content, 'Blocked by', ids);
function relationships(report, ids) {
  return {
    parent: references(report.content, 'Parent', ids),
    depends: issueDependencies(report.content, ids),
    related: references(report.content, 'Related(?: issues)?', ids),
  };
}
function issueHome(home = {}, issueNumber) {
  return {
    issueNumber: home.number ?? issueNumber,
    storeId: home.storeId,
    artifactStoreId: home.artifactStoreId,
  };
}
export function issueDecisionSettings(root) {
  const projected = clarificationLifecycle(root, lifecycle(root));
  return {
    lifecycle: projected.stages,
    lifecycleAliases: projected.aliases,
    closureReasons: closureReasons(readFileSync(join(root, '.issues/triage-labels.md'), 'utf8')),
  };
}

export function readQueue(project, { location = 'open', issueId } = {}) {
  const root = realpathSync(project);
  const inspection = factory(root).inspect({ location, issueId });
  const snapshot = registeredProjectStores(root) ? readSnapshot(root) : null;
  const homes = new Map((snapshot?.issues || []).map((issue) => [issue.id, issue]));
  if (snapshot) inspection.reports = inspection.reports.filter((report) => homes.has(report.metadata.id));
  const priorities = readPriorities(readFileSync(join(root, '.issues/triage-labels.md'), 'utf8'));
  const settings = issueDecisionSettings(root);
  const { lifecycle: stages, lifecycleAliases } = settings;
  const ids = inspection.reports.map((r) => r.metadata.id);
  const issueNumbers = queueIssueNumbers(root, ids);
  const linkIds = [
    ...new Set([
      ...ids,
      ...['open', 'closed', 'archive']
        .filter((other) => other !== location || issueId)
        .flatMap((other) => listStoredIssues(root, other).map((path) => basename(path, '.md'))),
    ]),
  ];
  const issues = inspection.reports.map((report) => ({
    ...report.metadata,
    reportLocation: location === 'open' ? undefined : location,
    ...issueHome(homes.get(report.metadata.id), issueNumbers[report.metadata.id]),
    ...(lifecycleAliases[report.metadata.state]
      ? { state: lifecycleAliases[report.metadata.state], saved_state: report.metadata.state }
      : {}),
    priorityInfo: priorityView(report.metadata, priorities),
    content: report.content,
    links: relationships(report, linkIds),
    stage:
      stages.find((s) => s.state === (lifecycleAliases[report.metadata.state] || report.metadata.state))?.name ||
      report.metadata.state,
  }));
  const issueFolders = readIssueFolders(root, issues);
  const order = readImplementationOrder(root, issues),
    ranks = new Map(order.map((id, index) => [id, index]));
  for (const issue of issues) issue.implementationOrder = ranks.get(issue.id);
  const orderBasis = digest(JSON.stringify({ issueIds: ids.slice().sort(), order }));
  return {
    root,
    head: inspection.snapshot.head,
    snapshot: inspection.snapshot,
    ...settings,
    priorities,
    implementationOrder: order,
    implementationOrderBasis: orderBasis,
    issueFolders: issueFolders.folders,
    issueFolderBasis: issueFolders.basis,
    issues,
    actions: inspection.registry?.actions || [],
    registryPresent: inspection.registry !== null,
    sourceClean: !git(
      root,
      'status',
      '--porcelain',
      '--untracked-files=all',
      ...(sharedIssueQueueEnabled(root) ? ['--', '.', ...queueReportPaths(true)] : [])
    ),
  };
}
export function currentAction(project, id) {
  const queue = readQueue(project),
    action = queue.actions.find((a) => a.id === id);
  requireThat(action, 'This saved action no longer exists. Refresh the queue.');
  return { queue, action };
}
export function actionFingerprint(queue, action) {
  const files = ['triage-labels.md', 'preferences.json'];
  return digest(
    JSON.stringify({
      snapshot: scopedActionBasis(queue, action),
      action,
      policy: files.map((f) =>
        existsSync(join(queue.root, '.issues', f)) ? readFileSync(join(queue.root, '.issues', f), 'utf8') : null
      ),
    })
  );
}
export function describeLaunch(queue, action) {
  return launchProblem(queue, action)?.message || null;
}
export function launchProblem(queue, action) {
  if (queue.issues.some((issue) => issue.state === 'needs-approval' && action.issues.includes(issue.id)))
    return { code: 'needs-approval', message: 'Approve this issue before starting work.' };
  if (!queue.registryPresent)
    return {
      code: 'registry-missing',
      message: 'The dispatch registry is missing. Reconcile it in the coordinator chat.',
    };
  if (action.status !== 'recommended')
    return { code: 'already-started', message: `This action is ${action.status}; do not launch it again.` };
  if (
    queue.actions.some(
      (a) =>
        a.id !== action.id &&
        ['reserved', 'setup', 'running', 'blocked', 'completed'].includes(a.status) &&
        a.issues.some((id) => action.issues.includes(id))
    )
  )
    return { code: 'issue-claimed', message: 'Issue already claimed by another saved action.' };
  if (
    action.start?.purpose === 'approved-plan-repair' ||
    action.dependencies.some((id) => queue.actions.find((a) => a.id === id)?.status === 'assembled')
  ) {
    try {
      validateAssembledStart(queue.root, action, { actions: queue.actions });
    } catch (error) {
      return { code: 'assembled-start', message: error.message };
    }
  }
  return launchFreshness(queue, action);
}
function launchFreshness(queue, action) {
  if (!queue.sourceClean)
    return {
      code: 'uncommitted-changes',
      message: 'The project has uncommitted changes. Preserve them before launching.',
    };
  if (
    action.scope_basis
      ? action.scope_basis !== scopedActionBasis(queue, action)
      : JSON.stringify(action.basis) !== JSON.stringify(queue.snapshot)
  )
    return {
      code: 'stale-recommendation',
      message:
        'The starting source changed. Continue will refresh this issue’s existing assignment under its approved plan.',
    };
  return null;
}

function scopedActionBasis(queue, action) {
  return issueInputs(
    queue.root,
    queue.snapshot,
    queue.issues,
    queue.actions.filter(
      (a) => a.id !== action.id && (a.status !== 'recommended' || action.dependencies.includes(a.id))
    ),
    action.issues,
    action.dependencies
  );
}
