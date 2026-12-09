import { requireThat } from './common.mjs';

const deploymentPaths = new Set([
  '/api/deployment-drain',
  '/api/deployment-prepare',
  '/api/deployment-cancel',
  '/api/server-restart',
]);

export function hostedSettings(env = process.env) {
  const origin = env.FACTORY_PUBLIC_ORIGIN || '';
  if (!origin) return null;
  let url;
  try {
    url = new URL(origin);
  } catch {
    throw Error('FACTORY_PUBLIC_ORIGIN must be an HTTPS origin.');
  }
  requireThat(
    url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (url.pathname === '/' || url.pathname === ''),
    'FACTORY_PUBLIC_ORIGIN must be an HTTPS origin with no path, query, or userinfo.'
  );
  const subjects = (env.FACTORY_OPERATOR_SUBJECTS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  requireThat(subjects.length > 0, 'FACTORY_OPERATOR_SUBJECTS must name at least one operator.');
  return { origin: url.origin, host: url.host, subjects };
}

export function admitFactoryRequest({ method, url, host, identity, port, hosted }) {
  const path = url.split('?')[0];
  const audience = host === `127.0.0.1:${port}` ? 'loopback' : hosted && host === hosted.host ? 'public' : null;
  if (method === 'GET' && path === '/api/health') {
    if (!hosted && audience !== 'loopback') return refusal('Use the local factory address.', 400);
    return { ok: true, health: true, audience };
  }
  if (!audience) return refusal(hosted ? 'Use the hosted factory address.' : 'Use the local factory address.', 400);
  if (audience === 'public' && !hosted.subjects.includes(identity))
    return refusal('Sign in as a Factory operator.', 401);
  if (deploymentPaths.has(path) && audience !== 'loopback')
    return refusal('Deployment controls stay on the local factory address.', 403);
  return {
    ok: true,
    audience,
    actionOrigin: audience === 'loopback' ? `http://127.0.0.1:${port}` : hosted.origin,
  };
}

export function sessionCookie(port, token, hosted) {
  const secure = hosted ? '; Secure' : '';
  return `timey_factory_${port}=${token}; HttpOnly; SameSite=Strict; Path=/${secure}`;
}

function refusal(message, status) {
  return { ok: false, message, status };
}
