import { requireDeletionGate } from './stores/deletion-gate.mjs';
import { processGone } from './project-writer.mjs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { setImmediate as yieldTurn, setTimeout as delay } from 'node:timers/promises';
import { requireThat } from './common.mjs';
import { ensureProjectCoordination, ensureProjectStores } from './stores/runtime.mjs';

const prefix = 'background-jobs/';
const selection = (id) => 'background-selections/' + id;
const activeKey = 'background-active';
const terminal = (job) => ['completed', 'cancelled'].includes(job.status);
const schedulers = new WeakMap();
const leaseMs = 15000;
const runningTokens = new Set();
let runnerStartedAt;

async function recordsFor(service) {
  return (service.projectStores?.coordination ?? (await ensureProjectCoordination(service)))?.records;
}

function notify(service) {
  service.flowChanges?.notify('actions');
  service.flowChanges?.notify('inbox');
}

async function retryConflict(run) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (![error.code === 'STORE_CONFLICT', attempt < 8].every(Boolean)) throw error;
      await yieldTurn();
    }
  }
}

async function jobGate(records, admittingDeletion) {
  let gate = await records.get('project/migration');
  if (admittingDeletion) {
    await requireDeletionGate(records, gate);
    gate = null;
  }
  requireThat(
    !gate || ['delete-proposal', 'delete-evidence'].includes(gate.value.role),
    'Wait for the project storage migration.'
  );
  return gate;
}

async function save(records, changes, { admittingDeletion = false } = {}) {
  const gate = await jobGate(records, admittingDeletion);
  const expected = changes.map(({ key, revision }) => ({ key, revision: revision ?? null }));
  expected.push({ key: 'project/migration', revision: gate?.revision ?? null });
  await records.commit({
    operationId: 'background/' + randomUUID(),
    expected,
    writes: changes.map(({ key, value }) => ({ key, value: JSON.parse(JSON.stringify(value)) })),
  });
}

function conflicts(active, rows) {
  const reserved = new Set(Object.values(active).flat());
  const ids = rows.filter((row) => reserved.has(row.id)).map((row) => row.id);
  requireThat(!ids.length, 'Already reserved by another background job: ' + ids.join(', '));
}

export async function enqueueBackgroundJob(service, { kind, title, rows, blocked }) {
  const records = await recordsFor(service);
  const id = randomUUID();
  const ids = rows.map((row) => row.id);
  const now = Date.now();
  const job = { id, title, kind, status: 'running', phase: 'Queued', createdAt: now, updatedAt: now, results: [] };
  await retryConflict(async () => {
    const index = await records.get(activeKey);
    const active = index ? index.value : {};
    conflicts(active, [...rows, ...blocked]);
    if (!ids.length) return;
    await save(
      records,
      [
        { key: activeKey, revision: index && index.revision, value: { ...active, [id]: ids } },
        { key: selection(id), value: { rows, blocked } },
        { key: prefix + id, value: job },
      ],
      { admittingDeletion: true }
    );
    service.pendingIssueDeletions = new Set([...Object.values(active).flat(), ...ids]);
  });
  notify(service);
  schedulers.get(service)?.wake();
  return { accepted: ids, blocked, ...(ids.length && { actionId: id }) };
}

function summary(job, { rows, blocked }) {
  const results = rows.map(({ id, title }, index) => ({ id, title, status: 'pending', ...job.results[index] }));
  for (const row of blocked) results.push({ ...row, status: 'kept' });
  const count = (status) => results.filter((row) => row.status === status).length;
  const remaining = count('pending');
  const estimateMs = job.samples >= 2 && remaining ? Math.round((job.elapsedMs / job.samples) * remaining) : null;
  const { id, title, status, phase, currentId, error, updatedAt, createdAt } = job;
  return {
    id,
    title,
    status,
    phase,
    currentId,
    error,
    updatedAt,
    createdAt,
    results,
    remaining,
    estimateMs,
    completed: count('deleted'),
    retained: count('kept'),
    failed: count('failed'),
  };
}

export async function readBackgroundJob(service, id) {
  requireThat(/^[a-f0-9-]{36}$/.test(id), 'Choose a background job.');
  const records = await recordsFor(service);
  const job = await records.get(prefix + id);
  if (!job) return null;
  if (!terminal(job.value)) return deletionWait(records, job.value);
  const saved = await records.get(selection(id));
  return saved ? { results: summary(job.value, saved.value).results } : null;
}

