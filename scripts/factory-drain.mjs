import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { markDrained } from './factory-workspace.mjs';

export function isDrained(status) {
  return Boolean(
    status &&
    status.restartPhase === 'deployment' &&
    status.actions === 0 &&
    status.operations === 0 &&
    !status.uncertain &&
    status.chats === 0 &&
    status.approvals === 0 &&
    (status.locks || []).length === 0
  );
}

export async function drainFactory({
  origin,
  fetchImpl = fetch,
  timeoutMs = 10 * 60 * 1000,
  intervalMs = 500,
  taskArn = null,
  root = null,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  now = Date.now,
}) {
  const page = await fetchImpl(origin + '/', { redirect: 'error' });
  if (!page.ok) return { ok: false, message: 'The factory page is unavailable.' };
  const cookie = page.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const headers = {
    cookie,
    origin,
    'content-type': 'application/json',
    'x-factory-action': 'manual',
  };
  const paused = await fetchImpl(origin + '/api/deployment-drain', { method: 'POST', headers, body: '{}' });
  if (!paused.ok) return { ok: false, message: 'Factory did not stop admission.' };
  const deadline = now() + timeoutMs;
  let last = null;
  do {
    const response = await fetchImpl(origin + '/api/server-status', { headers: { cookie }, redirect: 'error' });
    if (!response.ok) return cancel(origin, fetchImpl, headers, 'Factory status is unavailable.');
    last = await response.json();
    if (isDrained(last)) {
      if (root) markDrained(root, taskArn);
      return { ok: true, taskArn, status: last };
    }
    if (now() >= deadline) break;
    await sleep(intervalMs);
  } while (now() < deadline);
  return cancel(origin, fetchImpl, headers, 'Factory still has work in progress.');
}

async function cancel(origin, fetchImpl, headers, message) {
  await fetchImpl(origin + '/api/deployment-cancel', { method: 'POST', headers, body: '{}' });
  return { ok: false, message };
}

async function taskArnFromMetadata(env = process.env, fetchImpl = fetch) {
  if (env.ECS_TASK_ARN) return env.ECS_TASK_ARN;
  if (!env.ECS_CONTAINER_METADATA_URI_V4) return null;
  const response = await fetchImpl(env.ECS_CONTAINER_METADATA_URI_V4 + '/task');
  const body = await response.json();
  return body.TaskARN || null;
}

async function main() {
  const originFlag = process.argv.indexOf('--origin');
  const origin = originFlag < 0 ? 'http://127.0.0.1:4317' : process.argv[originFlag + 1];
  const rootFlag = process.argv.indexOf('--project');
  const root =
    rootFlag < 0 ? process.env.FACTORY_WORKSPACE || '/var/factory/workspace/project' : process.argv[rootFlag + 1];
  const cancelOnly = process.argv.includes('--cancel');
  if (cancelOnly) {
    const page = await fetch(origin + '/', { redirect: 'error' });
    const cookie = page.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    const response = await fetch(origin + '/api/deployment-cancel', {
      method: 'POST',
      headers: {
        cookie,
        origin,
        'content-type': 'application/json',
        'x-factory-action': 'manual',
      },
      body: '{}',
    });
    if (!response.ok) {
      console.error('blocked Factory did not resume admission.');
      process.exitCode = 1;
      return;
    }
    console.log('resumed');
    return;
  }
  const taskArn = await taskArnFromMetadata();
  const result = await drainFactory({ origin, taskArn, root });
  if (!result.ok) {
    console.error('blocked ' + result.message);
    process.exitCode = 1;
    return;
  }
  console.log('drained ' + (taskArn || ''));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error('blocked ' + error.message);
    process.exitCode = 1;
  });
}
