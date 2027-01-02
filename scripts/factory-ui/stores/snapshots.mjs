import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  renameSync,
  rmSync,
  statSync,
  readdirSync,
} from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { cleanupDeletedCache } from './deletion-cache.mjs';
import { validIdentity, assertStoreState, inputDigest } from './coordination.mjs';
import { FileReadCache, fileGeneration } from '../file-read-cache.mjs';

const locations = { open: '.issues', closed: '.issues/closed', archive: '.issues/archive', github: '.issues/github' };
const snapshotPath = (root) => join(root, '.issues/store-runtime/snapshot.json');
const bytesHash = (body) => createHash('sha256').update(body).digest('hex');
const snapshotCache = new Map();

export function captureFlowGenerations(root, issueIds) {
  const directory = join(root, '.issues/flows');
  const ids =
    issueIds ??
    (existsSync(directory)
      ? readdirSync(directory, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
      : []);
  return new Map(ids.map((id) => [id, fileGeneration(join(directory, id, 'flow.json'))]));
}

function immutable(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) immutable(child);
  }
  return value;
}

function replace(path, body) {
  mkdirSync(dirname(path), { recursive: true });
  const pending = path + '.' + randomUUID() + '.tmp';
  writeFileSync(pending, body, { mode: 0o600 });
  renameSync(pending, path);
}

function reportPath(root, issue) {
  const directory = locations[issue.location || 'open'];
  assertStoreState(Boolean(directory), 'STORE_INVALID_LOCATION', 'Choose a valid stored issue location.');
  return join(root, directory, validIdentity(issue.id) + '.md');
}

function fileStamp(path) {
  const details = statSync(path, { throwIfNoEntry: false });
  return details ? `${details.ino}:${details.size}:${details.mtimeMs}` : null;
}

function fragmentPath(root, id, digest) {
  validIdentity(id);
  assertStoreState(
    typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest),
    'STORE_INVALID_SNAPSHOT',
    'The display snapshot fragment identity is invalid.'
  );
  return join(root, '.issues/store-runtime/snapshot-issues', id, digest + '.json');
}

function decodeFragment(bytes, id, digest) {
  assertStoreState(
    bytesHash(bytes) === digest,
    'STORE_INVALID_SNAPSHOT',
    'A display snapshot fragment changed. Refresh authoritative storage.'
  );
  const issue = JSON.parse(bytes.toString());
  assertStoreState(
    issue.id === id && typeof issue.report === 'string',
    'STORE_INVALID_SNAPSHOT',
    'The display snapshot fragment identifies another issue.'
  );
  return issue;
}

const fragmentPayloads = new FileReadCache(
  (content, path) => {
    const { report, flow } = decodeFragment(content, basename(dirname(path)), basename(path, '.json'));
    return { report, flow };
  },
  8 * 1024 * 1024,
  { encoding: null }
);

function fragmentDisplay(metadata, path) {
  return Object.freeze({
    ...immutable(metadata),
    get report() {
      return fragmentPayloads.read(path).report;
    },
    get flow() {
      return immutable(fragmentPayloads.read(path).flow);
    },
  });
}

function withoutProviderRecord({ issue: _providerRecord, ...display }) {
  return display;
}

function readFragment(root, ref, previous) {
  const path = fragmentPath(root, ref.id, ref.sha256);
  const stamp = fileStamp(path);
  assertStoreState(
    Boolean(stamp),
    'STORE_INVALID_SNAPSHOT',
    'A display snapshot fragment is missing. Refresh authoritative storage.'
  );
  if (previous?.stamp === stamp) return previous;
  const { report, flow, ...metadata } = withoutProviderRecord(decodeFragment(readFileSync(path), ref.id, ref.sha256));
  const issue = fragmentDisplay(structuredClone(metadata), path);
  return { issue, stamp, path, ref, ...fragmentHashes(flow, report, metadata) };
}

