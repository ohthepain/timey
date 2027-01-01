import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { postgresFixture } from '../factory-postgres-fixture.mjs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { git, requireThat } from './common.mjs';
import { readRepairCheck, runCompatibilityNode } from './flow-compatibility.mjs';
import { observedFocusedPasses } from './flow-failed-test-replay.mjs';
import { readCompatibilityPlan } from './compatibility-repair-plan.mjs';
import { focusedEnvironment } from './flow-focused-evidence.mjs';
import { redactArtifactText } from './investigation-artifacts.mjs';
import { runtimeCommand } from './investigation-runtime.mjs';
import { installIsolated, isolatedCommand } from './investigation-sandbox.mjs';
import { investigationSnapshot } from './investigation-snapshot.mjs';

const projects = new Map(
  ['flow-save-git', 'branch-repair', 'pr-repair-tests'].map((id) => [id, 'scripts/' + id + '.check.mjs'])
);
const benchmark = 'factory-postgres-pool';
projects.set(benchmark, 'scripts/factory-postgres-pool.mjs');
const records = '.github/pr-repair-tests';
const outerTimeoutMs = 15 * 60_000;
const schema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,119}$/),
  runner: z.enum(['work', 'merge', 'project']),
  repetitions: z.int().min(1).max(10).default(1),
  concurrency: z.int().min(1).max(2).default(1),
});

function registeredPlan({ checkout, base }, { id, runner }) {
  if (runner === 'project') {
    requireThat(projects.has(id), 'Choose a registered project test.');
    if (id === benchmark) return { name: id, database: true, command: ['node', projects.get(id)] };
    return { name: id, command: ['node', '--test', projects.get(id)] };
  }
  const path = records + '/' + id + '.json';
  requireThat(existsSync(new URL('../../' + path, import.meta.url)), 'Choose a registered compatibility manifest.');
  const check = readRepairCheck(checkout, base, path);
  requireThat(
    check.plan.bytes.equals(readCompatibilityPlan(path).plan.bytes),
    'The inspected manifest differs from the registered plan.'
  );
  requireThat(check.command[1] === '--test', 'Choose a registered Node compatibility manifest.');
  return check;
}

function verify(snapshot, commit, tree) {
  const { checkout } = snapshot;
  requireThat(
    git(checkout, 'rev-parse', 'HEAD') === commit &&
      git(checkout, 'rev-parse', 'HEAD^{tree}') === tree &&
      !git(checkout, '--no-optional-locks', 'status', '--porcelain'),
    'Inspected revision changed.'
  );
}

const emptyTree = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

async function selectWorkPlan(cwd, signal, home, manifest) {
  const run = (...args) => isolatedCommand(cwd, signal, home, 'git', args, { timeoutMs: 30_000 });
  await run('init', '-q', '--object-format=sha1');
  await run('add', '-f', '--', manifest);
  await run(
    '-c',
    'user.name=Factory',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    'Select registered manifest'
  );
}

function privateFolder(root) {
  return mkdtempSync(join(root, 'home-'));
}

function removeExternalSkills(cwd) {
  const dir = join(cwd, '.agents/skills');
  if (!existsSync(dir)) return;
  requireThat(realpathSync(dir) === dir, 'Invalid skills directory.');
  for (const entry of readdirSync(dir, { withFileTypes: true }).filter((item) => item.isSymbolicLink())) {
    const path = join(dir, entry.name);
    if (!resolve(dir, readlinkSync(path)).startsWith(cwd + '/')) unlinkSync(path);
  }
}

