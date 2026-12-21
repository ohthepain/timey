import { z } from 'zod';
import { redactValue } from './activity.mjs';
import { requireThat } from './common.mjs';
import { factoryCredential } from './project-env.mjs';
import { githubFetch } from './github-http.mjs';
import { githubRunClaims } from './github-run-claim-transport.mjs';

const apiOrigin = 'https://api.github.com';
const incomplete = 'GitHub returned an incomplete issue response. Refresh and try again.';
const deleteIssue = `mutation DeleteFactoryIssue($issueId: ID!) {
  deleteIssue(input: { issueId: $issueId }) { repository { nameWithOwner } }
}`;
const duplicateTarget = `query FactoryIssueDuplicateTarget($issueId: ID!) {
  node(id: $issueId) { ... on Issue { duplicateOf { number url } } }
}`;
const duplicateTargetResponse = z.object({
  data: z.object({
    node: z.object({ duplicateOf: z.object({ number: z.int().positive(), url: z.string() }).nullable() }),
  }),
  errors: z.array(z.unknown()).max(0).optional(),
});

function issuesToken(root) {
  return factoryCredential(root, 'FACTORY_GITHUB_ISSUES_TOKEN');
}

export async function checkGitHubIssues(root, repository) {
  const token = issuesToken(root);
  if (!token) return { ok: false, message: 'FACTORY_GITHUB_ISSUES_TOKEN is not configured for this project.' };
  const configured = 'FACTORY_GITHUB_ISSUES_TOKEN is configured.';
  if (!repository || !validRepository(repository))
    return { ok: false, message: configured + ' Save a valid GitHub repository before checking access.' };
  return probeIssues(repository, token, configured);
}

async function probeIssues(repository, token, configured) {
  try {
    const url = new URL(`/repos/${repository}/issues?state=all&per_page=1`, apiOrigin);
    const { value } = await send(githubFetch.bind(null, repository), token, url, 'GET');
    requireThat(Array.isArray(value), incomplete);
    value.forEach(issueFields);
    return { ok: true, message: `${configured} Factory can read issues from ${repository}.` };
  } catch (error) {
    const status = issueReadFailure(error);
    return {
      ok: false,
      message: `${configured} Could not read issues from ${repository}${status}. Check the repository and token permissions.`,
    };
  }
}

function issueReadFailure(error) {
  return Number.isInteger(error?.githubStatus) ? ` (HTTP ${error.githubStatus})` : ' (connection or response error)';
}

function githubToken(root) {
  const token = issuesToken(root);
  requireThat(token, 'Configure FACTORY_GITHUB_ISSUES_TOKEN for this project.');
  return token;
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function issueNumber(value) {
  requireThat(positiveInteger(value), 'Choose a valid GitHub issue number.');
  return value;
}

function isString(value) {
  return typeof value === 'string';
}

const issueFieldValidators = {
  id: positiveInteger,
  number: positiveInteger,
  node_id: isString,
  title: isString,
  body: (value) => value === null || isString(value),
  state: (value) => ['open', 'closed'].includes(value),
  html_url: isString,
  labels: Array.isArray,
  assignees: Array.isArray,
};

function issueFields(issue) {
  requireThat(issue, incomplete);
  for (const [field, validate] of Object.entries(issueFieldValidators)) requireThat(validate(issue[field]), incomplete);
  return issue;
}

function commentFields(comment) {
  requireThat(positiveInteger(comment?.id) && typeof comment.body === 'string', incomplete);
  return comment;
}

function viewerFields(user) {
  requireThat(positiveInteger(user?.id) && isString(user.login), incomplete);
  return { id: user.id, login: user.login };
}

function sameNames(requested, actual) {
  const normalize = (entries) => [...new Set(entries.map((name) => name.toLowerCase()))].sort();
  return JSON.stringify(normalize(requested)) === JSON.stringify(normalize(actual));
}

function confirmIssueUpdate(value, fields) {
  const issue = issueFields(value);
  const names = {
    labels: issue.labels.map((label) => (typeof label === 'string' ? label : label.name)),
    assignees: issue.assignees.map(({ login }) => login),
  };
  for (const [field, actual] of Object.entries(names)) {
    if (fields[field] === undefined) continue;
    requireThat(
      sameNames(fields[field], actual),
      `GitHub did not apply the requested ${field}. Check repository permissions and refresh the issue.`
    );
  }
  confirmIssueState(issue, fields);
  return issue;
}

function confirmIssueState(issue, fields) {
  const expected = [
    [fields.state, issue.state, 'issue state.'],
    [fields.state_reason, issue.state_reason, 'issue state reason.'],
    [fields.status, issue.status?.name, 'issue status. Check repository permissions and issue status availability.'],
  ];
  for (const [requested, actual, detail] of expected) {
    requireThat(requested === undefined || actual === requested, `GitHub did not apply the requested ${detail}`);
  }
}

function requestError(status, message, token) {
  const detail = redactValue(String(message || ''))
    .split(token)
    .join('[redacted]')
    .slice(0, 500);
  const label = status ? `GitHub Issues request failed (HTTP ${status})` : 'GitHub Issues request failed';
  return Object.assign(Error(detail ? `${label}: ${detail}` : `${label}.`), { githubStatus: status });
}

async function requestJson(response, token) {
  if (response.status === 204) return null;
  const value = await response.json().catch(() => undefined);
  if (!response.ok) throw requestError(response.status, value?.message, token);
  requireThat(value !== undefined, incomplete);
  return value;
}

function paginationLinks(header) {
  const links = new Map();
  for (const part of header.split(',')) {
    const match = /^\s*<([^>]+)>;\s*rel="([^"]+)"\s*$/.exec(part);
    requireThat(match, incomplete);
    const [, href, relation] = match;
    requireThat(!links.has(relation), incomplete);
    links.set(relation, href);
  }
  return links;
}