function fragmentHashes(flow, report, metadata) {
  if (!flow) return {};
  const flowHash = bytesHash(JSON.stringify(flow));
  const displayHash = inputDigest({ ...metadata, report });
  const fileHash = bytesHash(JSON.stringify(flow, null, 2) + '\n');
  return { flowHash, displayHash, fileHash, reportHash: bytesHash(report) };
}

function hydrateSnapshot(root, stored, cached) {
  assertStoreState(
    [1, 2].includes(stored.version) && Array.isArray(stored.issues),
    'STORE_INVALID_SNAPSHOT',
    'The display snapshot needs reconciliation.'
  );
  const fragments = new Map();
  const issues =
    stored.version === 1
      ? stored.issues.map(withoutProviderRecord)
      : stored.issues.map((ref) => {
          assertStoreState(!fragments.has(ref.id), 'STORE_INVALID_SNAPSHOT', 'The display snapshot repeats an issue.');
          const previous = cached?.fragments.get(ref.id);
          const fragment = readFragment(root, ref, previous?.ref.sha256 === ref.sha256 ? previous : null);
          fragments.set(ref.id, fragment);
          return fragment.issue;
        });
  return { snapshot: immutable({ ...stored, version: 1, authoritative: false, issues }), fragments };
}

const issueIndexes = new WeakMap();

export function snapshotIssueIndex(snapshot) {
  if (!snapshot) return new Map();
  if (!issueIndexes.has(snapshot))
    issueIndexes.set(snapshot, new Map(snapshot.issues.map((issue) => [issue.id, issue])));
  return issueIndexes.get(snapshot);
}

export function readSnapshot(root) {
  const path = snapshotPath(root);
  const stamp = fileStamp(path);
  if (!stamp) {
    snapshotCache.delete(path);
    return null;
  }
  const cached = snapshotCache.get(path);
  if (
    cached?.stamp === stamp &&
    [...cached.fragments.values()].every((fragment) => fileStamp(fragment.path) === fragment.stamp)
  )
    return cached.snapshot;
  const decoded = hydrateSnapshot(root, JSON.parse(readFileSync(path, 'utf8')), cached);
  snapshotCache.set(path, { stamp, ...decoded });
  return decoded.snapshot;
}

function snapshotFileChanges(root, saved) {
  const cached = snapshotCache.get(snapshotPath(root));
  const changes = [];
  const refs = saved.issues.map((issue) => {
    const previous = cached?.fragments.get(issue.id);
    if (previous?.issue === issue) return previous.ref;
    const body = JSON.stringify(issue);
    const ref = { id: issue.id, sha256: bytesHash(body) };
    const path = fragmentPath(root, ref.id, ref.sha256);
    if (!existsSync(path) || bytesHash(readFileSync(path)) !== ref.sha256) changes.push({ path, body });
    return ref;
  });
  changes.push({ path: snapshotPath(root), body: JSON.stringify({ ...saved, version: 2, issues: refs }) + '\n' });
  return changes;
}

function draftChange(root, issue, prior, path) {
  if (!existsSync(path)) return;
  const current = readFileSync(path, 'utf8');
  if (current === issue.report || current === prior?.report) return;
  const file = join(root, '.issues/store-runtime/drafts', issue.id, bytesHash(current) + '.md');
  if (!existsSync(file)) return { path: file, body: current };
}

function projectedFlow(root, issue, generations) {
  const flowPath = join(root, '.issues/flows', issue.id, 'flow.json');
  const existing = existsSync(flowPath) ? JSON.parse(readFileSync(flowPath, 'utf8')) : null;
  const changed = generations && generations.get(issue.id) !== fileGeneration(flowPath);
  const older = changed && existing && existing.revision > (issue.flow?.revision ?? 0);
  const change = issue.flow && !older && inputDigest(existing) !== inputDigest(issue.flow);
  return {
    existing,
    older,
    change: change ? { path: flowPath, body: JSON.stringify(issue.flow, null, 2) + '\n' } : null,
  };
}

