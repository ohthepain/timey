import assert from 'node:assert/strict';
import test from 'node:test';
import { retryFailedHostedJobs } from './factory-ui/boss-hosted-retry.mjs';

const repository = 'fixture/timey';
const pr = { number: 42 };
const candidate = { head: 'a'.repeat(40), tree: 'b'.repeat(40), target: 'c'.repeat(40) };
const error = { githubRuns: [{ runId: '91' }, { runId: '91' }, { runId: '92' }] };

function fixture(head = candidate.head) {
  const calls = [];
  const attempted = new Set();
  const readiness = { head, target: candidate.target, checks: [{ name: 'Required', conclusion: 'SUCCESS' }] };
  const provider = {
    config: { repository },
    async findIssueBranchPR(branch, number) {
      assert.equal(branch, 'codex/issue-1');
      assert.equal(number, pr.number);
      return {
        number,
        head: { ref: branch, sha: head, repo: { full_name: repository } },
        base: { ref: 'main', repo: { full_name: repository } },
      };
    },
    async gh(args) {
      calls.push(args);
    },
    async ready(actual, branch, revision, options) {
      assert.equal(actual.head.sha, candidate.head);
      assert.equal(branch, 'codex/issue-1');
      assert.equal(revision, candidate.head);
      assert.deepEqual(options, { waitForChecks: true });
      return readiness;
    },
  };
  const timing = {
    async measure(phase, identity, run) {
      assert.equal(phase, 'github-failed-jobs-rerun');
      assert.equal(identity.revision, candidate.head);
      return run();
    },
  };
  return { provider, calls, attempted, readiness, timing };
}

test('reruns only failed jobs for an unchanged candidate and rechecks required readiness', async () => {
  const f = fixture();
  const result = await retryFailedHostedJobs({
    provider: f.provider,
    branch: 'codex/issue-1',
    pr,
    candidate,
    error,
    timing: f.timing,
    attempted: f.attempted,
  });
  assert.equal(result.status, 'passed');
  assert.equal(result.readiness, f.readiness);
  assert.deepEqual(f.calls, [
    ['run', 'rerun', '91', '--failed', '--repo', repository],
    ['run', 'rerun', '92', '--failed', '--repo', repository],
  ]);
  assert.ok(f.attempted.has(candidate.head + ':91,92'));
});

test('does not reuse hosted results after the PR candidate changes', async () => {
  const f = fixture('d'.repeat(40));
  const result = await retryFailedHostedJobs({
    provider: f.provider,
    branch: 'codex/issue-1',
    pr,
    candidate,
    error,
    timing: f.timing,
    attempted: f.attempted,
  });
  assert.equal(result.status, 'candidate-changed');
  assert.deepEqual(f.calls, []);
  assert.equal(f.attempted.size, 0);
});
