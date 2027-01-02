import { temporaryCleanup } from './temporary-checkout.mjs';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync } from 'node:fs';
import { join, sep } from 'node:path';
import { git, requireThat } from './common.mjs';
import { attributionEvidence } from './delivery-attribution.mjs';
import { confirmAttribution, failureKind } from './delivery-recovery.mjs';
import { infrastructureFailure, permissionFailure } from './strategy-repair.mjs';

const treeOf = (checkout, commit) => git(checkout, 'rev-parse', commit + '^{tree}');

function comparisonCommit(checkout, tree, parent, message, target) {
  return git(
    checkout,
    '-c',
    'user.name=Factory',
    '-c',
    'user.email=factory@localhost',
    'commit-tree',
    tree,
    '-p',
    parent,
    ...(target ? ['-p', target] : []),
    '-m',
    message
  );
}

function applyDelta(checkout, currentTree, base, revision) {
  const comparison = comparisonCommit(checkout, currentTree, base, 'Compare Boss batch contribution');
  try {
    return { tree: git(checkout, 'merge-tree', '--write-tree', comparison, revision) };
  } catch (error) {
    if (error.status !== 1 || permissionFailure(error)) throw error;
    return { diagnostic: error.stdout };
  }
}

function reverseContribution(checkout, failed, revision) {
  const reverse = comparisonCommit(checkout, treeOf(checkout, revision + '^1'), revision, 'Reverse Boss contribution');
  return applyDelta(checkout, treeOf(checkout, failed), revision, reverse);
}

export function projectBatchHead(checkout, batch, target) {
  const entries = orderedContributions(checkout, batch, batch.tip);
  const candidate = replayContributions(checkout, treeOf(checkout, target), entries);
  if (candidate.tree) return { head: projectionCommit(checkout, batch, candidate.tree, target) };
  const conflict = 'Boss batch ' + batch.issue + ' conflicts with its target. ' + candidate.diagnostic;
  const base = originalTargetBase(checkout, batch.tip, target);
  requireThat(base, conflict);
  const original = replayContributions(checkout, treeOf(checkout, base), entries);
  requireThat(original.tree, conflict);
  return { head: projectionCommit(checkout, batch, original.tree, base), conflict };
}

function originalTargetBase(checkout, tip, target) {
  const common = git(checkout, 'merge-base', tip, target);
  const range = git(checkout, 'rev-list', '--first-parent', '--boundary', target, '^' + common);
  return range
    .split('\n')
    .find((revision) => revision.startsWith('-'))
    ?.slice(1);
}

function projectionCommit(checkout, batch, tree, target) {
  return comparisonCommit(checkout, tree, target, 'Prepare isolated Boss batch ' + batch.id);
}

export function projectRolledContribution(checkout, issue, base, head, target) {
  const marker = 'Boss contribution projection ' + issue;
  const previous = projectionTarget(checkout, head, marker);
  if (previous === target) return head;
  base = previous ?? base;
  requireThat(git(checkout, 'merge-base', head, base) === base, 'The contribution lost its saved starting commit.');
  const { tree, diagnostic } = applyDelta(checkout, treeOf(checkout, target), base, head);
  requireThat(tree, 'Boss contribution ' + issue + ' conflicts with its successor batch. ' + diagnostic);
  return comparisonCommit(checkout, tree, head, marker, target);
}

export function usedRolledContribution(checkout, issue, head) {
  return Boolean(projectionTarget(checkout, head, 'Boss contribution projection ' + issue));
}

function projectionTarget(checkout, head, marker) {
  const records = git(checkout, 'log', '--format=%s%x09%P', '--fixed-strings', '--grep=' + marker, head).split('\n');
  for (const record of records) {
    const [subject, parents] = record.split('\t');
    if (subject === marker && parents) return parents.split(' ')[1];
  }
}

function exactProbeReport(path, { head, tree, target }) {
  try {
    const report = JSON.parse(readFileSync(path, 'utf8'));
    if ([report.revision === head, report.snapshot_tree === tree, report.base === target].every(Boolean)) return report;
  } catch {
    return null;
  }
}

function passingCheck({ passed, skipped, command }) {
  return passed === true && !skipped && command?.[0] !== 'skipped';
}

