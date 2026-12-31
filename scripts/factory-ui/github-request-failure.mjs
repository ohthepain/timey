import { githubFailureDetails, githubFailure } from './github-failure.mjs';
import { redactValue } from './activity.mjs';
import { infrastructureFailure } from './strategy-repair.mjs';

function safeText(value, token) {
  if (typeof value !== 'string') return undefined;
  let text = redactValue(value);
  if (token) text = text.split(token).join('[redacted]');
  return text.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g, '[redacted]').slice(0, 1600);
}

function responseDetails(error, token) {
  let body;
  try {
    body = JSON.parse(error.stdout || '');
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object') return null;
  const message = safeText(body.message, token);
  const errors = (Array.isArray(body.errors) ? body.errors : []).slice(0, 20).map((entry) => {
    if (typeof entry === 'string') return { message: safeText(entry, token) };
    return Object.fromEntries(
      ['resource', 'field', 'code', 'message']
        .filter((key) => typeof entry?.[key] === 'string')
        .map((key) => [key, safeText(entry[key], token)])
    );
  });
  return message || errors.length ? { message, errors } : null;
}

function transportReason(error, token) {
  return [
    error.killed ? 'GitHub request timed out (' + error.signal + ').' : undefined,
    safeText(error.code, token),
    safeText(error.stderr || (error.killed ? undefined : error.message), token),
  ]
    .filter(Boolean)
    .join(': ');
}

function transientFailure(error, status) {
  if (['401', '403', '422'].includes(status)) return false;
  const reportableQueryFailure =
    !status &&
    /^gh: Something went wrong while executing your query on [\dTZ:-]+\. Please include .+ when reporting this issue\./m.test(
      error.stderr || ''
    );
  return infrastructureFailure(error) || error.killed === true || reportableQueryFailure;
}

function numericStatus(status, error) {
  return Number(status) || error.githubStatus || null;
}
export function safeGitHubFailure(error, status, session, json = true) {
  const response = responseDetails(error, session.token);
  const transport = transportReason(error, session.token);
  const reason = [response?.message, ...(response?.errors || []).map((entry) => entry.message), transport]
    .filter(Boolean)
    .join(': ');
  const instruction = status === '422' ? ' Review the validation details before retrying this request.' : '';
  const safe = Error(
    'Factory GitHub App request failed' +
      (status ? ` (HTTP ${status})` : '') +
      (reason ? ': ' + reason : '.') +
      instruction
  );
  safe.githubStatus = numericStatus(status, error);
  safe[githubFailure] = githubFailureDetails(error, safe.githubStatus);
  safe.githubResponse = response;
  classifyResponse(safe, error, status, json);
  return safe;
}

function classifyResponse(safe, error, status, json) {
  const diagnostic = (error.stderr || error.message || '').trim();
  if ([json, !safe.githubStatus, /^(?:gh: )?unexpected end of JSON input$/i.test(diagnostic)].every(Boolean)) {
    safe.incompleteGitHubJson = true;
    safe.transient = true;
  } else safe.transient = transientFailure(error, status);
}

export function parseGitHubJson(text = '') {
  try {
    return JSON.parse(text);
  } catch (error) {
    const position = /in JSON at position (\d+)/.exec(error.message);
    if (
      ![error.message === 'Unexpected end of JSON input', Number(position?.[1]) === String(text).length].some(Boolean)
    )
      throw error;
    throw Object.assign(Error('GitHub returned incomplete JSON. Verify the remote result before retrying.'), {
      transient: true,
      incompleteGitHubJson: true,
    });
  }
}

export async function readGitHubJson(provider, args) {
  if (provider.githubJson) return provider.githubJson(args);
  return parseGitHubJson(await provider.gh(args));
}
