import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { ciSuiteId, ciSuites, flowSuiteParts } from '../verify-ci-suites.mjs';
import { cleanEnvironment, requireThat } from './common.mjs';
import { githubAppCredentials } from './github-app.mjs';
import { runGitHubCli } from './github-cli.mjs';
import { safeGitHubFailure } from './github-request-failure.mjs';
import { githubProjectConnection, readProjectGitSettings } from './project-git-settings.mjs';

const minute = 60_000;
const retryWindow = 15 * minute;
const fixerWindow = 60 * minute;
const githubActionsUnavailable = 'GITHUB_ACTIONS_UNAVAILABLE';
const timingArtifact = 'verify-job-timings';
const artifactLimit = 64 * 1024;
const requestLimit = 6;
const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const browserSuites = flowSuiteParts.map(([suite]) => suite);
const requestSchema = z.union([
  z.object({ kind: z.enum(['run', 'jobs', 'timings']), runId: positiveInteger }).strict(),
  z
    .object({
      kind: z.literal('browser-timings'),
      runId: positiveInteger,
      attempt: positiveInteger,
      suite: z.enum(browserSuites),
    })
    .strict(),
  z
    .object({
      kind: z.literal('runs'),
      workflow: z.string().regex(/^(?:[\w-]+\.ya?ml|\d{1,15})$/),
      branch: z.string().min(1).max(200).optional(),
      event: z.enum(['push', 'pull_request']).optional(),
      status: z.enum(['success', 'failure']).optional(),
      page: positiveInteger.optional(),
    })
    .strict(),
]);

const toolName = 'github_actions_read';
const definition = {
  type: 'function',
  name: toolName,
  description:
    'Read GitHub Actions for the configured project repository. Use run for metadata, jobs for job outcomes, runs for workflow history, timings for retained Verify command durations, and browser-timings for one Flow browser suite in an exact run attempt. Browser timings include job step timestamps and a scenario artifact when retained. Null scenario duration means it was still running at the last observation. If a read is retrying, continue independent work and identify the remaining dependency in the Block response.',
  inputSchema: z.toJSONSchema(requestSchema, { target: 'draft-7' }),
};

function configuredRepository(root) {
  try {
    return githubProjectConnection.safeParse(readProjectGitSettings(root)).data?.repository;
  } catch {
    return undefined;
  }
}

function runFields(run) {
  const {
    id,
    run_number,
    run_attempt,
    workflow_id,
    head_sha,
    head_branch,
    event,
    status,
    conclusion,
    created_at,
    updated_at,
    html_url,
  } = run;
  return {
    id,
    run_number,
    run_attempt,
    workflow_id,
    head_sha,
    head_branch,
    event,
    status,
    conclusion,
    created_at,
    updated_at,
    html_url,
  };
}

function jobFields(job) {
  const { id, name, status, conclusion, started_at, completed_at, html_url } = job;
  return { id, name, status, conclusion, started_at, completed_at, html_url };
}

function workflowRunsPath({ workflow, branch, event, status, page = 1 }) {
  const query = new URLSearchParams({ per_page: '30', page: String(page) });
  for (const [key, value] of Object.entries({ branch, event, status })) {
    if (value) query.set(key, value);
  }
  return 'workflows/' + workflow + '/runs?' + query;
}

function retryAfter(value, now) {
  if (!value) return 0;
  return /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
}

function retryTime(headers, now) {
  const instructed = retryAfter(headers.get('retry-after'), now);
  const reset = headers.get('x-ratelimit-remaining') === '0' && Number(headers.get('x-ratelimit-reset')) * 1000;
  return Math.max(instructed || 0, reset || 0);
}

async function forbiddenByRateLimit(response) {
  const { message } = (await response.json().catch(() => ({}))) ?? {};
  return typeof message === 'string' && /(?:secondary |api )?rate limit/i.test(message);
}

function rateLimited(response, instructed) {
  if (response.status === 429) return true;
  return response.status === 403 && (instructed > 0 || forbiddenByRateLimit(response));
}

async function actionsHttpFailure(response) {
  const status = response.status;
  const now = Date.now();
  const instructed = retryTime(response.headers, now);
  const throttled = await rateLimited(response, instructed);
  return httpFailure(status, instructed, throttled, now);
}

