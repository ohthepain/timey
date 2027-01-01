import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, after } from 'node:test';
import { GitHubAppCredentials } from './factory-ui/github-app.mjs';
import { githubQuotaRequest, registerGitHubCoordination } from './factory-ui/github-quota.mjs';
import { StrategyProvider } from './factory-ui/strategy-provider.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';

const directory = join(process.cwd(), '.issues/evidence');
mkdirSync(directory, { recursive: true });
const root = mkdtempSync(join(directory, 'quota-'));
process.env.XDG_STATE_HOME = root;
after(() => rmSync(root, { recursive: true, force: true }));
const repository = 'fixture/repo';
const meta = {
  installationId: 54,
  repository,
  operation: 'PR status',
  endpoint: 'GET /repos/pulls/7',
  pr: 7,
  issueId: 'fixture',
};
const quota = { code: 'GITHUB_QUOTA' };
function usage() {
  const db = new DatabaseSync(join(root, 'timey/github-calls.sqlite'), { readOnly: true });
  try {
    return db
      .prepare('SELECT details FROM github_usage ORDER BY id')
      .all()
      .map(({ details }) => JSON.parse(details));
  } finally {
    db.close();
  }
}

async function runner(runnerId) {
  const records = await openFilesRecords({ id: 'shared' }, { root, projectId: 'fixture' });
  return createCoordination(recordStore(records, null), { runnerId });
}

