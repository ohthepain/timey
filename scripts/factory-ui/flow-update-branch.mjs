import { recoverHook } from './delivery-recovery.mjs';
import { importedOperations, runImported } from './import-operations.mjs';
import { temporaryCleanup } from './temporary-checkout.mjs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { dependencyPreflight } from '../verify-preflight.mjs';
import { formatArgs, formattingFiles } from '../format-files.mjs';
import { cleanEnvironment, digest, git, requireThat, writeJson } from './common.mjs';
import {
  recordLocalMergeConflict,
  hasStagedLockChange,
  stagedMergeTree,
  unresolvedMergePaths as conflicts,
} from './flow-merge-state.mjs';
import { permissionFailure } from './strategy-repair.mjs';

const gitOperations = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'];
const paths = (checkout, command, ...args) =>
  git(checkout, command, '-z', ...args)
    .split('\0')
    .filter(Boolean);
const head = (checkout) => git(checkout, 'rev-parse', 'HEAD');
const branch = (checkout) => git(checkout, 'branch', '--show-current');
const status = (checkout) => git(checkout, 'status', '--porcelain', '--untracked-files=all');
const gitPath = (checkout, name) => git(checkout, 'rev-parse', '--path-format=absolute', '--git-path', name);

export async function startingBranchUpstream(flow, readGit) {
  const { remote } = flow.target;
  const branch = flow.destination?.pr ? flow.destination.branch : flow.target.branch;
  const ref = flow.startingPoint?.ref ?? `refs/remotes/${remote}/${branch}`;
  const remoteRef = /^refs\/remotes\/([^/]+)\/(.+)$/.exec(ref);
  if (remoteRef) return { remote: remoteRef[1], branch: remoteRef[2], tracking: ref };
  return localBranchUpstream(ref, readGit);
}

async function localBranchUpstream(ref, readGit) {
  const upstream = await readGit(
    'for-each-ref',
    '--format=%(refname)%09%(upstream:remotename)%09%(upstream:remoteref)%09%(upstream)',
    ref
  );
  const line = upstream.split('\n').find((entry) => entry.startsWith(ref + '\t'));
  const match = /^([^\t]+)\t([\w-][\w.-]*)\trefs\/heads\/([^\t]+)\t(.+)$/.exec(line ?? '');
  requireThat(match, 'The starting branch has no remote upstream. Configure one before running Update Branch.');
  return { remote: match[2], branch: match[3], tracking: match[4] };
}

function checkedMerge({ checkout, branch: issueBranch }, allowMerge = false) {
  requireThat(branch(checkout) === issueBranch, 'The issue branch changed. Open the managed issue branch and retry.');
  const otherOperation = gitOperations.slice(1).some((name) => existsSync(gitPath(checkout, name)));
  const mergePath = gitPath(checkout, 'MERGE_HEAD');
  const merge = existsSync(mergePath) ? readFileSync(mergePath, 'utf8').trim() : '';
  const files = conflicts(checkout);
  requireThat(
    !otherOperation && (!merge ? files.length === 0 : allowMerge && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(merge)),
    'Finish or abort the Git operation already in progress.' +
      (files.length ? ' Conflicted files: ' + files.join(', ') : '')
  );
  return merge;
}

function requireIdleCheckout(workspace) {
  checkedMerge(workspace);
}

