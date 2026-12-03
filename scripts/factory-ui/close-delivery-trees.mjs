import { git } from './common.mjs';

export async function closeDeliveryTree(checkout, provider, identity, signal) {
  const { commit, tree } = identity;
  if (!tree) return { commit, tree, unavailable: 'The tree identity is unavailable.' };
  try {
    const listing = git(checkout, 'ls-tree', '-r', '-t', '--full-tree', tree);
    return { commit, tree, source: 'git', listing };
  } catch {
    return hostedTree(provider, identity, signal);
  }
}

async function hostedTree(provider, { commit, tree }, signal) {
  try {
    const {
      sha,
      tree: entries,
      truncated,
    } = JSON.parse(await provider.gh(['api', `repos/${provider.config.repository}/git/trees/${tree}?recursive=1`]));
    if (completeTree(sha, tree, entries, truncated)) {
      const listing = entries.map(({ mode, type, sha, path }) => `${mode} ${type} ${sha}\t${JSON.stringify(path)}`);
      return { commit, tree, source: 'github', listing: listing.join('\n') };
    }
  } catch {
    signal.throwIfAborted();
  }
  return { commit, tree, unavailable: 'A complete listing of this tree could not be retained.' };
}

function completeTree(sha, tree, entries, truncated) {
  return sha === tree && Array.isArray(entries) && !truncated;
}
