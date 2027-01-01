import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { createHash, verify } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { receipt, workload } from './factory-ui/investigation-benchmark.mjs';
import { benchmarkResult } from './benchmark-result.mjs';

const template = readFileSync(new URL('./benchmark-stack.yaml', import.meta.url), 'utf8');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const region = 'eu-central-1';
const scope = z.strictObject({
  issue: z.string().regex(/^[\w-]{1,100}$/),
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  verifiedAt: z.iso.datetime(),
  cpu: z.literal(2048),
  memoryMiB: z.literal(4096),
  expires: z.iso.datetime(),
  maxCents: z.int().positive().max(25),
  parameters: z.strictObject({
    Image: z.string().regex(/^\d{12}\.dkr\.ecr\.eu-central-1\.amazonaws\.com\/factory-benchmark@sha256:[a-f0-9]{64}$/),
    ExecutionRole: z.string().regex(/^arn:aws:iam::\d{12}:role\/factory-benchmark-execution$/),
    Vpc: z.string().regex(/^vpc-[a-f0-9]+$/),
    Subnet: z.string().regex(/^subnet-[a-f0-9]+$/),
    EndpointGroup: z.string().regex(/^sg-[a-f0-9]+$/),
    S3PrefixList: z.string().regex(/^pl-[a-f0-9]+$/),
  }),
});
export function proposal(input) {
  return {
    ...scope.parse(input),
    region,
    workload,
    templateSha256: hash(template),
    taskCount: 1,
    retries: 0,
    minutes: 20,
    estimatedCents: 10,
    assumptions:
      'Existing private endpoints and image. One ARM task up to 20 minutes at USD 0.15/hour, up to 1 GiB EFS and 1 MiB logs with USD 0.05 allowance.',
    resources:
      'Disposable cluster, task definition, logs, EFS and mount, security groups and one Fargate task. Stop task and delete stack on exit or expiry. Reconcile every minute.',
  };
}

function aws(service, operation, args) {
  const raw = execFileSync(
    'aws',
    [
      '--profile',
      'factory-benchmark',
      '--region',
      region,
      '--no-cli-pager',
      '--output',
      'json',
      ...(service === 'logs' ? ['--no-paginate'] : []),
      service,
      operation,
      '--cli-input-json',
      JSON.stringify(args),
    ],
    {
      timeout: 15000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        AWS_MAX_ATTEMPTS: '1',
        AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true',
      },
    }
  );
  return raw.length ? JSON.parse(raw) : {};
}

function save(file, value) {
  writeFileSync(file + '.tmp', JSON.stringify(value), { mode: 0o640, flush: true });
  renameSync(file + '.tmp', file);
}

function validWindow(plan, time, start) {
  const end = Date.parse(plan.expires);
  const verified = Date.parse(plan.verifiedAt);
  return time >= verified && end <= verified + 3600000 && time + 60000 <= Math.min(end, start + plan.minutes * 60000);
}

function authorized(job) {
  const { plan, dir, now, start } = job;
  if (!validWindow(plan, now(), start) || plan.estimatedCents > plan.maxCents) return false;
  return !existsSync(job.file + '.cancel') && signed(plan, dir);
}
function signed(plan, dir) {
  try {
    return verify(
      null,
      Buffer.from(JSON.stringify(plan) + '\n'),
      readFileSync(join(dir, 'paul.pem')),
      readFileSync(join(dir, 'approval.sig'))
    );
  } catch {
    return false;
  }
}

function provision(job, service, operation, args) {
  const account = job.plan.parameters.Image.slice(0, 12);
  if (
    job.call('sts', 'get-caller-identity', {}).Account !== account ||
    job.plan.parameters.ExecutionRole.split(':')[4] !== account ||
    !authorized(job)
  )
    throw Error('Outside signed scope');
  return job.call(service, operation, args);
}

function create(job) {
  const { plan, name } = job;
  provision(job, 'cloudformation', 'create-stack', {
    StackName: name,
    ClientRequestToken: name,
    TemplateBody: template,
    TimeoutInMinutes: 10,
    OnFailure: 'DELETE',
    Parameters: Object.entries(plan.parameters).map(([ParameterKey, ParameterValue]) => ({
      ParameterKey,
      ParameterValue,
    })),
  });
}

function launch(job, outputs) {
  const { name, plan } = job;
  const { tasks, failures } = provision(job, 'ecs', 'run-task', {
    cluster: outputs.Cluster,
    taskDefinition: outputs.TaskDefinition,
    launchType: 'FARGATE',
    count: 1,
    clientToken: name,
    startedBy: name,
    networkConfiguration: {
      awsvpcConfiguration: {
        subnets: [plan.parameters.Subnet],
        securityGroups: [outputs.Group],
        assignPublicIp: 'DISABLED',
      },
    },
  });
  if (failures.length || tasks.length !== 1 || !tasks[0].taskArn) throw Error('Task rejected');
  return tasks[0].taskArn;
}

function collect(job, outputs, task) {
  const stream = 'bench/worker/' + task.split('/').at(-1);
  const { events } = job.call('logs', 'get-log-events', {
    logGroupName: outputs.Logs,
    logStreamName: stream,
    limit: 2,
  });
  const result = benchmarkResult.parse(JSON.parse(events.at(-1).message));
  if (result.revision !== job.plan.revision) throw Error('Revision mismatch');
  return result;
}