async function deletionWait(records, job) {
  const gate = await records.get('project/migration');
  const blocked = gate && !['delete-proposal', 'delete-evidence'].includes(gate.value.role);
  return {
    waiting: blocked
      ? 'Project storage is locked. Verify the migration in Project settings and wait for this job to resume.'
      : job.error,
  };
}

export async function listBackgroundJobs(service) {
  try {
    service.backgroundViews = await readViews(service);
    return service.backgroundViews;
  } catch (error) {
    return (service.backgroundViews ?? []).map((job) =>
      terminal(job) ? job : { ...job, status: job.status === 'running' ? 'outage' : job.status, error: error.message }
    );
  }
}

async function readViews(service) {
  const records = await recordsFor(service);
  if (!records) return [];
  const jobs = await records.list(prefix);
  const views = [];
  for (const { value } of jobs) {
    const saved = await records.get(selection(value.id));
    if (saved) views.push(summary(value, saved.value));
  }
  return views.sort((a, b) => b.createdAt - a.createdAt);
}

async function update(records, id, change) {
  return retryConflict(async () => {
    const current = await records.get(prefix + id);
    requireThat(current, 'Background job no longer exists.');
    const job = current.value;
    const next = change(job);
    const writes = [{ ...current, value: next }];
    if (!next) {
      const saved = await records.get(selection(id));
      writes.push({ ...saved, value: null });
    } else if (terminal(next) && !terminal(job)) {
      const index = await records.get(activeKey);
      const { [id]: removed, ...active } = index.value;
      writes.push({ ...index, value: active });
    }
    await save(records, writes);
    return next;
  });
}

function controlled(job, action) {
  if (action === 'clear') {
    requireThat(terminal(job), 'Only finished jobs can be cleared.');
    return null;
  }
  requireThat(!terminal(job) && job.status !== 'cancelling', 'This job is already stopping or finished.');
  const status = { pause: 'paused', resume: 'running', cancel: 'cancelling' }[action];
  requireThat(typeof status === 'string', 'Choose Pause, Resume, Cancel or Clear.');
  return { ...job, status, retryAt: 0 };
}

export async function controlBackgroundJob(service, { id, action }) {
  service.ownServer();
  requireThat(/^[a-f0-9-]{36}$/.test(id), 'Choose a background job.');
  const job = await update(await recordsFor(service), id, (current) => controlled(current, action));
  notify(service);
  schedulers.get(service)?.wake();
  return { id, status: job?.status ?? 'cleared' };
}

function processStartedAt(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const result = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8',
    env: { LC_ALL: 'C', TZ: 'UTC' },
  });
  return result.status === 0 ? Date.parse(result.stdout.trim() + ' UTC') : null;
}

function sameProcess(owner) {
  if (processGone(owner.pid)) return false;
  if (owner.until > Date.now()) return true;
  return matchesStart(owner);
}

function matchesStart(owner) {
  const start = processStartedAt(owner.pid);
  if (!Number.isFinite(start)) return true;
  if (owner.processStartedAt != null) return start === owner.processStartedAt;
  return start <= owner.until - leaseMs;
}

function live(owner) {
  if (!owner) return false;
  if (owner.host !== hostname()) return owner.until > Date.now();
  if (owner.pid === process.pid) return runningTokens.has(owner.token);
  return sameProcess(owner);
}

function checkOwner(job, token) {
  if (job?.owner?.token !== token) throw Error('Background job moved to another runner.');
}

function stopped(service) {
  const state = service.serverControl?.status();
  if (!state) return service.deploymentDraining;
  return Boolean(state.restartPhase) || state.autoRestart?.phase === 'pending';
}

function paused(job) {
  return job.status === 'paused' && !job.owner;
}

function eligible(job) {
  return [!terminal(job), !paused(job), !(job.retryAt > Date.now()), !live(job.owner)].every(Boolean);
}

function claim(job, token) {
  requireThat(eligible(job), 'Background job was claimed or stopped.');
  runnerStartedAt ??= processStartedAt(process.pid);
  const owner = {
    token,
    pid: process.pid,
    host: hostname(),
    processStartedAt: runnerStartedAt,
    until: Date.now() + leaseMs,
  };
  return { ...job, owner };
}

