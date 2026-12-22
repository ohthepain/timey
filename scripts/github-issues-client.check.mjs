import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { githubIssuesClient } from './factory-ui/github-issues-client.mjs';

const repository = 'example/project';
const issues = '/repos/example/project/issues';
const next = 'https://api.github.com/repositories/123/issues?state=all&sort=created&direction=asc&per_page=100&page=2';

function issue(number, state = 'open') {
  return {
    id: 100 + number,
    node_id: `issue-${number}`,
    number,
    state,
    html_url: `https://github.com/${repository}/issues/${number}`,
    title: `Issue ${number}`,
    body: null,
    assignees: [],
    labels: [],
  };
}

function client(...responses) {
  const calls = [];
  const api = githubIssuesClient(process.cwd(), repository, {
    token: async () => 'fixture-token',
    async request(url, options) {
      calls.push({ url: new URL(url), ...options, body: JSON.parse(options.body ?? 'null') });
      assert.ok(responses.length, 'Unexpected GitHub request');
      return responses.shift();
    },
  });
  return { api, calls };
}

const page = (entries, headers) => Response.json(entries, { headers });

test('loads every issue page in both states and skips pull requests', async () => {
  const { api, calls } = client(
    page([issue(1), { ...issue(2), pull_request: {} }], { link: `<${next}>; rel="next"` }),
    page([issue(3, 'closed')])
  );
  assert.deepEqual(await api.list(), [issue(1), issue(3, 'closed')]);
  assert.equal(calls[0].url.pathname, issues);
  assert.equal(calls[0].url.searchParams.get('state'), 'all');
  assert.equal(calls[0].url.searchParams.get('per_page'), '100');
  assert.equal(calls[1].url.href, next);
});

test('rejects unavailable, malformed and repeated issue pages without returning a partial list', async () => {
  const first = () => page([issue(1)], { link: `<${next}>; rel="next"` });
  await assert.rejects(client(first(), new Response('', { status: 503 })).api.list(), /HTTP 503/);
  await assert.rejects(client(first(), page({ items: [issue(2)] })).api.list(), /incomplete issue response/);
  await assert.rejects(client(first(), page([issue(1)])).api.list(), /incomplete issue response/);
  const unsafe = page([issue(1)], { link: '<https://other.invalid/issues>; rel="next"' });
  await assert.rejects(client(unsafe).api.list(), /incomplete issue response/);
});

test('writes issue fields, comments, native sub-issues and confirmed issue deletion', async () => {
  const edited = { title: 'Edited', body: 'Description', labels: ['bug'], assignees: ['developer'], state: 'closed' };
  const updated = { ...issue(1), ...edited, labels: [{ name: 'bug' }], assignees: [{ login: 'developer' }] };
  const remote = { id: 45, body: 'Comment' };
  const { api, calls } = client(
    page(updated),
    page(remote),
    page({ ...remote, body: 'Edited comment' }),
    page(issue(1)),
    new Response(null, { status: 204 }),
    page({ data: { deleteIssue: { repository: { nameWithOwner: repository } } } }),
    page({ errors: [{ message: 'Resource not accessible by integration' }] })
  );
  assert.deepEqual(await api.update(1, edited), updated);
  assert.deepEqual(await api.comment(1, remote.body), remote);
  assert.equal((await api.updateComment(45, 'Edited comment')).body, 'Edited comment');
  await api.attach(1, 102);
  await api.detach(1, 102);
  await api.remove('issue-1');
  await assert.rejects(api.remove('issue-2'), /did not confirm issue deletion/);
  assert.deepEqual(
    calls.slice(0, 5).map(({ method, url, body }) => [method, url.pathname, body]),
    [
      ['PATCH', `${issues}/1`, edited],
      ['POST', `${issues}/1/comments`, { body: 'Comment' }],
      ['PATCH', `${issues}/comments/45`, { body: 'Edited comment' }],
      ['POST', `${issues}/1/sub_issues`, { sub_issue_id: 102 }],
      ['DELETE', `${issues}/1/sub_issue`, { sub_issue_id: 102 }],
    ]
  );
  assert.equal(calls[5].url.pathname, '/graphql');
  assert.deepEqual(calls[5].body.variables, { issueId: 'issue-1' });
});

test('reports issue fields that GitHub did not apply', async () => {
  const { api } = client(page(issue(1)), page(issue(1)));
  await assert.rejects(api.update(1, { labels: ['bug'] }), /did not apply the requested labels/);
  await assert.rejects(api.update(1, { assignees: ['developer'] }), /did not apply the requested assignees/);
});

