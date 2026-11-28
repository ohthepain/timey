import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { requireThat } from './common.mjs';
import { readSnapshot, snapshotIssueIndex } from './stores/snapshots.mjs';
import { listStoredIssues } from './issue-report-storage.mjs';

export function groupChildScopes({ issue_group: { childScopes, children = [] } = {} }) {
  return childScopes ?? children;
}

export function groupChildren(master) {
  const children = groupChildScopes(master);
  if (!master.memberships) return children.filter((child) => !child.detachedAt);
  const byId = new Map(children.map((child) => [child.id, child]));
  return master.memberships.map(({ targetIssueId }) => {
    const child = byId.get(targetIssueId);
    requireThat(child, 'The membership annotation has no saved sub-issue scope.');
    return child;
  });
}

export function wasDetachedByMasterRun(child) {
  return Boolean(child.detachedAt && child.detach?.actor?.kind === 'issue');
}

function legacyGroupOwner(issue, childId, closedState) {
  if (issue.memberships || inactiveMaster(issue, closedState)) return false;
  return groupChildren(issue).some(({ id }) => id === childId);
}

function inactiveMaster(issue, closedState) {
  return (issue.closure || issue.state === closedState) && issue.closure?.reason !== 'fixed';
}

export function groupMaster(issues, id, closedState = 'closed') {
  const membership = issues.find((issue) => issue.id === id)?.membership;
  if (membership) return issues.find((issue) => issue.id === membership.issueId);
  const masters = issues.filter((issue) => legacyGroupOwner(issue, id, closedState));
  requireThat(masters.length <= 1, 'This sub-issue belongs to more than one master. Reconcile the issue reports.');
  return masters[0];
}

export function storedGroups(root, location) {
  return listStoredIssues(root, location).flatMap((path) => {
    const content = readFileSync(path, 'utf8');
    const header = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
    return /^issue_group:/m.test(header ?? '') ? [parse(header)] : [];
  });
}

function legacyGroups(root, stored) {
  return [...storedGroups(root, 'open'), ...storedGroups(root, 'closed')].filter(
    (issue) => stored.get(issue.id)?.memberships === undefined
  );
}

export function requireIndependentIssue(root, id) {
  const stored = snapshotIssueIndex(readSnapshot(root));
  const membership = stored.get(id)?.catalog?.membership;
  requireThat(!membership, `This issue is a sub-issue of ${membership?.issueId}. Work on the master instead.`);
  const master = groupMaster(legacyGroups(root, stored), id);
  requireThat(!master, `This issue is a sub-issue of ${master?.title}. Work on the master instead.`);
}
