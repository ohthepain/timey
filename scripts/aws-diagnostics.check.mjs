import assert from 'node:assert/strict';
import test from 'node:test';
import { investigationLocalEvidence } from './factory-ui/flow-investigation-local-evidence.mjs';

const start = '2026-12-31T12:00:00Z';
const end = '2026-12-31T13:00:00Z';
const account = '123456789012';
const config = JSON.stringify({
  account,
  database: 'staging',
  filesystem: 'fs-12345678',
  balancer: 'app/web/1234567890abcdef',
  web: 'targetgroup/timey-staging-tg/1234567890abcdef',
  factory: 'targetgroup/timey-staging-factory/1234567890abcdef',
});
const secret = 'do-not-retain';
const responses = {
  'get-caller-identity': { Arn: `arn:aws:sts::${account}:assumed-role/timey-staging-diagnostics/test` },
  'get-metric-statistics': {
    Datapoints: [
      { Timestamp: start, Maximum: 42 },
      { Timestamp: end, Maximum: 99 },
    ],
  },
  'filter-log-events': { events: Array(45).fill({ timestamp: Date.parse(start), message: 'timeout ' + secret }) },
  'describe-services': {
    services: [{ deployments: [{ createdAt: start, desiredCount: 1, runningCount: 1, rolloutState: secret }] }],
  },
  'list-tasks': { taskArns: ['task'] },
  'describe-tasks': { tasks: [{ stoppedAt: start, containers: [{ name: 'app', exitCode: 1, reason: secret }] }] },
};

function fixture(data = responses) {
  const calls = [];
  const diagnostics = {
    now: () => Date.parse(end),
    config,
    call: async (api, operation, input) => {
      calls.push({ api, operation, input });
      return data[operation];
    },
  };
  const tools = investigationLocalEvidence(
    { root: process.cwd() },
    { issue: {}, attempt: {}, block: {}, signal: new AbortController().signal, snapshot: { checkout: process.cwd() } },
    { diagnostics }
  );
  return { calls, query: (input) => tools.invoke('factory_aws_diagnostics', { source: 'cpu', start, end, ...input }) };
}

test('staging diagnostics project bounded UTC evidence and explicit gaps from every registered source', async (t) => {
  const { query, calls } = fixture();
  for (const source of ['cpu', 'memory', 'logs', 'deployments', 'tasks', 'efs', 'webHealth', 'factoryHealth', 'rds']) {
    const evidence = await query({ source });
    t.diagnostic(
      JSON.stringify({ ...evidence, samples: evidence.samples.slice(0, 1), count: evidence.samples.length })
    );
    assert.equal(evidence.source, source);
    assert.equal(evidence.region, 'eu-central-1');
    assert.equal(evidence.samples.length, source === 'logs' ? 40 : 1);
    assert.equal(evidence.samples[0].at, new Date(start).toISOString());
    assert.ok(evidence.gaps.length);
    assert.doesNotMatch(JSON.stringify(evidence), new RegExp(secret));
  }
  assert.equal(calls.find((c) => c.api === 'logs').input.logGroupName, '/ecs/timey-staging');
  assert.deepEqual(
    calls.filter((c) => c.api === 'cloudwatch').map((c) => c.input.Namespace),
    ['AWS/ECS', 'AWS/ECS', 'AWS/EFS', 'AWS/ApplicationELB', 'AWS/ApplicationELB', 'AWS/RDS']
  );
});

test('read-only registry rejects overrides, writes and invalid intervals before querying AWS', async () => {
  const tools = investigationLocalEvidence(
    { root: process.cwd() },
    { issue: {}, attempt: {}, block: {}, signal: new AbortController().signal, snapshot: { checkout: process.cwd() } }
  );
  for (const input of [
    { command: 'aws' },
    { resource: 'production' },
    { source: 'delete-cluster' },
    { profile: 'admin' },
    { end: start },
  ]) {
    await assert.rejects(
      tools.invoke('factory_aws_diagnostics', { source: 'cpu', start, end, ...input }),
      /Unrecognized|Invalid|Outside diagnostics/
    );
  }
  const { query, calls } = fixture();
  for (const input of [
    { start: '2026-12-31T09:00:00Z' },
    { end: '2026-12-31T13:01:00Z' },
    { start: '2026-12-01T12:00:00Z', end: '2026-12-01T13:00:00Z' },
  ]) {
    await assert.rejects(query(input), /Outside diagnostics/);
  }
  assert.equal(calls.length, 0);
});

test('unexpected identity blocks source queries and empty windows report absent records', async () => {
  const { query, calls } = fixture({ 'get-caller-identity': { Arn: secret } });
  const gap = await query({});
  assert.match(gap.gaps[0], /Unavailable/);
  assert.equal(calls.length, 1);
  const empty = await fixture({ ...responses, 'filter-log-events': { events: [] } }).query({ source: 'logs' });
  assert.deepEqual(empty.gaps, ['No matching records']);
});
