import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { captureTutorial } from './capture-tutorial.mjs';
import { supervise, supervisorProcesses } from './container-supervisor.mjs';
import { factoryGitFixture } from './git-fixture.mjs';

const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();
  await once(server, 'close');
  return port;
}

async function until(check) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(40);
  }
  assert.fail('Timed out waiting for ' + check);
}

async function fixture(t) {
  const { root, git } = factoryGitFixture(t, 'hosted-restart-');
  git('commit', '-qm', 'fixture');
  const file = (name) => join(root, name);
  const port = await freePort();
  const webPort = await freePort();
  const env = {
    PATH: process.env.PATH,
    FACTORY_HOME: root,
    CODEX_HOME: file('codex'),
    FACTORY_ENABLED: '1',
    FACTORY_WORKSPACE: root,
    FACTORY_LOCK_PATH: file('lock'),
    FACTORY_PORT: String(port),
    FACTORY_BIND_HOST: '127.0.0.1',
    FACTORY_SUPERVISOR_FIXTURE: '1',
    FACTORY_FACTORY_COMMAND: process.execPath,
    FACTORY_FACTORY_ARGS: JSON.stringify([
      '--import',
      './scripts/hosted-restart-fixture.mjs',
      'scripts/factory-ui.mjs',
      '--project',
      root,
      '--port',
      String(port),
    ]),
    FACTORY_WEB_COMMAND: process.execPath,
    FACTORY_WEB_ARGS: JSON.stringify([
      '-e',
      `const id=process.pid+' '+Date.now();require('http').createServer((q,r)=>r.end(id)).listen(${webPort},'127.0.0.1')`,
    ]),
  };
  let log = '';
  const sink = {
    write(line) {
      log += line;
      console.log(line.trim());
    },
  };
  const running = supervise({ ...supervisorProcesses(env), stdout: sink, stderr: sink });
  const events = () =>
    existsSync(file('events'))
      ? readFileSync(file('events'), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [];
  t.after(async () => {
    await running.stop();
  });

  const url = 'http://127.0.0.1:' + port;
  const web = () => fetch('http://127.0.0.1:' + webPort).then((r) => r.text());
  const runtime = () =>
    fetch(url)
      .then(async (response) => {
        const cookie = response.headers.get('set-cookie').split(';')[0];
        await response.text();
        return fetch(url + '/api/runtime', { headers: { cookie } });
      })
      .then((r) => r.json())
      .catch(() => null);
  const initial = await until(async () => {
    assert.equal(running.children[1].exitCode, null, log);
    return (await runtime())?.revision;
  });
  return { file, events, url, web, runtime, initial, running, log: () => log };
}

async function requestRestart(page, fixture, capture) {
  const control = page.locator('[data-server-restart]');
  await page.goto(fixture.url);
  await control.waitFor();
  const step = {
    screen: page.locator('header').first(),
    control,
    instruction: 'Select Restart server to restart Factory in place.',
    expected: 'Factory waits for active work to finish. The web server stays available.',
    act: async () => {
      const response = page.waitForResponse((r) => r.url().endsWith('/api/server-restart'));
      await control.click();
      const state = await (await response).json();
      assert.equal(state.restartPhase, 'draining', JSON.stringify(state));
      await control.filter({ hasText: 'Cancel restart' }).waitFor();
    },
  };
  if (capture) await captureTutorial('Factory', [step]);
  else await step.act();
}

async function restart(f, page, fail) {
  const { file, events, runtime, running } = f;
  const old = running.children[1].pid;
  const start = events().length;
  writeFileSync(file('hold'), '');
  writeFileSync(file('job'), '');
  await until(() => events()[start]?.event === 'start');
  await requestRestart(page, f, start === 1);
  if (fail) writeFileSync(file('fail'), '');
  writeFileSync(file('job'), '');
  await until(() => existsSync(file('waiting')));
  assert.equal(readFileSync(file('waiting'), 'utf8'), String(old));
  unlinkSync(file('hold'));
  unlinkSync(file('waiting'));
  await until(() =>
    events()
      .slice(start)
      .some((e) => e.event === 'finish' && e.pid !== old)
  );
  const state = await runtime();
  const pid = state.pid;
  assert.equal(state.revision, f.initial);
  assert.equal(state.server.phase, 'idle');
  assert.notEqual(pid, old);
  assert.equal(JSON.parse(readFileSync(file('.issues/factory-ui-server.lock/owner.json'))).pid, pid);
  const history = events().slice(start);
  console.log(history);
  const expected = [
    'start',
    'finish',
    ...(fail ? ['owner', 'listener paused', 'startup failure'] : []),
    'owner',
    'listener paused',
    'ready',
    'start',
    'finish',
  ];
  assert.deepEqual(
    history.map((e) => e.event),
    expected
  );
  assert.equal(history.at(-2).pid, pid);
  for (const previous of new Set(history.map((e) => e.pid)))
    if (previous !== pid) assert.throws(() => process.kill(previous, 0), { code: 'ESRCH' });
  if (fail) assert.match(f.log(), /failed before readiness/);
  assert.ok(f.log().includes('replacement ' + pid + ' ready at ' + f.initial));
}

test('Restart server drains work twice and recovers a failed hosted startup', async (t) => {
  const f = await fixture(t);
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    const identity = await f.web();
    const samples = [];
    const timer = setInterval(() => samples.push(f.web().catch(() => null)), 50);
    try {
      for (const fail of [false, false, true]) await restart(f, page, fail);
    } finally {
      clearInterval(timer);
      console.log(f.events());
    }
    assert.ok(samples.length);
    assert.deepEqual([...new Set(await Promise.all(samples))], [identity]);
    console.log('web', identity, samples.length, 'successful probes');
  } finally {
    await browser.close();
    await f.running.stop();
  }
});