test('independent runners elect one probe and extend the shared deadline', async () => {
  const [a, b] = await Promise.all([runner('alpha'), runner('beta')]);
  let time = 1700000000000;
  const call = (coordination, send, options) =>
    githubQuotaRequest({ ...meta, coordination, now: () => time, ...options }, send);
  const first = () =>
    new Response('', {
      status: 403,
      headers: { 'retry-after': '5', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000020' },
    });
  const retryAt = time + 20000;
  await assert.rejects(call(a, first), {
    ...quota,
    retryAt,
    message: 'GitHub core rate limit. Waiting until 2023-11-14T22:13:40.000Z to retry.',
  });
  await assert.rejects(call(b, assert.fail), { ...quota, retryAt });
  await call(b, () => new Response(), { resource: 'graphql' });
  await call(b, () => new Response(), { installationId: 55 });
  time = retryAt;
  let probes = 0;
  const probe = () => {
    probes++;
    return new Response('', {
      status: 429,
      headers: {
        'retry-after': new Date(time + 30000).toUTCString(),
        'x-ratelimit-remaining': '40',
        'x-ratelimit-reset': '1700010000',
      },
    });
  };
  await Promise.all([a, b].map((store) => assert.rejects(call(store, probe), quota)));
  assert.equal(probes, 1);
  time += 29999;
  await assert.rejects(call(a, assert.fail), { ...quota, retryAt: time + 1 });
  time++;
  await call(b, () => new Response('recovered'));
  await call(a, () => new Response('fresh'));
  const records = usage();
  assert.deepEqual(records[0], {
    ...meta,
    at: 1700000000000,
    resource: 'core',
    runner: 'alpha',
    outcome: 'rejected',
    status: 403,
    remaining: 0,
    resetAt: retryAt,
    retry: 0,
    retryAt,
  });
  assert.equal(records[1].runner, 'beta');
  assert.equal(records[1].outcome, 'suppressed');
  assert.equal(records.at(-2).retry, 2);
  assert.equal(records.at(-1).retry, 0);
  console.log(JSON.stringify(records));
});

test('missing timing doubles up to fifteen minutes and a permission failure never starts retries', async () => {
  let time = 1700000000000;
  const call = (send) => githubQuotaRequest({ ...meta, now: () => time }, send);
  const denied = () => Response.json({ message: 'Resource not accessible by integration' }, { status: 403 });
  assert.equal((await call(denied)).status, 403);
  assert.equal((await call(denied)).status, 403);
  for (const seconds of [60, 120, 240, 480, 900, 900]) {
    const retryAt = time + seconds * 1000;
    await assert.rejects(
      call(() => Response.json({ message: 'secondary rate limit' }, { status: 403 })),
      { ...quota, retryAt }
    );
    time = retryAt;
  }
});

test('CLI shares only concurrent reads, keeps sanitized headers and gates writes', async (t) => {
  const script = `#!${process.execPath}
import fs from 'node:fs';
fs.appendFileSync('requests','1');
const limited=process.argv[3].endsWith('/8');
console.error('* Request at 2026-12-26 23:00:00 +0000 UTC');
console.error('* Request to https://api.github.com/'+process.argv[3]+'?secret=fixture-secret');
console.error('> GET /ignored HTTP/1.1');
console.error('> Authorization: fixture-secret');
console.error('< HTTP/2.0 '+(limited?403:200));
console.error('< X-RateLimit-Resource: core');
console.error('< X-RateLimit-Remaining: '+(limited?0:1));
console.error('< X-RateLimit-Reset: '+(Math.floor(Date.now()/1000)+120));
console.error('* Request took 2ms');
if(limited) process.exitCode=1;
console.log('{"number":7}');
`;
  writeFileSync(join(root, 'gh'), script, { mode: 0o700 });
  const path = process.env.PATH;
  process.env.PATH = root + ':' + path;
  t.after(() => {
    process.env.PATH = path;
  });
  const provider = new StrategyProvider(root, { repository, issueId: 'fixture' });
  provider.credentials = { session: async () => ({ installationId: 555, token: 'fixture-secret' }) };
  assert.deepEqual(await Promise.all([provider.inspect(7), provider.inspect(7)]), [{ number: 7 }, { number: 7 }]);
  await provider.inspect(7);
  await assert.rejects(provider.inspect(8), quota);
  await assert.rejects(
    provider.gh(['api', 'repos/fixture/repo/pulls', '--method', 'POST', '-f', 'body=fixture-secret']),
    quota
  );
  assert.equal(readFileSync(join(root, 'requests'), 'utf8'), '111');
  const records = usage().filter((record) => record.installationId === 555);
  assert.equal(records.length, 5);
  assert.ok(records.some((row) => row.reason === 'in-flight'));
  assert.equal(records.at(-2).remaining, 0);
  assert.equal(records.at(-2).pr, 8);
  assert.equal(records.at(-1).outcome, 'suppressed');
  assert.ok(!JSON.stringify(records).includes('fixture-secret'));
  console.log(JSON.stringify(records));
});

test('App fetch and CLI use the same project gate across roots without retaining credentials', async () => {
  const second = join(root, 'second');
  registerGitHubCoordination(root, await runner('source'));
  registerGitHubCoordination(second, await runner('other'));
  let calls = 0;
  const config = { repository, appId: 1, installationId: 987, privateKey: 'unused' };
  const request = async () => {
    calls++;
    return Response.json(
      { message: 'secondary rate limit', extra: 'fixture-secret' },
      { status: 403, headers: { 'retry-after': '15' } }
    );
  };
  const credentials = new GitHubAppCredentials(config, repository, { root, request });
  const api = () =>
    credentials.request('https://api.github.com/repos/fixture/repo/pulls/42?token=fixture-secret', {
      headers: { Authorization: 'fixture-secret' },
    });
  await Promise.all([assert.rejects(api(), quota), assert.rejects(api(), quota)]);
  assert.equal(calls, 1);
  const provider = new StrategyProvider(root, { repository, issueId: 'test' }, second);
  provider.credentials = { session: async () => ({ installationId: 987, token: 'fixture-secret' }) };
  await assert.rejects(provider.inspect(42), quota);
  const records = usage().filter((row) => row.installationId === 987);
  assert.equal(records.at(-1).runner, 'other');
  assert.equal(records.at(-1).outcome, 'suppressed');
  assert.equal(records.at(-1).retryAt, records.at(-2).retryAt);
  assert.ok(!JSON.stringify(records).includes('fixture-secret'));
});

async function recovery(installationId) {
  const clock = { time: 1700000000000 };
  const runners = await Promise.all([runner('alpha'), runner('beta')]);
  const call = (coordination, send) =>
    githubQuotaRequest({ ...meta, installationId, coordination, now: () => clock.time }, send);
  const exhaust = (seconds) => new Response('', { status: 429, headers: { 'retry-after': String(seconds) } });
  return { clock, runners, call, exhaust };
}

test('a failed probe defers both runners and only fresh status unlocks guarded work', async () => {
  const { clock, runners, call, exhaust } = await recovery(61);
  await assert.rejects(
    call(runners[0], () => exhaust(5)),
    quota
  );
  clock.time += 5000;
  const timeout = Error('network timeout');
  await assert.rejects(
    call(runners[1], () => Promise.reject(timeout)),
    (error) => error === timeout
  );
  const retryAt = clock.time + 60000;
  const fresh = Promise.withResolvers();
  let sends = 0;
  let work = 0;
  const guarded = async (runner) => {
    const status = await call(runner, () => {
      sends++;
      return fresh.promise;
    });
    if ((await status.text()) === 'open') work++;
  };
  for (const time of [clock.time, retryAt - 1]) {
    clock.time = time;
    for (const runner of runners) await assert.rejects(guarded(runner), { ...quota, retryAt });
  }
  assert.equal(sends, 0);
  clock.time = retryAt;
  const attempts = runners.map(guarded);
  await assert.rejects(Promise.race(attempts), quota);
  assert.equal(sends, 1);
  assert.equal(work, 0);
  fresh.resolve(new Response('open'));
  const results = await Promise.allSettled(attempts);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(work, 1);
});

test('a late transport failure preserves a cooldown from another runner', async () => {
  const {
    clock,
    runners: [a, b],
    call,
    exhaust,
  } = await recovery(62);
  const inflight = Promise.withResolvers();
  const started = Promise.withResolvers();
  const other = call(b, () => {
    started.resolve();
    return inflight.promise;
  });
  await started.promise;
  await assert.rejects(
    call(a, () => exhaust(5)),
    quota
  );
  clock.time += 5000;
  const retryAt = clock.time + 300000;
  await assert.rejects(
    call(a, async () => {
      inflight.resolve(exhaust(300));
      await assert.rejects(other, { ...quota, retryAt });
      throw Error('network timeout');
    }),
    /network timeout/
  );
  clock.time = retryAt - 1;
  await assert.rejects(call(b, assert.fail), { ...quota, retryAt });
  clock.time++;
  await call(a, () => new Response('open'));
});
