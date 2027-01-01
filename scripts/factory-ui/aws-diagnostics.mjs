import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';

const region = 'eu-central-1';
const cluster = 'timey-staging-cluster';
const service = 'timey-staging-service';
const group = '/ecs/timey-staging';
const scope = z.strictObject({
  account: z.string().regex(/^\d{12}$/),
  filesystem: z.string().regex(/^fs-[a-f0-9]{8,17}$/),
  database: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
  balancer: z.string().regex(/^app\/[\w-]+\/[a-f0-9]{16}$/),
  web: z.string().regex(/^targetgroup\/timey-staging-tg\/[a-f0-9]{16}$/),
  factory: z.string().regex(/^targetgroup\/timey-staging-factory\/[a-f0-9]{16}$/),
});

async function cli(api, operation, input) {
  const { stdout } = await promisify(execFile)(
    'aws',
    [
      '--profile',
      'timey-diagnostics',
      '--region',
      region,
      '--output',
      'json',
      '--no-paginate',
      '--no-cli-pager',
      api,
      operation,
      '--cli-input-json',
      JSON.stringify(input),
    ],
    {
      env: {
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        AWS_MAX_ATTEMPTS: '1',
        AWS_EC2_METADATA_DISABLED: 'true',
        AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true',
      },
      cwd: process.env.HOME,
      timeout: 10000,
      maxBuffer: 2 * 1024 * 1024,
    }
  );
  return JSON.parse(stdout);
}

function metric(namespace, metricName, dimensions) {
  return async ({ call, resources, start, end }) => {
    const response = await call('cloudwatch', 'get-metric-statistics', {
      Namespace: namespace,
      MetricName: metricName,
      StartTime: start,
      EndTime: end,
      Dimensions: Object.entries(dimensions(resources)).map(([Name, Value]) => ({ Name, Value })),
      Period: 300,
      Statistics: ['Maximum'],
    });
    return {
      rows: response.Datapoints.map(({ Timestamp, Maximum }) => ({
        at: Timestamp,
        metric: metricName,
        maximum: z.number().parse(Maximum),
      })),
      gap: response.Datapoints.length * 300000 < Date.parse(end) - Date.parse(start) ? 'Sparse metric periods' : null,
    };
  };
}

async function logs({ call, start, end }) {
  const response = await call('logs', 'filter-log-events', {
    logGroupName: group,
    startTime: Date.parse(start),
    endTime: Date.parse(end),
    limit: 40,
  });
  return {
    rows: response.events.map(({ timestamp, message }) => ({
      at: timestamp,
      category: /timeout|timed out/i.test(message) ? 'timeout' : /error|failed/i.test(message) ? 'error' : 'other',
    })),
    gap: response.nextToken ? 'Log page limit reached' : null,
  };
}

async function deployments({ call }) {
  const response = await call('ecs', 'describe-services', { cluster, services: [service] });
  return {
    rows: response.services[0].deployments.map(
      ({ createdAt, updatedAt, runningCount, desiredCount, rolloutState }) => ({
        at: updatedAt ?? createdAt,
        createdAt: new Date(createdAt).toISOString(),
        running: z.number().parse(runningCount),
        desired: z.number().parse(desiredCount),
        state: z.enum(['COMPLETED', 'FAILED', 'IN_PROGRESS']).catch('unknown').parse(rolloutState),
      })
    ),
    gap: 'Only deployments still visible to DescribeServices',
  };
}

async function tasks({ call }) {
  const { taskArns } = await call('ecs', 'list-tasks', {
    cluster,
    serviceName: service,
    desiredStatus: 'STOPPED',
    maxResults: 40,
  });
  const { tasks } = taskArns.length
    ? await call('ecs', 'describe-tasks', { cluster, tasks: taskArns.slice(0, 40) })
    : { tasks: [] };
  return {
    rows: tasks.map(({ stoppedAt, startedAt, cpu, memory, containers }) => ({
      at: stoppedAt,
      startedAt: startedAt ? new Date(startedAt).toISOString() : null,
      cpu: z.coerce.number().int().catch(null).parse(cpu),
      memory: z.coerce.number().int().catch(null).parse(memory),
      exitCode: z
        .number()
        .int()
        .catch(null)
        .parse(containers.find((c) => c.name === 'app')?.exitCode),
    })),
    gap: 'Up to 40 recently stopped tasks still retained by ECS',
  };
}

const ecs = () => ({ ClusterName: cluster, ServiceName: service });
const health = (target) =>
  metric('AWS/ApplicationELB', 'UnHealthyHostCount', (r) => ({ LoadBalancer: r.balancer, TargetGroup: r[target] }));
const sources = {
  cpu: metric('AWS/ECS', 'CPUUtilization', ecs),
  memory: metric('AWS/ECS', 'MemoryUtilization', ecs),
  logs,
  deployments,
  tasks,
  efs: metric('AWS/EFS', 'PercentIOLimit', (r) => ({ FileSystemId: r.filesystem })),
  webHealth: health('web'),
  factoryHealth: health('factory'),
  rds: metric('AWS/RDS', 'DatabaseConnections', (r) => ({ DBInstanceIdentifier: r.database })),
};
const schema = z.strictObject({ source: z.enum(Object.keys(sources)), start: z.iso.datetime(), end: z.iso.datetime() });

function inWindow({ rows, gap }, start, end) {
  const samples = rows
    .map((row) => ({ ...row, at: new Date(row.at).toISOString() }))
    .filter(({ at }) => Date.parse(at) >= Date.parse(start) && Date.parse(at) < Date.parse(end))
    .sort((a, b) => a.at.localeCompare(b.at));
  const gaps = [gap];
  if (!samples.length) gaps.push('No matching records');
  if (samples.length > 40) gaps.push('Sample limit reached');
  return { samples: samples.slice(0, 40), gaps: gaps.filter(Boolean) };
}

export function awsDiagnostics({ call = cli, config = process.env.FACTORY_AWS_DIAGNOSTICS, now = Date.now } = {}) {
  return {
    description:
      'Read staging AWS diagnostics for a UTC interval up to three hours within the last seven days. Metrics are five-minute maxima. Log text is classified and discarded.',
    schema,
    async run({ source, start, end }) {
      const time = now();
      validateWindow(start, end, time);
      const provenance = {
        region,
        environment: 'staging',
        source,
        start,
        end,
        queriedAt: new Date(time).toISOString(),
      };
      try {
        const resources = scope.parse(JSON.parse(config));
        const identity = await call('sts', 'get-caller-identity', {});
        if (!identity.Arn.startsWith(`arn:aws:sts::${resources.account}:assumed-role/timey-staging-diagnostics/`))
          throw new Error('Unexpected role');
        const data = await sources[source]({ call, resources, start, end });
        return { ...provenance, ...inWindow(data, start, end) };
      } catch {
        return {
          ...provenance,
          samples: [],
          gaps: ['Unavailable. Check diagnostics configuration, role and source availability.'],
        };
      }
    },
  };
}

function validateWindow(start, end, time) {
  const duration = Date.parse(end) - Date.parse(start);
  const withinHistory = Date.parse(start) >= time - 604800000 && Date.parse(end) <= time;
  if (!withinHistory || !z.number().positive().max(10800000).safeParse(duration).success)
    throw new Error('Outside diagnostics window');
}
