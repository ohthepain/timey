import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function replaceTask(deps) {
  const lock = await deps.acquireLock();
  try {
    const identity = await deps.taskIdentity();
    const taskArn = identity?.taskArn ?? null;
    if (taskArn && identity.lastStatus !== 'RUNNING')
      return {
        ok: false,
        stage: 'identity',
        message: `The ECS task is ${identity.lastStatus}. Retry once the task is running or has stopped.`,
        promoted: false,
      };
    if (!taskArn && (await deps.desiredCount()) !== 1)
      return {
        ok: false,
        stage: 'identity',
        message: 'Deploying without a running task requires an active ECS service with a desired count of 1.',
        promoted: false,
      };
    const previousDigest = await deps.environmentDigest();
    await deps.pushRevision();
    if (taskArn && identity.factoryEnabled) {
      const drained = await deps.drain(identity);
      if (!drained.ok) {
        await deps.cancelDrain(identity);
        return { ok: false, stage: 'drain', message: drained.message, promoted: false };
      }
    }
    const current = await deps.taskIdentity();
    if ((current?.taskArn ?? null) !== taskArn)
      return {
        ok: false,
        stage: 'identity',
        message: 'The running task changed before image promotion.',
        promoted: false,
      };
    await deps.promote();
    try {
      await deps.deploy();
      await deps.verify();
      return { ok: true, previousDigest, promoted: true };
    } catch (error) {
      await deps.restore(previousDigest);
      await deps.verifyRestored();
      return { ok: false, stage: 'rollback', message: error.message, previousDigest, promoted: false };
    }
  } finally {
    await lock.release();
  }
}

export async function scaleService(deps) {
  const lock = await deps.acquireLock();
  try {
    const running = await deps.taskIdentity();
    if (running?.factoryEnabled && running.taskArn) {
      const drained = await deps.drain(running);
      if (!drained.ok) {
        await deps.cancelDrain(running);
        return { ok: false, stage: 'drain', message: drained.message, scaled: false };
      }
      const current = await deps.taskIdentity();
      if (current.taskArn !== running.taskArn)
        return { ok: false, stage: 'identity', message: 'The drained task changed before scale.', scaled: false };
    }
    await deps.setDesired(deps.desired);
    return { ok: true, scaled: true };
  } finally {
    await lock.release();
  }
}

export function sameTask(expected, actual) {
  return Boolean(expected?.taskArn) && expected.taskArn === actual?.taskArn;
}

function aws(args) {
  return execFileSync('aws', args, { encoding: 'utf8' }).trim();
}

function flags() {
  const read = (name) => {
    const index = process.argv.indexOf(name);
    if (index < 0) throw Error(`Missing ${name}.`);
    return process.argv[index + 1];
  };
  return {
    region: read('--region'),
    cluster: read('--cluster'),
    service: read('--service'),
    environment: read('--environment'),
    repository: process.argv.includes('--repository') ? read('--repository') : '',
    revision: process.argv.includes('--revision') ? read('--revision') : '',
    origin: process.argv.includes('--origin') ? read('--origin') : '',
    factoryOrigin: process.argv.includes('--factory-origin') ? read('--factory-origin') : '',
    table: read('--table'),
    desired: process.argv.includes('--desired') ? Number(read('--desired')) : undefined,
  };
}

function repositoryName(repository) {
  return repository.split('/').pop();
}

function dynamoLock(options, owner) {
  const now = Math.floor(Date.now() / 1000);
  const item = JSON.stringify({
    environment: { S: options.environment },
    owner: { S: owner },
    expires: { N: String(now + 30 * 60) },
  });
  aws([
    'dynamodb',
    'put-item',
    '--region',
    options.region,
    '--table-name',
    options.table,
    '--item',
    item,
    '--condition-expression',
    'attribute_not_exists(environment) OR expires < :now',
    '--expression-attribute-values',
    JSON.stringify({ ':now': { N: String(now) } }),
  ]);
  return {
    async release() {
      aws([
        'dynamodb',
        'delete-item',
        '--region',
        options.region,
        '--table-name',
        options.table,
        '--key',
        JSON.stringify({ environment: { S: options.environment } }),
        '--condition-expression',
        '#owner = :owner',
        '--expression-attribute-names',
        JSON.stringify({ '#owner': 'owner' }),
        '--expression-attribute-values',
        JSON.stringify({ ':owner': { S: owner } }),
      ]);
    },
  };
}

function runningTask(options) {
  const taskArn = aws([
    'ecs',
    'list-tasks',
    '--region',
    options.region,
    '--cluster',
    options.cluster,
    '--service-name',
    options.service,
    '--desired-status',
    'RUNNING',
    '--query',
    'taskArns[0]',
    '--output',
    'text',
  ]);
  if (!taskArn || taskArn === 'None') return { taskArn: null, factoryEnabled: false };
  const described = JSON.parse(
    aws([
      'ecs',
      'describe-tasks',
      '--region',
      options.region,
      '--cluster',
      options.cluster,
      '--tasks',
      taskArn,
      '--output',
      'json',
    ])
  );
  const task = described.tasks[0];
  if (!task) throw Error('The task listed by ECS could not be described. Retry the rollout.');
  const definition = JSON.parse(
    aws([
      'ecs',
      'describe-task-definition',
      '--region',
      options.region,
      '--task-definition',
      task.taskDefinitionArn,
      '--output',
      'json',
    ])
  );
  const environment = definition.taskDefinition.containerDefinitions[0].environment || [];
  return {
    taskArn: task.taskArn,
    lastStatus: task.lastStatus,
    factoryEnabled: environment.some((item) => item.name === 'FACTORY_ENABLED' && item.value === '1'),
  };
}