export function passedBatchChecks(evidence = [], candidate, checks) {
  const reports = evidence
    .filter(({ key }) => key === 'report')
    .map(({ path }) => exactProbeReport(path, candidate))
    .filter(Boolean);
  const passed = new Set(reports.flatMap(({ checks }) => checks.filter(passingCheck).map(({ name }) => name)));
  return checks.length > 0 && checks.every((check) => passed.has(check));
}

function cleanProbe(checkout, head) {
  return (
    git(checkout, 'rev-parse', 'HEAD') === head && !git(checkout, 'status', '--porcelain', '--untracked-files=all')
  );
}

async function observeProbe(checkout, folder, candidate, { verify, signal, authorize, failure }) {
  await authorize();
  signal.throwIfAborted();
  let evidence;
  try {
    evidence = await verify(checkout, folder);
  } catch (error) {
    signal.throwIfAborted();
    return failedProbe(checkout, candidate, failure, error);
  }
  signal.throwIfAborted();
  const proof = attributionEvidence(candidate, evidence) ?? {};
  const passed = [cleanProbe(checkout, candidate.head), proof.coverage === failure.coverage, !proof.signature].every(
    Boolean
  );
  if (passed) return { status: 'passed', evidence };
  return { status: 'unknown', diagnostic: 'Missing equivalent passing results on the probe tree.', evidence };
}

function probeInterrupted(error) {
  return permissionFailure(error) || infrastructureFailure(error) || error.name === 'AbortError';
}

function failedProbe(checkout, candidate, failure, error) {
  if (probeInterrupted(error)) throw error;
  const proof = attributionEvidence(candidate, error.evidence) ?? {};
  const reproduced = [
    cleanProbe(checkout, candidate.head),
    failureKind(error) === 'source',
    proof.coverage === failure.coverage,
    proof.signature === failure.signature,
  ].every(Boolean);
  return { status: reproduced ? 'failed' : 'unknown', diagnostic: error.message, evidence: error.evidence };
}

function saveProbeEvidence(checkout, directory, evidence = []) {
  const source = join(checkout, '.issues', 'evidence');
  if (!lstatSync(source, { throwIfNoEntry: false })?.isDirectory()) return evidence;
  requireThat(
    realpathSync(source) === join(realpathSync(checkout), '.issues', 'evidence'),
    'The disposable verification evidence directory is a link.'
  );
  const retained = join(directory, 'verification');
  const logs = evidence.flatMap((file) => probeCheckLogs(source, file));
  renameSync(source, retained);
  return [...evidence, ...logs].map((file) =>
    file.path?.startsWith(source + sep) ? { ...file, path: retained + file.path.slice(source.length) } : file
  );
}

function probeCheckLogs(source, { key, path }) {
  if (key !== 'report' || !path?.startsWith(source + sep)) return [];
  const { checks = [] } = JSON.parse(readFileSync(path, 'utf8'));
  return checks
    .filter(({ log }) => log?.startsWith(source + sep))
    .map(({ name, log }) => ({ path: log, label: 'Boss isolation check: ' + name }));
}

async function verifyProbe(context, candidate, name) {
  const {
    workspace: { checkout },
    folder,
    authorize,
    signal,
  } = context;
  const { head } = candidate;
  const directory = join(folder, name + '-' + head);
  await authorize();
  signal.throwIfAborted();
  mkdirSync(directory, { recursive: true });
  const detached = mkdtempSync(join(directory, 'checkout-'));
  git(checkout, 'worktree', 'add', '--detach', detached, head);
  const cleanup = temporaryCleanup(checkout, detached, head);
  try {
    const result = await observeProbe(detached, directory, candidate, context);
    return { candidate, ...result, evidence: saveProbeEvidence(detached, directory, result.evidence) };
  } catch (error) {
    error.evidence = saveProbeEvidence(detached, directory, error.evidence);
    throw error;
  } finally {
    cleanup();
  }
}

