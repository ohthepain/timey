import { hostname } from 'node:os';
import { git } from './common.mjs';
import { githubTestProvider, importGitHubTestResults } from './factory-ci-source.mjs';
import { createFactoryTelemetryStore } from './factory-telemetry-store.mjs';
import { summarizeFactoryTests } from './factory-test-summary.mjs';
import { readProjectEnv } from './project-env.mjs';
import { projectReportingRecords } from './project-home-stats.mjs';
import { readStoreConfig, requireStore } from './stores/config.mjs';
import { createFactoryPool } from './stores/postgres-connection.mjs';

const minute = 60_000;
const day = 86_400_000;
const running = new Set(['checking', 'running', 'preparing', 'in-progress', 'stopping', 'setting-up', 'starting']);
const pausedFor =
  /waiting for (?:human|permission|review|required (?:pull request|pr) review|shared storage)|shared storage (?:pause|is unavailable)|permission required/i;

function metricsConnection(root, registry) {
  const env = { ...readProjectEnv(root), ...process.env };
  const configured = requireStore(registry, registry.coordination, 'coordination');
  if (env.FACTORY_METRICS_DB_URL) return { urlEnv: 'FACTORY_METRICS_DB_URL' };
  if (configured.kind === 'postgres') return configured;
  return env.FACTORY_ISSUES_DB_URL ? {} : null;
}

function githubRemoteKey(root) {
  const remote = git(root, 'remote', 'get-url', 'origin');
  const repository = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+)$/i.exec(remote)?.[1];
  return repository && repository.replace(/\.git$/, '').toLowerCase();
}

function projectKey(root, registry) {
  if (registry.mode !== 'local') return registry.projectId;
  try {
    return githubRemoteKey(root) ?? registry.projectId;
  } catch {
    return registry.projectId;
  }
}

export function factoryWorkActions(rows) {
  return rows
    .filter(isActiveAction)
    .map(({ id, actionIdentity, issues }) => ({ id: actionIdentity ?? id, issues: issues.map(({ id }) => id) }));
}

function isActiveAction({ active, status, telemetryPaused }) {
  return active && running.has(status) && !telemetryPaused;
}

function closureEvents(issue, history) {
  return [...history, issue.closure].flatMap((record) =>
    record?.at ? [{ kind: 'closed', at: record.at, issue: issue.id }] : []
  );
}

function issueEvents(issue) {
  const history = Array.isArray(issue.closure_history) ? issue.closure_history : [];
  return [
    ...closureEvents(issue, history),
    ...(issue.created ? [{ issue: issue.id, kind: 'opened', at: issue.created }] : []),
  ];
}

function rangeBound(params, key, fallback) {
  const value = params.get(key);
  return value === null ? fallback : Date.parse(value);
}

function range(params, now = Date.now()) {
  const from = rangeBound(params, 'from', now - 30 * day);
  const until = rangeBound(params, 'until', now + minute);
  if (!(from < until)) throw Error('Choose a valid date range.');
  return [new Date(from).toISOString(), new Date(until).toISOString()];
}

function sampleTime() {
  return new Date(Math.floor(Date.now() / minute) * minute).toISOString();
}

function localFailureGroup(test, snapshot) {
  let group = test.groups.find((entry) => entry.snapshot === snapshot);
  if (!group) {
    group = { snapshot, count: 0, observations: [] };
    test.failureCount += 1;
    test.groups.push(group);
  }
  return group;
}

function addLocalFailureObservation(tests, { id, snapshot, suite, name, at, payload }) {
  const test = tests.get(id) ?? {
    id,
    suite,
    name,
    failureCount: 0,
    latestAssignment: payload.assignment ?? 'unknown',
    groups: [],
  };
  const group = localFailureGroup(test, snapshot);
  group.count += 1;
  group.observations.push({ ...payload, at });
  tests.set(id, test);
}

export function groupLocalFailures(rows) {
  const tests = new Map();
  for (const row of rows) addLocalFailureObservation(tests, row);
  return [...tests.values()];
}

class FactoryTelemetry {
  constructor(service, runner) {
    this.service = service;
    this.runner = runner;
    this.closed = false;
  }

