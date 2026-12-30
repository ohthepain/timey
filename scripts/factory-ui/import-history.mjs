import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  constants,
  readlinkSync,
  symlinkSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { digest, git, requireThat, writeJson } from './common.mjs';

import { inspectRefs, withCleanupLock } from './cleanup-safety.mjs';

const operations = 'factory.operations.json';
const ignore = '*\n';
const stat = (path) => lstatSync(path, { throwIfNoEntry: false });

function archivable(name, info) {
  return name !== '.git' && (info.isDirectory() || info.isFile());
}

function inventory(dir, prefix = '') {
  const entries = [];
  for (const name of readdirSync(join(dir, prefix)).sort()) {
    const key = join(prefix, name);
    const path = join(dir, key);
    const info = lstatSync(path);
    requireThat(archivable(name, info), 'Resolve worktrees, symlinks or special files before archiving ' + key);
    if (info.isDirectory()) {
      entries.push([key, null]);
      for (const item of inventory(dir, key)) entries.push(item);
    } else entries.push([key, digest(readFileSync(path))]);
  }
  return entries;
}

function snapshot(dir) {
  if (!stat(dir)) return [];
  requireThat(stat(dir).isDirectory(), 'The Issues folder must be a local directory.');
  return inventory(dir);
}

function verify(dir, manifest) {
  requireThat(
    JSON.stringify(inventory(dir)) === JSON.stringify(manifest),
    'Factory history changed or is incomplete. Nothing more was removed.'
  );
}

function missingEntries(target, manifest) {
  const present = new Map(inventory(target));
  for (const [key, hash] of manifest) {
    if (present.has(key)) {
      requireThat(present.get(key) === hash, 'Preserved a conflicting local file at ' + key);
    }
  }
  return manifest.filter(([key]) => !present.has(key));
}

function copyMissing(source, target, manifest) {
  for (const [key, hash] of missingEntries(target, manifest)) {
    const path = join(target, key);
    if (hash === null) mkdirSync(path);
    else copyFileSync(join(source, key), path, constants.COPYFILE_EXCL);
  }
}

function planLink(root, state) {
  requireThat(
    !stat(join(root, '.issues')) && !git(root, 'ls-files', '--', '.issues'),
    'Preserve existing .issues. Select it or move it before choosing a custom folder.'
  );
  requireThat(
    !state.original.length && !git(root, 'ls-files', '--', state.issuesFolder),
    'Choose an empty folder for a new issue store.'
  );
  state.exclude = '\n# Factory issues ' + randomUUID() + '\n/.issues\n';
}

function beginSetup({ root, dir, state, file }) {
  state.original = snapshot(dir).map(([key]) => key);
  state.ignore = privateHistoryRules(root, state.issuesFolder);
  if (state.issuesFolder !== '.issues') planLink(root, state);
  state.ownsDirectory = !stat(dir);
  if (!state.ownsDirectory) state.directory = directoryIdentity(dir);
  state.phase = 'initializing';
  writeJson(file, state);
}

function linkInfo(root, state) {
  const link = join(root, '.issues');
  const matches = stat(link)?.isSymbolicLink() && readlinkSync(link) === state.issuesFolder;
  const path = resolve(root, git(root, 'rev-parse', '--git-path', 'info/exclude'));
  requireThat(!stat(path) || stat(path).isFile(), 'Git exclude must be a local file.');
  const text = stat(path) ? readFileSync(path, 'utf8') : '';
  return { matches, link, text, state, path };
}

function customLink({ root, state }, remove = false) {
  if (!state.exclude) return;
  const info = linkInfo(root, state);
  if (remove) return removeLink(info);
  createLink(root, info);
}

function createLink(root, { matches, link, text, state, path }) {
  requireThat(!stat(link) || matches, 'Existing .issues cannot be replaced.');
  if (!text.includes(state.exclude)) appendFileSync(path, state.exclude);
  if (!matches) symlinkSync(state.issuesFolder, link, 'dir');
  requireThat(
    git(root, 'check-ignore', '--', '.issues') === '.issues',
    'Ignore the local .issues link before continuing.'
  );
}

function directoryIdentity(dir) {
  const info = lstatSync(dir, { bigint: true });
  requireThat(info.isDirectory(), 'Cannot initialize a linked Issues folder.');
  return [info.dev, info.ino, info.birthtimeNs].join('/');
}

function prepareDirectory({ dir, state, file }) {
  if (!stat(dir)) {
    mkdirSync(dir, { mode: 0o700 });
    state.directory = directoryIdentity(dir);
  }
  state.directory ??= directoryIdentity(dir);
  requireThat(
    state.directory === directoryIdentity(dir),
    'The Issues directory was replaced. Its contents are preserved.'
  );
  writeJson(file, state);
  protectHistory(dir, state.ignore);
}