function safePageUrl(address) {
  const following = URL.parse(address);
  requireThat(following, incomplete);
  requireThat(following.origin === apiOrigin && !following.username && !following.password, incomplete);
  return following;
}

function nextPage(url, link) {
  if (!link) return null;
  const links = paginationLinks(link);
  const next = links.get('next');
  if (next) return safePageUrl(next);
  const last = links.get('last');
  if (last) requireThat(safePageUrl(last).searchParams.get('page') === url.searchParams.get('page'), incomplete);
  return null;
}

async function paginate(url, read, parse) {
  const pages = new Set();
  const entries = new Map();
  while (url) {
    requireThat(!pages.has(url.href), incomplete);
    pages.add(url.href);
    const { value, link } = await read(url);
    requireThat(Array.isArray(value), incomplete);
    for (const entry of value) {
      const record = parse(entry);
      requireThat(!entries.has(record.id), incomplete);
      entries.set(record.id, record);
    }
    url = nextPage(url, link);
    requireThat(!url || value.length, incomplete);
  }
  return [...entries.values()];
}

function validRepository(repository) {
  return /^[\w.-]+\/[\w.-]+$/.test(repository) && repository.split('/').every((part) => !/^\.{1,2}$/.test(part));
}

async function send(request, token, url, method, body) {
  const response = await request(url.href, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body && { 'Content-Type': 'application/json' }),
    },
    ...(body && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30000),
    redirect: 'error',
  });
  return { value: await requestJson(response, token), link: response.headers.get('link') };
}

function issueClient(repository, read, write) {
  const issues = `/repos/${repository}/issues`;
  const issue = (number) => `${issues}/${issueNumber(number)}`;
  const comments = (number) => `${issue(number)}/comments`;
  const children = (number) => `${issue(number)}/sub_issues`;
  const child = (number) => `${issue(number)}/sub_issue`;
  const subIssue = (id) => ({ sub_issue_id: issueNumber(id) });
  return {
    ...githubRunClaims(repository, write),
    async list() {
      const all = await read(`${issues}?state=all&sort=created&direction=asc&per_page=100`, issueFields);
      return all.filter((entry) => !entry.pull_request);
    },
    get(number) {
      return write(issue(number), 'GET').then(issueFields);
    },
    viewer() {
      return write('/user', 'GET').then(viewerFields);
    },
    duplicateOf(issueNodeId) {
      return readDuplicateTarget(write, issueNodeId);
    },
    comments(number) {
      return read(`${comments(number)}?per_page=100`, commentFields);
    },
    children(number) {
      return read(`${children(number)}?per_page=100`, issueFields);
    },
    create(fields) {
      return write(issues, 'POST', fields).then(issueFields);
    },
    update(number, fields) {
      return write(issue(number), 'PATCH', fields).then((value) => confirmIssueUpdate(value, fields));
    },
    comment(number, body) {
      return write(comments(number), 'POST', { body }).then(commentFields);
    },
    updateComment(commentId, body) {
      return write(`${issues}/comments/${issueNumber(commentId)}`, 'PATCH', { body }).then(commentFields);
    },
    attach(parentNumber, childDatabaseId) {
      return write(children(parentNumber), 'POST', subIssue(childDatabaseId));
    },
    detach(parentNumber, childDatabaseId) {
      return write(child(parentNumber), 'DELETE', subIssue(childDatabaseId));
    },
    remove(issueNodeId) {
      return removeIssue(write, repository, issueNodeId);
    },
  };
}

async function readDuplicateTarget(write, issueId) {
  requireThat(isString(issueId) && issueId.length, 'Choose a valid GitHub issue ID.');
  const result = await write('/graphql', 'POST', { query: duplicateTarget, variables: { issueId } });
  const parsed = duplicateTargetResponse.safeParse(result);
  requireThat(parsed.success, 'GitHub did not return the duplicate issue target.');
  return parsed.data.data.node.duplicateOf;
}

async function removeIssue(write, repository, issueNodeId) {
  requireThat(isString(issueNodeId), 'Choose a valid GitHub issue ID.');
  requireThat(issueNodeId.length, 'Choose a valid GitHub issue ID.');
  const result = await write('/graphql', 'POST', { query: deleteIssue, variables: { issueId: issueNodeId } });
  const actual = result?.data?.deleteIssue?.repository?.nameWithOwner;
  requireThat(
    !result?.errors?.length && actual?.toLowerCase() === repository.toLowerCase(),
    'GitHub did not confirm issue deletion. Check the repository and the server account’s permission to delete issues.'
  );
}

export function githubIssuesClient(root, repository, options = {}) {
  requireThat(validRepository(repository), 'Use a GitHub repository in owner/name format.');
  const { request = githubFetch.bind(null, repository), token = () => githubToken(root) } = options;
  const read = async (path, parse) => {
    const authorization = await token();
    return paginate(new URL(path, apiOrigin), (url) => send(request, authorization, url, 'GET'), parse);
  };
  const write = async (path, method, body) =>
    (await send(request, await token(), new URL(path, apiOrigin), method, body)).value;
  return issueClient(repository, read, write);
}
