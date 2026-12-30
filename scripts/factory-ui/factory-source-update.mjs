import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { cleanEnvironment, git, requireThat } from './common.mjs';

const exec = promisify(execFile);
const operations = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'];

const operationPaths = ['rev-parse', '--path-format=absolute', ...operations.flatMap((name) => ['--git-path', name])];
const hasOperation = (paths) =>
  paths
    .trim()
    .split('\n')
    .some((path) => existsSync(path));

export async function pullBlockedByLocalChanges(checkout) {
  const options = { cwd: checkout, env: cleanEnvironment(), timeout: 2000 };
  try {
    const paths = await exec('git', operationPaths, options);
    if (hasOperation(paths.stdout)) return true;
    const conflicts = await exec('git', ['ls-files', '--unmerged'], options);
    return Boolean(conflicts.stdout);
  } catch {
    return undefined;
  }
}

export function containsFactoryRevision(checkout, revision, head) {
  try {
    git(checkout, 'merge-base', '--is-ancestor', revision, head);
    return true;
  } catch (error) {
    if ([1, 128].includes(error.status)) return false;
    throw error;
  }
}

export function upstream(checkout) {
  const branch = git(checkout, 'branch', '--show-current');
  requireThat(branch, 'Check out a Factory branch with an upstream to use Update.');
  const ref = `refs/heads/${branch}`;
  const output = git(
    checkout,
    'for-each-ref',
    '--format=%(refname)%09%(upstream:remotename)%09%(upstream:remoteref)%09%(upstream)',
    ref
  );
  const [, remote = '', remoteRef = '', tracking = ''] = output.split('\t');
  requireThat(
    [remote, remote !== '.', remoteRef.startsWith('refs/heads/'), tracking.startsWith('refs/remotes/')].every(Boolean),
    'Configure a remote upstream for the installed Factory branch to use Update.'
  );
  return { branch, remote, remoteRef, tracking };
}

export function requireIdleGit(checkout) {
  requireThat(
    !hasOperation(git(checkout, ...operationPaths)),
    'Finish the Git operation in the Factory checkout before updating.'
  );
}

function requireClean(checkout) {
  requireIdleGit(checkout);
  requireThat(
    !git(checkout, 'status', '--porcelain', '--untracked-files=all'),
    'Preserve local changes in the Factory checkout before updating.'
  );
}

export async function fetchUpstream(checkout) {
  const source = upstream(checkout);
  const head = git(checkout, 'rev-parse', 'HEAD');
  const { remote, remoteRef, tracking } = source;
  await exec(
    'git',
    [
      '-C',
      checkout,
      'fetch',
      '--no-tags',
      '--no-recurse-submodules',
      '--no-write-fetch-head',
      '--',
      remote,
      `+${remoteRef}:${tracking}`,
    ],
    {
      env: { ...cleanEnvironment(), GIT_TERMINAL_PROMPT: '0' },
      timeout: 30_000,
    }
  );
  const revision = git(checkout, 'rev-parse', '--verify', tracking + '^{commit}');
  return { ...source, head, revision };
}

export async function fetchFactoryUpdate({ checkout, revision: running }) {
  const candidate = await fetchUpstream(checkout);
  const { revision, head } = candidate;
  if (revision === running) return null;
  if (upstreamBehind(checkout, revision, head)) return null;
  requireThat(
    [head, revision].some((tip) => containsFactoryRevision(checkout, running, tip)),
    'The running Factory revision is missing from both branches. Reconcile them before updating.'
  );
  requireClean(checkout);
  if (containsFactoryRevision(checkout, head, revision)) return candidate;
  return { ...candidate, mergeTree: updateTree(checkout, head, revision) };
}

function updateTree(checkout, head, revision) {
  try {
    return git(checkout, 'merge-tree', '--write-tree', head, revision);
  } catch (error) {
    if (error.status !== 1) throw error;
    throw Error('Resolve merge conflicts between the Factory checkout and its upstream before updating.');
  }
}

function upstreamBehind(checkout, revision, head) {
  return revision !== head && containsFactoryRevision(checkout, revision, head);
}

function installedUpdate(checkout, { mergeTree, head, revision }, current) {
  if (!mergeTree) return current === revision;
  return git(checkout, 'show', '-s', '--format=%T %P', current) === `${mergeTree} ${head} ${revision}`;
}

function updateCommit(checkout, { mergeTree, head, revision, branch }) {
  if (!mergeTree) return revision;
  return git(
    checkout,
    'commit-tree',
    mergeTree,
    '-p',
    head,
    '-p',
    revision,
    '-m',
    `Merge upstream into ${branch} for Factory Update`
  );
}

export function applyFactoryUpdate(checkout, candidate) {
  const source = upstream(checkout);
  const head = git(checkout, 'rev-parse', 'HEAD');
  const installed = installedUpdate(checkout, candidate, head);
  requireThat(
    Object.keys(source).every((key) => source[key] === candidate[key]) && (candidate.head === head || installed),
    'The Factory checkout or upstream changed during the update check. Retry Update.'
  );
  requireClean(checkout);
  if (installed) return head;
  const revision = updateCommit(checkout, candidate);
  git(
    checkout,
    '-c',
    'submodule.recurse=false',
    'merge',
    '--ff-only',
    '--no-overwrite-ignore',
    '--no-edit',
    '--no-autostash',
    '--',
    revision
  );
  return revision;
}