function issueChanges(root, issue, previous, generations) {
  const flow = projectedFlow(root, issue, generations);
  if (flow.older && previous) return { issue: { ...previous, flow: flow.existing }, changes: [], retained: true };
  const path = reportPath(root, issue);
  const changes = [{ path, body: issue.report }];
  const draft = draftChange(root, issue, previous, path);
  if (draft) changes.unshift(draft);
  if (flow.change) changes.push(flow.change);
  if (previous && previous.location !== issue.location) {
    const old = reportPath(root, previous);
    if (existsSync(old) && readFileSync(old, 'utf8') === previous.report) changes.push({ path: old, body: null });
  }
  return { issue, changes, retained: false };
}

function numberChange(root, issues) {
  const file = join(root, '.issues/issue-numbers.json');
  const previous = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { version: 1, next: 1, issues: {} };
  const numbers = { ...previous.issues };
  for (const issue of issues) {
    assertStoreState(
      Number.isSafeInteger(issue.number) && issue.number > 0,
      'STORE_INVALID_NUMBER',
      'The shared issue number is invalid.'
    );
    const other = Object.entries(numbers).find(([id, number]) => id !== issue.id && number === issue.number);
    assertStoreState(
      !other,
      'STORE_NUMBER_CONFLICT',
      'A display number identifies another issue. Reconcile the catalog.'
    );
    const current = numbers[issue.id];
    assertStoreState(
      current === undefined || current === issue.number,
      'STORE_NUMBER_CONFLICT',
      'The issue display number changed. Reconcile the catalog.'
    );
    numbers[issue.id] = issue.number;
  }
  const next = Math.max(previous.next || 1, ...Object.values(numbers).map((number) => number + 1));
  return { path: file, body: JSON.stringify({ version: 1, next, issues: numbers }, null, 2) + '\n' };
}

function mergeScopedRecords(previous, current, scope, key, toId) {
  const retained = previous?.[key] ?? [];
  return [...retained.filter((entry) => !scope.has(toId(entry))), ...current[key]];
}

function mergeSnapshotMetadata(snapshot, previous, issues) {
  const { issueIds, ...generation } = snapshot;
  const saved = { ...generation, authoritative: false, issues };
  if (!issueIds) return saved;
  const scope = new Set(issueIds);
  for (const key of ['claims', 'commands'])
    saved[key] = mergeScopedRecords(previous, generation, scope, key, (entry) => entry.issueId);
  saved.deletedIssueIds = mergeScopedRecords(previous, generation, scope, 'deletedIssueIds', (id) => id);
  return saved;
}

function previousSnapshot(root, snapshot) {
  try {
    return readSnapshot(root);
  } catch (error) {
    if (error.code !== 'STORE_INVALID_SNAPSHOT' || snapshot.issueIds?.length) throw error;
    snapshotCache.delete(snapshotPath(root));
    return null;
  }
}

export function reusableFlows(root, options) {
  const previous = previousSnapshot(root, options);
  if (!previous) return;
  const fragments = snapshotCache.get(snapshotPath(root)).fragments;
  return (id, sha256) => {
    const fragment = fragments.get(id);
    if (sha256 && fragment?.flowHash === sha256) return fragment;
  };
}

function retainSkippedIssues(snapshot, previous, issues, skipped) {
  if (!skipped.size) return { ...snapshot, issues };
  const records = (key) => [
    ...(snapshot[key] || []).filter((entry) => !skipped.has(entry.issueId)),
    ...(previous?.[key] || []).filter((entry) => skipped.has(entry.issueId)),
  ];
  return { ...snapshot, issues, claims: records('claims'), commands: records('commands') };
}

const fileHashes = new FileReadCache(bytesHash, 1024 * 1024, { encoding: null, measure: (digest) => digest.length });
function matchesFile(path, digest) {
  return existsSync(path) && fileHashes.read(path) === digest;
}

function unchangedDisplay(root, issue) {
  const fragment = snapshotCache.get(snapshotPath(root))?.fragments.get(issue.id);
  if (fragment?.issue !== issue) return false;
  return (
    matchesFile(reportPath(root, issue), fragment.reportHash) &&
    matchesFile(join(root, '.issues/flows', issue.id, 'flow.json'), fragment.fileHash)
  );
}

