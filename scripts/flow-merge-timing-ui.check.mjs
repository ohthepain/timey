import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { focusMergeTimingEvent, mergeTimingReport, renderMergeTiming } from './factory-ui/merge-timing-ui.mjs';

test('Merge timing inspection shows one timeline through the outcome with handoff and receipt evidence', async (t) => {
  const ui = new URL('./factory-ui/', import.meta.url);
  const dom = new JSDOM(readFileSync(new URL('flow.html', ui), 'utf8'), { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const { window } = dom;
  const $ = (id) => window.document.getElementById(id);
  $('file-dialog').showModal = () => {
    $('file-dialog').open = true;
  };
  const state = {
    issueId: 'batch',
    view: {
      artifacts: [
        { id: 'old', attemptId: 'first', label: 'Merge timing', path: '/first/merge-timing.json' },
        { id: 'current', attemptId: 'second', label: 'Merge timing', path: '/second/merge-timing.json' },
        { id: 'log', label: 'Browser details', path: '/retained/browser.log', originalPath: '/second/browser.log' },
        {
          id: 'receipt',
          label: 'Candidate delivery receipt',
          path: '/retained/receipt.json',
          sha256: 'receipt-digest',
        },
      ],
    },
  };
  const start = '2026-12-01T10:00:00Z';
  const finish = '2026-12-01T10:01:00Z';
  const endedAt = '2026-12-01T10:01:30Z';
  const handoff = {
    id: 'first:handoff',
    phase: 'repair-handoff',
    startedAt: start,
    elapsedMs: null,
    unknown: 'missing start or finish timestamp',
    revision: 'original-commit',
    turnId: 'repair-turn',
  };
  const intervals = [
    {
      id: 'second:suite',
      phase: 'local-suite',
      status: 'failed',
      name: 'browser shard <b>2</b>',
      startedAt: start,
      finishedAt: finish,
      elapsedMs: 60000,
      revision: 'repaired-commit',
      tree: 'repaired-tree',
      evidence: [{ path: '/second/browser.log' }],
    },
    {
      id: 'second:repair',
      phase: 'repair',
      sourceEventId: 'second:suite',
      resumedFrom: { attemptId: 'first', turnId: 'repair-turn', handoffEventId: 'first:handoff' },
    },
    { phase: 'ci-execution', runId: '12345', runAttempt: 2, startedAt: start, finishedAt: finish, elapsedMs: 60000 },
    { phase: 'ci-queue', finishedAt: start, unknown: 'missing start or finish timestamp' },
    { phase: 'unattributed', elapsedMs: 30000 },
  ];
  const bossDelivery = [
    {
      issueId: 'child',
      batchIssueId: 'batch',
      contribution: { attemptId: 'first', revision: 'integrated-commit' },
      slotWait: { startedAt: start, finishedAt: finish, elapsedMs: 60000 },
      batchToTarget: { startedAt: finish, elapsedMs: null },
    },
  ];
  const report = {
    attemptId: 'second',
    elapsedMs: 90000,
    coveredMs: 60000,
    unclassifiedMs: 30000,
    intervals,
    bossDelivery,
  };
  const data = {
    current: {
      content: JSON.stringify(report),
      mergeTiming: {
        ...report,
        endedAt,
        exportedAt: finish,
        observedUntil: endedAt,
        intervals: [
          ...intervals,
          {
            id: 'first:delivery',
            phase: 'batch-to-target',
            scope: 'delivery',
            attemptId: 'first',
            batchIssueId: 'batch',
            integrationRevision: 'integrated-commit',
            receiptSha256: 'receipt-digest',
            startedAt: finish,
            finishedAt: endedAt,
            elapsedMs: 30000,
          },
          {
            id: 'second:confirmation',
            phase: 'result-confirmation',
            startedAt: finish,
            finishedAt: endedAt,
            elapsedMs: 30000,
            runnerRevision: 'original-runner',
            finishedByRunnerRevision: 'replacement-runner',
          },
        ],
      },
    },
    old: { content: JSON.stringify({ attemptId: 'first', intervals: [handoff], bossDelivery }) },
    log: { content: 'Assertion failed.' },
  };
  const source = readFileSync(new URL('flow-ui.js', ui), 'utf8');
  const inspectSource = source.slice(
    source.indexOf('  async function inspectFile('),
    source.indexOf('  async function restateFile(')
  );
  const inspect = Function(
    '$',
    'state',
    'json',
    'document',
    'escape',
    'mergeTimingReport',
    'renderMergeTiming',
    'focusMergeTimingEvent',
    'let inspectedFile;\n' + inspectSource + '\nreturn inspectFile;'
  )(
    $,
    state,
    async (path) => data[new URL(path, 'http://localhost').searchParams.get('artifact')],
    window.document,
    (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
    mergeTimingReport,
    renderMergeTiming,
    focusMergeTimingEvent
  );
  await inspect('/second/merge-timing.json', 'current');
  const timing = $('file-merge-timing');
  assert.equal(timing.hidden, false);
  assert.equal($('file-content').hidden, true);
  assert.equal($('file-show-json-control').hidden, false);
  assert.equal($('file-content').textContent, data.current.content);
  assert.match(timing.textContent, /Elapsed 90 s · Observed 60 s · Unknown 30 s/);
  assert.match(timing.textContent, /Local suite verification · browser shard <b>2<\/b> · failed/);
  assert.equal(timing.querySelector('b'), null);
  assert.match(timing.textContent, /Candidate repaired-commit/);
  assert.match(timing.textContent, /Tree repaired-tree/);
  assert.match(timing.textContent, /CI run 12345/);
  assert.match(timing.textContent, /CI attempt 2/);
  assert.match(timing.textContent, /Unknown gap/);
  assert.equal(timing.querySelectorAll('table').length, 1);
  assert.equal(
    Array.from(timing.querySelectorAll('tbody th')).filter(({ textContent }) => textContent === 'Batch to target')
      .length,
    1
  );
  const delivery = $('merge-timing-first:delivery');
  assert.match(delivery.textContent, /Batch to target[\s\S]+30 s[\s\S]+integrated-commit/);
  assert.match(delivery.textContent, /Contribution attempt first/);
  assert.match(delivery.textContent, /Receipt digest receipt-digest/);
  assert.equal(delivery.querySelector('a').getAttribute('href'), '/?issue=batch');
  assert.equal(delivery.querySelector('[data-artifact-id="receipt"]').dataset.openFile, '/retained/receipt.json');
  assert.match(
    $('merge-timing-second:confirmation').textContent,
    /result confirmation[\s\S]+Runner revision original-runner[\s\S]*Finished by runner revision replacement-runner/
  );
  assert.match(timing.textContent, /Attempt ended 2026-12-01T10:01:30.000Z/);
  const related = timing.querySelector('[data-timing-row]');
  assert.equal(
    window.document.getElementById(related.dataset.timingRow).querySelector('th').textContent.includes('Local suite'),
    true
  );
  const evidence = timing.querySelector('[data-artifact-id="log"]');
  assert.equal(evidence.dataset.openFile, '/retained/browser.log');
  const retry = timing.querySelector('[data-artifact-id="old"][data-timing-event="first:handoff"]');
  await inspect(retry.dataset.openFile, retry.dataset.artifactId, false, retry.dataset.timingEvent);
  assert.match(timing.textContent, /Repair handoff|repair handoff/);
  assert.match(timing.textContent, /missing start or finish timestamp/);
  assert.match(timing.textContent, /Candidate original-commit/);
  assert.equal(window.document.activeElement.id, 'merge-timing-first:handoff');
  assert.equal(timing.querySelectorAll('table').length, 1);
  assert.match(timing.textContent, /Boss slot wait[\s\S]+60 s/);
  assert.match(timing.textContent, /Batch to target[\s\S]+Unknown[\s\S]+integrated-commit/);
  await inspect(evidence.dataset.openFile, evidence.dataset.artifactId);
  assert.equal(timing.hidden, true);
  assert.equal($('file-content').hidden, false);
  assert.equal($('file-content').textContent, data.log.content);
});
