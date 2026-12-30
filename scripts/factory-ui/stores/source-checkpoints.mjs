import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { git, digest } from '../common.mjs';
import { assertStoreState } from './coordination.mjs';

const bundleMediaType = 'application/x-git-bundle';
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function committed(checkout) {
  assertStoreState(
    !git(checkout, 'status', '--porcelain', '--untracked-files=all'),
    'STORE_UNCOMMITTED_CHECKPOINT',
    'Commit the source work before sharing a source checkpoint.'
  );
  return { head: git(checkout, 'rev-parse', 'HEAD'), tree: git(checkout, 'rev-parse', 'HEAD^{tree}') };
}

export async function createSourceCheckpoint({ checkout, artifacts, projectId, base, uploadRecovery }) {
  const candidate = committed(checkout);
  const originalBase = git(
    checkout,
    'rev-parse',
    '--verify',
    '--end-of-options',
    (base || candidate.head) + '^{commit}'
  );
  git(checkout, 'merge-base', '--is-ancestor', originalBase, candidate.head);
  const directory = mkdtempSync(join(tmpdir(), 'factory-checkpoint-'));
  try {
    const bundle = join(directory, 'source.bundle');
    git(checkout, 'bundle', 'create', bundle, 'HEAD');
    const body = readFileSync(bundle);
    verifyBundleHead(checkout, bundle, candidate.head);
    const incrementalBody = createIncrementalBundle(checkout, directory, candidate.head, originalBase);
    const upload = (body, purpose) => {
      uploadRecovery?.signal?.throwIfAborted();
      return artifacts.put({
        body,
        mediaType: bundleMediaType,
        checkpoint: uploadRecovery && { ...uploadRecovery, purpose },
      });
    };
    const artifact = await upload(body, 'full');
    const incremental = incrementalBody && (await upload(incrementalBody, 'incremental'));
    uploadRecovery?.signal?.throwIfAborted();
    assertStoreState(
      committed(checkout).head === candidate.head,
      'STORE_CHECKPOINT_CHANGED',
      'The issue commit changed while sharing its source checkpoint.'
    );
    return {
      version: 1,
      projectId,
      ...candidate,
      base: originalBase,
      artifact,
      sha256: digest(body),
      ...(incremental && { incremental }),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function createIncrementalBundle(checkout, directory, head, base) {
  if (base === head || git(checkout, 'rev-parse', '--is-shallow-repository') === 'true') return;
  const bundle = join(directory, 'incremental.bundle');
  git(checkout, 'bundle', 'create', bundle, 'HEAD', '^' + base);
  verifyBundleHead(checkout, bundle, head);
  const body = readFileSync(bundle);
  if (bundlePrerequisites(body) === base) return body;
}

export function verifyCheckpointManifest(checkpoint, projectId) {
  assertStoreState(
    checkpoint.version === 1 && checkpoint.projectId === projectId,
    'STORE_CHECKPOINT_PROJECT',
    'The source checkpoint belongs to another project.'
  );
  assertStoreState(
    [checkpoint.head, checkpoint.tree, checkpoint.base].every((id) => typeof id === 'string' && objectId.test(id)),
    'STORE_INVALID_CHECKPOINT',
    'The source checkpoint has invalid Git identities.'
  );
}

function bundlePrerequisites(body) {
  const end = body.indexOf('\n\n');
  assertStoreState(end !== -1, 'STORE_INVALID_CHECKPOINT', 'The source checkpoint bundle has no complete header.');
  return body
    .toString('utf8', 0, end)
    .split('\n')
    .filter((line) => line.startsWith('-'))
    .map((line) => line.slice(1).split(' ', 1)[0])
    .join(' ');
}

function verifyBundleHead(repositoryRoot, bundle, head) {
  assertStoreState(
    git(repositoryRoot, 'bundle', 'list-heads', bundle, 'HEAD') === head + ' HEAD',
    'STORE_CHECKPOINT_HEAD',
    'The source checkpoint contains another commit.'
  );
}

function hasPrerequisite(repositoryRoot, base) {
  try {
    return git(repositoryRoot, 'rev-parse', '--verify', '--quiet', base + '^{commit}') === base;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

function useIncremental(repositoryRoot, checkpoint) {
  return (
    checkpoint.incremental &&
    repositoryRoot &&
    git(repositoryRoot, 'rev-parse', '--is-shallow-repository') === 'false' &&
    hasPrerequisite(repositoryRoot, checkpoint.base)
  );
}

function importBundle(repositoryRoot, bundle, checkpoint) {
  verifyBundleHead(repositoryRoot, bundle, checkpoint.head);
  git(repositoryRoot, 'bundle', 'verify', bundle);
  git(repositoryRoot, 'fetch', '--no-tags', '--no-write-fetch-head', bundle, 'HEAD');
  assertStoreState(
    git(repositoryRoot, 'rev-parse', checkpoint.head + '^{tree}') === checkpoint.tree,
    'STORE_CHECKPOINT_CONTENT',
    'Restored source differs from the shared checkpoint.'
  );
  git(repositoryRoot, 'merge-base', '--is-ancestor', checkpoint.base, checkpoint.head);
  git(repositoryRoot, 'update-ref', 'refs/factory/checkpoints/' + checkpoint.head, checkpoint.head);
}

function checkoutSource({ repositoryRoot, checkout, branch }, checkpoint, bundle) {
  mkdirSync(dirname(checkout), { recursive: true });
  if (repositoryRoot) {
    git(repositoryRoot, 'check-ref-format', '--branch', branch);
    importBundle(repositoryRoot, bundle, checkpoint);
    git(repositoryRoot, 'worktree', 'add', '-b', branch, checkout, checkpoint.head);
    return;
  }
  mkdirSync(checkout);
  try {
    git(checkout, 'init', '-q', '--object-format=' + (checkpoint.head.length === 64 ? 'sha256' : 'sha1'));
    importBundle(checkout, bundle, checkpoint);
    git(checkout, 'checkout', '-qb', branch, checkpoint.head);
  } catch (error) {
    rmSync(checkout, { recursive: true, force: true });
    throw error;
  }
}

async function checkpointBytes(artifacts, checkpoint, incremental) {
  const artifact = incremental ? checkpoint.incremental : checkpoint.artifact;
  const body = await artifacts.get(artifact);
  assertStoreState(
    digest(body) === (incremental ? artifact.sha256 : checkpoint.sha256),
    'STORE_CHECKPOINT_DIGEST',
    'The retained source checkpoint changed.'
  );
  assertStoreState(
    bundlePrerequisites(body) === (incremental ? checkpoint.base : ''),
    'STORE_CHECKPOINT_PREREQUISITE',
    'The source checkpoint bundle has different prerequisites.'
  );
  return body;
}

export async function importDeliveryCheckpoint({ checkpoint, artifacts, projectId, repositoryRoot }) {
  verifyCheckpointManifest(checkpoint, projectId);
  const body = await checkpointBytes(artifacts, checkpoint, useIncremental(repositoryRoot, checkpoint));
  const directory = mkdtempSync(join(tmpdir(), 'factory-member-'));
  try {
    const bundle = join(directory, 'member.bundle');
    writeFileSync(bundle, body, { mode: 0o600 });
    importBundle(repositoryRoot, bundle, checkpoint);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function restoreSourceCheckpoint({ checkpoint, artifacts, projectId, checkout, repositoryRoot, branch }) {
  verifyCheckpointManifest(checkpoint, projectId);
  assertStoreState(
    !existsSync(checkout),
    'STORE_CHECKPOINT_PATH',
    'The target checkout already exists. Preserve it before restoring source.'
  );
  const body = await checkpointBytes(artifacts, checkpoint, useIncremental(repositoryRoot, checkpoint));
  const directory = mkdtempSync(join(tmpdir(), 'factory-restore-'));
  const selected = branch || 'codex/checkpoint-' + checkpoint.head.slice(0, 12);
  try {
    const bundle = join(directory, 'source.bundle');
    writeFileSync(bundle, body, { mode: 0o600 });
    checkoutSource({ repositoryRoot, checkout, branch: selected }, checkpoint, bundle);
    const actual = committed(checkout);
    assertStoreState(
      actual.head === checkpoint.head && actual.tree === checkpoint.tree,
      'STORE_CHECKPOINT_CONTENT',
      'Restored source differs from the shared checkpoint.'
    );
    return { checkout, branch: selected, base: checkpoint.base, head: checkpoint.head, tree: checkpoint.tree };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
