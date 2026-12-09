import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { digest } from './factory-ui/common.mjs';
import {
  bossDeliveryTiming,
  mergeTiming,
  summarizeMergeTiming,
  withMergeOutcome,
} from './factory-ui/flow-merge-timing.mjs';
import { runStackVerification } from './factory-ui/flow-verification.mjs';

test('Boss reports unknown durations for legacy receipts with missing start events', () => {
  const finishedAt = '2026-12-01T05:15:00Z';
  const report = bossDeliveryTiming(
    'child',
    'batch',
    { pr: 1, revision: 'batch-entry', slotWait: { finishedAt } },
    { pr: 2, revision: 'delivered', mergedAt: finishedAt }
  );
  for (const interval of [report.slotWait, report.batchToTarget]) {
    assert.deepEqual(interval, {
      startedAt: null,
      finishedAt,
      elapsedMs: null,
      unknown: 'missing start or finish timestamp',
    });
  }
});

function timingFolder(t) {
  const evidence = join(process.cwd(), '.issues/evidence');
  mkdirSync(evidence, { recursive: true });
  const folder = mkdtempSync(join(evidence, 'merge-timing-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

test('PR #146 wall time reconciles with overlapping and missing phase timestamps', () => {
  const { elapsedMs, coveredMs, unclassifiedMs, intervals } = summarizeMergeTiming({
    attemptId: '688ab0d3-ba66-4162-bb69-e5f3181c9b50',
    startedAt: '2026-11-27T12:15:54.391Z',
    finishedAt: '2026-11-27T13:22:45.138Z',
    intervals: [
      { phase: 'repair', startedAt: '2026-11-27T12:24:42.986Z', finishedAt: '2026-11-27T12:32:01.680Z' },
      { phase: 'repair', startedAt: '2026-11-27T12:44:51.900Z', finishedAt: '2026-11-27T12:50:16.146Z' },
      { phase: 'repair', startedAt: '2026-11-27T13:03:21.967Z', finishedAt: '2026-11-27T13:09:27.588Z' },
      { phase: 'ci-queue', runId: '46005116928', finishedAt: '2026-11-27T13:12:36.000Z' },
      {
        phase: 'ci-observed-span',
        runId: '46005116928',
        startedAt: '2026-11-27T13:12:36.000Z',
        finishedAt: '2026-11-27T13:21:37.638Z',
      },
      {
        phase: 'required-check-pending',
        startedAt: '2026-11-27T13:21:26.561Z',
        finishedAt: '2026-11-27T13:21:37.638Z',
      },
    ],
  });
  assert.equal(coveredMs, 1670199);
  assert.equal(unclassifiedMs, 2340548);
  assert.equal(elapsedMs, 4010747);
  assert.equal(intervals.find(({ phase }) => phase === 'ci-queue').elapsedMs, null);
  assert.equal(intervals.find(({ phase }) => phase === 'ci-queue').unknown, 'missing start or finish timestamp');
  assert.equal(intervals.filter(({ phase }) => phase === 'unattributed').length, 5);
});

test('Merge retains CI queue and execution by candidate, workflow run and attempt', (t) => {
  const folder = timingFolder(t);
  const timing = mergeTiming(folder, { id: 'merge-attempt', startedAt: '2026-01-01T10:00:00Z' }, 'test/fixture');
  const check = {
    name: 'test',
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
    detailsUrl: 'https://github.com/test/fixture/actions/runs/45999924727/job/88',
    startedAt: '2026-01-01T10:00:10Z',
    completedAt: '2026-01-01T10:00:30Z',
    checkSuite: {
      status: 'COMPLETED',
      workflowRun: { runAttempt: 1, createdAt: '2026-01-01T10:00:05Z' },
    },
  };
  const first = { revision: 'candidate-a', tree: 'tree-a', pr: 106 };
  timing.checks(first, [check]);
  timing.checks(first, [check]);
  timing.checks({ revision: 'candidate-b', tree: 'tree-b', pr: 110 }, [
    { ...check, checkSuite: { ...check.checkSuite, workflowRun: { ...check.checkSuite.workflowRun, runAttempt: 2 } } },
  ]);
  const { path, sha256 } = timing.evidence();
  const bytes = readFileSync(path);
  assert.equal(digest(bytes), sha256);
  const { attemptId, intervals } = JSON.parse(bytes);
  assert.equal(attemptId, 'merge-attempt');
  const discoveries = intervals.filter(({ phase }) => phase === 'first-ci-discovery');
  assert.deepEqual(
    discoveries.map(({ attemptId, revision, tree, pr, runId, runAttempt, jobUrl, elapsedMs }) => ({
      attemptId,
      revision,
      tree,
      pr,
      runId,
      runAttempt,
      jobUrl,
      elapsedMs,
    })),
    [
      { attemptId, ...first, runId: '45999924727', runAttempt: 1, jobUrl: check.detailsUrl, elapsedMs: 0 },
      {
        attemptId,
        revision: 'candidate-b',
        tree: 'tree-b',
        pr: 110,
        runId: '45999924727',
        runAttempt: 2,
        jobUrl: check.detailsUrl,
        elapsedMs: 0,
      },
    ]
  );
  const phases = intervals.filter(({ discoveryId }) => discoveryId);
  assert.deepEqual(
    phases.map(({ phase, revision, runAttempt, elapsedMs }) => [phase, revision, runAttempt, elapsedMs]),
    [
      ['ci-queue', 'candidate-b', 2, null],
      ['ci-queue', 'candidate-a', 1, 5000],
      ['ci-execution', 'candidate-a', 1, 20000],
      ['ci-execution', 'candidate-b', 2, 20000],
    ]
  );
  for (const { discoveryId, revision, tree, pr, runId, runAttempt } of phases) {
    const discovery = discoveries.find(({ id }) => id === discoveryId);
    assert.deepEqual(
      { revision, tree, pr, runId, runAttempt },
      {
        revision: discovery.revision,
        tree: discovery.tree,
        pr: discovery.pr,
        runId: discovery.runId,
        runAttempt: discovery.runAttempt,
      }
    );
  }
  const execution = phases.find(({ phase }) => phase === 'ci-execution');
  assert.equal(execution.status, 'COMPLETED');
  assert.deepEqual(
    execution.jobs.map(({ jobId, status, conclusion }) => [jobId, status, conclusion]),
    [['88', 'COMPLETED', 'SUCCESS']]
  );
});

test('Merge retains failed local checks and an interrupted handoff as separate observations', async (t) => {
  const folder = timingFolder(t);
  const timing = mergeTiming(folder, { id: 'merge-attempt' }, 'test/fixture');
  const candidate = { revision: 'failed-head', tree: 'failed-tree', target: 'dev-head' };
  const evidence = [{ label: 'Browser shard output', path: join(folder, 'browser.log') }];
  const failure = Object.assign(Error('Browser shard failed'), { exitCode: 1, evidence });
  await assert.rejects(
    timing.measure('local-suite-verification', candidate, () => {
      throw failure;
    }),
    failure
  );

  const repair = timing.begin('repair-handoff', { ...candidate, repairAttemptId: 'repair-1', turnId: 'turn-1' });
  const entry = timing.mark('merge-entry', candidate);
  const { intervals } = JSON.parse(readFileSync(timing.evidence().path));
  const [suite, handoff] = ['local-suite-verification', 'repair-handoff'].map((phase) =>
    intervals.find((interval) => interval.phase === phase)
  );
  assert.deepEqual(
    [suite.attemptId, suite.revision, suite.tree, suite.status, suite.exitCode, suite.evidence],
    ['merge-attempt', candidate.revision, candidate.tree, 'failed', 1, evidence]
  );
  assert.ok(suite.startedAt && suite.finishedAt);
  assert.equal(handoff.id, repair.id);
  assert.ok(handoff.startedAt);
  assert.equal(handoff.finishedAt, null);
  assert.equal(handoff.elapsedMs, null);
  assert.equal(handoff.unknown, 'missing start or finish timestamp');
  assert.deepEqual([handoff.repairAttemptId, handoff.turnId], ['repair-1', 'turn-1']);
  const savedEntry = intervals.find(({ id }) => id === entry.id);
  assert.equal(savedEntry.elapsedMs, 0);
  assert.equal(savedEntry.startedAt, savedEntry.finishedAt);
});

void test('Merge records each focused suite start and opens its own output after a failed run', async (t) => {
  const folder = timingFolder(t);
  const summary = folder + '-summary.json';
  writeFileSync(summary, '{}');
  t.after(() => rmSync(summary, { force: true }));
  const passing = ['node', '--test', 'scripts/first.check.mjs'];
  const failing = ['node', '--test', 'scripts/second.check.mjs'];
  const observations = [];
  await assert.rejects(
    runStackVerification(
      { signal: new AbortController().signal, onProgress() {} },
      { checkout: process.cwd(), base: 'comparison-base' },
      folder,
      async ({ command, args, log }) => {
        if (command === process.execPath) return 'Verification summary: ' + summary;
        const passed = args.at(-1) === passing.at(-1);
        writeFileSync(log, passed ? 'ok 1 - first suite' : 'not ok 1 - preserves an earlier round');
        if (!passed) throw Object.assign(Error('Focused test failed'), { exitCode: 1 });
        return '';
      },
      [passing, failing],
      (suite) => observations.push(suite)
    ),
    /Focused test failed/
  );
  assert.deepEqual(
    observations.map(({ command, status }) => [command, status]),
    [
      [passing, 'passed'],
      [failing, 'failed'],
    ]
  );
  assert.ok(observations.every(({ startedAt }) => Number.isFinite(Date.parse(startedAt))));
  assert.deepEqual(
    observations.map(({ log }) => readFileSync(log.path, 'utf8')),
    ['ok 1 - first suite', 'not ok 1 - preserves an earlier round']
  );
});

test('Merge distinguishes a protected push, pending readiness, and an interrupted operation', async (t) => {
  const folder = timingFolder(t);
  const timing = mergeTiming(folder, { id: 'merge-attempt' }, 'test/fixture');
  const candidate = { revision: 'head', tree: 'tree', pr: 128 };
  const failures = [
    ['push', { exitCode: 1, commandOutput: 'GH013: protected branch. Private diagnostic.' }],
    ['repair-pr-readiness', { code: 'STRATEGY_PENDING' }],
    ['readiness-wait', { name: 'AbortError' }],
  ];
  for (const [phase, details] of failures) {
    const error = Object.assign(Error('Operation stopped'), details);
    await assert.rejects(
      timing.measure(phase, candidate, () => {
        throw error;
      }),
      error
    );
  }
  const report = readFileSync(timing.evidence().path, 'utf8');
  assert.doesNotMatch(report, /Private diagnostic/);
  const { intervals } = JSON.parse(report);
  assert.deepEqual(
    intervals.filter(({ status }) => status).map(({ phase, status, rejection }) => [phase, status, rejection]),
    [
      ['push', 'rejected', 'GH013'],
      ['repair-pr-readiness', 'pending', undefined],
      ['readiness-wait', 'interrupted', undefined],
    ]
  );
});

test('A completed CI job stays measurable while its workflow and other jobs have missing boundaries', (t) => {
  const timing = mergeTiming(timingFolder(t), { id: 'open-workflow' }, 'test/fixture');
  const identity = { revision: 'checked-head', tree: 'checked-tree', pr: 156 };
  const job = {
    name: 'test',
    status: 'COMPLETED',
    detailsUrl: 'https://github.com/test/fixture/actions/runs/50/job/1',
    startedAt: '2026-01-01T10:00:10Z',
    completedAt: '2026-01-01T10:00:30Z',
    checkSuite: { status: 'IN_PROGRESS', workflowRun: { runAttempt: 2 } },
  };
  timing.checks(identity, [job]);
  timing.checks(identity, [{ ...job, detailsUrl: job.detailsUrl.replace('/1', '/2'), completedAt: null }]);
  const { intervals } = JSON.parse(readFileSync(timing.evidence().path));
  const workflow = intervals.find(({ phase }) => phase === 'ci-execution');
  assert.equal(workflow.elapsedMs, null);
  assert.equal(workflow.finishedAt, null);
  const jobs = intervals.filter(({ phase }) => phase === 'ci-job');
  assert.deepEqual(
    jobs.map(({ jobId, elapsedMs }) => [jobId, elapsedMs]),
    [
      ['1', 20000],
      ['2', null],
    ]
  );
  for (const { revision, tree, runId, runAttempt, sourceEventId } of jobs)
    assert.deepEqual(
      [revision, tree, runId, runAttempt, sourceEventId],
      [identity.revision, identity.tree, '50', 2, workflow.discoveryId]
    );
});

test('Merge joins the saved end of a phase once and reports Unknown through terminal status', () => {
  const at = (seconds) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
  const open = { id: 'm:receipt', phase: 'result-confirmation', startedAt: at(4), runnerRevision: 'runner-a' };
  const report = summarizeMergeTiming({
    attemptId: 'm',
    startedAt: at(0),
    finishedAt: at(4),
    intervals: [
      { id: 'm:suite', phase: 'local-suite', startedAt: at(0), finishedAt: at(3) },
      { id: 'm:replay', phase: 'focused-replay', startedAt: at(1), finishedAt: at(2) },
      { id: 'm:ci', phase: 'ci-execution', startedAt: at(3) },
      open,
    ],
  });
  const complete = { ...open, finishedAt: at(6), finishedByRunnerRevision: 'runner-b' };
  const timing = withMergeOutcome({ ...report, endedAt: at(8) }, [complete, complete]);
  assert.equal(timing.finishedAt, at(8));
  assert.equal(timing.elapsedMs, 8000);
  assert.equal(timing.coveredMs, 5000);
  assert.equal(timing.unclassifiedMs, 3000);
  assert.deepEqual(
    timing.intervals
      .filter(({ id }) => id === open.id)
      .map(({ elapsedMs, runnerRevision, finishedByRunnerRevision, unknown }) => [
        elapsedMs,
        runnerRevision,
        finishedByRunnerRevision,
        unknown,
      ]),
    [[2000, 'runner-a', 'runner-b', undefined]]
  );
  assert.equal(timing.intervals.find(({ phase }) => phase === 'ci-execution').elapsedMs, null);
  const trailing = timing.intervals.findLast(({ phase }) => phase === 'unattributed');
  assert.deepEqual([trailing.startedAt, trailing.finishedAt], [at(6), at(8)]);
});

test('Merge restart preserves the interrupted phase and terminal store error on the original candidate', async (t) => {
  const folder = timingFolder(t);
  const originalFolder = join(folder, 'original');
  const originalPath = join(originalFolder, 'merge-timing-live.json');
  const first = mergeTiming(originalFolder, { id: 'original' });
  const original = { revision: 'a', tree: 'tree-a', target: 'base-a' };
  first.candidate(original);
  const grant = first.begin('boss-slot-wait');
  grant({ status: 'granted' });
  first.begin('focused-replay');
  const outage = Object.assign(Error('Coordination offline'), { code: 'STORE_UNAVAILABLE' });
  first.storeFailure('coordination-checkpoint', outage);
  const checkpoint = readFileSync(originalPath, 'utf8');
  const prior = JSON.parse(checkpoint);
  assert.match(prior.runnerRevision, /^[0-9a-f]{40}$/);
  assert.equal(prior.endedAt, null);
  const browser = prior.intervals.find(({ phase }) => phase === 'focused-replay');
  assert.equal(browser.finishedAt, null);
  assert.equal(browser.elapsedMs, null);
  const error = prior.intervals.find(({ phase }) => phase === 'store-error');
  assert.deepEqual(error.storeError, { phase: 'coordination-checkpoint', code: 'STORE_UNAVAILABLE' });
  assert.deepEqual(
    [error.observedPhase, error.revision, error.tree, error.target],
    ['focused-replay', original.revision, original.tree, original.target]
  );
  const retry = mergeTiming(join(folder, 'retry'), { id: 'retry' }, 'test/fixture', {
    id: 'original',
    status: 'stopped',
  });
  retry.candidate({ revision: 'b', tree: 'tree-b', target: 'base-b' });
  await retry.measure('result-recording', undefined, () => {});
  const endedAt = new Date().toISOString();
  const { path, sha256 } = retry.evidence({ status: 'completed', endedAt });
  const exportBytes = readFileSync(path, 'utf8');
  await retry.measure('result-evidence-saving', undefined, () => {});
  const saved = JSON.parse(exportBytes);
  assert.deepEqual(saved.resumedFrom, {
    attemptId: 'original',
    phase: 'focused-replay',
    candidate: original,
    observedUntil: prior.observedUntil,
  });
  assert.equal(saved.endedAt, endedAt);
  assert.ok(saved.exportedAt >= endedAt);
  assert.equal(saved.intervals.find(({ phase }) => phase === 'attempt-end').revision, 'b');
  assert.equal(digest(readFileSync(path, 'utf8')), sha256);
  assert.equal(readFileSync(originalPath, 'utf8'), checkpoint);
});
