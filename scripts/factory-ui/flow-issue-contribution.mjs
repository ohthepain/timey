import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import ts from 'typescript';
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

function mergedContribution(source, id, receipt) {
  if (!receipt.sharedDelivery) return { revision: receipt.revision };
  return selectedContribution(source, id, receipt);
}

function selectedContribution(source, id, { sharedDelivery: { selected = [] }, revision }) {
  const member = selected.find((member) => member.issue === id);
  if (!member?.candidate?.tree) return null;
  return sharedContribution(source, member.candidate, revision);
}

function sharedContribution(source, candidate, deliveryRevision) {
  const attempt = completedWork(source).findLast(
    ({ reopenId, result }) => reopenId === source.reopen?.id && result?.head === candidate.commit
  );
  if (attempt?.result.tree !== candidate.tree) return null;
  const range = committedRange(attempt.result);
  return range && { ...range, deliveryRevision, sharedTree: candidate.tree };
}

export async function issueContribution(flows, issue, flow, knownTarget) {
  const source = flows.read(issue);
  const receipt = mergedDelivery(source);
  if (receipt?.revision) return mergedContribution(source, issue.id, receipt);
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

function reapply(root, target, base, revision) {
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
    return null;
  }
}

function patches(root, base, revision, paths) {
  const diff = git(
    root,
    '--literal-pathspecs',
    'diff',
    '--no-color',
    '--no-renames',
    '--no-textconv',
    '--no-ext-diff',
    '-U0',
    base,
    revision,
    '--',
    ...paths
  );
  const files = new Map();
  for (const patch of diff.split(/^diff --git /m).slice(1)) {
    const [header, ...changes] = patch.split(/^@@ -/m);
    files.set(header.split('\n')[0], changes.map(changeHunk));
  }
  return files;
}

function changeHunk(change) {
  const [range, ...lines] = change.split('\n');
  const [old, next] = range.split(' ');
  const [start, count = 1] = old.split(',').map(Number);
  const added = Number(next.split(',')[0]);
  const additions = lines.filter((line) => line.startsWith('+')).map((line) => line.slice(1));
  const removed = lines.filter((line) => line.startsWith('-')).join('\n');
  return { start, count, added, additions, removed, incomplete: lines.includes('\\ No newline at end of file') };
}

function retainedChanges(root, base, revision, target, paths) {
  const original = patches(root, base, revision, paths);
  const current = patches(root, base, target, paths);
  const later = patches(root, revision, target, paths);
  if (original.size !== paths.length) return false;
  for (const [file, hunks] of original) {
    if (!retainedFile(hunks, current.get(file), later.get(file))) return false;
  }
  return true;
}

function retainedFile(hunks, remaining, edits = []) {
  if (!remaining?.length || !hunks.length) return false;
  return hunks.every((hunk) => retainedHunk(hunk, remaining, edits));
}

function retainedHunk(hunk, remaining, edits) {
  if (hunk.incomplete) return false;
  // A restored base line splits the removed interval, even beside new edits.
  if (hunk.count && !remaining.some((r) => r.start <= hunk.start && r.start + r.count >= hunk.start + hunk.count))
    return false;
  return edits.every((edit) => retainedEdit(hunk, edit, edits));
}

// Later deletions use Work line numbers. Intersect them with the lines
// the member added so adjacent edits cannot supply the evidence on their own.
function retainedEdit({ added, additions, removed: base }, edit, edits) {
  const start = Math.max(added, edit.start);
  const end = Math.min(added + additions.length, edit.start + edit.count);
  if (start >= end) return true;
  const removed = additions.slice(start - added, end - added);
  if (!edit.additions.length) return movedAccess(removed, edits);
  return relatedReplacement(removed, edit.additions, base);
}

