import { parseGitHubJson } from './github-request-failure.mjs';
import { requireThat } from './common.mjs';
import { predatesIssueCapture } from './merged-issue.mjs';

// Every retry discovers an existing PR before writing. A lost create response
// must never result in another PR, a personal-login fallback or a reopened PR.
async function findPR(provider, branch, target, number) {
  const query = new URLSearchParams({
    state: 'all',
    head: provider.config.repository.split('/')[0] + ':' + branch,
  });
  if (target) query.set('base', target);
  const candidates = parseGitHubJson(await provider.gh(['api', `repos/${provider.config.repository}/pulls?${query}`]));
  const existing = matchingPRs(candidates, provider.config.issueId, number);
  requireThat(existing.length <= 1, 'Multiple PRs match this issue branch; reconcile them before publication.');
  return existing[0] || null;
}

function matchingPRs(candidates, issueId, number) {
  if (Number.isSafeInteger(number)) return candidates.filter((pr) => pr.number === number);
  return candidates.filter((pr) => !predatesIssueCapture(issueId, pr.created_at ?? pr.merged_at));
}

export function findStrategyPR(provider, branch, target = provider.config.target) {
  return findPR(provider, branch, target);
}

export function findIssueBranchPR(provider, branch, number) {
  return findPR(provider, branch, undefined, number);
}

export async function publishStrategyPR(provider, work, head, publication) {
  requireThat(provider.credentials, 'PR publication requires configured GitHub App credentials.');
  const identity = await provider.credentials.session();
  const pr = (await findStrategyPR(provider, work.branch)) || (await createPR(provider, work, head, publication));
  assertPublishedPR(provider, pr, work.branch, head, identity.slug, publication?.draft === true);
  return pr;
}

async function createPR(provider, work, head, publication) {
  requireThat(
    publication?.title?.trim() && publication?.body?.trim(),
    'Prepare the PR title and body before publication.'
  );
  const ref = parseGitHubJson(
    await provider.gh(['api', `repos/${provider.config.repository}/git/ref/heads/${encodeURIComponent(work.branch)}`])
  );
  requireThat(ref.object?.sha === head, 'Push the verified issue candidate before PR publication.');
  try {
    return parseGitHubJson(
      await provider.gh([
        'api',
        `repos/${provider.config.repository}/pulls`,
        '--method',
        'POST',
        '-f',
        'head=' + work.branch,
        '-f',
        'base=' + provider.config.target,
        '-f',
        'title=' + publication.title,
        '-f',
        'body=' + publication.body,
        '-F',
        'draft=' + (publication.draft === true),
      ])
    );
  } catch (error) {
    error.creationUnconfirmed = error.incompleteGitHubJson;
    throw error;
  }
}

export function assertPublishedPR(provider, pr, branch, head, slug, draft) {
  requireThat(
    pr.user?.login === slug + '[bot]',
    'This issue PR was opened by a personal account. It cannot be made App-authored in place; preserve it for an explicit replacement decision.'
  );
  assertPRState(pr, draft);
  assertPRCandidate(pr.head, branch, head, provider.config.repository);
  assertPRTarget(pr.base, provider.config);
}

function assertPRState(pr, draft) {
  requireThat(Number.isSafeInteger(pr.number) && pr.number > 0, 'GitHub did not return an actual PR number.');
  requireThat(
    pr.state === 'open' && pr.draft === draft,
    draft ? 'Publication did not return an open draft PR.' : 'Publication did not return an open, non-draft PR.'
  );
}

function assertPRCandidate(source, branch, head, repository) {
  requireThat(source?.ref === branch && source.sha === head, 'The published PR candidate changed; verify it again.');
  requireThat(source.repo?.full_name === repository, 'The published PR source repository changed.');
}

function assertPRTarget(target, config) {
  requireThat(
    target?.ref === config.target && target.repo?.full_name === config.repository,
    'The published PR target does not match the approved repository and branch.'
  );
}
