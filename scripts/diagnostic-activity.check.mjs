import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { CodexConnection } from './factory-ui/codex.mjs';
import { readCodexQuota } from './factory-ui/codex-quota.mjs';
import { git } from './factory-ui/common.mjs';
import {
  countStoreRead,
  beginActivity,
  recordActivity,
  resetCodexActivity,
  observeActivity,
  readDiagnosticActivity,
  withDiagnosticContext,
} from './factory-ui/diagnostic-activity.mjs';

import { createCpuSampler } from './factory-ui/server-cpu.mjs';

test('server CPU measures recent busy time across cores and shares samples between viewers', () => {
  let time = 0;
  const core = (user, idle) => ({ times: { user, idle, nice: 0, sys: 0, irq: 0 } });
  let cores = [core(800, 200), core(900, 100)];
  const sample = createCpuSampler(
    () => cores,
    () => time
  );
  assert.equal(sample(), null);
  time += 4000;
  cores = [core(2800, 2200), core(900, 4100)];
  assert.equal(sample(), 25);
  time += 100;
  assert.equal(sample(), 25);
  time += 20000;
  cores = [core(22800, 2200), core(20900, 4100)];
  assert.equal(sample(), null);
});

const totals = (inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens) => ({
  inputTokens,
  cachedInputTokens,
  outputTokens,
  reasoningOutputTokens,
});

test('diagnostics attribute resumed turn totals and keep repeated-input metadata without content', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'timey-diagnostics-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  process.env.XDG_STATE_HOME = directory;
  const connection = new CodexConnection();
  connection.call = async () => ({ turn: { id: 'turn' } });
  const finish = (status) =>
    connection.event({ method: 'turn/completed', params: { threadId: 'thread', turn: { status } } });
  const usage = (total, last) =>
    connection.event({
      method: 'thread/tokenUsage/updated',
      params: { threadId: 'thread', tokenUsage: { total, last } },
    });
  const prompt = 'private input should never be stored';
  const scopedTurn = (attemptId) =>
    withDiagnosticContext(directory, { issueId: 'issue-1', step: 'work', blockId: 'block', attemptId }, () =>
      connection.turn('thread', directory, prompt, undefined, [], { model: 'test-model' })
    );
  const first = scopedTurn('one');
  usage(totals(1050, 320, 125, 62), totals(50, 20, 25, 12));
  connection.event({
    method: 'item/agentMessage/delta',
    params: { threadId: 'thread', itemId: 'output', delta: 'fixture' },
  });
  usage(totals(1080, 330, 140, 70), totals(30, 10, 15, 8));
  finish('completed');
  await first;
  const second = scopedTurn('two');
  usage(totals(1100, 330, 150, 73), totals(20, 0, 10, 3));
  finish('interrupted');
  await assert.rejects(second);
  const [retry, original] = readDiagnosticActivity().rows;
  assert.equal(original.issueId, 'issue-1');
  assert.equal(original.step, 'work');
  assert.equal(original.model, 'test-model');
  assert.ok(original.firstOutputMs >= 0);
  assert.deepEqual(original.usage, totals(80, 30, 40, 20));
  assert.deepEqual(retry.usage, totals(20, 0, 10, 3));
  assert.equal(retry.status, 'interrupted');
  assert.equal(retry.inputFingerprint, original.inputFingerprint);
  assert.equal(JSON.stringify(readDiagnosticActivity()).includes(prompt), false);

  countStoreRead(directory, 'Cached views');
  countStoreRead(directory, 'Joined refreshes');
  await observeActivity('stores', 'Refresh stores', {}, async () => 1);
  await assert.rejects(
    observeActivity('verification', 'Verify', { candidate: 'fixture' }, async () => {
      throw Error('private data');
    })
  );
  assert.throws(() => git(directory, 'worktree', 'list'));
  const activity = readDiagnosticActivity();
  assert.ok(activity.rows.some((entry) => entry.category === 'git' && entry.status === 'Failed'));
  assert.ok(activity.rows.some((entry) => entry.category === 'verification' && entry.status === 'Failed'));
  assert.ok(activity.rows.some((entry) => entry.category === 'stores' && entry.status === 'Completed'));
  assert.deepEqual(Object.values(activity.stores), [{ 'Cached views': 1, 'Joined refreshes': 1 }]);
  assert.equal(JSON.stringify(activity).includes('private data'), false);
  assert.equal(activity.codexTotal, 2);
  for (let index = 0; index < 125; index++) {
    recordActivity('codex', { startedAt: Date.now(), status: 'completed' });
  }
  assert.equal(readDiagnosticActivity().codexTotal, 127);
  assert.equal(readDiagnosticActivity().rows.filter((row) => row.category === 'codex').length, 120);
  const issue = readDiagnosticActivity().issueUsage.find((row) => row.issueId === 'issue-1');
  assert.equal(issue.inputTokens, 100);
  assert.equal(issue.outputTokens, 50);
  assert.equal(issue.cachedInputTokens, 30);
  assert.equal(issue.apiTurns, 0);
  assert.equal(readDiagnosticActivity(false).issueUsage, undefined);
  const finishOld = beginActivity('codex', 'Already running');
  const cleared = resetCodexActivity();
  assert.equal(cleared.codexTotal, 0);
  assert.deepEqual(cleared.issueUsage, []);
  assert.ok(cleared.rows.every((row) => row.category !== 'codex'));
  assert.ok(cleared.rows.some((row) => row.category === 'verification'));
  finishOld('Completed');
  assert.equal(readDiagnosticActivity().codexTotal, 0);
  await new Promise((resolve) => setTimeout(resolve, 5));
  beginActivity('codex', 'After reset')('Completed');
  assert.equal(readDiagnosticActivity().codexTotal, 1);
});

