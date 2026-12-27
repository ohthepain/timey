import { execFileSync } from 'node:child_process';
import {
  constants,
  closeSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import { cleanEnvironment, digest, git, readJson, requireThat, writeJson } from './common.mjs';
import { ownsInvestigation } from './investigation-snapshot.mjs';
import { shared } from './import-settings.mjs';

const file = 'factory.operations.json';
const approval = (home) => join(home, 'approved-operations.json');
const common = (root) => realpathSync(git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
const stale = 'Validate changed project operations in Setup before running them.';

export function readSettings(root) {
  const path = join(root, file);
  if (!lstatSync(path, { throwIfNoEntry: false })) return null;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireThat(stat.isFile() && stat.size <= 1000000, 'Use a regular Factory settings file.');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function version(root, revision) {
  requireThat(/^[a-f0-9]{40,64}$/.test(revision), 'Expected an exact project revision.');
  const entry = git(root, 'ls-tree', revision, '--', file);
  if (!entry) return null;
  requireThat(/^100(644|755) blob /.test(entry), 'Use a regular committed Factory settings file.');
  return execFileSync('git', ['cat-file', 'blob', revision + ':' + file], {
    cwd: root,
    env: cleanEnvironment(),
    encoding: 'utf8',
  });
}

export function reviewedText(root, settings) {
  const draft = shared(settings);
  const existing = readSettings(root);
  if (existing !== null) {
    const saved = JSON.parse(existing);
    const normalized = shared(saved);
    if (
      Object.keys(saved).every((key) => Object.hasOwn(draft, key)) &&
      JSON.stringify(draft) === JSON.stringify(normalized)
    )
      return existing;
  }
  return JSON.stringify(draft, null, 2) + '\n';
}

function identity(root, home, target) {
  const dir = common(root);
  const { dev, ino } = lstatSync(dir);
  return digest(
    JSON.stringify([realpathSync(root), realpathSync(home), dir, dev, ino, target, git(root, 'remote', '-v')])
  );
}

export function revokeReview(home) {
  rmSync(approval(home), { force: true });
}

export function reviewRecord(root, home, text, target = '', base) {
  const previous = version(root, base);
  return {
    project: identity(root, home, target),
    target,
    base,
    text,
    configuration: digest(text),
    pending: previous === null,
  };
}

export function approve(home, review, report) {
  if (report.status !== 'passed') return;
  const record = { ...review, input: report.input, validation: report.path, proof: digest(readFileSync(report.path)) };
  writeJson(approval(home), record);
}

export function activeReview() {
  const { FACTORY_IMPORT_HOME: home, FACTORY_IMPORT_ROOT: root, FACTORY_IMPORT_TARGET: target = '' } = process.env;
  if (!home && !root) return null;
  requireThat(home && root, stale);
  return loadReview(root, home, target);
}
function loadReview(root, home, target) {
  requireThat(lstatSync(approval(home), { throwIfNoEntry: false })?.isFile(), stale);
  const record = readJson(approval(home));
  requireThat(
    record.project === identity(root, home, target) &&
      record.configuration === digest(record.text) &&
      record.proof === digest(readFileSync(record.validation)),
    stale
  );
  checkApproval(record);
  return { ...record, root, home };
}
function checkApproval(record) {
  const report = readJson(record.validation);
  requireThat(report.mode === 'setup' && report.status === 'passed', stale);
  requireThat(
    report.input === record.input && report.configuration === record.configuration && report.revision === record.base,
    stale
  );
}

export function supplySettings(checkout, text) {
  const current = readSettings(checkout);
  if (current !== null) {
    requireThat(current === text, 'Conflicting factory.operations.json preserved. Reconcile the file in Setup.');
    return;
  }
  const temp = mkdtempSync(join(git(checkout, 'rev-parse', '--absolute-git-dir'), 'operations-'));
  try {
    const source = join(temp, file);
    writeFileSync(source, text, { flag: 'wx', mode: 0o600 });
    linkSync(source, join(checkout, file));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function checkRevision(review, root, revision) {
  const contents = version(root, revision);
  requireThat(contents === review.text, stale);
  git(root, 'merge-base', '--is-ancestor', review.base, revision);
}

export function checkRepository(review, checkout) {
  requireThat(checkout !== review.root && realpathSync(checkout) === checkout, 'Use an isolated project checkout.');
  requireThat(
    common(checkout) === common(review.root) || ownsInvestigation(review.root, checkout),
    'Unexpected project repository.'
  );
}

export function checkImportTarget(branch) {
  const target = process.env.FACTORY_IMPORT_TARGET;
  if (process.env.FACTORY_IMPORT_ROOT && target)
    requireThat(target === branch, 'Delivery target changed. Validate in Setup.');
}

function checkWorkspace(review, workspace, target) {
  const { checkout, branch, temporary } = workspace;
  const { root } = review;
  requireThat(checkout === realpathSync(checkout), 'Do not substitute a linked checkout.');
  requireThat(
    checkout !== realpathSync(root) && git(checkout, 'rev-parse', '--show-toplevel') === checkout,
    'Use an isolated project checkout.'
  );
  if (!temporary) checkOwner(root, checkout, branch);
  else checkRepository(review, checkout);
  checkImportTarget(target?.branch);
}
function checkOwner(root, checkout, branch) {
  requireThat(
    common(root) === common(checkout) &&
      checkout.startsWith(realpathSync(join(root, '.issues')) + sep) &&
      branch &&
      git(checkout, 'branch', '--show-current') === branch,
    'Check issue worktree ownership.'
  );
}
export function supplyWorkspace(review, workspace, target) {
  checkWorkspace(review, workspace, target);
  const { checkout, base, branch } = workspace;
  const { home, text } = review;
  const head = git(checkout, 'rev-parse', 'HEAD');
  git(checkout, 'merge-base', '--is-ancestor', base, head);
  if (base !== review.base) checkRevision(review, checkout, base);
  if (version(checkout, head) !== null) return checkRevision(review, checkout, head);
  recordOwnership(home, checkout, branch, base, review);
  supplySettings(checkout, text);
}
function recordOwnership(home, checkout, branch, base, review) {
  const path = join(home, 'work-' + digest(JSON.stringify([checkout, branch, base, review.proof])) + '.json');
  requireThat(
    review.pending || lstatSync(path, { throwIfNoEntry: false })?.isFile(),
    'Update this issue from the delivered target.'
  );
  if (git(checkout, 'ls-files', '--', file)) {
    requireThat(
      readSettings(checkout) === review.text && version(checkout, git(checkout, 'write-tree')) === review.text,
      'Preserved a staged project configuration.'
    );
  }
  writeJson(path, { checkout, branch, base, configuration: review.configuration });
}

export function confirmImportedDelivery(root, revision, matchingCandidateHead) {
  const review = activeReview();
  if (!review?.pending) return;
  requireThat(common(root) === common(review.root), 'Unexpected delivery repository.');
  const commit = git(root, 'rev-parse', '--verify', '--quiet', (matchingCandidateHead || revision) + '^{commit}');
  checkRevision(review, root, commit);
  const path = approval(review.home);
  const saved = readJson(path);
  requireThat(saved.proof === review.proof, stale);
  writeJson(path, { ...saved, pending: false, delivered: revision });
}

export function checkApplicationDiff(root, base, revision, review) {
  if (!base) return;
  git(root, 'merge-base', '--is-ancestor', base, revision);
  const existing = version(root, base);
  if (existing !== null) {
    if (base !== review.base)
      requireThat(existing === review.text, 'Destination settings changed. Reconcile and validate in Setup.');
    return;
  }
  requireThat(
    git(root, 'diff', '--name-only', base, revision, '--', '.', ':(exclude)' + file),
    'Include an application change with the first settings file.'
  );
}