async function removalProbe(context, entries, issue, number) {
  const {
    workspace: { checkout },
    failure,
    prerequisites,
  } = context;
  const excluded = excludedContributions(entries, issue, prerequisites);
  let head = failure.head;
  for (const [id, { revision }] of entries.toReversed()) {
    if (!excluded.includes(id)) continue;
    const { tree, diagnostic } = reverseContribution(checkout, head, revision);
    if (![tree, tree !== treeOf(checkout, head)].every(Boolean)) return { issue, status: 'unknown', diagnostic };
    head = comparisonCommit(checkout, tree, head, 'Test Boss batch without ' + id);
  }
  const candidate = { head, tree: treeOf(checkout, head), target: failure.target };
  return { issue, excluded, ...(await verifyProbe(context, candidate, 'probe-' + number)) };
}

function excludedContributions(entries, culprit, prerequisites) {
  const excluded = new Set([culprit]);
  let count;
  do {
    count = excluded.size;
    for (const [issue] of entries) if (prerequisites.get(issue)?.some((id) => excluded.has(id))) excluded.add(issue);
  } while (count !== excluded.size);
  return [...excluded];
}

function rebuildBatch(checkout, failure, retained) {
  const { tree, diagnostic } = replayContributions(checkout, treeOf(checkout, failure.target), retained);
  if (!tree) return { diagnostic };
  return { rebuilt: comparisonCommit(checkout, tree, failure.head, 'Rebuild Boss batch') };
}

function replayContributions(checkout, tree, retained) {
  for (const [issue, { revision }] of retained) {
    const applied = applyDelta(checkout, tree, revision + '^1', revision);
    if (!applied.tree) return { diagnostic: `Could not replay ${issue}: ${applied.diagnostic}` };
    tree = applied.tree;
  }
  return { tree };
}

async function measureIsolation(context, entries, probes) {
  const { head, tree, target } = context.failure;
  return confirmAttribution({
    issues: entries.map(([issue]) => issue),
    signal: context.signal,
    probes,
    baseline: () => verifyProbe(context, { head, tree, target }, 'baseline-' + probes.length),
    removal: (issue) => removalProbe(context, entries, issue, probes.length),
  });
}

function orderedContributions(checkout, batch, head) {
  const entries = Object.entries(batch.included);
  if (!entries.length) return [];
  const imported = entries.filter(([, entry]) => entry.importedFrom);
  const revisions = new Map(
    entries.filter(([, entry]) => !entry.importedFrom).map((entry) => [entry[1].revision, entry])
  );
  const order = git(checkout, 'rev-list', '--first-parent', '--reverse', batch.tip ?? head).split('\n');
  const ordered = order.filter((revision) => revisions.has(revision)).map((revision) => revisions.get(revision));
  requireThat(
    ordered.length + imported.length === entries.length,
    'Could not verify the order of the batch contributions.'
  );
  return [...ordered, ...imported];
}

export async function isolateBatchFailure(context) {
  const {
    workspace: { checkout, base },
    batch,
    failure,
    prerequisites,
    authorize,
    signal,
  } = context;
  requireThat(
    [base === failure.target, treeOf(checkout, failure.head) === failure.tree].every(Boolean),
    'The failed batch candidate changed.'
  );
  const entries = orderedContributions(checkout, batch, failure.head);
  const probes = [];
  const culprit = await measureIsolation(context, entries, probes);
  if (!culprit) return { probes };
  const excluded = excludedContributions(entries, culprit, prerequisites);
  await authorize();
  signal.throwIfAborted();
  return verifyRebuild(context, entries, culprit, excluded, probes);
}
async function verifyRebuild(context, entries, culprit, excluded, probes) {
  const {
    workspace: { checkout, base },
    failure,
  } = context;
  const retained = entries.filter(([issue]) => !excluded.includes(issue));
  const { rebuilt, diagnostic } = rebuildBatch(checkout, failure, retained);
  if (!rebuilt) return { probes, diagnostic };
  const tree = treeOf(checkout, rebuilt);
  if (tree !== probes.at(-1).candidate.tree)
    return { probes, diagnostic: 'Rebuilt batch differs from the verified removal.' };
  const recheck = await verifyProbe(context, { head: rebuilt, tree, target: base }, 'rebuilt');
  probes.push(recheck);
  if (recheck.status !== 'passed') return { probes };
  return { culprit, excluded, probes, rebuilt };
}
