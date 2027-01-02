import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { mergeFixture } from './flow-executor.check.mjs';
import { digest } from './factory-ui/common.mjs';
import { executeCommand } from './factory-ui/flow-executor.mjs';
import { focusedContext } from './factory-ui/flow-focused-evidence.mjs';
import { assertChecks } from './factory-ui/strategy-readiness.mjs';

const file = 'scripts/boss-batch.check.mjs';
const name = 'Boss retries a failed contribution';
const work = ['node', '--test', file];

function githubFailure(args, head, source) {
  if (args[1] === 'graphql')
    return JSON.stringify({ data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: null } } } });
  if (args[0] === 'api') return JSON.stringify({ head_sha: head, run_attempt: 1 });
  if (args[1] === 'view')
    return (
      'test at ../outside.mjs:4:1\n✖ outside (1ms)\ntest at scripts/absent.check.mjs:1:2\n✖ absent (1ms)\n' +
      'test\tFactory\t2026-12-31T00:00:01.000Z test at ' +
      file +
      ':4:1\ntest\tFactory\t2026-12-31T00:00:01.001Z ✖ ' +
      name +
      ' (1ms)\n'
    );
  if (source === 'job log') throw Error('Missing summary');
  assert.equal(args[1], 'download');
  const folder = args[args.indexOf('--dir') + 1];
  const command = ['env', 'TIMEY_FACTORY_TEST_SHARD=1/2', 'pnpm', 'run', 'test:factory'];
  const checks = [
    {
      name: 'factory',
      passed: false,
      exit: 1,
      command: source === 'partial summary' ? work : command,
      log: '/runner/factory.log',
    },
  ];
  writeFileSync(
    join(folder, 'factory.log'),
    source === 'partial summary' ? 'See job output' : `test at ${file}:4:1\n✖ ${name} (1ms)\n`
  );
  writeFileSync(join(folder, 'ci-summary.json'), JSON.stringify({ checks }));
  return '';
}

function checkTiming(t, result, [first, second]) {
  const timing = result.evidence.find(({ key }) => key === 'mergeTiming');
  const { intervals } = JSON.parse(readFileSync(timing.path, 'utf8'));
  const preflights = intervals.filter((row) => row.phase === 'local-preflight');
  assert.equal(preflights.at(-1).revision, second);
  assert.equal(preflights.at(-1).status, 'completed');
  assert.ok(!preflights.some((row) => row.revision === first));
  const start = intervals.find((row) => row.phase === 'repair-verification' && row.revision === first);
  const commands = intervals.filter((row) => row.phase === 'focused-command');
  const selected = ['node', '--test', '--test-name-pattern=^' + name + '$', file];
  assert.deepEqual(
    commands.map(({ revision, command, status }) => [revision, command, status]),
    [
      [first, selected, 'failed'],
      [second, selected, 'passed'],
      [second, work, 'passed'],
    ]
  );
  const rediscoveryMs = Date.parse(commands[0].finishedAt) - Date.parse(start.startedAt);
  assert.ok(rediscoveryMs >= 0);
  t.diagnostic(
    JSON.stringify({
      rediscoveryMs,
      preflight: preflights.at(-1).status,
      first,
      second,
      commands: commands.map(({ revision, command, status, elapsedMs }) => ({ revision, command, status, elapsedMs })),
    })
  );
}