test('reads and writes repository issue status and refuses unconfirmed changes', async () => {
  const todo = { ...issue(1), status: { id: 3, name: 'Todo', category: 'planned' } };
  const duplicate = {
    ...issue(1, 'closed'),
    status: { id: 7, name: 'Duplicate', category: 'duplicate' },
    state_reason: 'duplicate',
  };
  const { api, calls } = client(page(todo), page(duplicate), page(issue(2)), page(issue(3, 'closed')));
  assert.deepEqual(await api.get(1), todo);
  const closure = { status: 'Duplicate', state: 'closed', state_reason: 'duplicate', duplicate_issue_id: 102 };
  assert.deepEqual(await api.update(1, closure), duplicate);
  assert.equal(calls[1].method, 'PATCH');
  assert.equal(calls[1].url.pathname, `${issues}/1`);
  assert.deepEqual(calls[1].body, closure);
  await assert.rejects(api.update(2, { status: 'In progress' }), /did not apply the requested issue status/);
  await assert.rejects(
    api.update(3, { state: 'closed', state_reason: 'not_planned' }),
    /did not apply the requested issue state reason/
  );
});

test('identifies the authenticated comment owner and the original issue for a duplicate', async () => {
  const owner = { id: 24, login: 'factory' };
  const target = { number: 2, url: `https://github.com/${repository}/issues/2` };
  const { api, calls } = client(
    page(owner),
    page({ data: { node: { duplicateOf: target } } }),
    page({ data: { node: { duplicateOf: null } } }),
    page({ errors: [{ message: 'Cannot read duplicate target' }] })
  );
  assert.deepEqual(await api.viewer(), owner);
  assert.equal(calls[0].url.pathname, '/user');
  assert.deepEqual(await api.duplicateOf('issue-1'), target);
  assert.equal(calls[1].url.pathname, '/graphql');
  assert.match(calls[1].body.query, /duplicateOf/);
  assert.deepEqual(calls[1].body.variables, { issueId: 'issue-1' });
  assert.equal(await api.duplicateOf('issue-3'), null);
  await assert.rejects(api.duplicateOf('issue-4'), /did not return the duplicate issue target/);
});

function claimFixture() {
  const git = '/repos/' + repository + '/git';
  const absent = '0'.repeat(40);
  const commits = new Map();
  const refs = new Map();
  const controls = { writes: [], readUnavailable: false, acknowledgeOnly: false, loseMutationReply: false };
  const connect = () =>
    githubIssuesClient(process.cwd(), repository, {
      token: async () => 'fixture-token',
      async request(url, options) {
        const path = new URL(url).pathname;
        if (path.startsWith(git + '/matching-refs/')) {
          if (controls.readUnavailable) return Response.json({}, { status: 503 });
          const ref = path.replace(git + '/matching-refs/', 'refs/');
          const sha = refs.get(ref);
          return page(sha ? [{ ref, object: { sha, type: 'commit' } }] : []);
        }
        if (path === git + '/trees') return page({ sha: 'a'.repeat(40) });
        if (path === git + '/commits') {
          const { message, parents } = JSON.parse(options.body);
          if (parents.length) assert.ok(commits.has(parents[0]));
          const sha = createHash('sha1').update(message).digest('hex');
          const commit = { message, sha, committer: { date: new Date().toISOString() } };
          commits.set(sha, commit);
          return page(commit);
        }
        if (path.startsWith(git + '/commits/')) return page(commits.get(path.split('/').at(-1)));
        if (path === '/repos/' + repository) return page({ full_name: repository, node_id: 'repo-id' });
        assert.equal(path, '/graphql');
        const { clientMutationId, refUpdates, repositoryId } = JSON.parse(options.body).variables.input;
        assert.equal(repositoryId, 'repo-id');
        assert.equal(refUpdates.length, 1);
        const [{ name, beforeOid, afterOid }] = refUpdates;
        assert.match(name, /^refs\/heads\/timey-issue-claims\/[a-f0-9]{64}$/);
        controls.writes.push({ name, beforeOid, afterOid });
        if ((refs.get(name) ?? absent) !== beforeOid) return page({ errors: [{ type: 'STALE_DATA' }] });
        if (!controls.acknowledgeOnly) {
          if (afterOid === absent) refs.delete(name);
          else refs.set(name, afterOid);
        }
        if (controls.loseMutationReply) throw Error('Fixture lost the mutation response.');
        return page({ data: { updateRefs: { clientMutationId } } });
      },
    });
  return { connect, controls, commits };
}

