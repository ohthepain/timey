import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import { digest } from './common.mjs';
import { z } from 'zod';

const deriveKey = promisify(scrypt);
const lifetime = 8 * 60 * 60 * 1000;
const maxSessions = 1024;

function accounts(configured = JSON.parse(process.env.FACTORY_DEVELOPER_ACCOUNTS || '{}')) {
  const hashes = z.record(z.string().min(1), z.string().regex(/^[a-f0-9]{32}:[a-f0-9]{128}$/)).safeParse(configured);
  if (!hashes.success) throw Error('Invalid Factory developer account map or password hash.');
  return new Map(
    Object.entries(hashes.data).map(([name, value]) => {
      const [salt, hash] = value.split(':').map((hex) => Buffer.from(hex, 'hex'));
      return [name, { salt, hash }];
    })
  );
}

async function credentialsMatch(input, account) {
  if (!account || typeof input.password !== 'string') return false;
  const candidate = await deriveKey(input.password, account.salt, account.hash.length);
  return timingSafeEqual(candidate, account.hash);
}

function credentialCheck(developers) {
  let verifying = 0;
  return async (input) => {
    if (!developers.size) throw Error('Configure Factory developer credentials on this server to log in.');
    if (verifying >= 4) throw Error('Factory is processing other logins. Try again shortly.');
    verifying++;
    try {
      return await credentialsMatch(input, developers.get(input.username));
    } finally {
      verifying--;
    }
  };
}

function currentToken(request, cookieName) {
  const cookie = (request.headers.cookie || '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(cookieName + '='));
  return cookie?.slice(cookieName.length + 1);
}

function expireSessions(sessions) {
  const now = Date.now();
  for (const [id, session] of sessions) if (session.expiry <= now) sessions.delete(id);
}

export const factoryUser = new AsyncLocalStorage();

export function developerSessions(configured) {
  const developers = accounts(configured);
  const authenticate = credentialCheck(developers);
  const sessions = new Map();
  const local = developers.size ? undefined : digest('local');
  function user(request, operator) {
    const token = currentToken(request, 'factory_developer_session_' + request.socket.localPort);
    const session = sessions.get(token);
    if (session?.expiry > Date.now()) return digest(JSON.stringify(['developer', operator, session.username]));
    if (operator) return digest('operator:' + operator);
    return local;
  }
  async function handle(request, response, body, secure) {
    const cookieName = 'factory_developer_session_' + request.socket.localPort;
    const current = currentToken(request, cookieName);
    expireSessions(sessions);
    if (request.method === 'GET') return response.end(JSON.stringify({ signedIn: sessions.has(current) }));
    if (request.method !== 'POST') {
      response.writeHead(405);
      return response.end();
    }
    const input = await body(request, 4096);
    const reply = (id, age) => setSession(response, cookieName, id, age, secure);
    if (input.action === 'logout') {
      sessions.delete(current);
      return reply('', 0);
    }
    await login(input, authenticate, sessions, current, reply, response);
  }
  return { user, handle };
}

async function login(input, authenticate, sessions, current, reply, response) {
  if (input.action !== 'login') throw Error('Unknown developer session action.');
  if (!(await authenticate(input))) {
    response.writeHead(401);
    return response.end(JSON.stringify({ error: 'Incorrect username or password.' }));
  }
  sessions.delete(current);
  const username = input.username;
  if (sessions.size >= maxSessions) sessions.delete(sessions.keys().next().value);
  const id = randomBytes(32).toString('hex');
  sessions.set(id, { username, expiry: Date.now() + lifetime });
  return reply(id, lifetime / 1000);
}

function setSession(response, name, id, age, secure) {
  const secureFlag = secure ? '; Secure' : '';
  response.setHeader(
    'Set-Cookie',
    name + '=' + id + '; Max-Age=' + age + '; HttpOnly; SameSite=Strict; Path=/api' + secureFlag
  );
  response.end(JSON.stringify({ signedIn: !!id }));
}
