import { git } from './common.mjs';
import { deliveryTarget } from './flow-block-data.mjs';
import { groupChildren } from './issue-group.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { readStackReport } from './stacked-master.mjs';

function completedWork(flow) {
  return flow.blocks
    .filter(({ kind }) => kind === 'work')
    .flatMap(({ attempts }) => attempts)
    .filter(
      ({ status, invalidatedAt, cancelledByEdit }) => status === 'completed' && !invalidatedAt && !cancelledByEdit
    );
}

function retainedIntegration(attempt, id) {
  try {
    return integratedChild(readStackReport(attempt), id)?.integration;
  } catch {
    return null;
  }
}

function integratedChild(report, id) {
  return report?.children.find((child) => child.id === id && child.status === 'integrated');
}

function stackedContribution(attempts, id, receipt) {
  const head = receipt.stackedVerification?.sourceHead ?? receipt.head;
  const attempt = attempts.findLast(
    ({ result }) => result?.stackedVerification && result.stackedVerification.head === head
  );
  if (!attempt?.result.stackedVerification.children.includes(id)) return null;
  return verifiedIntegration(attempt, id);
}

function verifiedIntegration(attempt, id) {
  const proof = attempt.result.stackedVerification;
  return proof.contributions?.[id] ?? retainedIntegration(attempt, id);
}

function committedRange({ base, head, uncommitted }) {
  return base && head && !uncommitted ? { base, revision: head } : null;
}

function sequentialContribution(attempts, id) {
  const attempt = attempts.findLast(({ sequentialChild }) => sequentialChild?.id === id);
  return attempt?.result ? committedRange(attempt.result) : null;
}

function activeMaster(flows, issue) {
  const masterId = flows.groups.masterId(issue.id);
  if (!masterId) return null;
  const master = flows.selected(masterId);
  return groupChildren(master).some(({ id }) => id === issue.id) ? master : null;
}

function mergedMasterContribution(flow, id, stacked) {
  const receipt = mergedDelivery(flow);
  if (!receipt?.revision) return null;
  const attempts = completedWork(flow);
  return stacked ? stackedContribution(attempts, id, receipt) : sequentialContribution(attempts, id);
}

function masterContribution(flows, issue) {
  const master = activeMaster(flows, issue);
  if (!master) return null;
  const flow = flows.read(master);
  const contribution = mergedMasterContribution(flow, issue.id, master.issue_group.stacked);
  return contribution && { ...contribution, deliveryRevision: mergedDelivery(flow).revision };
}

export function issueContribution(flows, issue) {
  const receipt = mergedDelivery(flows.read(issue));
  if (receipt?.revision) return { revision: receipt.revision };
  return masterContribution(flows, issue);
}

function currentDestination(root, flow) {
  const { branch, remote } = deliveryTarget(flow);
  if (!branch) return null;
  const ref = 'refs/heads/' + branch;
  git(root, 'check-ref-format', ref);
  if (!remote) return git(root, 'rev-parse', '--verify', ref);
  return remoteDestination(root, remote, ref);
}

function remoteDestination(root, remote, ref) {
  const revision = git(root, 'ls-remote', '--refs', '--', remote, ref).split('\t')[0];
  if (!revision) return null;
  try {
    git(root, 'cat-file', '-e', revision + '^{commit}');
  } catch {
    git(root, 'fetch', '--no-tags', '--no-write-fetch-head', '--', remote, revision);
  }
  return revision;
}

function sameContribution(root, target, base, revision) {
  git(root, 'merge-base', '--is-ancestor', base, revision);
  const targetTree = git(root, 'rev-parse', target + '^{tree}');
  if (git(root, 'rev-parse', base + '^{tree}') === git(root, 'rev-parse', revision + '^{tree}')) return false;
  // Reapply the contribution against the current tree without its ancestry.
  // Git ancestry survives a revert, so it cannot establish delivery by itself.
  const comparison = git(
    root,
    '-c',
    'user.name=Factory',
    '-c',
    'user.email=factory@localhost',
    'commit-tree',
    targetTree,
    '-p',
    base,
    '-m',
    'Check prerequisite contribution'
  );
  return git(root, 'merge-tree', '--write-tree', comparison, revision) === targetTree;
}

export function contributionDelivered(root, flow, contribution, knownTarget) {
  if (!contribution) return false;
  const { revision, base } = contribution;
  try {
    return destinationContains(root, knownTarget ?? currentDestination(root, flow), revision, base);
  } catch {
    return false;
  }
}

function destinationContains(root, target, revision, base) {
  return Boolean(target && sameContribution(root, target, base ?? revision + '^1', revision));
}
