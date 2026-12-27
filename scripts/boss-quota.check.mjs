import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { githubQuotaRequest } from './factory-ui/github-quota.mjs';
import { reconcileBossQueue } from './factory-ui/boss-reconcile.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';

const repository = 'fixture/timey';
const repo = { full_name: repository };
const start = Date.parse('2026-12-26T23:00:00Z');
const queue = [1, 2, 3, 4, 5].map((number) => ({
  issue: String(number),
  attempt: 'attempt' + number,
  state: 'waiting',
  requestId: 'queued' + number,
}));
const stores = {
  readIssue: async (issue) => ({
    location: 'open',
    flow: { blocks: [], destination: { pr: Number(issue), branch: 'dev' }, workspace: { branch: 'work' + issue } },
  }),
};

function fakeGitHub(clock) {
  const counts = { before: {}, during: {}, after: {} };
  const recovered = new Set();
  function count(operation, outcome) {
    const phase = clock.second < 120 ? 'before' : clock.second < 240 ? 'during' : 'after';
    const key = operation + ' ' + outcome;
    counts[phase][key] = (counts[phase][key] ?? 0) + 1;
  }
  function send(operation, number) {
    if (clock.second >= 120 && clock.second < 240) {
      count(operation, 'rejected');
      return Response.json(
        { message: 'API rate limit exceeded' },
        {
          status: 403,
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(start / 1000 + 240),
            'x-ratelimit-resource': 'core',
          },
        }
      );
    }
    if (clock.second >= 240 && operation === 'Boss') recovered.add(number);
    count(operation, 'success');
    return Response.json({
      number,
      state: 'open',
      base: { repo, ref: 'dev' },
      head: { repo, ref: 'work' + number, sha: 'unchanged' },
    });
  }
  return { counts, recovered, send, count };
}

async function inspect(store, clock, api, operation, number) {
  const endpoint = 'GET /repos/pulls/' + number;
  let sent = false;
  try {
    const response = await githubQuotaRequest(
      {
        coordination: store,
        installationId: 123,
        operation,
        endpoint,
        repository,
        issueId: String(number),
        readKey: endpoint,
        now: clock.now,
      },
      async () => {
        sent = true;
        return api.send(operation, number);
      }
    );
    assert.equal(response.ok, true);
    return response.json();
  } catch (error) {
    if (!sent) api.count(operation, 'suppressed');
    throw error;
  }
}

function expectLimit(error) {
  assert.equal(error.code, 'GITHUB_QUOTA', error.stack);
}

async function runner(root, runnerId, clock, api) {
  const records = await openFilesRecords({ id: 'coordination' }, { root, projectId: 'fixture' });
  const store = createCoordination(recordStore(records, null), {
    runnerId,
    now: () => new Date(clock.now()).toISOString(),
  });
  const boss = { store, scope: { repository, branch: 'dev' } };
  const provider = { config: { repository }, inspect: (number) => inspect(store, clock, api, 'Boss', number) };
  return {
    foreground: () => inspect(store, clock, api, 'foreground', 1).catch(expectLimit),
    tick: () => reconcileBossQueue(boss, { queue, writes: {} }, stores, provider, expectLimit),
  };
}

test('two Boss runners reconcile five unresolved PRs through a shared GitHub outage', async (t) => {
  const evidence = join(process.cwd(), '.issues/evidence');
  await mkdir(evidence, { recursive: true });
  const root = await mkdtemp(join(evidence, 'boss-quota-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.XDG_STATE_HOME = root;
  const clock = { second: 0, now: () => start + clock.second * 1000 };
  const api = fakeGitHub(clock);
  const runners = await Promise.all(['runner-a', 'runner-b'].map((id) => runner(root, id, clock, api)));
  for (; clock.second <= 300; clock.second += 15) {
    if (clock.second % 60 === 0) await runners[0].foreground();
    for (const current of runners) await current.tick();
  }
  console.log(JSON.stringify(api.counts));
  assert.equal(api.recovered.size, 5);
  const history = new DatabaseSync(join(root, 'timey', 'github-calls.sqlite'), { readOnly: true });
  t.after(() => history.close());
  const probes = history
    .prepare(
      "SELECT details FROM github_usage WHERE json_extract(details,'$.outcome')='success' AND json_extract(details,'$.retry')>0"
    )
    .all();
  assert.equal(probes.length, 1);
  const probe = JSON.parse(probes[0].details);
  assert.equal(probe.at, start + 240000);
  console.log(JSON.stringify({ probe }));
  assert.equal(api.counts.before['Boss success'], 40);
  assert.ok(api.counts.during['Boss suppressed'] > 0);
  assert.equal(api.counts.during['foreground rejected'], 1);
  assert.equal(api.counts.during['Boss rejected'], undefined);
  assert.equal(api.counts.after['foreground success'], 2);
});