test('confirms one shared claim when independent clients race and releases only the exact owner', async () => {
  const { connect, controls } = claimFixture();
  const sourceId = 'issue-42';
  const laptop = connect();
  const fargate = connect();
  const entrants = [
    { runId: 'laptop-run', runner: 'laptop' },
    { runId: 'fargate-run', runner: 'fargate' },
  ];
  const attempts = await Promise.allSettled([
    laptop.acquireRunClaim(sourceId, entrants[0]),
    fargate.acquireRunClaim(sourceId, entrants[1]),
  ]);
  assert.equal(controls.writes.length, 2);
  assert.equal(controls.writes[0].name, controls.writes[1].name);
  assert.equal(attempts.filter(({ status }) => status === 'fulfilled').length, 1);
  const winner = attempts.find(({ status }) => status === 'fulfilled').value;
  const loser = attempts.find(({ status }) => status === 'rejected').reason;
  assert.equal(loser.code, 'GITHUB_RUN_CLAIM_HELD');
  assert.deepEqual(loser.claim, winner);
  assert.match(loser.message, new RegExp(winner.runId));
  assert.deepEqual(await connect().readRunClaim(sourceId), winner);
  await fargate.releaseRunClaim(sourceId, winner.oid);
  assert.equal(await laptop.readRunClaim(sourceId), null);
  const next = await fargate.acquireRunClaim(sourceId, entrants[1]);
  await assert.rejects(laptop.releaseRunClaim(sourceId, winner.oid), { code: 'GITHUB_RUN_CLAIM_HELD' });
  assert.deepEqual(await laptop.readRunClaim(sourceId), next);
});

test('requires a remote read of the exact claim before reporting an acquisition', async () => {
  const { connect, controls } = claimFixture();
  const api = connect();
  const owner = { runId: 'run-42', runner: 'runner' };
  controls.acknowledgeOnly = true;
  await assert.rejects(api.acquireRunClaim('issue-42', owner), {
    code: 'GITHUB_RUN_CLAIM_UNVERIFIED',
    message: /expected claim was missing/,
  });
  controls.readUnavailable = true;
  await assert.rejects(api.acquireRunClaim('issue-42', owner), {
    code: 'GITHUB_RUN_CLAIM_UNVERIFIED',
    message: /HTTP 503/,
  });
  assert.equal(controls.writes.length, 1);
  controls.readUnavailable = false;
  controls.acknowledgeOnly = false;
  controls.loseMutationReply = true;
  const acquired = await api.acquireRunClaim('issue-42', owner);
  assert.equal(acquired.runId, owner.runId);
  assert.deepEqual(await connect().readRunClaim('issue-42'), acquired);
  await api.releaseRunClaim('issue-42', acquired.oid);
  assert.equal(await connect().readRunClaim('issue-42'), null);
});

test('GitHub Issues require the project token even when gh has an ambient token', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'factory-github-issues-token-'));
  const inherited = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'ambient-fixture-token';
  t.after(() => {
    if (inherited === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = inherited;
    rmSync(root, { recursive: true, force: true });
  });
  let calls = 0;
  const api = githubIssuesClient(root, repository, {
    async request(_url, options) {
      calls++;
      assert.equal(options.headers.Authorization, 'Bearer issues-fixture-token');
      return page([]);
    },
  });
  await assert.rejects(api.list(), /FACTORY_GITHUB_ISSUES_TOKEN/);
  assert.equal(calls, 0);
  writeFileSync(join(root, '.env'), 'FACTORY_GITHUB_ISSUES_TOKEN=issues-fixture-token\n');
  assert.deepEqual(await api.list(), []);
  assert.equal(calls, 1);
});

test('Reads legacy ownership and renews only the exact GitHub claim even on a lost response', async () => {
  const { connect, controls, commits } = claimFixture();
  const client = connect();
  const owner = { runId: 'first', runner: 'Mac mini' };
  const claim = await client.acquireRunClaim('issue-361', owner);
  const original = commits.get(claim.oid);
  const [marker, payload] = original.message.split('\n\n');
  const { issueNodeId, runId, runner, nonce } = JSON.parse(payload);
  original.message = marker + '\n\n' + JSON.stringify({ issueNodeId, runId, runner, nonce });
  original.committer.date = '2026-12-08T17:31:18Z';
  const legacy = await client.readRunClaim(issueNodeId);
  assert.equal(legacy.activity, undefined);
  assert.equal(legacy.observedAt, original.committer.date);
  await client.releaseRunClaim(issueNodeId, legacy.oid);
  const current = await client.acquireRunClaim(issueNodeId, owner);
  controls.loseMutationReply = true;
  const renewed = await client.renewRunClaim(issueNodeId, { ...owner, activity: 'paused' }, current.oid);
  assert.notEqual(renewed.oid, current.oid);
  assert.equal(renewed.activity, 'paused');
  await assert.rejects(client.renewRunClaim(issueNodeId, owner, current.oid), { code: 'GITHUB_RUN_CLAIM_HELD' });
  await assert.rejects(client.releaseRunClaim(issueNodeId, current.oid), { code: 'GITHUB_RUN_CLAIM_HELD' });
  assert.deepEqual(await client.readRunClaim(issueNodeId), renewed);
});
