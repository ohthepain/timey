import { releaseRemoteGit } from './factory-release-git.mjs';
import { StrategyProvider, bossTargetRequiresApproval } from './factory-ui/strategy-provider.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readSnapshot } from './factory-ui/stores/snapshots.mjs';
import { mergedDelivery } from './factory-ui/merged-issue.mjs';
import { git, requireThat } from './factory-ui/common.mjs';
import { githubRemoteRepository } from './factory-ui/project-git-settings.mjs';
import { groupChildren } from './factory-ui/issue-group.mjs';
import { listStoredIssues, reportMetadata } from './factory-ui/issue-report-storage.mjs';

const levels = ['major', 'minor', 'patch'];

export async function releaseBranches(root) {
  if (!git(root, 'remote').split('\n').includes('origin')) return [];
  return [...(await originRefs(root, '--heads')).keys()].map((ref) => ref.slice('refs/heads/'.length));
}

async function originRefs(root, ...options) {
  const lines = (await releaseRemoteGit(root, root, 'ls-remote', { options })).split('\n').filter(Boolean);
  return new Map(lines.map((line) => line.split('\t').reverse()));
}

async function originCommit(root, refs, ref) {
  const sha = refs.get(ref);
  requireThat(sha, 'Origin does not have ' + ref + '. Refresh the release preview.');
  const local = 'refs/factory/release-preview/objects/' + sha;
  await releaseRemoteGit(root, root, 'fetch', {
    options: ['--no-tags', '--no-write-fetch-head', '--refmap='],
    refspecs: [sha + ':' + local],
  });
  return git(root, 'rev-parse', local + '^{commit}');
}

function reports(root) {
  const snapshot = readSnapshot(root);
  if (snapshot) return snapshot.issues.map((issue) => withDelivery(reportMetadata(issue.report), issue.flow));
  return ['open', 'closed', 'archive', 'github']
    .flatMap((location) => listStoredIssues(root, location))
    .map((path) => reportMetadata(readFileSync(path, 'utf8')))
    .filter(Boolean)
    .map((issue) => {
      const path = join(root, '.issues/flows', issue.id, 'flow.json');
      return withDelivery(issue, existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null);
    });
}

function withDelivery(issue, flow) {
  if (!flow) return issue;
  const merged = mergedDelivery(flow) ?? {};
  const { bossContributions: contributions = flow.bossContributions ?? [] } = merged;
  return {
    ...issue,
    mergeCommit: merged.revision,
    prNumber: merged.pr,
    prUrl: merged.url,
    batchChildren: contributions.map((child) => child.id),
  };
}

function nextVersion(tags, bump) {
  const finals = tags
    .filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag))
    .map((tag) => tag.slice(1).split('.').map(Number))
    .sort(([a, b, c], [x, y, z]) => x - a || y - b || z - c);
  const index = levels.indexOf(bump);
  const parts = (finals[0] ?? [0, 0, 0]).map((n, i) => (i < index ? n : Number(i === index) * (n + 1)));
  const prefix = 'v' + parts.join('.') + '-rc.';
  const numbers = tags
    .filter((tag) => tag.startsWith(prefix))
    .map((tag) => tag.slice(prefix.length))
    .filter((n) => /^\d+$/.test(n))
    .map(Number);
  return prefix + (Math.max(0, ...numbers) + 1);
}

function requiredChecks({ human_checks = [] }, id, url) {
  return human_checks
    .filter((check) => check.status === 'pending' && check.blocks === 'dependent-work')
    .map(({ id: checkId, instructions }) => ({ id, checkId, instructions, url }));
}

function issueLinks(catalog, ids) {
  const found = new Map();
  const pendingIssueApprovals = [];
  function include(id) {
    if (found.has(id)) return;
    if (!catalog.has(id)) return;
    const item = catalog.get(id);
    found.set(id, { id, title: item.title, url: '/?issue=' + encodeURIComponent(id) });
    pendingIssueApprovals.push(...requiredChecks(item, id, found.get(id).url));
    groupChildren(item).forEach((child) => include(child.id));
    const { batchChildren = [] } = item;
    batchChildren.forEach(include);
  }
  ids.forEach(include);
  return { issues: [...found.values()], pendingIssueApprovals };
}

function commitsBetween(root, range) {
  const log = git(root, 'log', '-z', '--format=%H%x00%P%x00%B', range, '--');
  const fields = log.split('\0');
  const commits = [];
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const [sha, parents, message] = fields.slice(i, i + 3);
    commits.push({ sha, parents: parents.split(' '), message, subject: message.split('\n')[0] });
  }
  return commits;
}

function markAttributed(root, { sha, parents }, attributed) {
  attributed.add(sha);
  if (parents.length === 2)
    git(root, 'rev-list', parents[0] + '..' + parents[1])
      .split('\n')
      .forEach((id) => attributed.add(id));
}

function issueReceipts(catalog, repository) {
  const byCommit = new Map(),
    byPr = new Map();
  const pull = (n) => repository && n && 'https://github.com/' + repository + '/pull/' + n;
  for (const item of catalog.values()) {
    const url = item.prUrl || pull(item.prNumber);
    const receipt = { id: item.id, url, title: item.title };
    appendReceipt(byCommit, item.mergeCommit, receipt);
    appendReceipt(byPr, url, receipt);
  }
  return { byPr, byCommit, pull };
}

function appendReceipt(map, key, value) {
  if (!key) return;
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}