function jobContext(service, records, id, token, closed) {
  const interrupted = () => closed() || stopped(service);
  const change = async (fn) => {
    const next = await update(records, id, (job) => {
      checkOwner(job, token);
      return fn(job);
    });
    if (terminal(next)) {
      service.pendingIssueDeletions = new Set(Object.values(await reservations(records)).flat());
    }
    notify(service);
    return next;
  };
  async function checkpoint(irreversible = false) {
    await yieldTurn();
    const current = await records.get(prefix + id);
    checkOwner(current.value, token);
    const status = current.value.status;
    if (interrupted() || (!irreversible && ['paused', 'cancelling'].includes(status))) {
      throw Object.assign(Error('Background job interrupted.'), { code: 'JOB_INTERRUPTED' });
    }
    return { key: current.key, revision: current.revision };
  }
  const deleted = () => change((job) => ({ ...job, phase: 'Deleted · cleaning up evidence…', updatedAt: Date.now() }));
  return { change, checkpoint, deleted, id };
}

function release(job) {
  return { ...job, owner: null };
}

function retry(job, error) {
  const { retries: prior = 0 } = job;
  const retries = prior + 1;
  const retryAt = Date.now() + Math.min(30000, 500 * 2 ** Math.min(retries, 6));
  const waiting = ['STORE_MIGRATING', 'STORE_LOCKED', 'JOB_INTERRUPTED'].includes(error.code);
  const status = ['cancelling', 'paused'].includes(job.status) || waiting ? job.status : 'outage';
  return { ...release(job), status, retries, retryAt, error: waiting ? null : error.message };
}

async function execute(service, records, current, handle, closed) {
  const token = randomUUID();
  const job = claim(current.value, token);
  await save(records, [{ ...current, value: job }]);
  runningTokens.add(token);
  const context = jobContext(service, records, job.id, token, closed);
  const heartbeat = setInterval(() => {
    void update(records, job.id, (value) => {
      checkOwner(value, token);
      return { ...value, owner: { ...value.owner, until: Date.now() + leaseMs } };
    }).catch(() => {});
  }, leaseMs / 3);
  heartbeat.unref();
  try {
    const { rows } = (await records.get(selection(job.id))).value;
    if (!service.projectStores) await ensureProjectStores(service, { allowPending: true });
    service.ownServer();
    const settle = await handle(job, rows, context);
    await context.change((value) => release(settle(value)));
  } catch (error) {
    await context.change((value) => retry(value, error));
  } finally {
    clearInterval(heartbeat);
    runningTokens.delete(token);
  }
}

async function dispatch(service, handlers, active, closed) {
  if ([closed(), stopped(service), service.reviewMode === 'preview'].some(Boolean)) return;
  const records = await recordsFor(service);
  const jobs = await reservations(records);
  service.pendingIssueDeletions = new Set(Object.values(jobs).flat());
  for (const id of Object.keys(jobs)) {
    if (!active.has(id)) await admit({ service, handlers, records, active, closed }, id);
  }
  return Object.keys(jobs).length;
}

async function reservations(records) {
  const index = await records.get(activeKey);
  return index?.value ?? {};
}

async function admit({ service, handlers, records, active, closed }, id) {
  const current = await records.get(prefix + id);
  if (!current || !eligible(current.value)) return;
  await yieldToForeground(service);
  const handle = handlers[current.value.kind];
  if ([!handle, closed(), stopped(service)].some(Boolean)) return;
  active.add(id);
  void execute(service, records, current, handle, closed)
    .catch((error) => {
      if (error.code !== 'STORE_CONFLICT') console.warn('Background job:', error.message);
    })
    .finally(() => active.delete(id));
}

export function startBackgroundJobs(service, handlers) {
  if (schedulers.has(service)) return schedulers.get(service).stop;
  let timer,
    busy = false,
    closed = false;
  const active = new Set();
  function wake(ms = 0) {
    if (closed || busy) return;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      busy = true;
      let count;
      try {
        count = await dispatch(service, handlers, active, () => closed);
        service.backgroundError = null;
      } catch (error) {
        if (service.backgroundError !== error.message) console.warn('Background job discovery:', error.message);
        service.backgroundError = error.message;
      } finally {
        busy = false;
        wake(count ? 400 : 5000);
      }
    }, ms);
    timer.unref();
  }
  function stop() {
    closed = true;
    clearTimeout(timer);
    schedulers.delete(service);
  }
  schedulers.set(service, { wake, stop });
  wake(service.store?.connected?.size ? 5000 : 0);
  return stop;
}

async function yieldToForeground(service) {
  const state = service.serverControl?.status();
  if (!state) return;
  if ([state.actions, state.operations, state.chats].some(Boolean)) await delay(500);
}