function httpFailure(status, instructed, throttled, now) {
  const transient = throttled || [408, 500, 502, 503, 504].includes(status);
  const retryAt = instructed || (throttled ? now + minute : 0);
  return Object.assign(Error(`GitHub Actions read returned HTTP ${status}.`), { transient, retryAt });
}

async function actionsApi(repository, session, path, signal) {
  const url = `https://api.github.com/repos/${repository}/actions/${path}`;
  let response;
  try {
    response = await session.request(url, {
      method: 'GET',
      redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + session.token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
  } catch (error) {
    if (error.code === 'GITHUB_QUOTA') throw error;
    signal.throwIfAborted();
    throw Object.assign(Error('GitHub Actions could not be reached.'), { transient: true });
  }
  if (!response.ok) throw await actionsHttpFailure(response);
  return response.json();
}

const timingsSchema = z.record(z.string().regex(/^[\w-]{1,80}$/), z.number().int().nonnegative());
const milliseconds = z.number().int().nonnegative();
const gitOid = z.string().regex(/^[0-9a-f]{40}$/);
const browserTimingsSchema = z.object({
  revision: gitOid,
  tree: gitOid,
  part: z.enum(flowSuiteParts.map(([, part]) => part)),
  setupMs: z
    .object({ dependencyInstall: milliseconds.nullable(), browserInstall: milliseconds.nullable() })
    .default({ dependencyInstall: null, browserInstall: null }),
  elapsedMs: milliseconds,
  completed: z.boolean(),
  scenarios: z
    .array(
      z.object({
        name: z.string().min(1).max(240),
        offsetMs: milliseconds,
        elapsedMs: milliseconds.nullable(),
        passed: z.boolean().nullable(),
        failureKind: z.enum(['timeout', 'error']).optional(),
      })
    )
    .max(250),
});

async function downloadTimings(repository, session, runId, { name, filename, schema }, signal) {
  const directory = mkdtempSync(join(tmpdir(), 'timey-actions-timings-'));
  const env = { ...cleanEnvironment(), GH_TOKEN: session.token, GH_HOST: 'github.com' };
  try {
    await runGitHubCli(
      ['run', 'download', String(runId), '--repo', repository, '--name', name, '--dir', directory],
      { env, encoding: 'utf8', timeout: 8000, maxBuffer: artifactLimit, signal },
      repository,
      undefined,
      { root: session.root, installationId: session.installationId }
    ).catch((error) => {
      signal.throwIfAborted();
      if (error.code === 'GITHUB_QUOTA') throw error;
      throw safeGitHubFailure(error, /HTTP (\d{3})/.exec(error.stderr ?? '')?.[1], session, false);
    });
    const path = join(directory, filename);
    const stat = lstatSync(path);
    requireThat(stat.isFile() && stat.size <= artifactLimit, 'The Verify timings are not a bounded regular file.');
    const bytes = readFileSync(path, 'utf8');
    return schema.parse(JSON.parse(bytes));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function timingReads(repository, session, signal, api) {
  const findArtifact = async (runId, name) => {
    const { artifacts } = await api('runs/' + runId + '/artifacts?name=' + name);
    return artifacts.find((artifact) => artifact.name === name && !artifact.expired);
  };
  const readTimings = async (runId, artifact, filename, schema) => {
    requireThat(artifact.size_in_bytes <= artifactLimit, 'The Verify timing artifact exceeds the read limit.');
    const { name, id: artifactId } = artifact;
    const values = await downloadTimings(repository, session, runId, { name, filename, schema }, signal);
    const current = await findArtifact(runId, name);
    requireThat(artifactId === current?.id, 'The Verify timing artifact changed during download.');
    return { artifactId, values };
  };
  const readBrowserTiming = async (runId, artifact, part) => {
    if (!artifact) return null;
    const { artifactId, values } = await readTimings(runId, artifact, 'flow-browser.json', browserTimingsSchema);
    requireThat(values.part === part, 'The timing artifact names a different shard.');
    return { artifactId, ...values };
  };
  return {
    timings: async ({ runId }) => {
      const artifact = await findArtifact(runId, timingArtifact);
      requireThat(artifact, 'This run has no retained Verify timing artifact.');
      const { artifactId, values } = await readTimings(runId, artifact, 'timings.json', timingsSchema);
      return { artifactId, durationsMs: values };
    },
    'browser-timings': async ({ runId, attempt, suite }) => {
      const [{ jobs }, artifact] = await Promise.all([
        api(`runs/${runId}/attempts/${attempt}/jobs?per_page=100`),
        findArtifact(runId, `verify-browser-timings-${suite}-${attempt}`),
      ]);
      const job = jobs.find(({ name }) => name === suite || ciSuiteId(name) === suite);
      requireThat(job, 'This run attempt has no job for the requested Flow browser suite.');
      return {
        runId,
        attempt,
        suite,
        job: jobFields(job),
        runnerLabels: job.labels ?? [],
        steps: (job.steps ?? []).map(({ name, number, conclusion, started_at, completed_at }) => ({
          name,
          number,
          conclusion,
          started_at,
          completed_at,
        })),
        timing: await readBrowserTiming(runId, artifact, ciSuites[suite].flowPart),
      };
    },
  };
}

function runOperations(repository, session, signal) {
  const api = (path) => actionsApi(repository, session, path, signal);
  return {
    run: async ({ runId }) => runFields(await api('runs/' + runId)),
    jobs: async ({ runId }) => {
      const { total_count, jobs } = await api('runs/' + runId + '/jobs?per_page=50');
      return { total_count, jobs: jobs.map(jobFields) };
    },
    runs: async (request) => {
      const { total_count, workflow_runs } = await api(workflowRunsPath(request));
      return { total_count, runs: workflow_runs.map(runFields) };
    },
    ...timingReads(repository, session, signal, api),
  };
}

async function readActions(root, repository, request, signal) {
  const credentials = githubAppCredentials(root, repository);
  requireThat(credentials, 'Configure the project GitHub App to read Actions.');
  const session = await credentials.session();
  signal.throwIfAborted();
  return runOperations(repository, { ...session, request: credentials.request, root }, signal)[request.kind](request);
}

function actionsReader(service, options) {
  return options.read ?? readActions.bind(null, service.root);
}

function unavailable(error) {
  return { status: 'unavailable', message: error.message };
}

async function observe(read, repository, request, signal) {
  try {
    return { status: 'ok', value: await read(repository, request, signal) };
  } catch (error) {
    signal.throwIfAborted();
    if (!error.transient && error.code !== 'GITHUB_QUOTA') return unavailable(error);
    const { message, retryAt = 0 } = error;
    return { status: 'retrying', message, retryAt };
  }
}

function nextProbe(results, now) {
  return Math.max(now + minute, ...results.map(({ retryAt }) => retryAt || 0));
}

export async function probeInvestigationActions(service, recovery, signal, options = {}) {
  const repository = configuredRepository(service.root);
  if (repository !== recovery.repository)
    return { status: 'blocked', reason: 'The configured GitHub repository changed.' };
  const now = options.now ?? Date.now;
  const requests = z.array(requestSchema).min(1).max(requestLimit).parse(recovery.requests);
  const read = actionsReader(service, options);
  const results = await Promise.all(requests.map((request) => observe(read, repository, request, signal)));
  return probeResult(results, now());
}

function probeResult(results, now) {
  const permanent = results.find(({ status }) => status === 'unavailable');
  if (permanent) return { status: 'blocked', reason: permanent.message };
  if (results.every(({ status }) => status === 'ok')) return { status: 'ready' };
  return { status: 'waiting', retryAt: nextProbe(results, now) };
}

function needsActionsRecovery(manifest) {
  if (typeof manifest?.failure !== 'string') return false;
  return [
    manifest.githubActionsPending === true,
    manifest.failure.trim(),
    manifest.blocker !== 'human-input',
    !manifest.liveVerification,
    !manifest.factoryBug,
  ].every(Boolean);
}

function actionsFollowup(responses) {
  return (
    'Factory retried the read-only GitHub Actions requests. Continue the investigation from the prior response. ' +
    'Read the settled results through github_actions_read; they are already retained for this turn.\n' +
    JSON.stringify(responses.map(({ request, result }) => ({ request, status: result.status })))
  );
}

export function createInvestigationActions(service, ctx, options = {}) {
  const repository = configuredRepository(service.root);
  if (repository) return new InvestigationActions(repository, ctx, actionsReader(service, options), options);
}

class InvestigationActions {
  constructor(repository, ctx, read, { now = Date.now, delay = sleep }) {
    Object.assign(this, { repository, ctx, read, now, delay });
    this.pending = new Map();
    this.settled = new Map();
    this.inFlight = new Map();
    this.tools = { definitions: [definition], invoke: this.invoke.bind(this) };
  }
  async invoke(name, input) {
    requireThat(name === toolName, 'Choose the GitHub Actions read tool.');
    const request = requestSchema.parse(input);
    this.ctx.signal.throwIfAborted();
    const key = JSON.stringify(request);
    const saved = this.savedRead(key);
    if (saved) return saved;
    if (this.pending.size + this.inFlight.size >= requestLimit)
      return { status: 'unavailable', message: 'Too many Actions reads await recovery.' };
    const reading = this.fetch(key, request).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, reading);
    return reading;
  }
  savedRead(key) {
    return this.settled.get(key) ?? this.pending.get(key)?.result ?? this.inFlight.get(key);
  }
  async fetch(key, request) {
    const result = await observe(this.read, this.repository, request, this.ctx.signal);
    if (result.status === 'retrying') {
      this.deadline ??= this.now() + retryWindow;
      this.pending.set(key, { request, result });
    } else {
      this.pending.delete(key);
      this.settled.set(key, result);
    }
    return result;
  }
  async recover(manifest) {
    this.blockedOnActions = needsActionsRecovery(manifest);
    if (!this.wantsRetry()) return;
    const responses = await this.waitForReads();
    if (this.canFollowup(responses)) return actionsFollowup(responses);
  }
  wantsRetry() {
    return this.pending.size && this.blockedOnActions && !this.ctx.actionsRecoveryResume;
  }
  async waitForReads() {
    let responses = [];
    const wait = async () => {
      responses = await this.retryPending();
    };
    const reason = 'Waiting for GitHub Actions read access.';
    if (this.ctx.waitAtCheckpoint) await this.ctx.waitAtCheckpoint(reason, wait);
    else await wait();
    return responses;
  }
  canFollowup(responses) {
    return responses.length && !this.paused();
  }
  paused() {
    return this.ctx.actionsRecoveryPaused?.() === true;
  }
  async retryPending() {
    const responses = [];
    let backoff = 0;
    while (this.canRetry(this.deadline)) {
      const due = this.now() + backoff;
      const firstHint = Math.min(...[...this.pending.values()].map(({ result }) => result.retryAt));
      const next = Math.min(this.deadline, Math.max(due, firstHint));
      await this.waitUntil(next);
      if (!this.canRetry(this.deadline)) break;
      responses.push(...(await this.retryDue()));
      backoff = Math.min(minute, Math.max(5000, backoff * 2));
    }
    return responses;
  }
  async waitUntil(next) {
    this.ctx.signal.throwIfAborted();
    if (next > this.now())
      this.ctx.onProgress?.('Retrying GitHub Actions at ' + new Date(next).toISOString() + '.\n', true);
    while (this.canRetry(next)) {
      await this.delay(Math.min(5000, next - this.now()), undefined, { signal: this.ctx.signal });
    }
  }
  canRetry(deadline) {
    return this.pending.size && this.now() < deadline && !this.paused();
  }
  async retryDue() {
    const due = [...this.pending].filter(([, { result }]) => result.retryAt <= this.now());
    const results = await Promise.all(due.map(([key, { request }]) => this.retryOne(key, request)));
    return results.filter(({ result }) => result.status !== 'retrying');
  }
  async retryOne(key, request) {
    return { request, result: await this.fetch(key, request) };
  }
  recoveryResult() {
    if (!this.blockedOnActions || this.ctx.actionsRecoveryResume || !this.isExhausted()) return;
    const entries = [...this.pending.values()];
    return {
      operationalBlocker: githubActionsUnavailable,
      githubActionsRecovery: {
        repository: this.repository,
        requests: entries.map(({ request }) => request),
        deadline: this.deadline + fixerWindow,
        retryAt: nextProbe(
          entries.map(({ result }) => result),
          this.now()
        ),
      },
    };
  }
  isExhausted() {
    return this.pending.size && this.now() >= this.deadline && !this.paused();
  }
}