function stopping(job, cluster) {
  if (!cluster) return false;
  const { taskArns } = job.call('ecs', 'list-tasks', { cluster });
  for (const task of taskArns) job.call('ecs', 'stop-task', { cluster, task });
  return taskArns.length > 0;
}
function cleanup(job, stack, outputs) {
  if (stack.StackStatus === 'DELETE_IN_PROGRESS') return 'cleaning';
  if (stopping(job, stack.StackStatus === 'DELETE_FAILED' ? undefined : outputs.Cluster)) return 'cleaning';
  job.call('cloudformation', 'delete-stack', { StackName: job.name });
  return deletionStatus(stack.StackStatus);
}
function deletionStatus(status) {
  return status === 'DELETE_FAILED' ? 'orphan' : 'cleaning';
}

function prepare(job, state, outputs) {
  if (!state.ready) {
    state.ready = job.now();
    return;
  }
  if (job.now() - state.ready < 90000) return;
  state.phase = 'launching';
  save(job.ledger, state);
  state.task = launch(job, outputs);
  state.phase = 'running';
}
function advance(job, state, outputs) {
  if (!state.task) return prepare(job, state, outputs);
  const { tasks } = job.call('ecs', 'describe-tasks', { cluster: outputs.Cluster, tasks: [state.task] });
  if (tasks[0].lastStatus !== 'STOPPED') return;
  if (tasks[0].containers[0].exitCode !== 0) {
    state.outcome = 'failed';
    return;
  }
  state.result = collect(job, outputs, state.task);
  state.outcome = 'completed';
}

function observe(job, state, stack, outputs) {
  if (state.outcome) return;
  state.outcome = termination(job, state, stack);
  if (state.outcome || stack.StackStatus !== 'CREATE_COMPLETE') return;
  advance(job, state, outputs);
}
function missing(job, state) {
  if (!state.outcome && job.now() - state.start < 120000) return 'running';
  state.outcome ??= 'interrupted';
  return state.outcome;
}
function stackOutputs({ Outputs = [] }) {
  return Object.fromEntries(Outputs.map((o) => [o.OutputKey, o.OutputValue]));
}
function reconcile(job, state, stack) {
  job.start = state.start;
  if (!stack) return missing(job, state);
  const outputs = stackOutputs(stack);
  try {
    observe(job, state, stack, outputs);
  } catch {
    state.outcome = 'failed';
  }
  if (!state.outcome) return 'running';
  save(job.ledger, state);
  return cleanup(job, stack, outputs);
}

function termination(job, state, stack) {
  if (existsSync(job.file + '.cancel')) return 'cancelled';
  if (job.now() >= state.start + job.plan.minutes * 60000) return 'timeout';
  return phaseFailure(job, state, stack);
}
function phaseFailure(job, state, stack) {
  if (state.phase === 'launching' || !authorized(job)) return 'interrupted';
  if (!['CREATE_IN_PROGRESS', 'CREATE_COMPLETE'].includes(stack.StackStatus)) return 'failed';
}

function tick(job, state) {
  const { Stacks } = job.call('cloudformation', 'describe-stacks', {});
  const active = Stacks.filter((s) => s.StackName.startsWith('factory-bench-') && s.StackStatus !== 'DELETE_COMPLETE');
  const own = active.find((s) => s.StackName === job.name);
  const foreign = active.some((s) => s !== own);
  if (state.start !== undefined) {
    if (foreign) state.outcome = 'interrupted';
    const status = reconcile(job, state, own);
    return foreign ? 'orphan' : status;
  }
  return begin(job, state, active);
}
function begin(job, state, active) {
  if (active.length) return 'orphan';
  if (!existsSync(job.file + '.request') || !authorized(job)) return 'awaiting-approval';
  mkdirSync(join(job.dir, job.name));
  state.start = job.start;
  state.phase = 'creating';
  save(job.ledger, state);
  create(job);
  return 'running';
}

export function controller(dir, exchange, call = aws, now = Date.now) {
  const lock = new DatabaseSync(join(dir, 'controller.sqlite'));
  try {
    lock.exec('BEGIN IMMEDIATE');
    return cycle(dir, exchange, call, now);
  } finally {
    lock.close();
  }
}
function cycle(dir, exchange, call, now) {
  const plan = proposal(JSON.parse(readFileSync(join(dir, 'deployment.json'))));
  const name = 'factory-bench-' + hash(JSON.stringify(plan)).slice(0, 20);
  const ledger = join(dir, 'ledger.json');
  const file = join(exchange, plan.issue);
  const state = existsSync(ledger) ? JSON.parse(readFileSync(ledger)) : { name };
  if (state.name !== name) throw Error('Reconcile current plan before changing deployment');
  const job = { plan, name, ledger, dir, file, call, now, start: now() };
  return record(job, state);
}
function record(job, state) {
  const { plan, ledger, file, now } = job;
  let status;
  try {
    status = tick(job, state);
  } catch {
    status = 'orphan';
  }
  if (state.start !== undefined) save(ledger, state);
  const { revision, cpu, memoryMiB } = plan;
  const evidence = receipt.parse({
    status,
    revision,
    cpu,
    memoryMiB,
    workload,
    at: new Date(now()).toISOString(),
    result: status === 'completed' ? state.result : undefined,
  });
  save(file + '.json', evidence);
  return status;
}

if (import.meta.main) {
  const dir = process.cwd();
  if (process.argv[2] === 'plan') console.log(JSON.stringify(proposal(JSON.parse(readFileSync('deployment.json')))));
  else if (process.argv[2] === 'reconcile') console.log(controller(dir, process.env.FACTORY_BENCHMARK_EXCHANGE));
  else throw Error('Choose plan or reconcile');
}
