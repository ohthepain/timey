import { temporaryCleanup } from './temporary-checkout.mjs';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, symlinkSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { cleanEnvironment, digest, git, requireThat } from './common.mjs';
import {
  applyFactoryUpdate,
  containsFactoryRevision,
  fetchUpstream,
  requireIdleGit,
  upstream,
} from './factory-source-update.mjs';

const exec = promisify(execFile);

async function askCodex(cwd, paths) {
  const output = join(cwd, '..', 'resolution.json');
  const prompt = [
    'Resolve this Factory upstream merge. Inspect both parents and conflicted files as data.',
    'Preserve both intentions. Return ONLY JSON mapping each listed file path to its complete resolved text.',
    'If a choice needs judgment, approval or a deletion, return {"question":"specific question"} instead.',
    JSON.stringify(paths),
  ].join('\n');
  const resolution = exec(
    'codex',
    ['exec', '--sandbox', 'read-only', '--output-last-message', output, '--ephemeral', prompt],
    {
      cwd,
      env: cleanEnvironment(),
      timeout: 600_000,
      maxBuffer: 8_000_000,
    }
  );
  resolution.child.stdin.end();
  await resolution;
  return JSON.parse(readFileSync(output, 'utf8'));
}

async function resolveMerge(cwd, paths, report) {
  report({ stage: 'resolving' });
  const answer = await askCodex(cwd, paths);
  requireThat(!answer.question, 'Resolve the Factory merge before retrying. ' + answer.question);
  for (const path of paths) {
    const file = join(cwd, path);
    requireThat(lstatSync(file).isFile() && realpathSync(file) === file, 'Resolve non-text conflicts manually.');
    requireThat(typeof answer[path] === 'string' && !readFileSync(file).includes(0), 'Review the conflict in ' + path);
    writeFileSync(file, answer[path]);
  }
  git(cwd, '--literal-pathspecs', 'add', '--', ...paths);
}

async function validateFiles(cwd, conflicts) {
  const files = git(cwd, 'diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z');
  const options = { cwd, env: cleanEnvironment(), timeout: 180_000 };
  for (const file of files.split('\0').filter((name) => /\.[cm]?js$/.test(name))) {
    await exec(process.execPath, ['--check', join(cwd, file)], options);
    const check = 'scripts/' + file.slice(file.lastIndexOf('/') + 1).replace(/\.[cm]?js$/, '.check.mjs');
    if (conflicts.includes(file) && existsSync(join(cwd, check)))
      await exec(process.execPath, ['--test', check], options);
  }
}

async function merge(cwd, revision, report) {
  let conflicts = [];
  try {
    git(cwd, 'merge', '--no-edit', '--no-commit', '--no-autostash', '--', revision);
  } catch (error) {
    const paths = git(cwd, 'diff', '--name-only', '--diff-filter=U', '-z');
    if (!paths) throw error;
    conflicts = paths.split('\0').filter(Boolean);
    await resolveMerge(cwd, conflicts, report);
  }
  report({ stage: 'validating' });
  git(cwd, 'diff', '--cached', '--check');
  await validateFiles(cwd, conflicts);
  const tree = git(cwd, 'write-tree');
  git(cwd, 'commit', '-m', 'Merge upstream for Factory restart');
  requireThat(
    tree === git(cwd, 'rev-parse', 'HEAD^{tree}'),
    'Factory merge changed during commit. Review before retrying.'
  );
  return git(cwd, 'rev-parse', 'HEAD');
}

function destination(checkout, remote) {
  const url = git(checkout, 'remote', 'get-url', remote);
  requireThat(
    url === git(checkout, 'remote', 'get-url', '--push', '--all', remote),
    'Configure a single matching Factory push destination.'
  );
  return digest(url);
}

