import { requireThat } from './common.mjs';
import { githubIssuesClient } from './github-issues-client.mjs';
import { issueBody, visibleIssue } from './github-issue-envelope.mjs';

export function githubWorkflowLink(issue, observation) {
  const source = issue.github_issue;
  if (!source?.workflow) return null;
  const repository = source.repository.split('/').map(encodeURIComponent).join('/');
  return {
    number: source.number,
    url: `https://github.com/${repository}/issues/${source.number}`,
    state: source.state,
    status: null,
    stateReason: null,
    reason: null,
    original: null,
    ...initialStatus(source),
    ...observation,
  };
}

function initialStatus({ status = null, stateReason = null }) {
  return { status, stateReason };
}

export async function connectedIssue(service, source) {
  const connect = service.githubIssueFolders?.client ?? githubIssuesClient;
  const client = connect(service.root, source.repository);
  const remote = await client.get(source.number);
  requireThat(!remote.pull_request && remote.node_id === source.id, 'The saved GitHub issue changed identity.');
  return { client, remote, visible: visibleIssue(remote) };
}

const refreshMessage = 'The GitHub issue changed. Open it from its folder to refresh before continuing.';

export function githubIssueClosed(issue) {
  return issue.state === 'closed' || ['Done', 'Duplicate', 'Not planned'].includes(issue.status?.name);
}

export function closedIssueError() {
  return Object.assign(Error('GitHub closed this issue. Reopen it on GitHub before starting or delivering work.'), {
    code: 'GITHUB_ISSUE_CLOSED',
  });
}

export function requireOpenGitHubWorkflow(service, issue) {
  if (issue?.github_issue?.workflow) return checkLinkedGitHubIssue(service, issue, service.flows?.githubSync);
}

async function checkLinkedGitHubIssue(service, issue, sync) {
  const check = () => checkIssueOpen(service, issue, sync);
  if (sync) await sync.serialize(issue.id, check);
  else await check();
}

async function checkIssueOpen(service, issue, sync) {
  const { client, remote } = await connectedIssue(service, issue.github_issue);
  if (sync ? await sync.observe(issue, client, remote) : githubIssueClosed(remote)) throw closedIssueError();
}

export async function writeGitHubWorkflowField(service, issue, field, value) {
  const source = issue.github_issue;
  if (!source?.workflow) return;
  const { client, remote, visible } = await connectedIssue(service, source);
  if (visible[field] === value) return;
  await updateWorkflowField({ client, remote, visible, issue, field, value, source });
}

async function updateWorkflowField({ client, remote, visible, issue, field, value, source }) {
  const expected = field === 'title' ? issue.title : source[field];
  requireThat(visible[field] === expected, refreshMessage);
  const updated = await client.update(source.number, {
    [field]: field === 'body' ? issueBody(value, remote.body) : value,
  });
  requireThat(
    updated.node_id === source.id && visibleIssue(updated)[field] === value,
    'GitHub did not confirm the requested issue change.'
  );
}