test('Codex quota uses the active login and only returns reported allowance windows', async () => {
  const methods = [];
  let closed = 0;
  const quota = await readCodexQuota({
    force: true,
    connect: () => ({
      ready: async () => {},
      async call(method) {
        methods.push(method);
        if (method === 'account/read')
          return { account: { type: 'chatgpt', planType: 'pro', email: 'private@example.test' } };
        return {
          rateLimitsByLimitId: {
            codex: {
              limitId: 'codex',
              primary: { usedPercent: 87, windowDurationMins: 300, resetsAt: 1800000000 },
              secondary: { usedPercent: 27, windowDurationMins: 10080, resetsAt: 1800200000 },
            },
          },
        };
      },
      close: () => closed++,
    }),
  });
  assert.equal(closed, 1);
  assert.deepEqual(methods, ['account/read', 'account/rateLimits/read']);
  assert.deepEqual(
    quota.limits[0].windows.map((window) => window.remainingPercent),
    [13, 73]
  );
  assert.equal(JSON.stringify(quota).includes('private@example.test'), false);
  assert.equal((await readCodexQuota()).checkedAt, quota.checkedAt);
  const keyed = await readCodexQuota({
    force: true,
    connect: () => ({
      ready: async () => {},
      async call(method) {
        assert.equal(method, 'account/read');
        return { account: { type: 'apiKey' } };
      },
      close: () => {},
    }),
  });
  assert.equal(keyed.status, 'api-key');
});

test('S3 counts survive a Factory restart and outlive recent request history', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'timey-s3-diagnostics-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const diagnostics = new URL('./factory-ui/diagnostic-activity.mjs', import.meta.url).href;
  const run = (script) =>
    execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
      env: { ...process.env, XDG_STATE_HOME: directory },
      encoding: 'utf8',
    });
  run(`
    import { beginActivity, flushDiagnosticActivity } from ${JSON.stringify(diagnostics)};
    const scope = { project: 'fixture', store: 'artifacts' };
    for (let index = 0; index < 125; index++)
      beginActivity('s3', 'GetObject', scope)('Completed', {
        attempts: 2, bytesRead: 42, bytesWritten: 0, ...(index === 0 && { s3Kind: 'conflict-readback' })
      });
    beginActivity('s3', 'PutObject', scope)('Failed', { attempts: 1, bytesRead: 0, bytesWritten: 0 });
    flushDiagnosticActivity();
  `);
  const { s3, recent, scoped } = JSON.parse(
    run(`
    import { beginActivity, readProjectS3Activity, resetCodexActivity } from ${JSON.stringify(diagnostics)};
    const scope = { project: 'fixture', store: 'artifacts' };
    beginActivity('s3', 'PutObject', scope)('Completed', { attempts: 1, bytesRead: 0, bytesWritten: 64 });
    const diagnostics = resetCodexActivity();
    beginActivity('s3', 'DeleteObject', { project: 'another-project', store: 'artifacts' })('Completed', { attempts: 1, bytesRead: 0, bytesWritten: 0 });
    const scoped = readProjectS3Activity('fixture');
    console.log(JSON.stringify({ scoped, s3: diagnostics.s3, recent: diagnostics.rows.filter(row => row.category === 's3').length }));
  `)
  );
  assert.equal(recent, 120);
  assert.deepEqual(scoped.totals, s3);
  assert.equal(scoped.recent.length, 40);
  assert.ok(scoped.recent.every(({ operation }) => ['GetObject', 'PutObject'].includes(operation)));
  assert.deepEqual(s3, [
    {
      project: 'fixture',
      store: 'artifacts',
      operation: 'GetObject',
      calls: 125,
      attempts: 250,
      failures: 0,
      bytesRead: 5250,
      bytesWritten: 0,
      putConflicts: 0,
      otherPutFailures: 0,
      conflictReadbackCalls: 1,
      conflictReadbackBytes: 42,
    },
    {
      project: 'fixture',
      store: 'artifacts',
      operation: 'PutObject',
      calls: 2,
      attempts: 2,
      failures: 1,
      bytesRead: 0,
      bytesWritten: 64,
      putConflicts: 0,
      otherPutFailures: 0,
      conflictReadbackCalls: 0,
      conflictReadbackBytes: 0,
    },
  ]);
});