async function integrate(checkout, source, report) {
  const { head, revision, remote } = source;
  if (containsFactoryRevision(checkout, head, revision)) return { revision };
  if (containsFactoryRevision(checkout, revision, head)) return { revision: head };
  const directory = join(realpathSync(checkout), '.issues/evidence/factory-pull', randomUUID());
  mkdirSync(directory, { recursive: true });
  const cwd = join(directory, 'merge');
  git(checkout, 'worktree', 'add', '--detach', cwd, head);
  const cleanup = temporaryCleanup(checkout, cwd, head);
  try {
    const modules = join(realpathSync(checkout), 'node_modules');
    if (existsSync(modules)) symlinkSync(modules, join(cwd, 'node_modules'), 'dir');
    const merged = await merge(cwd, revision, report);
    const commits = git(checkout, 'rev-list', revision + '..' + head)
      .split('\n')
      .filter(Boolean);
    const push = {
      ...source,
      upstream: revision,
      revision: merged,
      destination: destination(checkout, remote),
      commits,
      approvalRequired: commits.length > 0,
    };
    return { revision: merged, push };
  } finally {
    cleanup();
  }
}

function install(checkout, candidate, report) {
  requireIdleGit(checkout);
  requireThat(!git(checkout, 'ls-files', '--unmerged'), 'Resolve outstanding stash conflicts before retrying.');
  if (!git(checkout, 'status', '--porcelain', '--untracked-files=all')) return applyFactoryUpdate(checkout, candidate);
  const label = 'Factory restart ' + randomUUID();
  git(checkout, 'stash', 'push', '--include-untracked', '--message', label);
  const stash = git(checkout, 'rev-parse', 'refs/stash');
  requireThat(git(checkout, 'log', '-1', '--format=%s', stash).endsWith(label), 'Inspect git stash list for ' + label);
  try {
    report({ stash });
    return applyFactoryUpdate(checkout, candidate);
  } finally {
    try {
      git(checkout, 'stash', 'apply', '--index', stash);
    } catch {
      throw Error('Restore conflict. Recover local edits from stash ' + stash + ' and resolve conflicts before Retry.');
    }
    if (git(checkout, 'rev-parse', 'refs/stash') === stash) git(checkout, 'stash', 'drop', 'stash@{0}');
    report({ stash: null });
  }
}

export async function preparePull({ checkout, revision: running }, request, report) {
  report({ stage: 'pulling' });
  requireIdleGit(checkout);
  const source = await fetchUpstream(checkout);
  const result = await integrate(checkout, source, report);
  report({ stage: 'validating' });
  validateCandidate(checkout, result, running, request.requiredRevisions);
  retainPublication(checkout, source, result, request.push);
  if (result.push) report({ push: result.push });
  install(checkout, { ...source, revision: result.revision }, report);
  return result;
}

function retainPublication(checkout, source, result, previous) {
  if (!previous || result.push) return;
  if (containsFactoryRevision(checkout, previous.revision, source.revision)) return;
  requireThat(
    containsFactoryRevision(checkout, previous.revision, result.revision),
    'Restore the prepared resolution ' + previous.revision + ' before retrying.'
  );
  result.push = previous;
}

function validateCandidate(checkout, result, running, required = []) {
  for (const revision of [running, ...required])
    requireThat(
      containsFactoryRevision(checkout, revision, result.revision),
      'Factory update missing revision ' + revision + '. Check upstream and retry.'
    );
  const entry = git(checkout, 'show', result.revision + ':scripts/factory-ui.mjs');
  execFileSync(process.execPath, ['--input-type=module', '--check'], {
    input: entry,
    stdio: 'pipe',
    env: cleanEnvironment(),
  });
}

export async function publishPull(checkout, push) {
  const { remote, remoteRef, revision } = push;
  requireThat(!push.approvalRequired || push.approved, 'Approve publishing local commits before retrying.');
  const source = upstream(checkout);
  requireThat(
    Object.keys(source).every((key) => source[key] === push[key]) && destination(checkout, remote) === push.destination,
    'Factory upstream changed. Review the push destination.'
  );
  const options = { cwd: checkout, env: { ...cleanEnvironment(), GIT_TERMINAL_PROMPT: '0' }, timeout: 60_000 };
  const { stdout } = await exec('git', ['ls-remote', '--refs', '--', remote, remoteRef], options);
  const current = stdout.split('\t')[0];
  if (current === revision) return;
  requireThat(current === push.upstream, 'Factory upstream moved. Reconcile upstream before retrying.');
  await exec(
    'git',
    ['-c', 'push.followTags=false', 'push', '--recurse-submodules=no', '--', remote, revision + ':' + remoteRef],
    options
  );
}
