import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, requireThat } from './common.mjs';
import { githubProjectConnection, githubRemoteRepository, readProjectGitSettings } from './project-git-settings.mjs';

export function sharedIssueQueueEnabled(root) {
  const path = join(root, 'factory.config.json');
  return existsSync(path) && readJson(path).sharedIssueQueue === true;
}

function sharedIssueQueueBranch(root, deliveryBranch) {
  const { sharedIssueQueueBranch: branch } = readJson(join(root, 'factory.config.json'));
  requireThat(branch !== undefined, 'Configure a dedicated sharedIssueQueueBranch before starting shared work.');
  requireThat(typeof branch === 'string', 'Use a Git branch name for the shared issue queue.');
  requireThat(
    /^(?!(?:claims|queue-updates)\/)[a-zA-Z0-9][\w./-]*$/.test(branch) && branch !== deliveryBranch,
    'Use a dedicated shared issue queue branch outside the delivery and claim branches.'
  );
  return branch;
}

export function queueReportPaths(exclude = false) {
  const prefix = exclude ? ':(glob,exclude)' : ':(glob)';
  return ['.issues/[0-9]*.md', '.issues/closed/[0-9]*.md', '.issues/issue-numbers.json'].map((path) => prefix + path);
}

export function sharedIssueQueueConfig(root) {
  if (!sharedIssueQueueEnabled(root)) return null;
  const saved = readProjectGitSettings(root) ?? { provider: 'github', repository: githubRemoteRepository(root) };
  const parsed = githubProjectConnection.safeParse(saved);
  if (!parsed.success)
    throw Object.assign(Error('Configure a GitHub repository in GitHub settings to use the shared queue.'), {
      code: 'SHARED_QUEUE_GIT_SETUP',
    });
  const { target, ...connection } = parsed.data;
  const branch = sharedIssueQueueBranch(root, target);
  return {
    ...connection,
    target: branch,
    separateBranch: branch,
    direct: directPublication(root, branch),
    requireReview: reviewRequired(root, branch),
  };
}

function directPublication(root, branch) {
  const { sharedIssueQueueDirect: direct = false } = readJson(join(root, 'factory.config.json'));
  requireThat(typeof direct === 'boolean', 'Set sharedIssueQueueDirect to true or false.');
  requireThat(!direct || branch, 'Direct publishing requires a dedicated queue branch.');
  return direct;
}

function reviewRequired(root, branch) {
  const { sharedIssueQueueReviewRequired: required = true } = readJson(join(root, 'factory.config.json'));
  requireThat(typeof required === 'boolean', 'Set sharedIssueQueueReviewRequired to true or false.');
  requireThat(required || branch, 'A queue without required reviews needs a dedicated queue branch.');
  return required;
}

export function queueMetadataPath(path) {
  return (
    path === '.issues/issue-numbers.json' ||
    /^\.issues\/(?:closed\/)?\d[\w-]*\.md$/.test(path) ||
    /^\.issues\/claims\/[a-zA-Z0-9_-]{1,100}\.json$/.test(path)
  );
}