test('S3 diagnostics display classified counts alongside historical totals', async (t) => {
  const ui = new URL('./factory-ui/', import.meta.url);
  const dom = new JSDOM(readFileSync(new URL('flow.html', ui), 'utf8'), { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const { window } = dom;
  const { document } = window;
  window.fetch = async (path) => {
    assert.equal(path, '/api/diagnostic-activity');
    return {
      ok: true,
      json: async () => ({
        rows: [],
        codexTotal: 0,
        serverCpuPercent: 37,
        s3: [
          {
            project: 'fixture',
            store: 'artifacts',
            operation: 'PutObject',
            calls: 8,
            attempts: 8,
            failures: 7,
            bytesRead: 0,
            bytesWritten: 14,
            putConflicts: 3,
            otherPutFailures: 2,
          },
          {
            project: 'fixture',
            store: 'artifacts',
            operation: 'GetObject',
            calls: 6,
            attempts: 6,
            failures: 1,
            bytesRead: 70,
            bytesWritten: 0,
            conflictReadbackCalls: 3,
            conflictReadbackBytes: 28,
          },
        ],
      }),
    };
  };
  document.getElementById('diagnostics-view').value = 's3';
  window.eval(readFileSync(new URL('diagnostics-ui.js', ui), 'utf8'));
  await new Promise(setImmediate);
  assert.equal(document.querySelector('#diagnostics-trigger + .server-cpu meter').value, 37);
  assert.equal(document.querySelector('#server-cpu-value').textContent, '37%');
  const [put, get] = [...document.querySelectorAll('#diagnostics-content li')].map((row) => row.textContent);
  assert.match(put, /7 failed calls/);
  assert.match(put, /3 conditional conflicts · 2 other PUT failures · 2 unclassified PUT failures/);
  assert.match(get, /70 object bytes read/);
  assert.match(get, /3 conflict readback calls · 28 conflict readback object bytes/);
});

test('issue estimates discount cached input and exclude ChatGPT and unpriced turns', async (t) => {
  const ui = new URL('./factory-ui/', import.meta.url);
  const directory = mkdtempSync(join(tmpdir(), 'issue-usage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const run = `
    import {meterCodexTurn} from '${new URL('codex-diagnostics.mjs', ui)}';
    import {readDiagnosticActivity} from '${new URL('diagnostic-activity.mjs', ui)}';
    for (const [billing, model] of [['apiKey','gpt-6.2-sol'],['chatgpt','gpt-6.2-sol'],['apiKey','unknown']]) {
      const meter=meterCodexTurn({cwd:'project',prompt:'test',extraInput:[],thread:{issueId:'example',model},billing});
      meter.event({method:'thread/tokenUsage/updated',params:{tokenUsage:{last:${JSON.stringify(totals(1000, 400, 100, 30))}}}});
      meter.finish('completed');
      meter.finish('completed');
    }
    console.log(JSON.stringify(readDiagnosticActivity()));
  `;
  const read = (code) =>
    JSON.parse(
      execFileSync(process.execPath, ['--input-type=module', '-e', code], {
        env: { ...process.env, XDG_STATE_HOME: directory },
      })
    );
  const activity = read(run);
  assert.equal(activity.issueUsage[0].estimatedUsd, 0.00224);
  assert.equal(activity.issueUsage[0].inputTokens, 3000);
  assert.deepEqual(
    read(
      `import {readDiagnosticActivity} from '${new URL('diagnostic-activity.mjs', ui)}'; console.log(JSON.stringify(readDiagnosticActivity()));`
    ).issueUsage,
    activity.issueUsage
  );
  const dom = new JSDOM(readFileSync(new URL('flow.html', ui), 'utf8'), { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const { window } = dom;
  window.fetch = async (path) => ({ ok: path === '/api/diagnostic-activity?issues', json: async () => activity });
  window.document.getElementById('diagnostics-view').value = 'issues';
  window.eval(readFileSync(new URL('diagnostics-ui.js', ui), 'utf8'));
  await new Promise(setImmediate);
  assert.match(
    window.document.getElementById('diagnostics-content').textContent,
    /example.*300 output.*0[.]002240.*1 of 2 API turns priced/
  );
});
