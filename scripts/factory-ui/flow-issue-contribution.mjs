import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cleanEnvironment, git } from './common.mjs';
import { diagnosticContext, observeActivity } from './diagnostic-activity.mjs';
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

function masterContribution(flows, issue, master) {
  const flow = flows.read(master);
  const contribution = mergedMasterContribution(flow, issue.id, master.issue_group.stacked);
  return contribution && { ...contribution, deliveryRevision: mergedDelivery(flow).revision };
}

export async function issueContribution(flows, issue, flow, knownTarget) {
  const source = flows.read(issue);
  const receipt = mergedDelivery(source);
  if (receipt?.revision) return { revision: receipt.revision };
  const master = activeMaster(flows, issue);
  if (master) return masterContribution(flows, issue, master);
  return directContribution(flows.service.root, standaloneWork(source, receipt), flow, knownTarget);
}

function standaloneWork(source, receipt) {
  if ([receipt, source.bossContribution, source.bossBatch].some(Boolean)) return null;
  const attempt = completedWork(source).findLast(({ reopenId }) => reopenId === source.reopen?.id);
  return committedRange(attempt?.result ?? {});
}

async function directContribution(root, range, flow, knownTarget) {
  if (!range) return null;
  const { base, revision } = range;
  try {
    const target = knownTarget ?? (await currentDestination(root, flow));
    git(root, 'merge-base', '--is-ancestor', revision, target);
    const deliveryRevision = firstDelivery(root, base, revision, target);
    return { ...range, deliveryRevision, target };
  } catch {
    return null;
  }
}

function firstDelivery(root, base, revision, target) {
  // The first destination commit containing Work is the revision Factory must run.
  const descendants = new Set(git(root, 'rev-list', '--ancestry-path', revision + '..' + target).split('\n'));
  descendants.add(revision);
  const history = git(root, 'rev-list', '--first-parent', '--reverse', base + '..' + target);
  const delivery = history.split('\n').find((commit) => descendants.has(commit));
  if (!delivery) throw Error('Missing destination commit for Work.');
  return delivery;
}

function currentDestination(root, flow) {
  const { branch, remote } = deliveryTarget(flow);
  if (!branch) return null;
  const ref = 'refs/heads/' + branch;
  git(root, 'check-ref-format', ref);
  if (!remote) return git(root, 'rev-parse', '--verify', ref);
  return remoteDestination(root, remote, ref);
}

const execute = promisify(execFile);

async function remoteGit(root, operation, ...args) {
  const { stdout } = await observeActivity('git', operation, diagnosticContext(root), () =>
    execute('git', ['-C', root, operation, ...args], { env: cleanEnvironment() })
  );
  return stdout.trim();
}

async function remoteDestination(root, remote, ref) {
  const revision = (await remoteGit(root, 'ls-remote', '--refs', '--', remote, ref)).split('\t')[0];
  if (!revision) return null;
  try {
    git(root, 'cat-file', '-e', revision + '^{commit}');
  } catch {
    await remoteGit(root, 'fetch', '--no-tags', '--no-write-fetch-head', '--', remote, revision);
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
  try {
    return git(root, 'merge-tree', '--write-tree', comparison, revision) === targetTree;
  } catch (error) {
    if (error.status !== 1) throw error;
    git(root, 'merge-base', '--is-ancestor', revision, target);
    return retainedChanges(root, base, revision, target);
  }
}

// Compare both diffs in the base's line coordinates. An edit immediately
// before an insertion can widen its hunk while preserving its end anchor.
function retainedChanges(root, base, revision, target) {
  const original = fileChanges(root, base, revision);
  const current = fileChanges(root, base, target);
  return (
    original.size > 0 &&
    [...original].every(([file, hunks]) => {
      const remaining = current.get(file) ?? [];
      return hunks.length > 0 && hunks.every((hunk) => retainedHunk(hunk, remaining));
    })
  );
}

function fileChanges(root, base, revision) {
  const diff = git(root, 'diff', '--no-color', '--no-renames', '--no-textconv', '--no-ext-diff', '-U0', base, revision);
  const files = new Map();
  for (const patch of diff.split(/^diff --git /m).slice(1)) {
    const [header, ...changes] = patch.split(/^@@ -/m);
    const file = header.split('\nindex ')[0];
    files.set(file, changes.map(changeHunk));
  }
  return files;
}

function changeHunk(change) {
  const [range, ...lines] = change.split('\n');
  const [start, count = 1] = range.split(' ')[0].split(',').map(Number);
  const end = count ? start + count - 1 : start;
  const additions = lines.filter((line) => line.startsWith('+'));
  return { end, count, additions, incomplete: lines.includes('\\ No newline at end of file') };
}

function retainedHunk({ end, count, additions, incomplete }, remaining) {
  const current = remaining.find((hunk) => hunk.end === end);
  if (!current) return false;
  if ([incomplete, current.incomplete].some(Boolean)) return false;
  if (![0, current.count].includes(count)) return false;
  return containsLines(current.additions, additions);
}

function containsLines(lines, additions) {
  if (!additions.length) return !lines.length;
  let next = 0;
  for (const line of lines) {
    if (line === additions[next]) next++;
  }
  return next === additions.length;
}

export async function contributionDelivered(root, flow, contribution, knownTarget) {
  if (!contribution) return false;
  const { revision, base, target = knownTarget } = contribution;
  try {
    return destinationContains(root, target ?? (await currentDestination(root, flow)), revision, base);
  } catch {
    return false;
  }
}

function destinationContains(root, target, revision, base) {
  return Boolean(target && sameContribution(root, target, base ?? revision + '^1', revision));
}
