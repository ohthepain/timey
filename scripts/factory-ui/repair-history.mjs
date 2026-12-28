import { digest, git, requireThat } from './common.mjs';

const reviews = new WeakMap();

export function repairReview(service, provider, original, state) {
  const cache = reviews.get(service) ?? new Map();
  reviews.set(service, cache);
  const key = digest(JSON.stringify([provider.config.repository, provider.config.target, original, state]));
  if (!cache.has(key)) {
    if (cache.size >= 16) cache.delete(cache.keys().next().value);
    cache.set(key, { next: state.targetRevision, entries: [] });
  }
  return cache.get(key);
}

export function reviewCursor(root, history, merge, preview) {
  readHistoryPage(root, history, merge);
  const mode = preview ? 'preview' : 'accept';
  history[mode] ??= { history, entries: history.entries, index: history.start ?? 0, subsequent: [] };
  return history[mode];
}

function readHistoryPage(root, review, merge) {
  if (review.next === merge) return;
  if (!review.entries.length)
    requireThat(
      git(root, 'merge-base', merge, review.next) === merge,
      'Original delivery is outside current target ancestry.'
    );
  appendPage(root, review, merge);
}

function appendPage(root, review, merge) {
  const page = git(root, 'log', '--first-parent', '-65', '--format=%H %s', merge + '..' + review.next)
    .split('\n')
    .filter(Boolean);
  for (const line of page.slice(0, 64)) {
    const sha = line.slice(0, 40);
    review.entries.push({ sha, pr: Number(/^Merge pull request #(\d+) /.exec(line.slice(41))?.[1]) });
  }
  if (page.length <= 64) {
    review.next = merge;
    review.entries.reverse();
    return;
  }
  review.next = page[64].slice(0, 40);
  throw Error('Read ' + review.entries.length + ' target commits. Retry Close to continue from ' + review.next);
}

export async function entryPull(api, entry) {
  if (!entry.pr) {
    const pulls = await api('commits/' + entry.sha + '/pulls?per_page=100');
    requireThat(pulls.length < 100, 'Incomplete pull request associations for ' + entry.sha);
    const matches = pulls.filter((item) => item.merged_at && item.merge_commit_sha === entry.sha);
    requireThat(matches.length <= 1, 'Ambiguous merged PR for ' + entry.sha);
    if (!matches.length) return;
    entry.pr = matches[0].number;
    return matches[0];
  }
  return api('pulls/' + entry.pr);
}