  start() {
    if (this.service.reviewMode === 'preview') return;
    this.sampleTimer = setInterval(() => void this.sample(), minute);
    this.importTimer = setInterval(() => void this.importResults(), 5 * minute);
    this.sampleTimer.unref();
    this.importTimer.unref();
    void this.sample();
    void this.importResults();
  }

  async ready() {
    if (this.closed || this.service.reviewMode === 'preview') return;
    if (!this.opening) {
      this.opening = this.initialize().catch((error) => {
        this.opening = null;
        throw error;
      });
    }
    return this.opening;
  }

  async initialize() {
    const { root } = this.service;
    const registry = readStoreConfig(root);
    const config = metricsConnection(root, registry);
    if (!config) return;
    const pool = createFactoryPool(config, { root, operation: 'Access Factory telemetry' });
    const database = createFactoryTelemetryStore(pool, projectKey(root, registry));
    try {
      const since = await database.init();
      return { database, since };
    } catch (error) {
      await database.close();
      throw error;
    }
  }

  async sample() {
    if (this.sampling) return;
    this.sampling = true;
    try {
      const backend = await this.ready();
      if (backend) await this.record(backend);
    } catch (error) {
      this.sampleError = captureError(error);
    } finally {
      this.sampling = false;
    }
  }

  async record({ database, since }) {
    const service = this.service;
    await Promise.all([
      database.sample({
        runner: this.runner,
        at: sampleTime(),
        name: `${process.env.FACTORY_SERVER_NAME || hostname()} · ${this.runner.slice(0, 6)}`,
        heap: process.memoryUsage().heapUsed,
        actions: factoryWorkActions(service.serverControl.actions()),
      }),
      database.issueEvents(projectReportingRecords(service.root).flatMap(issueEvents), since),
    ]);
    this.sampleError = null;
  }

  async importResults() {
    if (this.importing) return;
    this.importing = true;
    try {
      const backend = await this.ready();
      if (backend) await this.importAvailableResults(backend);
    } catch (error) {
      this.importWarning = captureError(error);
    } finally {
      this.importing = false;
    }
  }

  async importAvailableResults({ database, since }) {
    const provider = githubTestProvider(this.service.root);
    this.importWarning = provider ? null : 'Configure the GitHub delivery repository to collect CI test cases.';
    if (provider) await importGitHubTestResults(database, provider, since);
  }

  async metrics(params) {
    const intervals = range(params);
    const backend = await this.ready();
    if (!backend) return noDatabase();
    return {
      ...(await backend.database.metrics(...intervals)),
      ...rangeInfo(intervals, backend),
      warning: [this.sampleError, this.importWarning].filter(Boolean).join(' '),
    };
  }

  async tests(params) {
    const intervals = range(params);
    const backend = await this.ready();
    if (!backend) return noDatabase();
    const { executions, gaps } = await backend.database.tests(...intervals);
    return {
      ...rangeInfo(intervals, backend),
      tests: summarizeFactoryTests(executions),
      gaps,
      warning: this.importWarning,
    };
  }

  async recordMergeConflict(conflict) {
    const backend = await this.ready();
    await backend?.database.recordMergeConflict(conflict);
  }

  async recordLocalFailures(observations) {
    if (!observations.length || this.service.reviewMode === 'preview') return;
    const backend = await this.ready();
    if (backend) await Promise.all(observations.map((observation) => backend.database.recordLocalFailure(observation)));
  }

  async localFailures(params) {
    const intervals = range(params);
    const backend = await this.ready();
    if (!backend) return { ...rangeInfo(intervals, { since: null }), failures: [] };
    const rows = await backend.database.localFailures(...intervals);
    return { ...rangeInfo(intervals, backend), failures: groupLocalFailures(rows) };
  }

  async close() {
    this.closed = true;
    clearInterval(this.sampleTimer);
    clearInterval(this.importTimer);
    const backend = await this.opening?.catch(() => null);
    await backend?.database.close();
  }
}

function rangeInfo([from, until], { since }) {
  return { from, until, since };
}

function noDatabase() {
  return { unavailable: 'Configure a dedicated Factory PostgreSQL connection to collect project telemetry.' };
}

function captureError(error) {
  return `Factory telemetry could not be refreshed (${error.code ?? 'unavailable'}).`;
}

export function createFactoryTelemetry(service, runner) {
  return new FactoryTelemetry(service, runner);
}
