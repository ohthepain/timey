import { temporaryCleanup } from './temporary-checkout.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  lstatSync,
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { z } from 'zod';
import { assessAudit } from '../audit-result.mjs';
import { fallowAuditScope } from '../verify-scope.mjs';
import { git, digest } from './common.mjs';
import { runPrePush } from './investigation-pre-push.mjs';
import { frozenInstall, installFrozen, runtimeCommand } from './investigation-runtime.mjs';
import { investigationSnapshot, removeInvestigationSnapshot } from './investigation-snapshot.mjs';

const revision = z.string().regex(/^[a-f0-9]{8,40}$/);
const tree = z
  .string()
  .regex(/^[a-f0-9]{40}$/)
  .optional();
export const fallowInput = z.strictObject({
  operation: z.enum(['isolated', 'paired', 'unused-selector']).default('isolated'),
  candidate: revision,
  base: revision,
  candidateTree: tree,
  baseTree: tree,
  fileCount: z.int().positive().optional(),
  reportId: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});

function resolveRevision(root, ref, expected, evidence) {
  const commit = git(root, 'rev-parse', '--verify', ref + '^{commit}');
  if (!recordedRevision(commit, ref, evidence)) throw Error();
  git(import.meta.dirname, 'merge-base', '--is-ancestor', commit, 'HEAD');
  const tree = git(root, 'rev-parse', commit + '^{tree}');
  if (expected && tree !== expected) throw Error();
  return { commit, tree };
}
function recordedRevision(commit, ref, evidence) {
  const recorded = evidence.match(/\b[a-f0-9]{8,40}\b/g) ?? [];
  return commit.startsWith(ref) && recorded.some((id) => commit.startsWith(id));
}

function verify(cwd, { commit, tree }) {
  if (
    git(cwd, 'rev-parse', 'HEAD') !== commit ||
    git(cwd, 'rev-parse', 'HEAD^{tree}') !== tree ||
    git(cwd, 'status', '--porcelain')
  )
    throw Error();
  return JSON.parse(readFileSync(join(cwd, '.fallowrc.json'), 'utf8'));
}

async function capture(cwd, signal, dir, command, args) {
  const stdout = join(dir, 'stdout');
  const stderr = join(dir, 'stderr');
  const output = openSync(stdout, 'w');
  const errors = openSync(stderr, 'w');
  try {
    const status = await runtimeCommand(cwd, signal, command, args, {
      output,
      stderr: errors,
      tmpdir: dir,
      trace: join(dir, 'trace'),
      accept: [0, 1, 2],
    });
    return { status, stdout: readFileSync(stdout, 'utf8'), stderr: readFileSync(stderr, 'utf8') };
  } finally {
    closeSync(output);
    closeSync(errors);
  }
}

export async function runFallowAudit(cwd, signal, dir, binary, base, files, all = false) {
  const args = ['audit', '--base', base, '--format', 'json', '--no-cache'];
  if (all) args.push('--gate', 'all');
  args.push(fallowAuditScope(files));
  const result = await capture(cwd, signal, dir, binary, args);
  return { args, exit: result.status, ...assessAudit(result, files, { warningsAsErrors: true }) };
}

async function compare(ctx, scratch, result, input) {
  const { signal, snapshot } = ctx;
  const { candidate } = result;
  result.stage = 'verify candidate checkout and configuration';
  const runtime = investigationSnapshot(snapshot.checkout, candidate.commit, scratch.dir);
  try {
    await auditCheckout(runtime.checkout, signal, scratch, result, input);
  } finally {
    if (!scratch.retain) removeInvestigationSnapshot(runtime);
  }
}

