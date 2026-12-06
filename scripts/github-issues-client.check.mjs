import assert from 'node:assert/strict';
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
