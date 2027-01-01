import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { hostname } from 'node:os';
import { acquireProjectWriter } from './factory-ui/project-writer.mjs';
import { requireRunnerLock } from './factory-workspace.mjs';
import { mkdirSync, mkdtempSync, existsSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { supervisorProcesses, supervise } from './container-supervisor.mjs';

function workspace(t) {
  const root = mkdtempSync(resolve('node_modules/hosted-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  writeFileSync(join(root, 'project.txt'), 'retain');
  execFileSync('git', ['-C', root, 'add', 'project.txt']);
  execFileSync('git', [
    '-C',
    root,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.org',
    'commit',
    '-qm',
    'seed',
  ]);
  return root;
}

function launch(t, root, host, reuse = false, mode = 'hosted') {
  const preload = `
 import os from 'node:os';
 import {syncBuiltinESMExports} from 'node:module';
 os.hostname=()=>${JSON.stringify(host)};
 syncBuiltinESMExports();
 if (${reuse}) Object.defineProperty(process,'pid',{value:42});
 const {FactoryUI}=await import('${new URL('./factory-ui/service.mjs', import.meta.url)}');
 Object.defineProperty(FactoryUI.prototype,'hosted',{set(value){
 Object.defineProperty(this,'hosted',{value,writable:true});
 this.ownServer();
 }});
 `;
  const specs = supervisorProcesses({
    PATH: process.env.PATH,
    FACTORY_ENABLED: '1',
    FACTORY_HOME: root,
    CODEX_HOME: join(root, 'codex'),
    FACTORY_WORKSPACE: root,
    FACTORY_LOCK_PATH: join(root, '.factory-runner.lock'),
    FACTORY_BIND_HOST: '127.0.0.1',
    FACTORY_PORT: '0',
    FACTORY_SUPERVISOR_FIXTURE: '1',
    FACTORY_WEB_COMMAND: process.execPath,
    FACTORY_WEB_ARGS: JSON.stringify([
      '-e',
      `
 const server=require('node:http').createServer((req,res)=>res.end('ok'));
 server.listen(0,'127.0.0.1',()=>console.log('web port '+server.address().port));
 `,
    ]),
  });
  specs.factory.args.splice(
    specs.factory.args.indexOf('scripts/factory-ui.mjs'),
    0,
    '--import',
    'data:text/javascript,' + encodeURIComponent(preload)
  );
  if (mode !== 'hosted') {
    specs.factory.command = process.execPath;
    specs.factory.args = specs.factory.args.slice(specs.factory.args.indexOf('--import'));
    if (mode === 'local') delete specs.factory.env.FACTORY_HOSTED;
  }
  let log = '';
  const output = new Writable({
    write(chunk, _, done) {
      log += chunk;
      done();
    },
  });
  const task = supervise({ ...specs, signals: new EventEmitter(), stdout: output, stderr: output });
  t.after(() => task.stop());
  return { ...task, log: () => log };
}

async function healthy(task) {
  for (let i = 0; i < 200; i++) {
    const web = task.log().match(/web port (\d+)/)?.[1];
    const factory = task.log().match(/Factory UI: http:\/\/127.0.0.1:(\d+)/)?.[1];
    if (web && factory) {
      for (let j = 0; j < 2; j++) {
        await delay(100);
        assert.equal((await fetch('http://127.0.0.1:' + web + '/')).status, 200);
        assert.equal((await fetch('http://127.0.0.1:' + factory + '/api/health')).status, 204);
      }
      return;
    }
    if (task.children.some((child) => child.exitCode !== null)) break;
    await delay(50);
  }
  assert.fail(task.log());
}

for (const reuse of [false, true])
  test('hosted interruption with ' + (reuse ? 'reused' : 'distinct') + ' PID', async (t) => {
    const root = workspace(t);
    const lock = join(root, '.issues/factory-ui-server.lock');
    const owner = join(lock, 'owner.json');
    const first = launch(t, root, 'task-a', reuse);
    await healthy(first);
    const original = readFileSync(owner, 'utf8');
    first.children[1].kill('SIGKILL');
    assert.equal(await first.done, 1);
    assert.equal(readFileSync(owner, 'utf8'), original);
    const next = launch(t, root, 'task-b', reuse);
    await healthy(next);
    const current = JSON.parse(readFileSync(owner, 'utf8'));
    assert.equal(current.host, 'task-b');
    assert.equal(current.pid === JSON.parse(original).pid, reuse);
    const archive = readdirSync(join(root, '.issues')).find((name) =>
      name.startsWith('factory-ui-server.lock.recovered-')
    );
    assert.equal(readFileSync(join(root, '.issues', archive, 'owner.json'), 'utf8'), original);
    assert.equal(await next.stop(), 0);
    assert.equal(existsSync(lock), false);
    const clean = launch(t, root, 'task-c');
    await healthy(clean);
    assert.equal(await clean.stop(), 0);
    assert.equal(readFileSync(join(root, 'project.txt'), 'utf8'), 'retain');
  });

function seedOwner(root) {
  const dir = join(root, '.issues/factory-ui-server.lock');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'owner.json');
  writeFileSync(file, JSON.stringify({ pid: 42, host: 'previous-task' }));
  return file;
}

test('simultaneous replacements admit one writer and keep its marker intact', { timeout: 20000 }, async (t) => {
  const root = workspace(t);
  const file = seedOwner(root);
  const tasks = ['left', 'right'].map((host) => launch(t, root, host, true));
  const loser = await Promise.race(tasks.map((task) => task.done.then(() => task)));
  assert.equal(await loser.done, 2, loser.log());
  assert.match(loser.log(), /runner lock/);
  const winner = tasks.find((task) => task !== loser);
  await healthy(winner);
  const current = readFileSync(file, 'utf8');
  assert.throws(() => acquireProjectWriter(root), /Another live Factory/);
  const rival = launch(t, root, 'rival', true);
  assert.equal(await rival.done, 2);
  assert.equal(readFileSync(file, 'utf8'), current);
  await healthy(winner);
  await winner.stop();
});

test('held SQLite transaction and missing runner descriptor each prevent takeover', async (t) => {
  const root = workspace(t);
  const writer = acquireProjectWriter(root);
  const owner = seedOwner(root);
  const original = readFileSync(owner, 'utf8');
  try {
    const blocked = launch(t, root, 'next');
    assert.equal(await blocked.done, 1);
    assert.match(blocked.log(), /Another live Factory/);
  } finally {
    writer.close();
  }
  const direct = launch(t, root, 'next', false, 'unlocked');
  assert.equal(await direct.done, 1);
  assert.match(direct.log(), /runner lock.*supervisor/);
  assert.equal(readFileSync(owner, 'utf8'), original);
});

test('incomplete and malformed ownership evidence stays untouched', async (t) => {
  const root = workspace(t);
  const owner = seedOwner(root);
  for (const raw of ['{', 'null', '{}', '{"pid":1}', '{"host":"a","pid":0}', '{"host":"a","pid":1,"extra":true}']) {
    writeFileSync(owner, raw);
    assert.throws(() => acquireProjectWriter(root, requireRunnerLock), /Stop all writers/);
    assert.equal(readFileSync(owner, 'utf8'), raw);
  }
  rmSync(owner);
  assert.throws(() => acquireProjectWriter(root, requireRunnerLock), /Stop all writers/);
  assert.equal(existsSync(owner), false);
});

test('local startup refuses foreign and live owners and accepts a dead local owner', async (t) => {
  const root = workspace(t);
  const owner = seedOwner(root);
  assert.throws(() => acquireProjectWriter(root), /Check the previous/);
  writeFileSync(owner, JSON.stringify({ pid: process.pid, host: hostname() }));
  assert.throws(() => acquireProjectWriter(root), /Check the previous/);
  writeFileSync(owner, JSON.stringify({ pid: 2147483647, host: hostname() }));
  const local = launch(t, root, hostname(), false, 'local');
  await healthy(local);
  assert.equal(JSON.parse(readFileSync(owner, 'utf8')).pid, local.children[1].pid);
  assert.equal(await local.stop(), 0);
  assert.equal(existsSync(owner), false);
});