function selectorVariant(checkout, result) {
  const file = 'scripts/factory-ui/flow.css';
  const selector = '.unused-replay-' + randomUUID();
  const path = join(checkout, file);
  assert.ok(result.files.includes(file));
  assert.equal(realpathSync(path), path);
  assert.ok(lstatSync(path).isFile());
  appendFileSync(path, '\n' + selector + ' { color: red; }\n');
  git(checkout, 'add', '--', file);
  const tree = git(checkout, 'write-tree');
  const commit = git(
    checkout,
    '-c',
    'user.name=Factory',
    '-c',
    'user.email=replay@example.invalid',
    'commit-tree',
    tree,
    '-p',
    result.candidate.commit,
    '-m',
    'Probe unused selector'
  );
  git(checkout, 'checkout', '--detach', commit);
  verify(checkout, { commit, tree });
  if (git(checkout, 'diff', '--name-only', result.candidate.commit, commit) !== file) throw Error();
  return { commit, tree, selector, file };
}

async function auditCheckout(checkout, signal, scratch, result, input) {
  const { dir } = scratch;
  const { candidate, base } = result;
  result.config = verify(checkout, candidate);
  result.stage = 'verify nonempty source scope and recorded file count';
  const files = git(checkout, 'diff', '--name-only', '-z', base.commit, 'HEAD').split('\0').filter(Boolean);
  result.files = files;
  assert.ok(files.length);
  assert.equal(input.fileCount ?? files.length, files.length);
  if (input.operation === 'unused-selector') {
    result.stage = 'verify disposable selector commit';
    result.variant = selectorVariant(checkout, result);
  }
  result.stage = 'create and verify baseline worktree';
  const baseline = join(dir, 'baseline');
  scratch.retain = true;
  git(checkout, 'worktree', 'add', '--detach', baseline, base.commit);
  const cleanup = temporaryCleanup(checkout, baseline, base.commit);
  try {
    result.baseConfig = verify(baseline, base);
    await auditTrees({ checkout, baseline, signal, dir, scratch }, result);
  } finally {
    scratch.retain = !cleanup(scratch.restore);
  }
}

async function baselineAudit({ checkout, baseline, signal, dir, binary, scratch }, candidate, base, files) {
  const link = join(baseline, 'node_modules');
  symlinkSync(join(checkout, 'node_modules'), link, 'dir');
  const original = lstatSync(link);
  git(baseline, 'update-ref', '--no-deref', 'HEAD', candidate.commit, base.commit);
  scratch.restore = (snapshot) => {
    assert.equal(snapshot.head, candidate.commit);
    assert.equal(git(baseline, 'write-tree'), base.tree);
    const current = lstatSync(link);
    if (current.isSymbolicLink() && current.ino === original.ino && current.dev === original.dev) unlinkSync(link);
    git(baseline, 'update-ref', '--no-deref', 'HEAD', base.commit, candidate.commit);
  };
  assert.equal(git(baseline, 'write-tree'), base.tree);
  return runFallowAudit(baseline, signal, dir, binary, candidate.commit, files, true);
}

async function auditTrees({ checkout, baseline, signal, dir, scratch }, result) {
  const { base, files } = result;
  const candidate = result.variant ?? result.candidate;
  result.install = [...frozenInstall, '--store-dir', '<store>'];
  result.environment = {
    CI: 'true',
    LANG: 'en_US.UTF-8',
    HOME: '<temporary>',
    TMPDIR: '<temporary>',
    warningsAsErrors: true,
  };
  result.configDigest = digest(readFileSync(join(checkout, '.fallowrc.json')));
  result.stage = 'pnpm install --frozen-lockfile';
  result.lockfile = digest(readFileSync(join(checkout, 'pnpm-lock.yaml')));
  await installFrozen(checkout, signal, dir);
  result.pnpm = (await capture(checkout, signal, dir, 'pnpm', ['--version'])).stdout.trim();
  result.stage = 'check installation left the source scope intact';
  verify(checkout, candidate);
  assert.equal(git(checkout, 'remote'), '');
  assert.equal(git(checkout, 'diff', '--name-only', '-z', base.commit, 'HEAD'), files.join('\0') + '\0');
  result.stage = 'baseline audit';
  const binary = join(checkout, 'node_modules/.bin/fallow');
  result.baseline = await baselineAudit({ checkout, baseline, signal, dir, binary, scratch }, candidate, base, files);
  result.stage = 'candidate audit';
  result.comparison = await runFallowAudit(checkout, signal, dir, binary, base.commit, files);

  if (result.input.operation !== 'isolated') {
    result.stage = 'pre-push audit';
    verify(checkout, candidate);
    result.prePush = await runPrePush(checkout, signal, dir, candidate, base, files);
    verify(checkout, candidate);
  }
  result.worktrees = worktreeEvents(dir);
  finish(result, candidate);
}

