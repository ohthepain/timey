import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { controller, proposal } from './benchmark-controller.mjs';
import { investigationLocalEvidence } from './factory-ui/flow-investigation-local-evidence.mjs';

const account = '123456789012';
const revision = 'a'.repeat(40);
const start = Date.parse('2027-01-01T12:00:00Z');
const deployment = {
  issue: 'source',
  revision,
  verifiedAt: new Date(start).toISOString(),
  expires: new Date(start + 3600000).toISOString(),
  cpu: 2048,
  memoryMiB: 4096,
  maxCents: 25,
  parameters: {
    Image: account + '.dkr.ecr.eu-central-1.amazonaws.com/factory-benchmark@sha256:' + 'a'.repeat(64),
    ExecutionRole: 'arn:aws:iam::' + account + ':role/factory-benchmark-execution',
    Vpc: 'vpc-a',
    Subnet: 'subnet-a',
    EndpointGroup: 'sg-a',
    S3PrefixList: 'pl-a',
  },
};
const distribution = { p50: 1, p95: 2, p99: 3, max: 4 };
const probe = { ...distribution, samples: 10, timeouts: 2, maxConsecutiveMisses: 2 };
const trials = [];
for (const storage of ['local', 'efs'])
  for (const phase of ['cold', 'warm'])
    for (const trial of [1, 2])
      trials.push({
        storage,
        phase,
        trial,
        web: probe,
        factory: probe,
        eventLoopDelayMs: distribution,
        operationsMs: { checkout: 1, bundle: 2, worktree: 3, status: 4, database: 5 },
      });

function cloud() {
  const calls = [];
  const state = { calls, stacks: [], tasks: [], result: { revision, trials } };
  const actions = {
    'get-caller-identity': () => ({ Account: account }),
    'describe-stacks': () => ({ Stacks: state.stacks }),
    'create-stack': ({ StackName }) =>
      state.stacks.push({
        StackName,
        StackStatus: 'CREATE_COMPLETE',
        Outputs: ['Group', 'Logs', 'Cluster', 'TaskDefinition'].map((OutputKey) => ({
          OutputKey,
          OutputValue: OutputKey,
        })),
      }),
    'delete-stack': () => state.stacks.pop(),
    'run-task': () => {
      state.tasks.push('arn/task');
      if (state.interrupt) throw Error('lost response');
      return { failures: [], tasks: [{ taskArn: 'arn/task' }] };
    },
    'describe-tasks': () => ({ tasks: [{ lastStatus: 'STOPPED', containers: [{ exitCode: 0 }] }] }),
    'get-log-events': () => ({ events: [{ message: JSON.stringify(state.result) }] }),
    'list-tasks': () => ({ taskArns: [...state.tasks] }),
    'stop-task': () => state.tasks.pop(),
  };
  state.call = (_, op, args) => {
    calls.push({ op, args });
    return actions[op](args);
  };
  return state;
}