function containsTarget(checkout, target, candidate) {
  try {
    git(checkout, 'merge-base', '--is-ancestor', target, candidate);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

function unchangedIndex(checkout, allowed) {
  return paths(checkout, 'ls-files', '--stage')
    .filter((entry) => !allowed.has(entry.slice(entry.indexOf('\t') + 1)))
    .join('\0');
}

function mergeIdentity(checkout, allowed) {
  return {
    target: git(checkout, 'rev-parse', '--verify', 'MERGE_HEAD'),
    head: head(checkout),
    branch: branch(checkout),
    outsideIndex: digest(unchangedIndex(checkout, allowed)),
  };
}

function conflictDecisionPath(checkout) {
  return join(checkout, '.issues', 'evidence', 'update-branch-decision.json');
}

function conflictSnapshot(checkout, files) {
  const diff = execFileSync(
    'git',
    [
      '-C',
      checkout,
      '--literal-pathspecs',
      'diff',
      '--binary',
      '--no-ext-diff',
      '--no-textconv',
      'HEAD',
      '--',
      ...files,
    ],
    { env: cleanEnvironment(), stdio: 'pipe' }
  );
  return digest(JSON.stringify([git(checkout, 'ls-files', '--stage', '-z'), digest(diff)]));
}

function conflictDecisionInput({ question, token }) {
  return { kind: 'branch-conflict', message: question, token };
}

function pendingDecision({ question, token, evidence }) {
  return Object.assign(Error(question), {
    humanInput: conflictDecisionInput({ question, token }),
    evidence,
  });
}

function readDecision(checkout) {
  const path = conflictDecisionPath(checkout);
  if (!existsSync(path)) return;
  const merge = git(checkout, 'rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD');
  if (existsSync(merge)) return JSON.parse(readFileSync(path, 'utf8'));
}

export function pendingBranchDecision(checkout) {
  if (!checkout) return;
  const saved = readDecision(checkout);
  if (saved && !saved.answer) return conflictDecisionInput(saved);
}

function saveDecision(checkout, decision) {
  const path = conflictDecisionPath(checkout);
  mkdirSync(dirname(path), { recursive: true });
  writeJson(path, decision);
}

function retainConflictQuestion(
  checkout,
  { question, summary },
  { files, identity, upstream, fetchedTarget, evidence }
) {
  const pending = {
    token: randomUUID(),
    question: question ?? summary,
    files,
    identity,
    upstream,
    fetchedTarget,
    snapshot: conflictSnapshot(checkout, files),
    evidence,
  };
  saveDecision(checkout, pending);
  throw pendingDecision(pending);
}

function checkConflictResult(result, context) {
  const { checkout, allowed, identity, evidence, signal } = context;
  evidence.push(...(result.evidence ?? []));
  signal.throwIfAborted();
  requireThat(
    JSON.stringify(mergeIdentity(checkout, allowed)) === JSON.stringify(identity),
    'The resolution changed the merge or staged changes outside the conflicted files.'
  );
  if (result.blocker === 'human-input') retainConflictQuestion(checkout, result, context);
}

function requireStagedResolution(checkout, result) {
  requireThat(result.status !== 'blocked', result.summary);
  requireThat(
    conflicts(checkout).length === 0,
    'Codex left unresolved conflicts. ' + (result.summary || 'Inspect the retained worker response.')
  );
  requireFullyStaged(checkout);
}

function requireFullyStaged(checkout) {
  requireThat(
    !git(checkout, 'ls-files', '-mo', '--exclude-standard', '-z'),
    'The resolution left unstaged or untracked files.'
  );
}

function conflictFailure(error, files, evidence = []) {
  error.evidence = evidence.concat(error.evidence ?? []);
  error.message =
    'Resolve or abort the merge in the issue worktree. Files to review: ' + files.join(', ') + '. ' + error.message;
  return error;
}

function conflictRetryMessage(error, attempt) {
  if (attempt === 3) {
    error.message = 'Automatic conflict resolution stopped after 3 attempts. ' + error.message;
    throw error;
  }
  return error.message;
}

const lockMismatch =
  /^Execution preflight: installed dependencies do not match the snapshot lockfile\. Run pnpm install --frozen-lockfile\b/m;

function staleInstallation(checkout) {
  try {
    dependencyPreflight(checkout, checkout, []);
    return false;
  } catch (error) {
    return lockMismatch.test(error.message);
  }
}

async function finishMerge(workspace, target, { invoke, signal }, merge) {
  const { checkout, branch } = workspace;
  const identity = { branch, head: head(checkout), target };

  try {
    return await merge();
  } catch (error) {
    if (importedOperations(checkout)) return retryProjectHook(checkout, identity, invoke, signal, error);
    if (!lockMismatch.test(error.commandOutput ?? '')) throw error;
    signal.throwIfAborted();
    const tree = stagedMergeTree(checkout, identity);
    if (!tree || !(hasStagedLockChange(checkout) || staleInstallation(checkout))) throw error;
    requireFullyStaged(checkout);
    await retryMergeCommit(checkout, identity, tree, invoke, signal, error);
    return error.evidence ?? [];
  }
}

async function retryProjectHook(checkout, identity, invoke, signal, error) {
  signal.throwIfAborted();
  if (
    permissionFailure(error) ||
    !/missing dependencies|dependencies (?:missing|not installed)|cannot find module|command not found/i.test(
      error.commandOutput || ''
    )
  )
    throw error;
  const tree = stagedMergeTree(checkout, identity);
  if (!tree) throw error;
  requireFullyStaged(checkout);
  const home = gitPath(checkout, 'project-hook-evidence');
  const prepared = await runImported(checkout, home, signal, 'prepare');
  if (!prepared?.report.checks.length) throw error;
  signal.throwIfAborted();
  requireFullyStaged(checkout);
  requireThat(stagedMergeTree(checkout, identity) === tree, 'The staged merge changed during project preparation.');
  await invoke('git', ['commit', '--no-edit']);
  return [...(error.evidence ?? []), ...prepared.evidence];
}

async function retryMergeCommit(checkout, identity, tree, invoke, signal, error) {
  try {
    await invoke('pnpm', ['install', '--frozen-lockfile']);
    signal.throwIfAborted();
    requireFullyStaged(checkout);
    requireThat(
      stagedMergeTree(checkout, identity) === tree,
      'The staged merge changed during dependency installation. Review it before retrying.'
    );
    await invoke('git', ['commit', '--no-edit']);
  } catch (failure) {
    failure.evidence = (error.evidence ?? []).concat(failure.evidence ?? []);
    const context = lockMismatch.test(failure.commandOutput ?? '')
      ? 'After pnpm install --frozen-lockfile, installed dependencies do not match the snapshot lockfile.'
      : 'Dependency recovery with pnpm install --frozen-lockfile failed.';
    failure.message = context + ' ' + failure.message;
    throw failure;
  }
}

async function recoverStagedHook(checkout, invoke, error, signal) {
  if (!error.hookSetup) throw error;
  const { head, tree } = error.hookSetup;
  const identity = { head, target: git(checkout, 'rev-parse', 'MERGE_HEAD'), branch: branch(checkout) };
  const folder = join(checkout, '.issues', 'evidence', 'merge-hook-' + tree);
  return recoverHook({ signal }, checkout, folder, error, () => {
    requireFullyStaged(checkout);
    requireThat(tree && stagedMergeTree(checkout, identity) === tree, 'The staged merge changed during hook recovery.');
    return invoke('git', ['commit', '--no-edit']);
  });
}

async function commitConflictResolution(checkout, result, invoke, signal) {
  try {
    requireStagedResolution(checkout, result);
    await invoke('git', ['commit', '--no-edit']);
    return null;
  } catch (error) {
    if (error.hookSetup) {
      await recoverStagedHook(checkout, invoke, error, signal);
      return null;
    }
    const dependencyFailure = error.commandOutput?.match(
      /^Execution preflight: (?:installed dependenc(?:ies|y lock)|workspace dependencies)[^\r\n]*Run pnpm install --frozen-lockfile[^\r\n]*/m
    );
    if (dependencyFailure) {
      error.message = dependencyFailure[0] + ' ' + error.message;
      throw error;
    }
    const terminal = [signal.aborted, permissionFailure(error)];
    if (terminal.some(Boolean)) throw error;
    return error;
  }
}

async function resolveConflictAttempts(context) {
  const { checkout, target, files, invoke, repair, signal, evidence, decision } = context;
  let previousFailure;
  for (let attempt = context.startAttempt; attempt <= 3; attempt++) {
    signal.throwIfAborted();
    const result = await repair(files, target, { attempt, previousFailure, decision });
    checkConflictResult(result, context);
    const failure = await commitConflictResolution(checkout, result, invoke, signal);
    if (!failure) return evidence;
    previousFailure = conflictRetryMessage(failure, attempt);
  }
}

export async function resolveConflicts({ checkout, branch: issueBranch }, target, files, operations, decision) {
  const { invoke, repair, signal, upstream, fetchedTarget } = operations;
  const allowed = new Set(files);
  const evidence = [];
  try {
    const identity = mergeIdentity(checkout, allowed);
    requireThat(
      identity.target === target && identity.branch === issueBranch,
      'The merge target or issue branch changed.'
    );
    return await resolveConflictAttempts({
      startAttempt: operations.startAttempt ?? 1,
      checkout,
      target,
      files,
      invoke,
      repair,
      signal,
      allowed,
      identity,
      evidence,
      upstream,
      fetchedTarget,
      decision,
    });
  } catch (error) {
    if (error.humanInput) throw error;
    throw conflictFailure(error, files, evidence);
  }
}

export async function withMergeFetches(checkout, run, reportCleanupError = console.warn) {
  const scope = 'refs/timey/merge/' + randomUUID();
  const refs = new Map();
  const fetchBranch = async ({ remote, branch }, invoke) => {
    validateFetchBranch(checkout, remote, branch);
    const key = remote + '/' + branch;
    if (!refs.has(key)) refs.set(key, scope + '/' + refs.size);
    const ref = refs.get(key);
    try {
      await invoke('git', [
        'fetch',
        '--no-tags',
        '--no-write-fetch-head',
        '--refmap=',
        remote,
        '+refs/heads/' + branch + ':' + ref,
      ]);
    } catch (error) {
      const output = [error.message, error.stderr, error.commandOutput].join('\n');
      if (
        error.name !== 'AbortError' &&
        /incorrect old value|cannot lock ref|is at [a-f0-9]+ but expected/i.test(output)
      ) {
        error.name = 'MergeRefConflict';
        error.message = `Git could not update private Merge ref ${ref} for ${key}. Check for competing writers or a stale lock on that ref. ${error.message}`;
        error.commandSummary = error.message;
      }
      throw error;
    }
    return git(checkout, 'rev-parse', '--verify', ref);
  };
  try {
    return await run(fetchBranch);
  } finally {
    for (const ref of refs.values()) {
      try {
        git(checkout, 'update-ref', '-d', ref);
      } catch (cause) {
        const error = new Error(`Could not remove private Merge ref ${ref}. ${cause.message}`, { cause });
        try {
          await reportCleanupError(error);
        } catch {
          console.warn(error.message);
        }
      }
    }
  }
}

function validateFetchBranch(checkout, remote, targetBranch) {
  requireThat(targetBranch, 'Choose a destination branch before updating the issue branch.');
  requireThat(
    /^(?!-)[\w.-]+$/.test(remote ?? ''),
    'Configure a valid destination remote before updating the issue branch.'
  );
  git(checkout, 'check-ref-format', '--branch', targetBranch);
}

export async function fetchIssueTarget(checkout, { remote, branch: targetBranch, tracking }, invoke) {
  validateFetchBranch(checkout, remote, targetBranch);
  const refspec = fetchBranchRefspec(targetBranch, tracking ?? 'refs/remotes/' + remote + '/' + targetBranch);
  await invoke('git', ['fetch', '--no-tags', remote, refspec]);
  return git(checkout, 'rev-parse', '--verify', refspec.split(':')[1] ?? 'FETCH_HEAD');
}

function fetchBranchRefspec(branch, tracking) {
  const source = 'refs/heads/' + branch;
  return tracking.startsWith('refs/remotes/') ? '+' + source + ':' + tracking : source;
}

export async function mergeIssueTarget(checkout, target, invoke, onConflict, telemetry, message) {
  try {
    await invoke('git', ['merge', '--no-edit', '--no-overwrite-ignore', ...(message ? ['-m', message] : []), target]);
  } catch (error) {
    const files = conflicts(checkout);
    if (!files.length) return recoverStagedHook(checkout, invoke, error);
    await recordLocalMergeConflict(telemetry, checkout);
    return onConflict(files, error);
  }
}

function reportSaveFailure(error) {
  const details = error.commandOutput?.trim().slice(-1000);
  error.message = 'Could not save local changes before merging. ' + error.message;
  if (details) error.message += '\n\n' + details;
  throw error;
}

async function formatLocalChanges(checkout, invoke) {
  if (importedOperations(checkout)) return;
  const formatter = join(checkout, 'node_modules', '.bin', 'vp');
  if (!existsSync(formatter)) return;
  const files = formattingFiles(checkout, paths(checkout, 'diff', '--cached', '--name-only', '--diff-filter=ACMR'));
  if (!files.length) return;
  await invoke(formatter, ['fmt', ...formatArgs(files)]);
  await invoke('git', ['--literal-pathspecs', 'add', '--', ...files]);
}

async function saveLocalChanges(checkout, invoke) {
  if (!status(checkout)) return;
  try {
    await invoke('git', ['add', '-A']);
    await formatLocalChanges(checkout, invoke);
    if (!git(checkout, 'diff', '--cached', '--name-only')) return;
    await invoke('git', ['commit', '-m', 'Save issue work before updating branch']);
  } catch (error) {
    reportSaveFailure(error);
  }
}

export async function moveIssueBase(workspace, previousRef, target, invoke) {
  const { checkout, branch: issueBranch } = workspace;
  requireIdleCheckout(workspace);
  const current = head(checkout);
  const boundary = replayBoundary(workspace, previousRef, current);
  requireThat(
    !git(checkout, 'rev-list', '--merges', current, '^' + boundary, '^' + target),
    'The issue has merge commits outside the selected branch. Move its changes manually before changing the starting branch.'
  );
  await saveLocalChanges(checkout, invoke);
  requireIdleCheckout(workspace);
  requireThat(!status(checkout), 'Files changed while saving local work. Review the issue worktree and retry.');
  const saved = head(checkout);
  const prepared = await prepareIssueBase(checkout, saved, boundary, target, invoke);
  requireIdleCheckout(workspace);
  requireThat(
    head(checkout) === saved && !status(checkout),
    'The issue checkout changed during the move. Review it before retrying.'
  );
  if (prepared !== saved) await invoke('git', ['checkout', '--no-overwrite-ignore', '-B', issueBranch, prepared]);
}

function replayBoundary({ checkout, base }, previousRef, current) {
  requireThat(containsTarget(checkout, base, current), 'The issue branch no longer contains its saved base.');
  const previous = existingStartingRef(checkout, previousRef) ?? base;
  const fork = mergeBase(checkout, previous, current) ?? base;
  return containsTarget(checkout, base, fork) ? fork : base;
}

function existingStartingRef(checkout, ref) {
  if (ref && git(checkout, 'for-each-ref', '--format=%(refname)', '--', ref) === ref) return ref;
}

function mergeBase(checkout, left, right) {
  try {
    return git(checkout, 'merge-base', left, right);
  } catch (error) {
    if (error.status !== 1) throw error;
  }
}

async function prepareIssueBase(checkout, saved, boundary, target, invoke) {
  if (containsTarget(checkout, target, saved) && containsTarget(checkout, boundary, target)) return saved;
  if (saved === boundary) return target;
  return replayIssueCommits(checkout, saved, boundary, target, invoke);
}

async function replayIssueCommits(checkout, saved, boundary, target, invoke) {
  const scratch = mkdtempSync(join(tmpdir(), 'timey-move-branch-'));
  const replay = join(scratch, 'replay');
  await invoke('git', ['worktree', 'add', '--detach', replay, saved]);
  const cleanup = temporaryCleanup(checkout, replay, saved, { emptyParent: true });
  try {
    await invoke('git', [
      '-C',
      replay,
      'rebase',
      '--no-autostash',
      '--no-update-refs',
      '--no-rebase-merges',
      '--onto',
      target,
      boundary,
    ]).catch((error) => reportReplayFailure(replay, error));
    return head(replay);
  } finally {
    cleanup();
  }
}

function reportReplayFailure(replay, error) {
  const files = conflicts(replay);
  if (files.length)
    error.message =
      'The saved issue changes conflict with the selected branch. The original worktree retains them. Files: ' +
      files.join(', ');
  throw error;
}

export async function abortPendingMerge(workspace, invoke) {
  const { checkout, branch: issueBranch } = workspace;
  requireThat(branch(checkout) === issueBranch, 'The issue branch changed. Open the managed issue branch and retry.');
  const active = gitOperations.filter((name) => existsSync(gitPath(checkout, name)));
  if (!active.includes('MERGE_HEAD')) return;
  requireThat(active.length === 1, 'Finish the other Git operation before updating the issue branch.');
  await invoke('git', ['merge', '--abort']);
  rmSync(conflictDecisionPath(checkout), { force: true });
}

function hasOutsideEdits(checkout, files) {
  return paths(checkout, 'ls-files', '-m', '-o', '--exclude-standard').some((path) => !files.has(path));
}

function requireConflictCheckout(workspace, files, identity, saved) {
  const { checkout } = workspace;
  requireThat(
    identity.branch === workspace.branch,
    'The issue branch changed. Open the managed issue branch and retry.'
  );
  requireThat(
    identity.outsideIndex === saved.identity.outsideIndex && !hasOutsideEdits(checkout, files),
    'The pending merge has changes outside the conflicted files. Review them before retrying Update Branch.'
  );
}

function answerConflict(checkout, saved, { token, text } = {}) {
  if (token !== saved.token) {
    if (!saved.answer) throw pendingDecision(saved);
    return { question: saved.question, answer: saved.answer };
  }
  requireThat(typeof text === 'string', 'Enter the conflict decision as text.');
  const answer = text.trim();
  requireThat(answer.length > 0 && answer.length <= 24000, 'Enter the conflict decision in up to 24,000 characters.');
  saveDecision(checkout, { ...saved, answer });
  return { question: saved.question, answer };
}

function hasMergeProgress(checkout) {
  requireThat(
    existsSync(gitPath(checkout, 'AUTO_MERGE')),
    'Git did not retain the original merge tree. Review the pending merge before updating.'
  );
  const staged = paths(checkout, 'diff', '--cached', '--name-only', '--diff-filter=ACDMRT', 'AUTO_MERGE', '--');
  const resolved = new Set(
    paths(checkout, 'ls-files', '--resolve-undo').map((entry) => entry.slice(entry.indexOf('\t') + 1))
  );
  const unrelated = staged.filter((path) => !resolved.has(path));
  requireThat(!unrelated.length, 'Preserve staged edits outside the merge before updating: ' + unrelated.join(', '));
  return resolved.size > 0 || Boolean(git(checkout, 'diff', '--name-only', '--diff-filter=ACDMRT', 'AUTO_MERGE', '--'));
}

async function recoverBranchMerge(workspace, pending, target, operations) {
  const { checkout } = workspace;
  const { invoke } = operations;
  requireThat(
    containsTarget(checkout, pending, target),
    'The merge in progress is outside the fetched starting branch history. Review the pending merge before updating.'
  );
  const files = conflicts(checkout);
  const started = hasMergeProgress(checkout);
  if (pending !== target && files.length && !started) {
    await abortPendingMerge(workspace, invoke);
    return [];
  }
  return completePendingMerge(workspace, pending, files, operations);
}

async function completePendingMerge(workspace, pending, files, operations, decision) {
  if (files.length) return resolveConflicts(workspace, pending, files, operations, decision);
  requireFullyStaged(workspace.checkout);
  await operations
    .invoke('git', ['commit', '--no-edit'])
    .catch((error) => recoverStagedHook(workspace.checkout, operations.invoke, error, operations.signal));
  return [];
}

async function resumeConflict(workspace, saved, operations, answer) {
  const { checkout } = workspace;
  const { invoke, upstream, fetchedTarget } = operations;
  const allowed = new Set(saved.files);
  const identity = mergeIdentity(checkout, allowed);
  requireConflictCheckout(workspace, allowed, identity, saved);
  const sameSnapshot = saved.snapshot === conflictSnapshot(checkout, saved.files);
  const sameMerge = JSON.stringify(identity) === JSON.stringify(saved.identity) && upstream === saved.upstream;
  const files = conflicts(checkout);
  if (sameMerge && fetchedTarget === (saved.fetchedTarget ?? saved.identity.target)) {
    const decision = sameSnapshot ? answerConflict(checkout, saved, answer) : undefined;
    if (sameSnapshot || files.length) {
      return resolveConflicts(workspace, identity.target, files.length ? files : saved.files, operations, decision);
    }
  }
  if (sameMerge && !sameSnapshot && !files.length) {
    return recoverBranchMerge(workspace, identity.target, fetchedTarget, operations);
  }
  requireThat(
    sameSnapshot,
    'The target or issue head and the conflict changed. Review the local resolutions before updating.'
  );
  await abortPendingMerge(workspace, invoke);
  return [];
}

async function reconcileBranchMerge(workspace, pending, operations, answer) {
  const { checkout } = workspace;
  const saved = readDecision(checkout);
  const evidence = saved
    ? await resumeConflict(workspace, saved, operations, answer)
    : await recoverBranchMerge(workspace, pending, operations.fetchedTarget, operations);
  rmSync(conflictDecisionPath(checkout), { force: true });
  return evidence;
}

function mergeFetchedTarget(workspace, target, operations, telemetry) {
  const { checkout } = workspace;
  const { invoke, signal } = operations;
  return finishMerge(workspace, target, operations, () =>
    mergeIssueTarget(
      checkout,
      target,
      invoke,
      (files, error) => {
        if (error.name === 'AbortError') throw error;
        signal.throwIfAborted();
        return resolveConflicts(workspace, target, files, operations);
      },
      telemetry,
      operations.message
    )
  );
}

function publicationDecision(checkout, saved, operations, answer) {
  const identity = mergeIdentity(checkout, new Set(saved.files));
  requireThat(
    JSON.stringify(identity) === JSON.stringify(saved.identity) && operations.upstream === saved.upstream,
    'The pending merge does not match the saved conflict decision. Review the merge before publishing.'
  );
  if (operations.fetchedTarget !== saved.fetchedTarget) return;
  if (saved.snapshot === conflictSnapshot(checkout, saved.files)) return answerConflict(checkout, saved, answer);
}

async function recoverPublicationMerge(workspace, pending, operations, answer) {
  const { checkout } = workspace;
  requireThat(
    containsTarget(checkout, pending, operations.fetchedTarget),
    'The pending merge is outside the destination history. Review it before publishing.'
  );
  const files = conflicts(checkout);
  requireThat(
    !hasOutsideEdits(checkout, new Set(files)),
    'The pending merge has changes outside the conflicted files.'
  );
  hasMergeProgress(checkout);
  const saved = readDecision(checkout);
  const decision = saved && publicationDecision(checkout, saved, operations, answer);
  return completePendingMerge(workspace, pending, files, operations, decision);
}

export async function mergePublicationTarget(
  workspace,
  { head: expectedHead, target, pending = '', upstream, invoke, repair, signal, answer, telemetry, message }
) {
  const { checkout } = workspace;
  const operations = { invoke, repair, signal, upstream, fetchedTarget: target, message };
  if (pending) await recordLocalMergeConflict(telemetry, checkout);
  signal.throwIfAborted();
  requireThat(
    checkedMerge(workspace, true) === pending && head(checkout) === expectedHead,
    'The issue checkout changed before updating. Review Publish again.'
  );
  if (!pending) {
    requireThat(!status(checkout), 'The issue checkout changed before updating. Review Publish again.');
    return (await mergeFetchedTarget(workspace, target, operations, telemetry)) ?? [];
  }
  const evidence = await finishMerge(workspace, pending, operations, () =>
    recoverPublicationMerge(workspace, pending, operations, answer)
  );
  rmSync(conflictDecisionPath(checkout), { force: true });
  return evidence;
}

export async function updateIssueBranch(workspace, upstream, invoke, repair, signal, answer, telemetry) {
  const { checkout } = workspace;
  signal.throwIfAborted();
  const pending = checkedMerge(workspace, true);
  const current = head(checkout);
  const target = await fetchIssueTarget(checkout, upstream, invoke);
  signal.throwIfAborted();
  requireThat(
    checkedMerge(workspace, true) === pending && head(checkout) === current,
    'The issue checkout changed while fetching the starting branch. Review it before retrying.'
  );
  const operations = { invoke, repair, signal, upstream: JSON.stringify(upstream), fetchedTarget: target };
  if (pending) await recordLocalMergeConflict(telemetry, checkout);
  const recovered = pending
    ? await finishMerge(workspace, pending, operations, () =>
        reconcileBranchMerge(workspace, pending, operations, answer ?? undefined)
      )
    : [];
  signal.throwIfAborted();
  requireIdleCheckout(workspace);
  const beforeUpdate = head(checkout);
  if (containsTarget(checkout, target, beforeUpdate))
    return updateResult(checkout, current, target, beforeUpdate, recovered);

  await saveLocalChanges(checkout, invoke);
  signal.throwIfAborted();
  requireIdleCheckout(workspace);
  requireThat(!status(checkout), 'Files changed while saving local work. Review the issue worktree before updating.');
  const savedHead = head(checkout);
  const evidence = await mergeFetchedTarget(workspace, target, operations, telemetry);
  const result = head(checkout);
  requireThat(containsTarget(checkout, target, result), 'The issue branch does not contain the fetched commit.');
  requireThat(result !== savedHead, 'Git did not move the issue branch to the updated commit.');
  return updateResult(checkout, current, target, result, recovered.concat(evidence ?? []));
}

function updateResult(checkout, original, target, result, evidence) {
  if (result === original) return { target, head: result, message: 'Already up to date.', evidence };
  const message =
    result === target ? 'Fast-forwarded to ' + target + '.' : git(checkout, 'show', '-s', '--format=%B', result);
  return { target, head: result, updated: true, message, evidence };
}