function worktreeEvents(dir) {
  const events = readFileSync(join(dir, 'trace'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.ok(!events.some((event) => event.event === 'cmd_name' && event.name === 'push'));
  const starts = events.filter((event) => event.event === 'start' && event.argv.includes('worktree'));
  return starts.map(({ sid, argv }) => ({
    operation: argv[argv.indexOf('worktree') + 1],
    exit: events.find((event) => event.sid === sid && event.event === 'exit')?.code,
  }));
}

function finish(result, candidate) {
  const { audit, passed, reasons, exit } = result.comparison;
  Object.assign(result, { reasons, exit });
  result.stage = 'verify both audit scopes and identities';
  const scope = { candidate, files: result.files };
  assert.ok(validAudit(result.comparison, result.base, scope));
  assert.ok(validAudit(result.baseline, candidate, scope));
  if (result.prePush) {
    const push = result.prePush;
    assert.ok(push.verified);
    assert.ok(validAudit(push, result.base, scope));
    result.pushDecision = {
      passed: push.passed,
      exit: push.exit,
      reasons: push.reasons,
      attribution: push.audit.attribution,
    };
  }
  result.isolatedPassed = passed;
  result.passed = passed && result.prePush?.passed !== false;
  result.attribution = audit.attribution;
  result.fallow = audit.version;
  result.status = 'completed';
  result.stage = 'complete';
}

function validAudit({ audit, exit }, reference, { candidate, files }) {
  assert.equal(audit.version, '3.35.0');
  if (exit === 2 || !audit.attribution) return false;
  return sameScope(audit, reference, candidate, files);
}
function sameScope(audit, reference, candidate, files) {
  return (
    audit.base_ref === reference.commit &&
    candidate.commit.startsWith(audit.head_sha) &&
    audit.changed_files_count === files.length
  );
}

function failure(result, error) {
  if (error.code === 'ETIMEDOUT') result.stage += ' timed out';
  if (Number.isInteger(error.exit)) result.exit = error.exit;
}

export async function replayFallow(ctx, input, evidence) {
  const result = {
    runId: randomUUID(),
    attemptId: ctx.attempt.id,
    input,
    node: process.version,
    status: 'unverified',
    stage: 'missing, unrecorded or mismatched candidate',
  };
  const root = ctx.snapshot.checkout;
  const scratch = {};
  try {
    ctx.signal.throwIfAborted();
    result.candidate = resolveRevision(root, input.candidate, input.candidateTree, evidence);
    result.stage = 'missing, unrecorded or mismatched base';
    result.base = resolveRevision(root, input.base, input.baseTree, evidence);
    git(root, 'merge-base', '--is-ancestor', result.base.commit, result.candidate.commit);
    scratch.dir = realpathSync(mkdtempSync(join(tmpdir(), 'fallow-investigation-')));
    await compare(ctx, scratch, result, input);
  } catch (error) {
    ctx.signal.throwIfAborted();
    failure(result, error);
  } finally {
    if (scratch.dir && !scratch.retain) rmSync(scratch.dir, { recursive: true, force: true });
  }
  return result;
}

export function compactFallowEvidence(result) {
  [result.baseline, result.comparison, result.prePush].filter((attempt) => attempt?.audit).forEach(compactAudit);
}

function compactAudit(attempt) {
  const { version, head_sha, base_ref, changed_files_count, verdict, attribution, complexity } = attempt.audit;
  attempt.auditGzipBase64 = gzipSync(JSON.stringify(attempt.audit)).toString('base64');
  attempt.audit = {
    version,
    head_sha,
    base_ref,
    changed_files_count,
    verdict,
    attribution,
    introducedStyling: complexity?.styling_findings?.filter((finding) => finding.introduced),
  };
}