function privateHistoryRules(root, folder) {
  const paths = git(root, 'ls-files', '-z', '--others', '--exclude-standard', '--', folder);
  const rules = new Set([ignore]);
  for (const path of paths.split('\0').filter(Boolean)) {
    const parts = path.split('/').slice(1);
    requireThat(
      parts.every((part) => /^[\w. -]+$/.test(part) && !part.endsWith(' ')),
      'Preserve unusual file names by choosing an empty Issues folder.'
    );
    for (let i = 1; i <= parts.length; i++) rules.add('!/' + parts.slice(0, i).join('/') + '\n');
  }
  return [...rules].join('');
}
function protectHistory(dir, rules = ignore) {
  const ignorePath = join(dir, '.gitignore');
  if (!stat(ignorePath)) writeFileSync(ignorePath, rules, { flag: 'wx' });
  requireThat(
    stat(ignorePath).isFile() && protectedRules(readFileSync(ignorePath, 'utf8'), rules),
    'Protect local history by adding * to the end of the Issues folder .gitignore.'
  );
}

function initialize(ctx, restore) {
  const { dir, state, file } = ctx;
  requireThat(state.phase !== 'archived', 'Finish removal before initializing.');
  if (restore) {
    requireThat(state.archive, 'No archived Factory history.');
    verify(state.archive, state.manifest);
  }
  if (!state.phase) beginSetup(ctx);
  prepareDirectory(ctx);
  customLink(ctx);
  if (restore) copyMissing(state.archive, dir, state.manifest);
  state.phase = 'ready';
  writeJson(file, state);
}

function verifyArchive(state) {
  if (state.phase === 'archived') verify(state.archive, state.manifest);
}

function archiveHistory({ dir, home, state, file }) {
  if (state.phase === 'archived') return;
  const manifest = snapshot(dir);
  const originals = new Set(state.original);
  if (!manifest.some(([key]) => key !== '.gitignore' && !originals.has(key))) return;
  const archive = join(home, 'archives', randomUUID());
  mkdirSync(archive, { recursive: true, mode: 0o700 });
  copyMissing(dir, archive, manifest);
  verify(archive, manifest);
  verify(dir, manifest);
  Object.assign(state, { archive, manifest, phase: 'archived' });
  writeJson(file, state);
}

function removableEntries({ root, state, dir }) {
  const original = new Set(state.original);
  const tracked = new Set(git(root, 'ls-files', '-z', '--', state.issuesFolder).split('\0'));
  const hashes = new Map(state.phase === 'archived' ? state.manifest : []);
  hashes.set('.gitignore', digest(state.ignore ?? ignore));
  return removalOrder(dir).filter(
    ([key, hash]) => !original.has(key) && !tracked.has(join(state.issuesFolder, key)) && hashes.get(key) === hash
  );
}

function removeEmpty(path) {
  if (stat(path) && !readdirSync(path).length) rmdirSync(path);
}

function cleanHistory(ctx) {
  for (const [key, hash] of removableEntries(ctx)) removeEntry(ctx.dir, key, hash);
  if (ctx.state.ownsDirectory) removeEmpty(ctx.dir);
}

function remove(ctx) {
  const { state, file } = ctx;
  if (!state.phase) return;
  if (stat(ctx.dir))
    requireThat(
      state.directory === directoryIdentity(ctx.dir),
      'The Issues directory was replaced. Its contents are preserved.'
    );
  archiveHistory(ctx);
  verifyArchive(state);
  customLink(ctx, true);
  cleanHistory(ctx);
  writeJson(file, { archive: state.archive, manifest: state.manifest });
  ctx.state = { archive: state.archive, manifest: state.manifest, issuesFolder: state.issuesFolder };
}

function deleteHistory({ state, home, file }, confirmation) {
  requireThat(
    !state.phase && state.archive && confirmation === 'DELETE FACTORY HISTORY',
    'Remove Factory first and type DELETE FACTORY HISTORY to permanently delete local archives.'
  );
  deleteArchive(state, home);
  writeJson(file, {});
}

function deleteArchive(state, home) {
  requireThat(
    resolve(state.archive, '..') === join(home, 'archives') && stat(state.archive)?.isDirectory(),
    'Archive identity changed.'
  );
  verify(state.archive, state.manifest);
  for (const [key, hash] of removalOrder(state.archive)) removeEntry(state.archive, key, hash);
  removeEmpty(state.archive);
  delete state.archive;
  delete state.manifest;
}

function plannedFiles({ state, dir, config }) {
  const { issuesFolder } = state;
  const plannedWrites = [
    stat(dir) ? 'Preserve ' + issuesFolder : 'Create ' + issuesFolder,
    stat(config) ? 'Preserve ' + operations : 'Include ' + operations + ' in the first application PR',
  ];
  return plannedWrites;
}

