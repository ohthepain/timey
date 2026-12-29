import { githubFailureDetails, githubFailure } from './github-failure.mjs';
import { githubQuotaRequest } from './github-quota.mjs';
import { githubFetch, githubCallMetadata } from './github-http.mjs';
import { githubAppEnvironment } from './project-env.mjs';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { sign, createHash } from 'node:crypto';
import { requireThat } from './common.mjs';
import { infrastructureFailure, permissionFailure } from './strategy-repair.mjs';

// Installation tokens stay in memory.
export class GitHubAppCredentials {
  constructor(config, repository, { request = githubFetch.bind(null, repository), now = Date.now, root } = {}) {
    requireThat(Number.isSafeInteger(config.appId) && config.appId > 0, 'Invalid GitHub App ID.');
    requireThat(
      typeof config.privateKey === 'string' || isAbsolute(config.privateKeyPath || ''),
      'GitHub App key path must be absolute or private key material must be configured.'
    );
    requireThat(config.repository === repository, 'GitHub App configuration belongs to a different repository.');
    this.config = config;
    this.repository = repository;
    this.root = root;
    this.request = (url, options) => this.send(request, url, options);
    this.now = now;
    this.cached = null;
    this.pending = null;
  }
  async send(request, url, options) {
    const installationId = this.config.installationId;
    if (!installationId) return request(url, options);
    const { repository, root } = this;
    const { method = 'GET' } = options;
    const endpoint = githubCallMetadata(url, method, repository).operation;
    const resource = url.endsWith('/graphql') ? 'graphql' : 'core';
    const readKey = method === 'GET' ? url : undefined;
    return githubQuotaRequest(
      { root, installationId, repository, endpoint, resource, readKey, operation: endpoint },
      () => request(url, options)
    );
  }
  async api(path, authorization, body) {
    let response;
    try {
      response = await this.request('https://api.github.com/' + path, {
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: 'Bearer ' + authorization,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(30000),
      });
    } catch (error) {
      throw authenticationTransportFailure(error, path);
    }
    assertAuthenticationResponse(response);
    return readAuthenticationResponse(response, path);
  }
  async refresh() {
    const seconds = Math.floor(this.now() / 1000);
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const payload =
      encode({ alg: 'RS256', typ: 'JWT' }) +
      '.' +
      encode({ iat: seconds - 60, exp: seconds + 540, iss: String(this.config.appId) });
    let jwt;
    try {
      jwt =
        payload +
        '.' +
        sign(
          'RSA-SHA256',
          Buffer.from(payload),
          this.config.privateKey || readFileSync(this.config.privateKeyPath)
        ).toString('base64url');
    } catch {
      throw Error('Cannot read or sign with the configured GitHub App private key.');
    }
    const app = await this.api('app', jwt);
    requireThat(app.id === this.config.appId && app.slug, 'GitHub App identity does not match configuration.');
    const installation = await this.api(`repos/${this.repository}/installation`, jwt);
    requireThat(
      installation.app_id === app.id && Number.isSafeInteger(installation.id),
      'Invalid GitHub App installation.'
    );
    requireThat(
      !this.config.installationId || installation.id === this.config.installationId,
      'GitHub App installation does not match configuration.'
    );
    const token = await this.api(
      `app/installations/${this.config.installationId || installation.id}/access_tokens`,
      jwt,
      {
        repositories: [this.repository.split('/')[1]],
      }
    );
    const expires = Date.parse(token.expires_at);
    requireThat(
      typeof token.token === 'string' && token.token && expires > this.now() + 60000,
      'Invalid GitHub App token expiry.'
    );
    this.cached = installationSession(token, installation, app, expires);
    return this.cached;
  }
  async session() {
    if (this.cached?.expires > this.now() + 60000) return this.cached;
    if (!this.pending)
      this.pending = this.refresh().finally(() => {
        this.pending = null;
      });
    return this.pending;
  }
}

function installationSession(token, installation, app, expires) {
  return {
    token: token.token,
    expires,
    appId: app.id,
    slug: app.slug,
    installationId: installation.id,
    permissions: token.permissions ?? installation.permissions ?? {},
  };
}