for (const source of ['job log', 'summary', 'partial summary', 'local'])
  test(
    'Merge rediscovers a persistent Boss failure before broad Work replay and completes verification after repair via ' +
      source,
    async (t) => {
      const repairs = [];
      const head = () => f.git('-C', f.flow.workspace.checkout, 'rev-parse', 'HEAD');
      const f = mergeFixture(t, {
        browser: executeCommand,
        async verifyWork(_ctx, workspace) {
          if (source === 'local' && !repairs.length) {
            const folder = join(workspace.checkout, '.issues');
            const log = join(folder, 'local.log');
            const summary = join(folder, 'local-summary.json');
            writeFileSync(log, 'test at ' + file + ':4:1\n✖ ' + name + ' (1ms)\n');
            const checks = [
              { name: 'broad', command: work, passed: false },
              { name: 'local', command: work, log, passed: false },
            ];
            writeFileSync(summary, JSON.stringify({ checks }));
            throw Object.assign(Error('Local failure'), { verificationFailure: { summaries: [summary] } });
          }
          return { evidence: [] };
        },
        onReady() {
          if (!repairs.length)
            assertChecks([
              {
                __typename: 'CheckRun',
                name: 'test',
                status: 'COMPLETED',
                conclusion: 'FAILURE',
                detailsUrl: 'https://github.com/test/fixture/actions/runs/77/job/88',
              },
            ]);
        },
        github: (args) => githubFailure(args, head(), source),
      });
      await f.run('understand');
      const { checkout } = f.flow.workspace;
      mkdirSync(join(checkout, 'scripts'), { recursive: true });
      writeFileSync(
        join(checkout, file),
        `import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
test('${name}', () => assert.equal(readFileSync('source.txt','utf8'), 'fixed'));
test('unrelated Work case', () => {});
`
      );
      f.git('-C', checkout, 'add', file);
      f.git('-C', checkout, 'commit', '-m', 'Add Boss tests');
      const tree = f.git('-C', checkout, 'rev-parse', 'HEAD^{tree}');
      const path = join(f.root, '.issues', 'boss-work.json');
      writeFileSync(path, JSON.stringify({ head: head(), tree, command: work, status: 'passed' }));
      const proof = { path, sha256: digest(readFileSync(path)) };
      f.flow.blocks.push({
        id: 'work',
        kind: 'work',
        attempts: [
          {
            status: 'completed',
            result: { head: head(), tree, focusedTests: [work], focusedContext: focusedContext(checkout) },
            artifacts: { files: { proof } },
          },
        ],
      });
      f.publishHead(head());
      const turn = f.connection.turn.bind(f.connection);
      f.connection.turn = async (...args) => {
        const { failure } = JSON.parse(args[2]);
        assert.match(failure, repairs.length ? /Focused repair check failed/ : /Failed checks: test|local/i);
        writeFileSync(join(checkout, 'source.txt'), repairs.length ? 'fixed' : 'still failing');
        f.git('-C', checkout, 'commit', '-am', 'Repair Boss');
        repairs.push(head());
        return turn(...args);
      };
      const result = await f.run('merge');
      assert.equal(repairs.length, 2);
      assert.equal(result.result.revision, 'actual-merge');
      assert.deepEqual(
        f.observations.filter(({ head }) => head === repairs[0]),
        []
      );
      assert.ok(f.observations.some(({ operation, head }) => operation === 'ready' && head === repairs[1]));
      checkTiming(t, result, repairs);
    }
  );

test('Missing and unsafe replay inputs leave the mandatory verification gate in place', async (t) => {
  const audits = [];
  const f = mergeFixture(t, {
    browser: ({ args }) => assert.fail('Unexpected replay ' + JSON.stringify(args)),
    async verifyWork(_ctx, workspace) {
      audits.push(f.git('-C', workspace.checkout, 'rev-parse', 'HEAD'));
      if (audits.length > 1) throw Error('Mandatory verification failed');
      const summary = join(workspace.checkout, '.issues', 'failure-summary.json');
      const checks = [
        { name: 'missing' },
        { name: 'shell', command: ['sh', '-c', 'exit 0'] },
        { name: 'outside', command: ['node', '--test', '../outside.mjs'], expectedCases: ['outside'] },
        { name: 'unsafe flag', command: ['node', '--test', '--import=other.mjs', file], expectedCases: ['other'] },
        { name: 'aggregate', command: ['pnpm', 'run', 'test:factory'] },
      ];
      writeFileSync(summary, JSON.stringify({ checks }));
      throw Object.assign(Error('Local failure'), { verificationFailure: { summaries: [summary] } });
    },
  });
  await f.run('understand');
  f.advanceTarget();
  const { checkout } = f.flow.workspace;
  const turn = f.connection.turn.bind(f.connection);
  f.connection.turn = async (...args) => {
    writeFileSync(join(checkout, 'source.txt'), 'repair');
    f.git('-C', checkout, 'commit', '-am', 'Repair');
    return turn(...args);
  };
  await assert.rejects(f.run('merge'), /Mandatory verification failed/);
  assert.equal(audits.length, 2);
  assert.notEqual(audits[0], audits[1]);
  assert.deepEqual(f.observations, []);
  t.diagnostic(JSON.stringify({ audits, delivery: f.observations }));
});
