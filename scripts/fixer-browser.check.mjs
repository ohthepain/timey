import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { createConnection, createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { copyFactoryInstallation } from './factory-installation-fixture.mjs';
import { listen, postgresFixture } from './factory-postgres-fixture.mjs';
import { digest, git } from './factory-ui/common.mjs';
import { readRuntime } from './factory-ui/runtime.mjs';
import { checkFixerControls } from './fixer-browser-controls.mjs';
import { observeBossQueue, observeFixerChats } from './fixer-browser-observations.mjs';

const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');
const restartNote = 'Factory started again. Rechecking the saved Flow before taking another action.';
const finishNote = 'The issue reached its normal Flow finish line.';
const issues = [
  { id: '20261201-float', title: 'Float note', number: 44 },
  { id: '20261201-count', title: 'Count in', number: 45 },
];

async function waitFor(observe, description) {
  const deadline = Date.now() + 15_000;
  do {
    const value = await observe();
    if (value) return value;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + description);
}

function fixtureFiles(output) {
  const project = join(output, 'project');
  const installed = join(output, 'installed');
  mkdirSync(join(project, '.issues'), { recursive: true });
  mkdirSync(installed);
  copyFactoryInstallation(installed);
  symlinkSync(resolve('node_modules'), join(installed, 'node_modules'), 'dir');
  const entry = join(installed, 'scripts/factory-ui.mjs');
  writeFileSync(
    entry,
    "import { runFixerBrowserProcess } from './fixer-browser-process.mjs';\nawait runFixerBrowserProcess();\n"
  );
  git(project, 'init', '-q', '-b', 'dev');
  git(
    project,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '--allow-empty',
    '-qm',
    'Fixture'
  );
  cpSync('.issues/triage-labels.md', join(project, '.issues/triage-labels.md'));
  const overrides = join(project, 'user/flow/overrides/blocks');
  mkdirSync(overrides, { recursive: true });
  const merge = readFileSync('factory/system/flow/blocks/merge.md', 'utf8');
  writeFileSync(join(overrides, 'merge.md'), merge.replace('"policy": "automatic"', '"policy": "human-first"'));
  writeFileSync(
    join(project, '.issues/stores.json'),
    JSON.stringify({
      version: 1,
      projectId: 'fixer-browser',
      issueDefault: 'postgres',
      coordination: 'postgres',
      artifacts: 'postgres',
      stores: [
        {
          id: 'postgres',
          kind: 'postgres',
          label: 'Disposable PostgreSQL',
          urlEnv: 'FACTORY_FIXER_TEST_DATABASE_URL',
          userEnv: 'FACTORY_FIXER_TEST_DATABASE_USER',
          passwordEnv: 'FACTORY_FIXER_TEST_DATABASE_PASSWORD',
        },
      ],
    })
  );
  writeFileSync(join(output, 'fixture.json'), JSON.stringify({ recoveryIssues: issues }));
  return { project, entry };
}

// Keep the observer on the direct connection so it can read durability while the Factory link is down.
async function factoryDatabaseLink(connectionString, cleanup) {
  const upstream = new URL(connectionString);
  const connections = new Set();
  let offline = false;
  const server = createServer((client) => {
    if (offline) return client.destroy();
    const database = createConnection({ host: upstream.hostname, port: Number(upstream.port) });
    const disconnect = () => {
      client.destroy();
      database.destroy();
    };
    connections.add(disconnect);
    client.once('close', () => {
      connections.delete(disconnect);
      disconnect();
    });
    client.on('error', disconnect);
    database.on('error', disconnect);
    database.once('close', disconnect);
    client.pipe(database).pipe(client);
  });
  const port = await listen(server);
  cleanup.unshift(async () => {
    for (const disconnect of connections) disconnect();
    await new Promise((done) => server.close(done));
  });
  const link = new URL(connectionString);
  link.port = port;
  return {
    url: link.href,
    cut() {
      offline = true;
      for (const disconnect of connections) disconnect();
    },
    restore() {
      offline = false;
    },
  };
}

function launchFactory({ output, project, entry, databaseUrl, cleanup }) {
  writeFileSync(join(project, '.env'), 'FACTORY_FIXER_TEST_DATABASE_URL=' + databaseUrl + '\n', { mode: 0o600 });
  const fd = openSync(join(output, 'factory.log'), 'a');
  const child = spawn(process.execPath, [entry, '--project', project, '--port', '0'], {
    env: {
      ...process.env,
      TIMEY_FIXER_BROWSER_OUTPUT: output,
      XDG_STATE_HOME: join(output, 'state'),
    },
    stdio: ['ignore', fd, fd],
  });
  closeSync(fd);
  const exited = once(child, 'exit');
  const read = (name) => {
    const path = join(output, name + '.json');
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
  };
  cleanup.unshift(async () => {
    const replacement = read('after');
    if (replacement) {
      try {
        process.kill(replacement.pid, 'SIGTERM');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    child.kill('SIGTERM');
    await exited;
  });
  const command = async (action, input) => {
    const id = randomUUID();
    const path = join(output, 'command.json');
    writeFileSync(path + '.tmp', JSON.stringify({ id, action, input }));
    renameSync(path + '.tmp', path);
    const reply = await waitFor(() => {
      const current = read('reply');
      return current?.id === id && current;
    }, 'fixture command ' + action);
    assert.equal(reply.error, undefined, reply.error);
    return reply.result;
  };
  return { read, command, exited };
}

async function browserRequest(page, path, body) {
  const result = await page.evaluate(
    async ({ path, body }) => {
      const response = await fetch(
        '/api/' + path,
        body && {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-factory-action': 'manual' },
          body: JSON.stringify(body),
        }
      );
      return { status: response.status, text: await response.text() };
    },
    { path, body }
  );
  assert.equal(result.status, 200, result.text);
  return JSON.parse(result.text);
}

async function startWork(request, issue) {
  const { flow } = await request('flow?issue=' + issue.id);
  const action = {
    issueId: issue.id,
    blockId: flow.blocks.find(({ kind }) => kind === 'work').id,
    revision: flow.revision,
    action: 'start',
  };
  const accepted = await request('flow-action', action);
  assert.equal(accepted.accepted, true, JSON.stringify(accepted));
  return accepted.attemptId;
}

async function confirmation(db, id) {
  const { rows } = await db.query(
    'SELECT operation_id AS id, xmin::text AS transaction, receipt FROM factory.store_operations WHERE store_id=$1 AND operation_id=$2',
    ['postgres', id]
  );
  assert.equal(rows.length, 1, 'Expected one durable confirmation for ' + id);
  return rows[0];
}

function publishRecoveryArchive(output, { commit, tree, uncommitted }, scenario) {
  const archive = join(output, 'proof.zip');
  execFileSync('zip', ['-q', archive, 'trace.zip', 'operations.json'], { cwd: output });
  const capture = process.env.TIMEY_FOCUSED_TEST_OUTPUT;
  if (capture) {
    const name = 'fixer-recovery-proof.zip';
    const path = join(capture, name);
    copyFileSync(archive, path);
    writeFileSync(
      join(capture, 'focused-browser-results.json'),
      JSON.stringify({
        candidate: { revision: commit, tree, clean: !uncommitted },
        passed: true,
        results: [{ name: scenario, passed: true }],
        archive: { name, sha256: digest(readFileSync(path)) },
      }) + '\n'
    );
  }
  return archive;
}

test(
  'Browser sees two Fixers recover through one Boss restart with PostgreSQL offline',
  { timeout: 90_000 },
  async (t) => {
    const evidence = resolve('.issues/evidence');
    mkdirSync(evidence, { recursive: true });
    const output = mkdtempSync(join(evidence, 'fixer-browser-'));
    t.diagnostic('Evidence directory: ' + output);
    const cleanup = [];
    t.after(async () => {
      for (const close of cleanup) await close();
    });
    const connectionString = await postgresFixture(cleanup, output);
    const db = new pg.Client({ connectionString });
    await db.connect();
    cleanup.unshift(() => db.end());
    const link = await factoryDatabaseLink(connectionString, cleanup);
    const factory = launchFactory({ output, ...fixtureFiles(output), databaseUrl: link.url, cleanup });
    const before = await Promise.race([
      waitFor(() => factory.read('before'), 'Factory startup'),
      factory.exited.then(() => assert.fail(readFileSync(join(output, 'factory.log'), 'utf8'))),
    ]);
    const url = 'http://127.0.0.1:' + before.port;
    const browser = await chromium.launch({ channel: 'chrome' });
    cleanup.unshift(() => browser.close());
    const context = await browser.newContext();
    await context.tracing.start({ screenshots: true, snapshots: true });
    const page = await context.newPage();
    const request = (path, body) => browserRequest(page, path, body);
    const { command } = factory;
    const trace = join(output, 'trace.zip');
    const candidate = {
      commit: git(process.cwd(), 'rev-parse', 'HEAD'),
      tree: git(process.cwd(), 'rev-parse', 'HEAD^{tree}'),
      uncommitted: Boolean(git(process.cwd(), 'status', '--porcelain', '--untracked-files=all')),
    };
    try {
      await page.goto(url);
      const attempts = [];
      for (const issue of issues) {
        attempts.push(await startWork(request, issue));
        await waitFor(() => command('started', { issueId: issue.id }), 'Work running for ' + issue.title);
      }
      const interruptedId = await command('interrupt', { attemptId: attempts[0] });
      await command('release', { issueId: issues[0].id });
      const committed = await waitFor(() => factory.read('committed'), 'confirmation committed before acknowledgement');
      assert.deepEqual(committed, { id: interruptedId, pid: before.pid });
      const committedBeforeOutage = await confirmation(db, interruptedId);
      link.cut();
      writeFileSync(join(output, 'connection-cut.json'), JSON.stringify({ operationId: interruptedId }));
      await command('release', { issueId: issues[1].id });
      const assignments = await waitFor(async () => {
        const saved = await command('assignments');
        return saved.length === 2 && saved;
      }, 'both Fixer assignments during the outage');
      assert.deepEqual(new Set(assignments.map(({ issueId }) => issueId)), new Set(issues.map(({ id }) => id)));
      const beforeRestart = await observeFixerChats(page, url, issues, assignments);
      for (const assignment of assignments) assert.equal(assignment.blocker.code, 'STORE_UNAVAILABLE');
      const restartIds = await command(
        'restart',
        assignments.map(({ id }) => id)
      );
      assert.equal(new Set(restartIds).size, 1);
      await command('tick');
      const after = await waitFor(() => factory.read('after'), 'the Boss replacement process');
      assert.notEqual(after.pid, before.pid);
      assert.notEqual(after.instance, before.instance);
      assert.equal(after.port, before.port);
      assert.deepEqual(await factory.exited, [0, null]);
      const runtime = await readRuntime(url);
      assert.equal(runtime.pid, after.pid);
      assert.equal(runtime.revision, candidate.commit);
      assert.equal(runtime.sourceChanged, candidate.uncommitted);
      await command('tick');
      const afterRestart = await observeFixerChats(page, url, issues, assignments, [restartNote]);
      link.restore();

      await waitFor(async () => {
        await command('tick');
        return (await command('assignments')).every(({ status }) => status === 'finished');
      }, 'both Fixers to finish after database access returns');
      const recovered = await observeFixerChats(page, url, issues, assignments, [restartNote, finishNote]);
      const outcomes = [];
      for (const [index, issue] of issues.entries()) {
        const { flow } = await request('flow?issue=' + issue.id);
        const { attempts: saved } = flow.blocks.find(({ kind }) => kind === 'work');
        assert.equal(saved.length, 1);
        assert.equal(saved[0].id, attempts[index]);
        assert.equal(saved[0].status, 'completed');
        outcomes.push({ issueId: issue.id, attemptId: saved[0].id, status: saved[0].status });
      }
      const bossBeforeReadiness = await observeBossQueue(page, url, issues);
      assert.equal(await command('readiness', { issue: issues[0], attemptId: 'issue-initiated-merge' }), true);
      const bossAfterReadiness = await observeBossQueue(page, url, issues, { admitted: issues[0] });

      const dispatches = readFileSync(join(output, 'dispatches.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
      const confirmations = attempts.map((id) => 'finish-' + id + '/confirm');
      assert.deepEqual(
        dispatches.filter(({ kind }) => kind === 'confirm'),
        [
          { kind: 'confirm', id: confirmations[0], pid: before.pid },
          { kind: 'confirm', id: confirmations[1], pid: after.pid },
        ]
      );
      assert.deepEqual(
        dispatches.filter(({ kind }) => kind === 'executor'),
        issues.map(({ id }, index) => ({
          kind: 'executor',
          issueId: id,
          attemptId: attempts[index],
          pid: before.pid,
        }))
      );
      const durableConfirmations = await Promise.all(confirmations.map((id) => confirmation(db, id)));
      assert.deepEqual(durableConfirmations[0], committedBeforeOutage);
      const controls = await checkFixerControls({ page, url, request, command, waitFor });
      writeFileSync(
        join(output, 'operations.json'),
        JSON.stringify(
          {
            candidate,
            before,
            after,
            outcomes,
            outage: { operationId: interruptedId, code: 'STORE_UNAVAILABLE' },
            restartIds,
            committedBeforeOutage,
            durableConfirmations,
            dispatches,
            beforeRestart,
            afterRestart,
            recovered,
            bossBeforeReadiness,
            bossAfterReadiness,
            controls,
          },
          null,
          2
        ) + '\n'
      );
    } finally {
      await context.tracing.stop({ path: trace });
    }
    t.diagnostic('Proof archive: ' + publishRecoveryArchive(output, candidate, t.name));
  }
);