function authenticationTransportFailure(error, path) {
  if (error.code === 'GITHUB_QUOTA') return error;
  const { cause = error } = error;
  const reason = authenticationFailureReason(error);
  const context = authenticationContext(path, reason);
  const failure = Error(`GitHub App authentication request failed${context}.`);
  failure[githubFailure] = githubFailureDetails(error);
  failure.transient = infrastructureFailure(cause) || Boolean(reason);
  if (permissionFailure(cause)) failure.code = 'EACCES';
  return failure;
}

async function readAuthenticationResponse(response, path) {
  try {
    return await response.json();
  } catch (error) {
    throw authenticationResponseFailure(error, path);
  }
}

function authenticationResponseFailure(error, path) {
  const failure = authenticationTransportFailure(error, path);
  const malformed = error instanceof SyntaxError;
  const reason = malformed ? 'malformed JSON' : authenticationFailureReason(error) || 'unreadable body';
  failure.message = `Invalid GitHub App authentication response (${authenticationStage(path)}; ${reason}).`;
  if (malformed) failure.transient = true;
  return failure;
}

function authenticationContext(path, reason) {
  return reason ? ` (${authenticationStage(path)}; ${reason})` : '';
}

function authenticationStage(path) {
  if (path === 'app') return 'app identity';
  return path.endsWith('/access_tokens') ? 'installation token' : 'installation lookup';
}

// Never copy response bodies, raw exception messages or nested causes: token
// responses contain credentials. Only known transport categories leave this module.
const authenticationReasons = new Map([
  ['TimeoutError', 'timeout'],
  ['AbortError', 'timeout'],
  ['ENOTFOUND', 'DNS lookup failed'],
  ['EAI_AGAIN', 'DNS lookup failed'],
  ['ETIMEDOUT', 'timeout'],
  ['UND_ERR_CONNECT_TIMEOUT', 'timeout'],
  ['UND_ERR_HEADERS_TIMEOUT', 'timeout'],
  ['UND_ERR_BODY_TIMEOUT', 'timeout'],
  ['UND_ERR_SOCKET', 'connection interrupted'],
  ['ECONNRESET', 'connection interrupted'],
  ['ECONNABORTED', 'connection interrupted'],
  ['EPIPE', 'connection interrupted'],
]);
function authenticationFailureReason(error) {
  return [error.name, error.cause?.code, error.code].map((code) => authenticationReasons.get(code)).find(Boolean);
}

function assertAuthenticationResponse(response) {
  if (response.ok) return;
  const failure = Error(`GitHub App authentication failed (HTTP ${response.status}).`);
  failure.githubStatus = response.status;
  failure.transient = [429, 500, 502, 503, 504].includes(response.status);
  throw failure;
}

export function githubAppCredentials(root, repository) {
  const env = githubAppEnvironment(root);
  const appId = env.FACTORY_GITHUB_APP_ID;
  const privateKey = env.FACTORY_GITHUB_APP_PRIVATE_KEY;
  const installationId = env.FACTORY_GITHUB_APP_INSTALL_ID;
  if (appId || privateKey || installationId) {
    const parsedAppId = Number(appId);
    const parsedInstallationId = Number(installationId);
    requireThat(
      Number.isSafeInteger(parsedAppId) && parsedAppId > 0,
      'Set FACTORY_GITHUB_APP_ID to a valid GitHub App ID.'
    );
    requireThat(
      typeof privateKey === 'string' && privateKey.trim(),
      'Set FACTORY_GITHUB_APP_PRIVATE_KEY to a GitHub App PEM private key.'
    );
    requireThat(
      Number.isSafeInteger(parsedInstallationId) && parsedInstallationId > 0,
      'Set FACTORY_GITHUB_APP_INSTALL_ID to a valid GitHub installation ID.'
    );
    return sharedCredentials(
      root,
      {
        appId: parsedAppId,
        repository,
        installationId: parsedInstallationId,
        privateKey: privateKey.replace(/\\n/g, '\n'),
      },
      repository
    );
  }
  credentials.delete(JSON.stringify([root, repository]));
  return null;
}

const credentials = new Map();
function sharedCredentials(root, config, repository) {
  const key = JSON.stringify([root, repository]);
  const fingerprint = createHash('sha256').update(JSON.stringify(config)).digest('hex');
  if (credentials.get(key)?.fingerprint !== fingerprint)
    credentials.set(key, { fingerprint, value: new GitHubAppCredentials(config, repository, { root }) });
  return credentials.get(key).value;
}