function movedAccess(lines, edits) {
  if (lines.length !== 1 || !/^\s*if\s*\(/.test(lines[0])) return false;
  const accesses = lines[0].match(/\b\w+\.\w+/g);
  if (!accesses) return false;
  const inserted = edits.flatMap((edit) => edit.additions).join('\n');
  return accesses.every((access) => inserted.includes(access));
}

function relatedReplacement(lines, replacement, base) {
  const previous = lines.join('\n');
  const next = replacement.filter((line) => !/^\s*\/\//.test(line)).join('\n');
  const tokens = new Set(next.match(/\w+/g));
  return (
    matchesValues(previous, next, tokens) &&
    matchesStatements(previous, next) &&
    sharesIdentifier(previous, tokens, base)
  );
}

function assignments(text) {
  const matches = text.matchAll(/\b(\w+)\s*=\s*(true|false|\d+|'[^'\n]*'|"[^"\n]*")(?=\s*[;,\n]|$)/g);
  return [...matches].map(([, name, value]) => name + '=' + value);
}

function matchesValues(previous, next, tokens) {
  const literals = previous.match(/\b(?:true|false|\d+)\b/g) ?? [];
  if (!literals.every((value) => tokens.has(value))) return false;
  const retained = new Set(assignments(next));
  return assignments(previous).every((binding) => retained.has(binding));
}

function calledExpressions(text) {
  const source = ts.createSourceFile('replacement.ts', text, ts.ScriptTarget.Latest);
  const calls = new Set();
  function visit(node) {
    if (ts.isCallExpression(node)) calls.add(node.expression.getText(source));
    ts.forEachChild(node, visit);
  }
  visit(source);
  return calls;
}

function matchesStatements(previous, next) {
  const calls = [...previous.matchAll(/^\s*(?:await )?([\w$.]+)\(/gm)];
  if (calls.length) {
    const retained = calledExpressions(next);
    if (!calls.every(([, call]) => retained.has(call))) return false;
  }
  const bindings = previous.matchAll(/^\s*(?:export )?(?:const|let|var)\s+(\w+)/gm);
  return [...bindings].every(([, name]) => next.includes(name));
}

const keywords = new Set([
  'const',
  'let',
  'return',
  'if',
  'this',
  'export',
  'await',
  'async',
  'function',
  'for',
  'of',
  'true',
  'false',
]);

function sharesIdentifier(previous, tokens, base) {
  const original = new Set(base.match(/\w+/g));
  const identifiers = previous.match(/[A-Za-z_$][\w$]*/g) ?? [];
  const introduced = identifiers.filter((name) => !original.has(name) && !keywords.has(name));
  if (!introduced.length) return identifiers.length > 0 && identifiers.every((name) => tokens.has(name));
  return introduced.some((name) => tokens.has(name));
}

function retentionProblem(root, target, { revision, base = revision + '^1' }) {
  const reapplied = reapply(root, target, base, revision);
  if (reapplied) return null;
  const paths = git(root, 'diff', '--name-only', '--no-renames', '-z', base, revision).split('\0').filter(Boolean);
  if (reapplied === null && retainedChanges(root, base, revision, target, paths)) return null;
  return 'Cannot confirm the destination retains all changes from ' + revision + ' in ' + paths.join(', ') + '.';
}

function verifySharedWork(root, { revision, deliveryRevision, sharedTree }) {
  if (!sharedTree) return;
  git(root, 'merge-base', '--is-ancestor', revision, deliveryRevision);
  if (git(root, 'rev-parse', revision + '^{tree}') !== sharedTree) throw Error('Shared Work tree mismatch.');
}

export async function contributionProblem(root, flow, contribution, knownTarget) {
  const { deliveryRevision: delivery = contribution.revision, target: known = knownTarget } = contribution;
  try {
    const target = known ?? (await currentDestination(root, flow));
    if (!target) return 'Cannot resolve the destination revision.';
    git(root, 'merge-base', '--is-ancestor', delivery, target);
    verifySharedWork(root, contribution);
    return retentionProblem(root, target, contribution);
  } catch {
    return 'Cannot verify delivery of ' + delivery + ' in the destination history or read its changes.';
  }
}

export async function contributionDelivered(root, flow, contribution, knownTarget) {
  return Boolean(contribution) && !(await contributionProblem(root, flow, contribution, knownTarget));
}
