export const githubFailure = Symbol('GitHub failure');
export const missingSharedReceipt = 'Resume Merge to confirm the shared PR and save this issue’s delivery receipt.';
class PRIdentityError extends Error {}
export function requirePR(condition, message, category = 'identity') {
  if (!condition) throw Object.assign(new PRIdentityError(message), { category });
}

const connectivity = 'Check connectivity to GitHub.';
const reconcile = 'Check the linked PR, repository and branches on GitHub.';

function diagnostic(text, code) {
  return text + (code ? ' (' + code[0] + ')' : '') + '.';
}

function transport(error) {
  const detail = [error.code, error.cause?.code, error.name, error.stderr, error.message].join(' ');
  const reason = networkReason(detail, error.killed);
  return reason.category === 'transport' ? (error[githubFailure] ?? reason) : reason;
}

export function networkReason(detail, killed) {
  const timeout = /\b(ETIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT|TimeoutError)\b/i.exec(detail);
  if ([killed, timeout, /timed out|timeout|deadline exceeded|AbortError/i.test(detail)].some(Boolean))
    return {
      category: 'timeout',
      diagnostic: diagnostic('GitHub request timed out', timeout),
      guidance: connectivity,
    };
  const dns = /\b(ENOTFOUND|EAI_AGAIN)\b/i.exec(detail);
  if ([dns, /no such host|DNS lookup|could not resolve host|name resolution/i.test(detail)].some(Boolean))
    return {
      category: 'dns',
      diagnostic: diagnostic('GitHub DNS lookup failed', dns),
      guidance: 'Check DNS or VPN settings.',
    };
  const code = /\b(ECONNRESET|ECONNREFUSED|ECONNABORTED|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR_SOCKET)\b/.exec(detail);
  return {
    category: 'transport',
    diagnostic: 'GitHub unavailable. ' + (code ? 'Connection failed (' + code[0] + ').' : 'Unknown transport failure.'),
    guidance: connectivity,
  };
}

function validRetryTime(value) {
  return Number.isFinite(value) && Number.isFinite(new Date(value).getTime());
}

function quota(error) {
  const retryAt = error.retryAt;
  if (!validRetryTime(retryAt)) return response(429);
  const time = new Date(retryAt).toISOString();
  const [, resource] = /^GitHub (core|graphql|search) rate limit\./.exec(error.message) ?? [];
  const diagnostic = resource
    ? `GitHub ${resource} rate limit. Waiting until ${time} to retry.`
    : `GitHub quota exhausted. Retry at ${time}.`;
  return { category: 'quota', diagnostic, retryAt, guidance: 'Wait for the GitHub rate limit to reset.' };
}

function identity(error) {
  if (error instanceof PRIdentityError)
    return {
      category: error.category,
      diagnostic: error.message.replace(' Reconcile the PR on GitHub.', ''),
      guidance: reconcile,
    };
}

function permission(status) {
  return {
    category: 'permission',
    diagnostic: 'GitHub App access denied' + (status ? ' (HTTP ' + status + ').' : '.'),
    guidance: 'Check GitHub App installation and repository permissions.',
  };
}

function response(status) {
  if ([401, 403].includes(status)) return permission(status);
  if (status === 404)
    return {
      category: 'missing',
      diagnostic: 'GitHub resource missing or inaccessible (HTTP 404).',
      guidance: reconcile,
    };
  if (status === 429)
    return {
      category: 'quota',
      diagnostic: 'GitHub rate limit (HTTP 429).',
      guidance: 'Wait for the GitHub rate limit to reset.',
    };

  return {
    category: 'http',
    diagnostic: `GitHub request failed (HTTP ${status}).`,
    guidance: 'Check GitHub service status.',
  };
}

function reason(error, status) {
  if (error.code === 'GITHUB_QUOTA') return quota(error);
  if (error.code === 'EACCES') return permission(status);
  if (/^[45]\d{2}$/.test(status)) return response(status);
  return transport(error);
}

export function githubFailureDetails(error, status = error.githubStatus) {
  return {
    ...(identity(error) ?? reason(error, Number.isInteger(status) ? status : null)),
    retry: Number.isSafeInteger(error.retry) ? error.retry : 0,
  };
}