function desiredCount(options) {
  return Number(
    aws([
      'ecs',
      'describe-services',
      '--region',
      options.region,
      '--cluster',
      options.cluster,
      '--services',
      options.service,
      '--query',
      "services[?status=='ACTIVE'].desiredCount | [0]",
      '--output',
      'text',
    ])
  );
}

function environmentDigest(options) {
  return aws([
    'ecr',
    'describe-images',
    '--region',
    options.region,
    '--repository-name',
    repositoryName(options.repository),
    '--image-ids',
    `imageTag=${options.environment}`,
    '--query',
    'imageDetails[0].imageDigest',
    '--output',
    'text',
  ]);
}

function promote(options, imageId) {
  const key = imageId.startsWith('sha256:') ? 'imageDigest' : 'imageTag';
  const manifest = aws([
    'ecr',
    'batch-get-image',
    '--region',
    options.region,
    '--repository-name',
    repositoryName(options.repository),
    '--image-ids',
    `${key}=${imageId}`,
    '--query',
    'images[0].imageManifest',
    '--output',
    'text',
  ]);
  const directory = mkdtempSync(join(tmpdir(), 'factory-rollout-'));
  const path = join(directory, 'manifest.json');
  writeFileSync(path, manifest);
  aws([
    'ecr',
    'put-image',
    '--region',
    options.region,
    '--repository-name',
    repositoryName(options.repository),
    '--image-tag',
    options.environment,
    '--image-manifest',
    `file://${path}`,
  ]);
}

const drainCommand = 'node /app/scripts/factory-drain.mjs --origin http://127.0.0.1:4317';
const cancelDrainCommand = 'node /app/scripts/factory-drain.mjs --cancel --origin http://127.0.0.1:4317';

export async function drainRunningTask(run, taskArn) {
  let output = await run(drainCommand);
  if (!output.includes('drained ' + taskArn) && output.includes('did not stop admission')) {
    await run(cancelDrainCommand);
    output = await run(drainCommand);
  }
  if (!output.includes('drained ' + taskArn)) return { ok: false, message: output.trim() || 'Factory drain failed.' };
  return { ok: true };
}

function execute(options, identity, command) {
  return aws([
    'ecs',
    'execute-command',
    '--region',
    options.region,
    '--cluster',
    options.cluster,
    '--task',
    identity.taskArn,
    '--container',
    'app',
    '--interactive',
    '--command',
    command,
  ]);
}

function commandOutput(error) {
  return [error.stdout, error.stderr].filter(Boolean).join('\n');
}

function runInTask(options, identity, command) {
  try {
    return execute(options, identity, command);
  } catch (error) {
    return commandOutput(error) || error.message;
  }
}

async function forceDeployment(options) {
  aws([
    'ecs',
    'update-service',
    '--region',
    options.region,
    '--cluster',
    options.cluster,
    '--service',
    options.service,
    '--force-new-deployment',
  ]);
  aws([
    'ecs',
    'wait',
    'services-stable',
    '--region',
    options.region,
    '--cluster',
    options.cluster,
    '--services',
    options.service,
  ]);
}

async function verifyPublic(options) {
  const response = await fetch(options.origin + '/api/health');
  if (!response.ok) throw Error('Timey health did not succeed after deployment.');
}

function deployDependencies(options) {
  const owner = `${options.revision}:${process.pid}`;
  return {
    acquireLock: async () => dynamoLock(options, owner),
    taskIdentity: async () => runningTask(options),
    desiredCount: async () => desiredCount(options),
    environmentDigest: async () => environmentDigest(options),
    pushRevision: async () => {},
    drain: (identity) => drainRunningTask((command) => runInTask(options, identity, command), identity.taskArn),
    cancelDrain: async (identity) => {
      runInTask(options, identity, cancelDrainCommand);
    },
    promote: async () => promote(options, options.revision),
    deploy: () => forceDeployment(options),
    verify: () => verifyPublic(options),
    restore: async (digest) => promote(options, digest),
    verifyRestored: () => verifyPublic(options),
  };
}

function scaleDependencies(options) {
  const owner = `scale:${process.pid}:${Date.now()}`;
  return {
    desired: options.desired,
    acquireLock: async () => dynamoLock(options, owner),
    taskIdentity: async () => runningTask(options),
    drain: (identity) => drainRunningTask((command) => runInTask(options, identity, command), identity.taskArn),
    cancelDrain: async (identity) => {
      runInTask(options, identity, cancelDrainCommand);
    },
    setDesired: async (count) => {
      const args = [
        'ecs',
        'update-service',
        '--region',
        options.region,
        '--cluster',
        options.cluster,
        '--service',
        options.service,
        '--desired-count',
        String(count),
      ];
      if (count > 0) args.push('--force-new-deployment');
      aws(args);
    },
  };
}

async function cli() {
  const command = process.argv[2];
  const options = flags();
  if (command === 'deploy') {
    const result = await replaceTask(deployDependencies(options));
    if (!result.ok) {
      console.error(result.message);
      process.exitCode = 1;
      return;
    }
    console.log(`Deployed ${options.revision}`);
    return;
  }
  if (command === 'scale') {
    const result = await scaleService(scaleDependencies(options));
    if (!result.ok) {
      console.error(result.message);
      process.exitCode = 1;
      return;
    }
    console.log(`Scaled to ${options.desired}`);
    return;
  }
  throw Error('Usage: factory-rollout.mjs <deploy|scale> --region --cluster --service --environment --table');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cli().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
