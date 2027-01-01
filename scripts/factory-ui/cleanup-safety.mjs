import { beginRecovery, recoverFile } from './rewind-recovery.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmdirSync,
} from 'node:fs';
import { dependencyFiles, safeLink } from './cleanup-dependencies.mjs';
import { readOutputs, checkRetainedOutputs } from './cleanup-output.mjs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { cleanEnvironment, git, requireThat } from './common.mjs';
import { execFileSync } from 'node:child_process';

const previewLimit = 5;
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const commonDir = (root) => realpathSync(git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
const stat = (path) => lstatSync(path, { throwIfNoEntry: false });
const operations = [
  'locked',
  'index.lock',
  'HEAD.lock',
  'MERGE_HEAD',
  'rebase-merge',
  'rebase-apply',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_START',
  'sequencer',
];

const cleanupOwner = new AsyncLocalStorage();
const cleanupQueues = new Map();
const cleanupLock = (root) => join(commonDir(root), 'factory-cleanup.lock');

function tryAcquireLock(lock) {
  try {
    mkdirSync(lock);
  } catch (error) {
    if (error.code === 'EEXIST') return null;
    throw error;
  }
  return () => rmdirSync(lock);
}

export function withCleanupLock(root, action) {
  const lock = cleanupLock(root);
  const release = tryAcquireLock(lock);
  if (!release) throw Error('Another cleanup is in progress. Check the repository cleanup lock.');
  const owner = { lock };
  const finish = () => {
    owner.lock = null;
    release();
  };
  let result;
  try {
    result = cleanupOwner.run(owner, action);
  } catch (error) {
    finish();
    throw error;
  }
  if (result instanceof Promise) return result.finally(finish);
  finish();
  return result;
}

async function waitForTurn(turn, signal) {
  signal?.throwIfAborted();
  signal?.addEventListener('abort', turn.resolve, { once: true });
  try {
    await turn.promise;
  } finally {
    signal?.removeEventListener('abort', turn.resolve);
  }
}

async function runQueueHead(root, lock, action, { signal, onWaiting, onAcquired }) {
  signal?.throwIfAborted();
  let release = tryAcquireLock(lock);
  let interval = 250;
  while (!release) {
    onWaiting?.();
    onWaiting = undefined;
    await delay(interval, undefined, { signal });
    signal?.throwIfAborted();
    release = tryAcquireLock(lock);
    interval = Math.min(interval * 2, 5000);
  }
  try {
    requireThat(cleanupLock(root) === lock, 'The cleanup repository changed while waiting.');
    onAcquired?.();
    signal?.throwIfAborted();
    return await action();
  } finally {
    release();
  }
}

function leaveQueue(lock, queue, turn) {
  const index = queue.indexOf(turn);
  queue.splice(index, 1);
  if (!queue.length) cleanupQueues.delete(lock);
  else if (index === 0) queue[0].resolve();
}

function cleanupQueue(lock) {
  if (cleanupOwner.getStore()?.lock === lock)
    throw Error('Another cleanup is in progress. Check the repository cleanup lock.');
  const queue = cleanupQueues.get(lock) || [];
  cleanupQueues.set(lock, queue);
  return queue;
}

export async function withQueuedCleanupLock(root, action, { signal, onWaiting, onAcquired } = {}) {
  signal?.throwIfAborted();
  const lock = cleanupLock(root);
  const queue = cleanupQueue(lock);
  const turn = Promise.withResolvers();
  queue.push(turn);
  try {
    if (queue.length > 1) {
      onWaiting?.();
      onWaiting = undefined;
      await waitForTurn(turn, signal);
    }
    return await runQueueHead(root, lock, action, { signal, onWaiting, onAcquired });
  } finally {
    leaveQueue(lock, queue, turn);
  }
}

function gitData(root, args, input) {
  return execFileSync('git', ['-C', root, '--no-replace-objects', ...args], {
    encoding: 'utf8',
    env: cleanEnvironment(),
    input,
    stdio: 'pipe',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function retainedRefs(root, deletions) {
  const removed = new Set(deletions.filter((item) => !item.remote).map((item) => 'refs/heads/' + item.branch));
  return gitData(root, [
    'for-each-ref',
    '--format=%(refname)%09%(objectname)%09%(symref)',
    'refs/heads/',
    'refs/tags/',
    'refs/factory/grouping/',
  ])
    .split('\n')
    .filter(Boolean)
    .map((row) => row.split('\t'))
    .filter(([name, , symbolic]) => !symbolic && !removed.has(name));
}

export function inspectRefs(root, deletions) {
  const retained = retainedRefs(root, deletions);
  const tips = [...new Set(deletions.map((item) => item.revision))];
  const basis = digest([commonDir(root), retained]);
  if (!tips.length) return { digest: basis, unpublished: [], unpublishedCount: 0, reason: null };
  try {
    requireThat(
      tips.every((tip) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tip)),
      'Missing commit.'
    );
    const input = [...tips, ...retained.map(([, sha]) => '^' + sha), ''].join('\n');
    const unpublished = gitData(root, ['rev-list', '--stdin'], input).split('\n').filter(Boolean);
    return {
      digest: basis,
      unpublished: unpublished.slice(0, previewLimit),
      unpublishedCount: unpublished.length,
      reason: unpublished.length
        ? 'Unpublished commits would lose their last retained ref: ' + examples(unpublished)
        : null,
    };
  } catch {
    return {
      digest: basis,
      unpublished: tips.slice(0, previewLimit),
      unpublishedCount: tips.length,
      reason: 'Cannot verify retained history for ' + examples(tips),
    };
  }
}

function registrations(root) {
  return git(root, 'worktree', 'list', '--porcelain', '-z')
    .split('\0\0')
    .filter(Boolean)
    .map((record) =>
      Object.fromEntries(
        record
          .split('\0')
          .filter(Boolean)
          .map((field) => {
            const [key, ...value] = field.split(' ');
            return [key, value.join(' ')];
          })
      )
    );
}

export function deleteLocalRef(root, branch, revision) {
  const ref = 'refs/heads/' + branch;
  git(root, 'check-ref-format', ref);
  requireThat(!registrations(root).some((row) => row.branch === ref), 'Branch is attached to a worktree.');
  const review = inspectRefs(root, [{ branch, revision }]);
  requireThat(!review.reason, review.reason);
  const retained = retainedRefs(root, [{ branch }]);
  requireThat(digest([commonDir(root), retained]) === review.digest, 'Retained refs changed.');
  const input = retained.map(([name, sha]) => 'option no-deref\nverify ' + name + ' ' + sha);
  input.push('option no-deref', 'delete ' + ref + ' ' + revision, '');
  gitData(root, ['update-ref', '--stdin'], input.join('\n'));
}

function examples(items) {
  const sample = items.slice(0, previewLimit).join(', ');
  return items.length > previewLimit ? items.length + ' (first ' + previewLimit + '): ' + sample : sample;
}

function blob(path, info, algorithm) {
  const hash = algorithm ? createHash(algorithm).update('blob ' + info.size + '\0') : createHash('sha256');
  if (info.isSymbolicLink()) return hash.update(readlinkSync(path, { encoding: 'buffer' })).digest('hex');
  requireThat(info.isFile(), 'Special file in checkout: ' + path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.allocUnsafe(Math.min(65536, info.size + 1));
    let size;
    while ((size = readSync(fd, buffer))) hash.update(buffer.subarray(0, size));
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

function trackedFiles(root, head) {
  return new Map(
    gitData(root, ['ls-tree', '-rz', head])
      .split('\0')
      .filter(Boolean)
      .map((row) => {
        const tab = row.indexOf('\t');
        return [row.slice(tab + 1), row.slice(0, tab)];
      })
  );
}

function inventory(state, dir = '') {
  for (const name of readdirSync(join(state.path, dir)).sort()) {
    const key = join(dir, name);
    if (key === '.git') continue;
    const path = join(state.path, key);
    const info = lstatSync(path);
    if (info.isDirectory()) {
      state.entries.push([key, info.mode]);
      inventory(state, key);
    } else inspectFile(state, key, path, info);
  }
}

function inspectGenerated(state, key, path, info, receipt) {
  const [hash, mode] = receipt;
  const actual = blob(path, info, null);
  state.entries.push([key, actual, info.mode]);
  if (actual !== hash || mode !== info.mode) state.files.add(key);
}

function recoveryPath(state, key, info) {
  if (!state.rewind || state.expected.has(key) || state.files.has(key)) return false;
  return recoverable(state, key, info);
}

function recoverable(state, key, info) {
  if (key.startsWith('.issues/')) return info.isFile();
  return state.legacy && /^(?:src\/server\/auth-runtime\/)?node_modules\//.test(key);
}

function inspectRecovery(state, key, path, info) {
  const hash = blob(path, info, null);
  state.entries.push([key, hash, info.mode]);
  state.recoveryCount++;
  const { copy, verify = copy } = state.rewind;
  if (copy) recoverFile(copy, key, path, info);
  if (verify) {
    const saved = join(verify, key);
    requireThat(realpathSync(dirname(saved)) === dirname(saved), 'Unsafe recovery path ' + saved);
    const savedInfo = lstatSync(saved);
    requireThat(
      savedInfo.mode === info.mode && blob(saved, savedInfo, null) === hash,
      'Cannot verify recovery of ' + key
    );
  }
}

function skillEntry(state, key) {
  return state.rewind && /^\.agents\/skills\/[^/]+$/.test(key);
}

function inspectFile(state, key, path, info) {
  if (skillEntry(state, key)) return inspectGitFile(state, key, path, info);
  if (info.isSymbolicLink() && !safeLink(state.path, path)) state.files.add(key);
  inspectOutput(state, key, path, info);
}

function inspectOutput(state, key, path, info) {
  const receipt = state.generated.get(key);
  if (receipt) return inspectGenerated(state, key, path, info, receipt);
  if (recoveryPath(state, key, info)) return inspectRecovery(state, key, path, info);
  inspectGitFile(state, key, path, info);
}

function inspectGitFile(state, key, path, info) {
  const mode = info.isSymbolicLink() ? '120000' : info.mode & 0o111 ? '100755' : '100644';
  const value = mode + ' blob ' + blob(path, info, state.algorithm);
  state.entries.push([key, value, info.mode]);
  if (state.expected.get(key) !== value) state.files.add(key);
  state.expected.delete(key);
}

function generatedFiles(path, admin, expected, outputs) {
  const files = dependencyFiles(path, admin);
  for (const { key, sha256, mode } of outputs) files.set(key, [sha256, mode]);
  for (const key of expected.keys()) files.delete(key);
  return files;
}

function contents(root, path, head, admin, missing, rewind) {
  const staged = gitData(root, ['--git-dir=' + admin, 'diff-index', '--cached', '--name-only', '-z', head, '--']);
  const state = {
    path,
    rewind,
    recoveryCount: 0,
    legacy: !stat(join(admin, 'factory-dependencies.json')),
    entries: [],
    files: new Set(staged.split('\0').filter(Boolean)),
    algorithm: head.length === 40 ? 'sha1' : 'sha256',
  };
  if (!missing) {
    state.expected = trackedFiles(root, head);
    const outputs = readOutputs(admin);
    state.generated = generatedFiles(path, admin, state.expected, outputs);
    inventory(state);
    checkRetainedOutputs(path, admin, outputs, state.files);
    for (const key of state.expected.keys()) state.files.add(key);
  }
  return {
    protectedFiles: [...state.files].slice(0, previewLimit),
    protectedFileCount: state.files.size,
    recoveryCount: state.recoveryCount,
    bytes: digest(state.entries),
  };
}

function adminDirectory(common, path) {
  const base = join(common, 'worktrees');
  const matches = readdirSync(base)
    .map((name) => join(base, name))
    .filter((dir) => readFileSync(join(dir, 'gitdir'), 'utf8').trimEnd() === join(path, '.git'));
  requireThat(matches.length === 1, 'Missing or ambiguous worktree registration.');
  const [admin] = matches;
  requireThat(realpathSync(admin) === admin && commonDir(admin) === common, 'Worktree repository changed.');
  return admin;
}

function verifyLocation(path, admin, common) {
  requireThat(!lstatSync(path).isSymbolicLink() && lstatSync(join(path, '.git')).isFile(), 'Substituted worktree.');
  requireThat(
    realpathSync(git(path, 'rev-parse', '--show-toplevel')) === path &&
      commonDir(path) === common &&
      realpathSync(git(path, 'rev-parse', '--absolute-git-dir')) === admin,
    'Worktree repository changed.'
  );
}

function identifier(path) {
  const { dev, ino, birthtimeMs } = lstatSync(path);
  return [path, dev, ino, birthtimeMs];
}

function registeredRow(root, path, branch) {
  const rows = registrations(root);
  const row = rows.find((item) => item.worktree === path);
  requireThat(row && row !== rows[0] && row.HEAD, 'Missing or moved linked worktree.');
  verifyBranch(rows, row, branch);
  return row;
}

function verifyBranch(rows, row, branch) {
  const ref = branch === null ? undefined : 'refs/heads/' + branch;
  requireThat(
    row.branch === ref && (ref ? rows.filter((item) => item.branch === ref).length === 1 : 'detached' in row),
    'Shared or changed worktree branch.'
  );
}
function registration(root, path, branch, missing) {
  const row = registeredRow(root, path, branch);
  const common = commonDir(root);
  const admin = adminDirectory(common, path);
  requireThat(
    !operations.some((name) => stat(join(admin, name))) && !('locked' in row),
    'Worktree is locked or has an operation in progress.'
  );
  if (missing) requireMissing(row, path);
  else verifyLocation(path, admin, common);
  const directories = [identifier(common), identifier(admin)];
  const identity = digest([...directories, missing ? path : identifier(path), branch]);
  const index = digest(readFileSync(join(admin, 'index')));
  const registrationDigest = digest([directories, path, branch, row.HEAD, index]);
  return { admin, identity, registrationDigest, index, head: row.HEAD };
}

function requireMissing(row, path) {
  let parent = dirname(path);
  while (!stat(parent)) parent = dirname(parent);
  requireThat(realpathSync(parent) === parent, 'Worktree parent path changed.');
  requireThat(!stat(path) && 'prunable' in row, 'The checkout is no longer missing.');
}

function protection(root, head, branch, { protectedFiles, protectedFileCount }) {
  if (protectedFileCount) return 'Protected files: ' + protectedFileCount + ' (' + protectedFiles.join(', ') + ')';
  if (branch !== null) return null;
  return inspectRefs(root, [{ revision: head, remote: true }]).reason;
}

function inspect(root, checkout, branch, missing, rewind) {
  try {
    const path = missing ? resolve(checkout) : realpathSync(checkout);
    requireThat(!stat(checkout)?.isSymbolicLink(), 'Worktree path is a symbolic link.');
    const { admin, identity, registrationDigest, index, head } = registration(root, path, branch, missing);
    const data = contents(root, path, head, admin, missing, rewind);
    const reason = protection(root, head, branch, data);
    return {
      identity,
      registrationDigest,
      head,
      branch,
      missing,
      ...(rewind && { rewind: true, recoveryCount: data.recoveryCount }),
      protectedFiles: data.protectedFiles,
      protectedFileCount: data.protectedFileCount,
      reason,
      digest: digest([identity, head, { ...data, index }]),
    };
  } catch (error) {
    return { branch, missing, protectedFiles: [], reason: 'Cannot safely remove ' + checkout + ': ' + error.message };
  }
}

export function inspectCheckout(root, path, branch, rewind = false) {
  return inspect(root, path, branch, false, rewind);
}

export function inspectRegistration(root, path, branch) {
  return inspect(root, path, branch, true);
}

function revalidate(root, path, snapshot, rewind) {
  const current = inspect(root, path, snapshot.branch, snapshot.missing, rewind);
  requireThat(!current.reason, current.reason);
  requireThat(current.digest === snapshot.digest, 'The checkout changed after review.');
}

export function prepareRecovery(root, path, snapshot) {
  const directory = beginRecovery(root, path);
  revalidate(root, path, snapshot, { copy: directory });
  return directory;
}

function removalReview(snapshot, directory) {
  if (!snapshot.recoveryCount) return snapshot.rewind;
  requireThat(directory, 'Missing recovery copy. Review this checkout again.');
  return { verify: directory };
}

export function removeCheckout(root, path, snapshot, { checkRefs, directory } = {}) {
  requireThat(snapshot?.digest, 'Review this checkout again.');
  requireThat(!snapshot.reason, snapshot.reason);
  revalidate(root, path, snapshot, removalReview(snapshot, directory));
  checkRefs?.();
  const canonical = snapshot.missing ? resolve(path) : realpathSync(path);
  unregisterCheckout(root, canonical, snapshot);
}

function unregisterCheckout(root, canonical, snapshot) {
  const current = registration(root, canonical, snapshot.branch, snapshot.missing);
  requireThat(
    current.identity === snapshot.identity && current.registrationDigest === snapshot.registrationDigest,
    'Worktree registration changed.'
  );
  git(root, 'worktree', 'remove', '--', canonical);
  requireThat(
    !stat(canonical) && !registrations(root).some((row) => row.worktree === canonical),
    'Worktree removal was not confirmed.'
  );
}