function projectIssues(root, snapshot, previous, byId, generations) {
  const changes = [];
  const skipped = new Set();
  const issues = [];
  for (const incoming of snapshot.issues) {
    if (unchangedDisplay(root, incoming)) {
      issues.push(incoming);
      continue;
    }
    const issue = withoutProviderRecord(incoming);
    assertStoreState(typeof issue.report === 'string', 'STORE_INVALID_SNAPSHOT', 'The snapshot report is missing.');
    const projected = issueChanges(root, issue, byId.get(issue.id), generations);
    changes.push(...projected.changes);
    issues.push(projected.issue);
    if (projected.retained) skipped.add(issue.id);
  }
  return { snapshot: retainSkippedIssues(snapshot, previous, issues, skipped), changes };
}

function prepareSnapshot(root, snapshot, generations) {
  assertStoreState(
    snapshot.version === 1 && Array.isArray(snapshot.issues),
    'STORE_INVALID_SNAPSHOT',
    'A confirmed snapshot is required.'
  );
  const previous = previousSnapshot(root, snapshot);
  const byId = new Map((previous?.issues || []).map((issue) => [issue.id, issue]));
  const projected = projectIssues(root, snapshot, previous, byId, generations);
  snapshot = projected.snapshot;
  const changes = projected.changes;
  changes.push(numberChange(root, snapshot.issues));
  const merged = new Map(byId);
  for (const id of snapshot.deletedIssueIds || []) {
    validIdentity(id);
    const previousIssue = byId.get(id);
    if (!previousIssue) continue;
    const path = reportPath(root, previousIssue);
    if (existsSync(path)) {
      const draft = draftChange(root, { ...previousIssue, report: '' }, previousIssue, path);
      if (draft) changes.push(draft);
      changes.push({ path, body: null });
    }
    merged.delete(id);
  }
  for (const issue of snapshot.issues) merged.set(issue.id, issue);
  const saved = mergeSnapshotMetadata(snapshot, previous, [...merged.values()]);
  changes.push(...snapshotFileChanges(root, saved));
  return { changes, saved, previous };
}

function rollbackGeneration(applied) {
  for (const change of applied.reverse()) {
    if (change.previous !== null) {
      replace(change.path, change.previous);
      continue;
    }
    if (existsSync(change.path)) unlinkSync(change.path);
  }
}

function needsReplacement({ path, body, previous }) {
  if (body === null || !previous?.equals(Buffer.from(body))) return true;
  const stat = lstatSync(path);
  return [!stat.isFile(), stat.nlink !== 1, (stat.mode & 0o777) !== 0o600].some(Boolean);
}

function applyGeneration(root, changes) {
  const directory = join(root, '.issues/store-runtime/snapshot-stage-' + randomUUID());
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const prepared = changes
    .map((change, index) => ({
      ...change,
      staged: join(directory, String(index)),
      previous: existsSync(change.path) ? readFileSync(change.path) : null,
    }))
    .filter(needsReplacement);
  const applied = [];
  try {
    for (const change of prepared) if (change.body !== null) writeFileSync(change.staged, change.body, { mode: 0o600 });
    for (const change of prepared) {
      mkdirSync(dirname(change.path), { recursive: true });
      if (change.body === null) unlinkSync(change.path);
      else renameSync(change.staged, change.path);
      applied.push(change);
    }
  } catch (error) {
    rollbackGeneration(applied);
    throw error;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function installSnapshot(root, snapshot, { flowGenerations } = {}) {
  const prepared = prepareSnapshot(root, snapshot, flowGenerations);
  applyGeneration(root, prepared.changes);
  if (snapshot.deletedIssueIds?.length) {
    cleanupDeletedCache(root, { ...prepared.saved, deletedIssueIds: snapshot.deletedIssueIds }, prepared.previous);
    for (const id of snapshot.deletedIssueIds)
      rmSync(join(root, '.issues/store-runtime/snapshot-issues', validIdentity(id)), { recursive: true, force: true });
  }
  return prepared.saved;
}