function fixture(t, config = deployment) {
  const dir = mkdtempSync(join(process.cwd(), 'node_modules/benchmark-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, data) => writeFileSync(join(dir, name), data);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  write('paul.pem', publicKey.export({ type: 'spki', format: 'pem' }));
  write('deployment.json', JSON.stringify(config));
  const approve = (plan = proposal(config)) =>
    write('approval.sig', sign(null, Buffer.from(JSON.stringify(plan) + '\n'), privateKey));
  const aws = cloud();
  let time = start;
  const tick = () => controller(dir, dir, aws.call, () => time);
  const step = (ms = 60000) => {
    time += ms;
    return tick();
  };
  const invoke = (operation, extra = {}, issue = { id: 'source' }) => {
    const tools = investigationLocalEvidence(
      { root: process.cwd() },
      { issue, attempt: {}, block: {}, snapshot: { checkout: dir }, signal: new AbortController().signal },
      { exchange: dir }
    );
    return tools.invoke('factory_benchmark_runtime', { operation, workload: 'git-storage-734', ...extra });
  };
  return { invoke, approve, step, aws, write, dir };
}

test('read-only request rejects unregistered workloads, commands, credentials and staging overrides', async (t) => {
  const { invoke, aws } = fixture(t);
  for (const bad of [
    { workload: 'shell' },
    { command: 'aws' },
    { network: 'public' },
    { mount: 'staging' },
    { credentials: 'secret' },
    { cpu: 1 },
    { approval: true },
    { issueId: 'other' },
  ])
    await assert.rejects(invoke('request', bad));
  await assert.rejects(invoke('read', { issueId: 'other' }), /linked/);
  assert.equal(aws.calls.length, 0);
});

test('manual reconciliation, automation and retries require the exact unexpired plan and sufficient budget', async (t) => {
  const { invoke, approve, step, aws, write } = fixture(t);
  write('approval.sig', 'work approved');
  step();
  await invoke('request');
  step();
  for (const patch of [
    { issue: 'other' },
    { revision: 'b'.repeat(40) },
    { taskCount: 2 },
    { region: 'other' },
    { templateSha256: 'other' },
  ]) {
    approve({ ...proposal(deployment), ...patch });
    step();
  }
  approve();
  step(3600000);
  assert.ok(aws.calls.every((c) => c.op === 'describe-stacks'));
  const low = fixture(t, { ...deployment, maxCents: 9 });
  await low.invoke('request');
  low.approve();
  assert.equal(low.step(), 'awaiting-approval');
  assert.throws(() => proposal({ ...deployment, cpu: 512 }));
});

async function launched(t) {
  const f = fixture(t);
  await f.invoke('request');
  f.approve();
  f.step();
  f.step();
  return f;
}

test('one private task, repeated request and linked evidence after teardown', async (t) => {
  const { invoke, step, aws } = await launched(t);
  await invoke('request');
  step(120000);
  assert.equal(step(), 'cleaning');
  step();
  assert.equal(step(), 'completed');
  assert.deepEqual(aws.stacks, []);
  const run = aws.calls.filter((c) => c.op === 'run-task');
  assert.equal(run.length, 1);
  assert.equal(run[0].args.networkConfiguration.awsvpcConfiguration.assignPublicIp, 'DISABLED');
  assert.equal(aws.calls.filter((c) => c.op === 'create-stack').length, 1);
  const result = await invoke('read', { issueId: 'source' }, { id: 'linked', source_issue: 'source' });
  assert.equal(result.cpu, 2048);
  assert.equal(result.memoryMiB, 4096);
  assert.deepEqual(result.result, { revision, trials });
});

for (const outcome of ['cancelled', 'failed', 'timeout', 'interrupted'])
  test('reconciler cleans up on ' + outcome, async (t) => {
    const { invoke, step, aws, write, dir } = await launched(t);
    if (outcome === 'failed') aws.result.secret = 'do-not-leak';
    step(120000);
    if (outcome === 'cancelled') await invoke('cancel');
    if (outcome === 'interrupted') {
      const state = JSON.parse(readFileSync(join(dir, 'ledger.json')));
      write('ledger.json', JSON.stringify({ ...state, phase: 'launching', task: undefined }));
    }
    step(outcome === 'timeout' ? 1200000 : 60000);
    step();
    assert.equal(step(), outcome);
    assert.equal(aws.calls.filter((c) => c.op === 'run-task').length, 1);
    assert.deepEqual(aws.tasks, []);
    assert.deepEqual(aws.stacks, []);
    assert.doesNotMatch(JSON.stringify(await invoke('read')), /do-not-leak/);
  });

test('orphan blocks concurrency, revoked signature stops task launch and lost launch response never retries', async (t) => {
  const f = await launched(t);
  f.aws.stacks.push({ StackName: 'factory-bench-other' });
  assert.equal(f.step(), 'orphan');
  f.aws.stacks.pop();

  f.step(120000);
  f.step();
  assert.equal(
    f.aws.calls.some((c) => c.op === 'run-task'),
    false
  );
  const revoked = await launched(t);
  revoked.write('approval.sig', 'revoked');
  revoked.step(120000);
  assert.equal(
    revoked.aws.calls.some((c) => c.op === 'run-task'),
    false
  );
  const g = await launched(t);
  g.aws.interrupt = true;
  g.step(120000);
  g.step();
  g.step();
  assert.equal(g.aws.calls.filter((c) => c.op === 'run-task').length, 1);
  assert.deepEqual(g.aws.tasks, []);
  assert.deepEqual(g.aws.stacks, []);
});

test('stack isolates worker from staging, task credentials, public egress and migrations', () => {
  const { Resources: r } = parse(readFileSync(new URL('./benchmark-stack.yaml', import.meta.url), 'utf8'));
  const task = r.TaskDefinition.Properties;
  assert.equal(task.Cpu, '2048');
  assert.equal(task.Memory, '4096');
  assert.equal(task.TaskRoleArn, undefined);
  assert.equal(task.ContainerDefinitions.length, 1);
  assert.doesNotMatch(JSON.stringify(r), /staging|0\.0\.0\.0|Secrets|Environment|EntryPoint|Command|migration/i);
  assert.equal(r.Disk.Type, 'AWS::EFS::FileSystem');
  assert.deepEqual(
    r.Group.Properties.SecurityGroupEgress.map((e) => e.ToPort),
    [443, 443, 2049]
  );
});

test('concurrent ticks cannot acquire the same controller slot', async (t) => {
  const { invoke, approve, step, aws, dir } = fixture(t);
  await invoke('request');
  approve();
  const call = aws.call;
  let blocked = false;
  aws.call = (api, op, args) => {
    if (op === 'create-stack') {
      assert.throws(() => controller(dir, dir, call, () => start), /locked/);
      blocked = true;
    }
    return call(api, op, args);
  };
  assert.equal(step(), 'running');
  assert.ok(blocked);
});