function commitPr(subject) {
  const match = subject.match(/^Merge pull request #(\d+)\b|\(#(\d+)\)$/);
  return match && Number(match[1] || match[2]);
}

function linkedReceipts({ byCommit, byPr }, sha, url) {
  return [...(byCommit.get(sha) ?? []), ...(byPr.get(url) ?? [])];
}

function commitIssues({ sha, subject, message }, receipts, catalog, prs) {
  const refs = [...message.matchAll(/\b\d{8}T\d{9}-[0-9a-f]{16}\b/g)].map((match) => match[0]);
  const ids = new Set(refs.filter((id) => catalog.has(id)));
  const url = receipts.pull(commitPr(subject));
  if (url) prs.set(url, { url, title: subject });
  const linked = linkedReceipts(receipts, sha, url);
  for (const item of linked) {
    ids.add(item.id);
    if (item.url) prs.set(item.url, { url: item.url, title: item.title });
  }
  return ids;
}

function removedInterfaces(root, range) {
  const removed = git(
    root,
    'diff',
    '--diff-filter=D',
    '--name-only',
    range,
    '--',
    'src/routes',
    'packages/*/src/index.ts'
  );
  return removed
    ? ['Removed routes or package entry points may break existing callers: ' + removed.split('\n').join(', ')]
    : [];
}

function declaredBreaking({ message, subject }) {
  return /^BREAKING[ -]CHANGE:/im.test(message) || /^\w+(?:\([^)]+\))?!:/.test(subject);
}

function suggestBump(breaking, commits) {
  if (breaking.length) return 'major';
  return commits.some((c) => /^feat(?:\(|:)/i.test(c.subject)) ? 'minor' : 'patch';
}

function changeSummary(root, range, catalog) {
  const commits = commitsBetween(root, range);
  const attributed = new Set();
  const ids = new Set();
  const prs = new Map();
  const breaking = [];
  const receipts = issueReceipts(catalog, githubRemoteRepository(root));
  for (const commit of commits) {
    const matches = commitIssues(commit, receipts, catalog, prs);
    if (matches.size) {
      matches.forEach((id) => ids.add(id));
      markAttributed(root, commit, attributed);
    }
  }
  breaking.push(...commits.filter(declaredBreaking).map((commit) => commit.message.trim()));
  breaking.push(...removedInterfaces(root, range));
  return {
    ...issueLinks(catalog, ids),
    prs: [...prs.values()],
    breaking,
    unattributed: commits.filter((c) => !attributed.has(c.sha)).map((c) => c.sha.slice(0, 12) + ' ' + c.subject),
    notes: commits.map((c) => '- ' + c.subject).join('\n'),
    suggestedBump: suggestBump(breaking, commits),
  };
}

async function approvalPolicy(root, destination) {
  const repository = githubRemoteRepository(root);
  if (!repository) return [];
  try {
    const provider = new StrategyProvider(root, { repository, target: destination });
    return (await bossTargetRequiresApproval(provider))
      ? ['GitHub requires approval before merging into ' + destination + '.']
      : [];
  } catch {
    return ['GitHub review requirements are unavailable. Factory will check the release PR before merging.'];
  }
}

const finalTag = (version) => version.replace(/-rc\.\d+$/, '');

async function promotion(root, refs, candidate) {
  requireThat(
    candidate?.phase === 'verified' && /^v\d+\.\d+\.\d+-rc\.\d+$/.test(candidate.version),
    'Select a verified release candidate.'
  );
  requireThat(!refs.has('refs/tags/' + finalTag(candidate.version)), 'The final release tag already exists on origin.');
  const sha = await originCommit(root, refs, 'refs/tags/' + candidate.version);
  requireThat(sha === candidate.mergeCommit, 'The candidate tag differs from its verified commit.');
  return sha;
}

async function comparisonRefs(root, refs, { mode, source, destination, candidate }) {
  const hasBranch = (name) => refs.has('refs/heads/' + name);
  requireThat(hasBranch(destination), 'Select a destination branch on origin.');
  const promote = mode === 'promote';
  requireThat(['promote', 'publish'].includes(mode), 'Choose Publish or Promote.');
  requireThat(
    promote || (hasBranch(source) && source !== destination),
    'Choose different source and destination branches on origin.'
  );
  const ref = (name) => originCommit(root, refs, 'refs/heads/' + name);
  const sourceSha = await (promote ? promotion(root, refs, candidate) : ref(source));
  const destinationSha = await ref(destination);
  return { promote, sourceSha, destinationSha };
}

export async function previewRelease({ root, mode, source, destination, bump, candidate, records = [], catalog }) {
  const refs = await originRefs(root, '--refs', '--heads', '--tags');
  const { promote, sourceSha, destinationSha } = await comparisonRefs(root, refs, {
    mode,
    source,
    destination,
    candidate,
  });
  const data = changeSummary(
    root,
    destinationSha + '..' + sourceSha,
    new Map((catalog ?? reports(root)).map((issue) => [issue.id, issue]))
  );
  requireThat(data.notes, 'The destination already contains these changes.');
  const level = bump || data.suggestedBump;
  requireThat(levels.includes(level), 'Choose patch, minor or major.');
  const tags = [
    ...[...refs.keys()].filter((ref) => ref.startsWith('refs/tags/')).map((ref) => ref.slice(10)),
    ...records.map((r) => r.version),
  ];
  const identity = promote
    ? { source: candidate.version, candidateId: candidate.id, version: finalTag(candidate.version) }
    : { source, version: nextVersion(tags, level) };
  return {
    ...data,
    approvals: [
      ...data.pendingIssueApprovals.map((check) => check.instructions),
      ...(await approvalPolicy(root, destination)),
    ],
    mode,
    ...identity,
    sourceSha,
    destination,
    destinationSha,
    bump: level,
  };
}