function removalFiles({ dir, state, writerJournal }) {
  if (!state.phase) return [];
  const files = snapshot(dir);
  if (!writerJournal) return files;
  return files.filter(([key, hash]) => join(dir, key) !== writerJournal.path || hash !== writerJournal.hash);
}

function removalReview(ctx, removal) {
  const { root, state, dir } = ctx;
  const files = removalFiles(ctx);
  const tracked = git(root, 'ls-files', '--stage', '-z', '--', state.issuesFolder);
  const basis = digest(
    JSON.stringify([root, state, files, tracked, git(root, 'rev-parse', 'HEAD'), inspectRefs(root, []).digest])
  );
  removal.push('Keep Git checkouts, branches and pull requests unchanged.');
  for (const [key, hash] of files) if (hash) removal.push('Verify before removal or retention: ' + join(dir, key));
  return basis;
}

function reviewedRemoval(ctx, basis) {
  const review = preview(ctx);
  requireThat(basis && review.removalBasis === basis, 'Removal plan changed. Preview Remove Factory again.');
  remove(ctx);
}

function preview(ctx) {
  const { state, dir } = ctx;
  const { issuesFolder, archive = null, phase } = state;
  const plannedWrites = plannedFiles(ctx);
  if (!stat(join(dir, '.gitignore'))) plannedWrites.push('Create ' + issuesFolder + '/.gitignore');
  if (issuesFolder !== '.issues')
    plannedWrites.push('Link .issues to ' + issuesFolder + ' and ignore the link in .git/info/exclude');
  const removal = phase
    ? [
        'Archive and verify ' + issuesFolder + ' outside the project',
        'Keep existing and tracked files, remove Factory additions and registration',
      ]
    : ['Remove registration'];
  const removalBasis = previewRemoval(ctx, removal);
  return { removalBasis, issuesFolder, initialized: phase === 'ready', archive, plannedWrites, removal };
}

function previewRemoval(ctx, removal) {
  try {
    return removalReview(ctx, removal);
  } catch (error) {
    removal.push('Removal blocked. ' + error.message);
  }
}

function installation(root, home) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  requireThat(
    !(realpathSync(home) + sep).startsWith(realpathSync(root) + sep) &&
      !(realpathSync(root) + sep).startsWith(realpathSync(home) + sep),
    'Factory storage must be outside the project.'
  );
}

function setup(ctx, action) {
  const folder = ctx.settings.issuesFolder || '.issues';
  requireThat(
    ['initialize', 'restore'].includes(action) && folder === ctx.state.issuesFolder,
    'Remove the current registration before changing the Issues folder.'
  );
  initialize(ctx, action === 'restore');
}

export async function lifecycle({ root, home, settings, action, confirmation, removalBasis, writerJournal }) {
  const ctx = ownership(root, home, settings);
  ctx.writerJournal = writerJournal;
  if (action === 'preview') return preview(ctx);
  installation(root, home);
  if (action === 'remove') withCleanupLock(root, () => reviewedRemoval(ctx, removalBasis));
  else if (action === 'deleteHistory') deleteHistory(ctx, confirmation);
  else setup(ctx, action);
  return preview(ctx);
}

function removalOrder(dir) {
  const entries = snapshot(dir);
  const ignoreEntry = entries.find(([key]) => key === '.gitignore');
  const removal = entries.filter(([key]) => key !== '.gitignore').reverse();
  if (ignoreEntry) removal.push(ignoreEntry);
  return removal;
}

function removeLink({ matches, link, text, state, path }) {
  if (matches) unlinkSync(link);
  if (text.includes(state.exclude)) writeFileSync(path, text.replace(state.exclude, ''));
}

function removeEntry(dir, key, hash) {
  const path = join(dir, key);
  if (key === '.gitignore' && readdirSync(dir).length > 1) return;
  if (hash !== null) {
    requireThat(lstatSync(path).isFile(), 'File replaced.');
    requireThat(digest(readFileSync(path)) === hash, 'File changed during cleanup: ' + key);
    unlinkSync(path);
  } else removeEmpty(path);
}

function issuesDirectory(settings) {
  const folder = settings.issuesFolder || '.issues';
  requireThat(
    /^\.?[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(folder) && !['.git', operations].includes(folder.toLowerCase()),
    'Choose a single Issues directory name.'
  );
  return folder;
}

function ownership(root, home, settings) {
  const file = join(home, 'ownership.json');
  const state = stat(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const folder = issuesDirectory(settings);
  state.issuesFolder ??= folder;
  return {
    root,
    home,
    file,
    state,
    settings,
    dir: join(root, state.issuesFolder),
    config: join(root, operations),
  };
}

function protectedRules(text, rules) {
  return text === rules || text.trimEnd().split('\n').at(-1) === '*';
}
