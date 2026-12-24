import { randomUUID } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { assessAudit } from '../audit-result.mjs';
import { fallowAuditScope } from '../verify-scope.mjs';
import { git, digest } from './common.mjs';
import { installFrozen, runtimeCommand } from './investigation-runtime.mjs';
import { investigationSnapshot } from './investigation-snapshot.mjs';

const revision = z.string().regex(/^[a-f0-9]{8,40}$/);
const tree = z
  .string()
  .regex(/^[a-f0-9]{40}$/)
  .optional();
export const fallowInput = z.strictObject({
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

async function compare(ctx, dir, result, input) {
  const { signal, snapshot } = ctx;
  const { candidate, base } = result;
  result.stage = 'verify candidate checkout and configuration';
  const { checkout } = investigationSnapshot(snapshot.checkout, candidate.commit, dir);
  result.config = verify(checkout, candidate);
  result.stage = 'verify nonempty source scope and recorded file count';
  const files = git(checkout, 'diff', '--name-only', '-z', base.commit, 'HEAD').split('\0').filter(Boolean);
  result.files = files;
  if (!files.length || (input.fileCount !== undefined && input.fileCount !== files.length)) return;
  result.stage = 'create and verify baseline worktree';
  const baseline = join(dir, 'baseline');
  git(checkout, 'worktree', 'add', '--detach', baseline, base.commit);
  result.baseConfig = verify(baseline, base);
  await auditTrees({ checkout, baseline, signal, dir }, result);
}

async function auditTrees({ checkout, baseline, signal, dir }, result) {
  const { candidate, base, files } = result;
  result.stage = 'pnpm install --frozen-lockfile';
  result.lockfile = digest(readFileSync(join(checkout, 'pnpm-lock.yaml')));
  await installFrozen(checkout, signal, dir);
  result.pnpm = (await capture(checkout, signal, dir, 'pnpm', ['--version'])).stdout.trim();
  result.stage = 'check installation left the source scope intact';
  if (git(checkout, 'status', '--porcelain')) return;
  result.stage = 'baseline audit';
  git(baseline, 'reset', '--soft', candidate.commit);
  if (git(baseline, 'write-tree') !== base.tree) return;
  const binary = join(checkout, 'node_modules/.bin/fallow');
  result.baseline = await runFallowAudit(baseline, signal, dir, binary, candidate.commit, files, true);
  result.stage = 'candidate audit';
  result.comparison = await runFallowAudit(checkout, signal, dir, binary, base.commit, files);
  result.worktrees = worktreeEvents(dir);
  finish(result);
}

function worktreeEvents(dir) {
  const events = readFileSync(join(dir, 'trace'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const starts = events.filter((event) => event.event === 'start' && event.argv.includes('worktree'));
  return starts.map(({ sid, argv }) => ({
    operation: argv[argv.indexOf('worktree') + 1],
    exit: events.find((event) => event.sid === sid && event.event === 'exit')?.code,
  }));
}

function finish(result) {
  const { audit, passed, reasons, exit } = result.comparison;
  Object.assign(result, { passed, reasons, exit });
  result.stage = 'verify both audit scopes and identities';
  if (!validAudit(result.comparison, result.base, result) || !validAudit(result.baseline, result.candidate, result))
    return;
  result.attribution = audit.attribution;
  result.fallow = audit.version;
  result.status = 'completed';
  result.stage = 'complete';
}

function validAudit({ audit, exit }, reference, { candidate, files }) {
  if (exit === 2 || !audit?.attribution) return false;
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
  let dir;
  try {
    ctx.signal.throwIfAborted();
    result.candidate = resolveRevision(root, input.candidate, input.candidateTree, evidence);
    result.stage = 'missing, unrecorded or mismatched base';
    result.base = resolveRevision(root, input.base, input.baseTree, evidence);
    git(root, 'merge-base', '--is-ancestor', result.base.commit, result.candidate.commit);
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'fallow-investigation-')));
    await compare(ctx, dir, result, input);
  } catch (error) {
    ctx.signal.throwIfAborted();
    failure(result, error);
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  return result;
}
