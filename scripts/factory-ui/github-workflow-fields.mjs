import { requireThat } from './common.mjs';
import { githubIssuesClient } from './github-issues-client.mjs';
import { issueBody, visibleIssue } from './github-issue-envelope.mjs';

export function githubWorkflowLink(issue) {
  const source = issue.github_issue;
  if (!source?.workflow) return null;
  const repository = source.repository.split('/').map(encodeURIComponent).join('/');
  return {
    number: source.number,
    url: `https://github.com/${repository}/issues/${source.number}`,
  };
}

async function connectedIssue(service, source) {
  const connect = service.githubIssueFolders?.client ?? githubIssuesClient;
  const client = connect(service.root, source.repository);
  const remote = await client.get(source.number);
  requireThat(!remote.pull_request && remote.node_id === source.id, 'The saved GitHub issue changed identity.');
  return { client, remote, visible: visibleIssue(remote) };
}

const refreshMessage = 'The GitHub issue changed. Open it from its folder to refresh before continuing.';

export async function requireCurrentGitHubWorkflow(service, issue) {
  const source = issue.github_issue;
  if (!source?.workflow) return;
  const { visible } = await connectedIssue(service, source);
  requireThat(visible.title === issue.title && visible.body === source.body, refreshMessage);
  requireThat(visible.state === source.state, refreshMessage);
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