async function prepare({ snapshot, signal }, root, result, plan) {
  signal.throwIfAborted();
  verify(snapshot, result.commit, result.tree);
  git(import.meta.dirname, 'merge-base', '--is-ancestor', result.commit, 'HEAD');
  const copy = investigationSnapshot(snapshot.checkout, result.commit, root);
  verify(copy, result.commit, result.tree);
  const cwd = copy.checkout;
  rmSync(join(cwd, '.git'), { recursive: true });
  removeExternalSkills(cwd);
  result.stage = 'Check the registered test files and workspace lockfile';
  for (const path of [
    ...plan.command.filter((arg) => arg.startsWith('scripts/')),
    'pnpm-lock.yaml',
    'package.json',
    'pnpm-workspace.yaml',
  ]) {
    requireThat(realpathSync(join(cwd, path)) === join(cwd, path), 'Missing registered input.');
  }
  if (result.runner === 'work') {
    result.stage = 'Select the registered manifest with Git';
    await selectWorkPlan(cwd, signal, privateFolder(root), plan.plan.manifest);
  }
  result.stage = 'Check sandbox support, Git, pnpm and the offline frozen dependency store';
  await installIsolated(cwd, signal, privateFolder(root));
  return cwd;
}

function status(error, signal) {
  if (signal.aborted) return 'cancelled';
  return error.code === 'ETIMEDOUT' ? 'timeout' : 'failed';
}

function checkTimeout(run, text) {
  if (run.status === 'failed' && /spawnSync node ETIMEDOUT/.test(text)) run.status = 'timeout';
}

function extractSamples(run, text) {
  run.measurements = text.split('\n').filter((line) => line.startsWith('samples '));
  return text.replace(/^samples .*\n/gm, '');
}

