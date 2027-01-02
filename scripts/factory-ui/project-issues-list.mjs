import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readFactoryRegistry } from '../factory-ledger.mjs';
import { digest } from './common.mjs';
import { issueDecisionSettings } from './data.mjs';
import { readImplementationOrder } from './implementation-order.mjs';
import { readIssueFolders } from './issue-folders.mjs';
import { issueHasActiveWork } from './issue-cleanup.mjs';
import { groupChildren, groupMaster } from './issue-group.mjs';
import { queueIssueNumbers } from './issue-numbers.mjs';
import { strategyDisplay } from './issue-strategy.mjs';
import { lifecycleView } from './lifecycle-store.mjs';
import { priorityView, readPriorities } from './priorities.mjs';
import { queueHumanInputReader } from './queue-human-input.mjs';
import { queueSortValues } from './queue-sort.mjs';

function projectIssueReports(workflow, aliases) {
  const issues = workflow.issues().map((issue) => ({
    ...issue,
    state: aliases[issue.state] ?? issue.state,
  }));
  const numbers = queueIssueNumbers(
    workflow.service.root,
    issues.map(({ id }) => id)
  );
  for (const issue of issues) issue.issueNumber ??= numbers[issue.id];
  return issues;
}

function listSortContext(service, issues, lifecycle, sortByHumanInput) {
  const actions = readFactoryRegistry(service.root)?.actions ?? [];
  const approvals = new Set([...service.permissionRequests().values()].map(({ params }) => params.threadId));
  const runs = service.store.runs.map(({ id, issueId, actionId, threadId, created, updated, events }) => ({
    issueId,
    actionId,
    created,
    updated,
    events,
    connected: service.store.connected.has(id),
    approvals: approvals.has(threadId) ? [true] : [],
  }));
  const candidates = issues.filter(
    (issue) =>
      issue.location === 'open' &&
      (issue.human_input ||
        issue.human_checks ||
        lifecycle.some(({ role, state }) => role === 'ready-to-close' && state === issue.state))
  );
  const candidateIds = new Set(sortByHumanInput ? candidates.map(({ id }) => id) : []);
  const queue = { root: service.root, lifecycle, actions, runs };
  const humanInput = queueHumanInputReader({ ...queue, issues: candidates });
  return (issue) =>
    queueSortValues(queue, {
      ...issue,
      lifecycle: lifecycleView(service, issue),
      humanInputView: candidateIds.has(issue.id)
        ? humanInput({
            ...issue,
            issueDelivery: service.deliveries.inspect(issue.id),
          })
        : undefined,
    });
}

function listIssueRow(service, issue, { lifecycle, closedState, sort, masters, ranks }) {
  const { id, title, issueNumber, state, folderId, priorityInfo, storeId, artifactStoreId } = issue;
  return {
    id,
    title,
    issueNumber,
    state,
    reportBasis: issue.reportBasis,
    stage: lifecycle.find((stage) => stage.state === state)?.name ?? state,
    strategy: { status: strategyDisplay(service, service.lifecycleRuns[id], issue).status },
    folderId,
    priorityInfo: { id: priorityInfo.id, name: priorityInfo.name },
    storeId,
    artifactStoreId,
    implementationOrder: ranks.get(id),
    queueSort: sort(issue),
    masterId: groupMaster(masters, id, closedState)?.id,
    isMaster: Boolean(issue.issue_group),
  };
}

export function projectIssueReportMatches(issues, search) {
  if (!search) return {};
  const query = search.toLowerCase();
  return {
    reportMatches: issues.filter(({ content }) => content.toLowerCase().includes(query)).map(({ id }) => id),
  };
}

function startableRoute(issue, row, flow) {
  const emptyGroup = issue.issue_group && !groupChildren(issue).length;
  return ![row.masterId, flow.routeStarted, flow.bossBatch, emptyGroup, issue.github_issue?.state === 'closed'].some(
    Boolean
  );
}

function unavailable(workflow, issue, flow) {
  const playing = ['playing', 'waiting'].includes(workflow.autoplay.get(issue.id)?.mode);
  if ([flow.routeLocked, workflow.discards.has(issue.id), playing].some(Boolean)) return true;
  return issueHasActiveWork(workflow.service, issue.id, flow);
}

function listActions(workflow, issue, row, flow) {
  if (unavailable(workflow, issue, flow)) return [];
  const pending = issue.state === 'needs-approval';
  const actions = pending ? ['approve-issue'] : [];
  if (startableRoute(issue, row, flow)) actions.push('play');
  return actions;
}

function projectActions(workflow) {
  const { service } = workflow;
  const editable = service.reviewMode !== 'preview' && (service.serverControl?.phase() ?? 'idle') === 'idle';
  return (issue, row, flow = { revision: 0, blocks: [] }, resolved) => {
    const busy = ![undefined, 'approval'].includes(row.activity?.code);
    const disabled = [!editable, busy, resolved, issue.closed, issue.location !== 'open'].some(Boolean);
    return { actions: disabled ? [] : listActions(workflow, issue, row, flow), revision: flow.revision };
  };
}

export function projectIssuesList(service, workflow, { search, sortByHumanInput }) {
  const { root } = service;
  const sharedQueueWarning = workflow.refreshSharedQueue();
  const { lifecycle, lifecycleAliases } = issueDecisionSettings(root);
  const closedState = lifecycle.find(({ role }) => role === 'closed')?.state;
  const issues = projectIssueReports(workflow, lifecycleAliases);
  const open = issues.filter(({ location }) => location === 'open');
  const closed = issues.filter(({ location }) => location === 'closed');
  const priorities = readPriorities(readFileSync(join(root, '.issues/triage-labels.md'), 'utf8'));
  for (const issue of issues) {
    issue.priorityInfo = priorityView(issue, priorities);
    if (issue.state === 'needs-approval') issue.reportBasis = digest(issue.content);
  }
  const { folders } = readIssueFolders(root, issues);
  const implementationOrder = readImplementationOrder(root, open);
  const implementationOrderBasis = digest(
    JSON.stringify({ issueIds: open.map(({ id }) => id).sort(), order: implementationOrder })
  );
  const ranks = new Map([
    ...implementationOrder.map((id, index) => [id, index]),
    ...readImplementationOrder(root, closed).map((id, index) => [id, index]),
  ]);
  const sort = listSortContext(service, issues, lifecycle, sortByHumanInput);
  const masters = issues.filter(({ issue_group }) => issue_group);
  return workflow.badgedList(
    {
      sharedQueueWarning,
      lifecycle: lifecycle.map(({ name, role, state }) => ({ name, role, state })),
      implementationOrder,
      implementationOrderBasis,
      issueFolders: folders.map(({ id, name }) => ({ id, name })),
      priorities: priorities.map(({ id, name }) => ({ id, name })),
      issues: issues.map((issue) => listIssueRow(service, issue, { lifecycle, closedState, sort, masters, ranks })),
      ...projectIssueReportMatches(issues, search),
    },
    issues,
    projectActions(workflow)
  );
}
