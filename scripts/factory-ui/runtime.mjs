import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, requireThat } from './common.mjs';

const source = fileURLToPath(new URL('../../', import.meta.url));
const imageRevisionPath = '/opt/factory/factory-image-revision.json';

export function readImageRevision(env = process.env) {
  const path = env.FACTORY_IMAGE_REVISION_FILE || imageRevisionPath;
  if (!existsSync(path)) return null;
  try {
    const record = JSON.parse(readFileSync(path, 'utf8'));
    if (!/^[a-f0-9]{40}$/.test(record.revision || '')) return null;
    if (typeof record.checkout !== 'string' || !record.checkout.startsWith('/')) return null;
    return { revision: record.revision, checkout: record.checkout, branch: record.branch || '' };
  } catch {
    return null;
  }
}

export function runtimeInfo(service, env = process.env) {
  const image = readImageRevision(env);
  if (service.runtimeIdentity)
    return {
      ...service.runtimeIdentity,
      sourceChanged: image
        ? imageSourceChanged(image)
        : git(source, 'rev-parse', 'HEAD') !== service.runtimeIdentity.revision || sourceDirty(),
    };
  if (image) return imageRuntime(service, image);
  return {
    sourceChanged: sourceDirty(),
    pid: process.pid,
    project: service.root,
    checkout: git(source, 'rev-parse', '--show-toplevel'),
    revision: git(source, 'rev-parse', 'HEAD'),
    branch: git(source, 'branch', '--show-current'),
    mode: service.reviewMode || 'live',
    authoritativeUrl: service.authoritativeUrl || null,
  };
}

function imageRuntime(service, image) {
  const checkoutReady = existsSync(join(image.checkout, '.git')) || existsSync(join(image.checkout, 'HEAD'));
  return {
    sourceChanged: checkoutReady ? imageSourceChanged(image) : true,
    pid: process.pid,
    project: service.root,
    checkout: image.checkout,
    revision: image.revision,
    branch: image.branch || (checkoutReady ? git(image.checkout, 'branch', '--show-current') : ''),
    mode: service.reviewMode || 'live',
    authoritativeUrl: service.authoritativeUrl || null,
  };
}

function imageSourceChanged(image) {
  try {
    if (git(image.checkout, 'rev-parse', 'HEAD') !== image.revision) return true;
    return Boolean(git(image.checkout, 'status', '--porcelain', '--untracked-files=all'));
  } catch {
    return true;
  }
}
function sourceDirty() {
  return Boolean(git(source, 'status', '--porcelain', '--untracked-files=all'));
}

function resolveCommit(checkout, ref) {
  try {
    return git(checkout, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}');
  } catch {
    return undefined;
  }
}

function requiredRevision(checkout, version) {
  if (/^[a-fA-F0-9]{7,64}$/.test(version)) return resolveCommit(checkout, version);
  const alternate = version.startsWith('v') ? version.slice(1) : 'v' + version;
  return resolveCommit(checkout, 'refs/tags/' + version) ?? resolveCommit(checkout, 'refs/tags/' + alternate);
}

function isAncestor(checkout, older, newer) {
  try {
    git(checkout, 'merge-base', '--is-ancestor', older, newer);
    return true;
  } catch {
    return false;
  }
}

function versionAvailability({ checkout, revision }, requiredVersion) {
  const required = requiredRevision(checkout, requiredVersion);
  if (!required) return 'unknown';
  if (isAncestor(checkout, required, revision)) return 'available';
  return isAncestor(checkout, revision, required) ? 'restart-or-deploy' : 'unknown';
}

export function factoryVersionStatus(identity, requiredVersion) {
  const { revision, sourceChanged } = identity ?? {};
  const status = sourceChanged === false ? versionAvailability(identity, requiredVersion) : 'unknown';
  return { revision, status };
}

export async function readRuntime(address, observe = () => {}, site = false, requestOptions = {}) {
  const url = new URL(address);
  const timeoutMs = requestOptions.timeoutMs ?? 10000;
  const fetchOptions = { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) };
  requireThat(
    url.protocol === 'http:' && url.hostname === '127.0.0.1' && !url.username && !url.password,
    'Use a local factory URL.'
  );
  let cookie = requestOptions.cookie;
  if (!cookie || site) {
    const page = await runtimeRequest(url.origin + '/', fetchOptions, 'page', observe);
    requireThat(page.ok, 'The factory page is unavailable.');
    if (site) {
      const html = await page.text();
      requireThat(
        page.headers.get('content-type')?.includes('text/html') && /<div\s+id=["']app["']/.test(html),
        'The factory page did not return the issue interface.'
      );
    }
    cookie = page.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
  }
  const response = await runtimeRequest(
    url.origin + '/api/runtime',
    {
      headers: { cookie },
      ...fetchOptions,
    },
    'runtime',
    observe
  );
  requireThat(response.ok, 'This server does not expose runtime identity.');
  const identity = await response.json();
  if (site) await checkQueue(url.origin, cookie, observe, timeoutMs, requestOptions.issueListPath);
  return { ...identity, url: url.origin, sessionCookie: cookie };
}

async function checkQueue(origin, cookie, observe, timeoutMs, path = '/api/queue') {
  const response = await runtimeRequest(
    origin + path,
    { headers: { cookie }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) },
    'queue',
    observe
  );
  requireThat(response.ok, 'The issue queue is unavailable.');
  const queue = await response.json();
  requireThat(Array.isArray(queue.issues), 'The issue queue returned an invalid response.');
}

async function runtimeRequest(url, options, phase, observe) {
  const path = new URL(url).pathname;
  observe({ phase, path, event: 'request' });
  const response = await fetch(url, options);
  observe({ phase, path, event: 'response', status: response.status, ok: response.ok });
  return response;
}
