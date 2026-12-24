import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { cleanEnvironment, git, requireThat } from './common.mjs';

const exec = promisify(execFile);
const operations = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'];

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
    !operations.some((name) => existsSync(git(checkout, 'rev-parse', '--path-format=absolute', '--git-path', name))),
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
    [head, running].every((base) => containsFactoryRevision(checkout, base, revision)),
    'The Factory checkout and its upstream have diverged. Reconcile them before updating.'
  );
  requireClean(checkout);
  return candidate;
}

function upstreamBehind(checkout, revision, head) {
  return revision !== head && containsFactoryRevision(checkout, revision, head);
}

export function applyFactoryUpdate(checkout, candidate) {
  const source = upstream(checkout);
  const head = git(checkout, 'rev-parse', 'HEAD');
  requireThat(
    Object.keys(source).every((key) => source[key] === candidate[key]) &&
      [candidate.head, candidate.revision].includes(head),
    'The Factory checkout or upstream changed during the update check. Retry Update.'
  );
  requireClean(checkout);
  if (candidate.revision !== head) {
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
      candidate.revision
    );
  }
  return candidate.revision;
}