function capture(run, root, benchmarkRun) {
  let text = '';
  return {
    append(chunk) {
      const remaining = 2 * 1024 * 1024 - text.length;
      if (chunk.length > remaining) run.truncated = true;
      text += chunk.slice(0, remaining);
    },
    finish() {
      const textPreview = redactArtifactText(text.replaceAll(root, '<runtime>'));
      const sanitized = benchmarkRun ? extractSamples(run, textPreview) : textPreview;
      const summary = sanitized.replace(/^(?:ℹ |# )[^\n]{1024,}$/gm, '[long diagnostic omitted]');
      run.output = summary.slice(0, 48 * 1024);
      if (run.output !== sanitized) run.truncated = true;
      checkTimeout(run, text);
    },
  };
}

function caseLog(expectedCases, log) {
  const missing = new Set(expectedCases);
  const partial = new Map();
  const limit = expectedCases.reduce((max, name) => Math.max(max, 2 * name.length), 0) + 1024;
  const matches = [];
  function observe(line) {
    if (!line) return;
    for (const name of observedFocusedPasses(line)) {
      if (missing.delete(name)) matches.push(line);
    }
  }
  return {
    append(chunk, stream) {
      if (!missing.size) return;
      const lines = ((partial.get(stream) ?? '') + chunk).split('\n');
      const tail = lines.pop();
      partial.set(stream, tail.length > limit ? '# ' : tail);
      lines.forEach(observe);
    },
    finish() {
      for (const line of partial.values()) observe(line);
      appendFileSync(log, matches.join('\n'));
    },
  };
}

export async function withBenchmarkDatabase(folder, execute) {
  const cleanup = [];
  const directory = mkdtempSync(join(folder, 'postgres-'));
  try {
    await execute(await postgresFixture(cleanup, directory, { restricted: true }));
  } finally {
    for (const close of cleanup) await close();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function executePlan({ ctx, plan, runner }, folder, cwd, run, output) {
  const home = privateFolder(folder);
  const { signal } = ctx;
  const start = Date.now();
  const execute = async ({ command, args, log, timeoutMs, database }) => {
    run.command = [command, ...args];
    const cases = log && plan.expectedCases ? caseLog(plan.expectedCases, log) : undefined;
    await isolatedCommand(cwd, signal, home, command, args, {
      timeoutMs: timeoutMs ?? outerTimeoutMs,
      environment: plan.environment,
      database,
      onData(chunk, stream) {
        output.append(chunk);
        cases?.append(chunk, stream);
      },
    });
    cases?.finish();
  };
  try {
    if (plan.database) {
      const [command, ...args] = plan.command;
      await withBenchmarkDatabase(folder, (database) => execute({ command, args, database }));
      return true;
    }
    if (runner === 'work') {
      await execute({ command: 'node', args: ['scripts/pr-repair-tests.mjs', '--base', emptyTree] });
      return true;
    }
    const result = await runCompatibilityNode(ctx, { checkout: cwd }, folder, plan, execute);
    return result.passed;
  } finally {
    run.subprocessMs = Date.now() - start;
  }
}

async function testWorkspace({ single, template, ctx }, folder) {
  if (single) return template;
  const cwd = join(folder, 'workspace');
  await runtimeCommand(folder, ctx.signal, '/bin/cp', ['-cR', template, cwd]);
  return cwd;
}

export async function runInvestigationTest(job, run) {
  const { root, ctx } = job;
  const folder = mkdtempSync(join(root, 'run-'));
  const output = capture(run, root, job.plan.database);
  const start = Date.now();
  try {
    const cwd = await testWorkspace(job, folder);
    run.startedAt = new Date().toISOString();
    run.status = (await executePlan(job, folder, cwd, run, output)) ? 'passed' : 'failed';
  } catch (error) {
    run.status = status(error, ctx.signal);
    run.exit = error.exit;
    if (job.plan.database) output.append(String(error.message));
  } finally {
    output.finish();
    run.elapsedMs = Date.now() - start;
    rmSync(folder, { force: true, recursive: true });
  }
}

async function schedule(job, result) {
  async function worker() {
    while (!job.ctx.signal.aborted && result.runs.length < result.repetitions) {
      const run = { index: result.runs.length + 1 };
      result.runs.push(run);
      await runInvestigationTest(job, run);
    }
  }
  const outcomes = await Promise.allSettled(Array.from({ length: result.concurrency }, worker));
  const failure = outcomes.find((item) => item.status === 'rejected');
  if (failure) throw failure.reason;
  if (job.ctx.signal.aborted) return 'cancelled';
  return result.runs.every((run) => run.status === 'passed') ? 'passed' : 'failed';
}

function timeoutFor(plan, runner) {
  return plan.timeoutMs ?? (runner === 'work' ? 120000 : null);
}

async function investigate(ctx, input, plan) {
  const { snapshot, issue, attempt, signal } = ctx;
  const result = {
    ...input,
    issueId: issue.id,
    attemptId: attempt.id,
    commit: snapshot.base,
    tree: snapshot.tree,
    environment: focusedEnvironment,
    outerTimeoutMs,
    timeoutMs: timeoutFor(plan, input.runner),
    expected: plan.expectedCases,
    runs: [],
    stage: 'Check Git is available and verify the clean inspected commit and tree',
  };
  const start = Date.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'registered-')));
  try {
    const template = await prepare(ctx, root, result, plan);
    result.setupMs = Date.now() - start;
    result.stage = 'Run registered tests';
    result.status = await schedule(
      { ctx, root, template, plan, runner: input.runner, single: input.repetitions === 1 },
      result
    );
  } catch (error) {
    result.status = status(error, signal);
    result.setupMs ??= Date.now() - start;
    if (error.stage) result.stage = error.stage;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return result;
}

export function registeredTests(ctx) {
  let active;
  return {
    description:
      'Run a registered Node compatibility manifest by id (filename stem, e.g. retro-merge-retry) via work or merge, or a project test (' +
      [...projects.keys()].join(', ') +
      ') via project. Use the returned timings and redacted observations in this investigation.',
    schema,
    async settled() {
      await active;
    },
    async run(input) {
      requireThat(!active, 'Wait for the current test request to finish.');
      const plan = registeredPlan(ctx.snapshot, input);
      active = investigate(ctx, input, plan);
      try {
        return await active;
      } finally {
        active = undefined;
      }
    },
  };
}
