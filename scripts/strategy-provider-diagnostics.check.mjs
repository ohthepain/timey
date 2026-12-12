import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { gitFixture } from './git-fixture.mjs';
import { StrategyProvider } from './factory-ui/strategy-provider.mjs';
import { safeGitHubFailure } from './factory-ui/github-request-failure.mjs';
import { infrastructureFailure } from './factory-ui/strategy-repair.mjs';
import { retainGitHubFailure } from './factory-ui/flow-ci-evidence.mjs';
import { digest } from './factory-ui/common.mjs';

test('Merge retains GitHub job and run logs larger than the CLI stdout buffer', async (t) => {
  const { root } = gitFixture(t, 'github-large-log-');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const job = {
    id: 89,
    name: 'test',
    head_sha: 'candidate',
    run_id: 77,
    run_attempt: 2,
    status: 'completed',
    conclusion: 'failure',
  };
  const repeated = 'x'.repeat(1023) + '\n';
  writeFileSync(
    join(bin, 'gh'),
    `#!${process.execPath}
const fs = require('node:fs');
const [command, route] = process.argv.slice(2);
if (route.endsWith('/runs/77')) console.log(JSON.stringify({head_sha:'candidate', run_attempt:2}));
else if (route.endsWith('/jobs/89')) console.log(${JSON.stringify(JSON.stringify(job))});
else if (route.endsWith('/jobs/89/logs') || (command === 'run' && route === 'view')) {
  fs.writeSync(1, ${JSON.stringify(repeated)}.repeat(8192) + '\\x1b[31mAssertion failed\\x1b[0m\\n');
} else process.exitCode = 1;
`,
    { mode: 0o700 }
  );
  const oldPath = process.env.PATH;
  process.env.PATH = bin + ':' + oldPath;
  t.after(() => {
    process.env.PATH = oldPath;
  });
  const provider = new StrategyProvider(root, { repository: 'fixture/timey' });
  provider.credentials = { session: async () => ({ token: 'ghs_fixture' }) };
  const expected = repeated.repeat(8192) + 'Assertion failed\n';
  for (const earlyVerificationFailure of [true, false]) {
    const error = {
      earlyVerificationFailure,
      githubChecks: [{ name: job.name, url: 'https://github.com/fixture/timey/actions/runs/77/job/89' }],
    };
    await retainGitHubFailure(provider, error, job.head_sha, root);
    const [log] = error.evidence;
    assert.equal(readFileSync(log.path, 'utf8'), expected);
    assert.equal(log.sha256, digest(expected));
    assert.ok(!readdirSync(dirname(log.path)).some((name) => /failed-job\.(raw|pending)$/.test(name)));
  }
});

test('GitHub App 422 retains sanitized validation details and is not a transient retry', async (t) => {
  const { root } = gitFixture(t, 'github-validation-');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const token = 'ghs_fixture_do_not_expose_credential';
  const requests = join(root, 'requests.txt');
  writeFileSync(
    join(bin, 'gh'),
    `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(requests)}, 'request\\n');
process.stdout.write(JSON.stringify({message:'Validation Failed',errors:[{resource:'PullRequest',field:'head',code:'custom',message:'No commits between number_2 and codex/issue-144 '+process.env.GH_TOKEN}],token:process.env.GH_TOKEN}));
process.stderr.write('gh: Validation Failed (HTTP 422)\\nAuthorization: Bearer '+process.env.GH_TOKEN);
process.exitCode=1;
`,
    { mode: 0o755 }
  );
  const oldPath = process.env.PATH;
  process.env.PATH = bin + ':' + oldPath;
  t.after(() => {
    process.env.PATH = oldPath;
  });
  const provider = new StrategyProvider(root, { repository: 'fixture/timey' });
  provider.credentials = { session: async () => ({ token, slug: 'factory' }) };
  await assert.rejects(provider.gh(['api', 'repos/fixture/timey/pulls']), (error) => {
    assert.equal(error.githubStatus, 422);
    assert.equal(error.githubResponse.message, 'Validation Failed');
    assert.match(error.githubResponse.errors[0].message, /No commits between/);
    assert.match(error.message, /No commits between/);
    assert.equal(infrastructureFailure(error), false);
    assert.equal(JSON.stringify(error).includes(token), false);
    assert.equal(error.message.includes(token), false);
    assert.equal(error.stderr, undefined);
    return true;
  });
  assert.equal(readFileSync(requests, 'utf8'), 'request\n');
});

test('GitHub App classifies a reportable GraphQL query failure without an HTTP status as transient', () => {
  const commandError = Object.assign(Error('gh exited with code 1'), {
    code: 1,
    stderr:
      'gh: Something went wrong while executing your query on 2026-11-25T12:36:23Z. ' +
      'Please include `B42A:2C22E1:A54B47:100A40B:6B06D646` when reporting this issue.',
  });
  const session = { token: 'ghs_fixture' };
  const failure = safeGitHubFailure(commandError, undefined, session);
  assert.equal(failure.githubStatus, null);
  assert.match(failure.message, /B42A:2C22E1:A54B47:100A40B:6B06D646/);
  assert.equal(infrastructureFailure(failure), true);
  for (const status of ['401', '403', '422']) {
    assert.equal(infrastructureFailure(safeGitHubFailure(commandError, status, session)), false);
  }
});

for (const failure of [
  {
    stderr: 'Post "https://api.github.com/graphql": read tcp: connection reset by peer ghs_secret',
    code: 'ECONNRESET',
  },
  { stderr: '', killed: true, signal: 'SIGTERM', code: null },
  { stderr: 'gh: still waiting ghs_secret', killed: true, signal: 'SIGTERM', code: null },
]) {
  test('GitHub App retains a redacted transport reason: ' + (failure.code || 'timeout'), () => {
    const error = safeGitHubFailure(
      Object.assign(Error('Command failed: gh api graphql ghs_secret'), failure),
      undefined,
      { token: 'ghs_secret' }
    );
    assert.match(error.message, failure.killed ? /timed out/i : /connection reset by peer/);
    assert.equal(infrastructureFailure(error), true);
    assert.equal(error.message.includes('ghs_secret'), false);
    assert.equal(JSON.stringify(error).includes('ghs_secret'), false);
  });
}
