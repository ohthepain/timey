import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { digest, git, requireThat } from './common.mjs';
import { deliveryTarget, flowPullRequestNumber } from './flow-block-data.mjs';
import { planDiscard } from './flow-discard.mjs';
import { flowWorkspace } from './flow-observer.mjs';
import { githubRemoteRepository, readProjectGitSettings } from './project-git-settings.mjs';
import { openArtifactStore } from './stores/artifacts.mjs';
import { inputDigest } from './stores/coordination.mjs';
import { collectEvidence, hydrateEvidence, materializeEvidenceFile } from './stores/evidence.mjs';
import { createSourceCheckpoint, restoreSourceCheckpoint } from './stores/source-checkpoints.mjs';
import { references } from './stores/providers/records.mjs';

async function storage({ root, projectStores }, id) {
  if (!projectStores) {
    const projectId = 'local';
    const artifacts = await openArtifactStore({ kind: 'files', id: 'grouping' }, { root, projectId });
    return { artifacts, projectId };
  }
  const artifacts = id ? await projectStores.issueArtifacts(id) : projectStores.artifacts;
  return { artifacts, projectId: projectStores.projectId };
}

function repository(root, remote) {
  return (
    readProjectGitSettings(root)?.repository ??
    githubRemoteRepository(root, remote) ??
    inputDigest(git(root, 'rev-list', '--max-parents=0', 'HEAD'))
  );
}

function ignoredEvidence(root, checkout) {
  const ignored = git(
    checkout,
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-standard',
    '-z',
    '--',
    '.issues/evidence',
    'output',
    'evidence',
    'proof',
    '*.log',
    '*.png',
    'proof*.json',
    ':(exclude)**/node_modules/**'
  );
  return ignored
    .split('\0')
    .filter(Boolean)
    .filter((name) => !existsSync(join(root, name)) && !name.split('/').includes('node_modules'))
    .map((name) => join(checkout, name));
}

function fileIdentity(file) {
  return [file.path, file.sha256, file.bytes];
}

function evidenceDigest(manifest) {
  return inputDigest(manifest.files.map(fileIdentity));
}

async function issueEvidence({ root, projectStores }, flow, checkout, artifacts) {
  const originId = flow.issueId;
  const previous = await projectStores?.coordination.get('evidence/' + originId);
  const files = previous?.value.files ?? [];
  const incoming = await collectEvidence({
    root,
    originId,
    flow: { blocks: flow.blocks, retiredBlocks: flow.retiredBlocks, files: ignoredEvidence(root, checkout) },
    artifacts,
    previousFiles: files,
  });
  const gaps = incoming.gaps.filter(
    (gap) => !files.some((file) => gap.reason === 'missing' && file.path === gap.path && file.sha256 === gap.sha256)
  );
  requireThat(
    !gaps.length,
    'Reconcile missing or corrupt evidence: ' + gaps.map((gap) => gap.path + ' (' + gap.reason + ')').join(', ')
  );
  const all = new Map([...incoming.files, ...files].map((file) => [JSON.stringify(fileIdentity(file)), file]));
  return { ...incoming, files: [...all.values()], gaps: [] };
}

function conversation(root, worktree, id) {
  const dirs = [root, worktree].map((path) => join(path, '.issues/conversations', id)).filter(existsSync);
  requireThat(dirs.length < 2, 'Reconcile the two copies of the conversation before grouping.');
  if (!dirs.length) return { messages: [], state: null };
  const log = join(dirs[0], 'messages.jsonl');
  const chat = join(dirs[0], 'chat.json');
  const messages = existsSync(log)
    ? readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  return { messages, state: existsSync(chat) ? JSON.parse(readFileSync(chat, 'utf8')) : null };
}

function inspectGit(info, resource, workspace) {
  requireThat(resource?.registered && resource.local, 'Restore the saved local branch and worktree before grouping.');
  const worktree = resource.checkout;
  const head = git(worktree, 'rev-parse', 'HEAD');
  requireThat(
    head === resource.local && workspace.branch === git(worktree, 'branch', '--show-current'),
    'Reconcile the saved worktree and branch.'
  );
  const changes = git(worktree, 'status', '--porcelain', '--untracked-files=all').split('\n').filter(Boolean);
  const base = workspace.base;
  requireThat(/^[a-f0-9]{40,64}$/.test(base), 'Recover the original implementation baseline before grouping.');
  git(worktree, 'merge-base', '--is-ancestor', base, head);
  const commits = git(worktree, 'log', '--format=%H %s', base + '..' + head)
    .split('\n')
    .filter(Boolean);
  Object.assign(info, {
    worktree,
    branch: workspace.branch,
    base,
    head,
    tree: git(worktree, 'rev-parse', 'HEAD^{tree}'),
    changes,
    commits,
  });
  inspectBlockers(info, resource);
}

function inspectBlockers(info, resource) {
  const { commits, changes } = info;
  if (resource.remote)
    info.blockers.push('Reconcile remote branches and PRs first. Preservation never removes remote work.');
  if (changes.length) info.blockers.push('Commit staged, unstaged and untracked changes before grouping.');
  if (!commits.length) info.blockers.push('Commit the implementation before preserving it.');
}

export async function inspectContribution(flows, issue, flow, owner) {
  const { service } = flows;
  const workspace = flowWorkspace(service, flow);
  const info = { id: issue.id, revision: flow.revision, commits: [], changes: [], evidence: 0, blockers: [] };
  try {
    if (flowPullRequestNumber(flow, workspace)) info.blockers.push('Resolve the published PR before grouping.');
    const plan = await planDiscard(flows, issue, flow, owner);
    requireThat(plan.resources.length === 1, 'Recover a single issue-owned checkout before preserving work.');
    info.checkoutDigest = plan.resources[0].snapshot?.digest;
    inspectGit(info, plan.resources[0], workspace);
    const { artifacts, projectId } = await storage(service, issue.id);
    const { remote, branch } = deliveryTarget(flow);
    const evidence = await issueEvidence(service, flow, info.worktree, { id: artifacts.id, put: async () => null });
    Object.assign(info, {
      runner: plan.runner,
      repository: repository(service.root, remote),
      remote,
      destination: branch,
      storeId: artifacts.id,
      projectId,
      evidence: evidence.files.length,
      evidenceDigest: evidenceDigest(evidence),
      conversationDigest: inputDigest(conversation(service.root, info.worktree, issue.id)),
    });
  } catch (error) {
    info.blockers.push(error.message);
  }
  return info;
}

function protect(root, manifest) {
  const ref = 'refs/factory/grouping/' + inputDigest([manifest.operationId, manifest.id]);
  const existing = git(root, 'for-each-ref', '--format=%(objectname)', ref);
  requireThat(!existing || existing === manifest.head, 'The protected grouping reference changed.');
  git(root, 'update-ref', ref, manifest.head, existing);
  return ref;
}

export async function preserveContribution(flows, issue, flow, inspection, operationId) {
  requireThat(!inspection.blockers.length, inspection.blockers.join(' '));
  const { service } = flows;
  const { artifacts, projectId } = await storage(service, issue.id);
  const { worktree, base, head } = inspection;
  requireThat(
    artifacts.id === inspection.storeId && projectId === inspection.projectId,
    'The contribution store changed.'
  );
  const ref = protect(service.root, { operationId, id: issue.id, head });
  const checkpoint = await createSourceCheckpoint({ checkout: worktree, base, artifacts, projectId });
  requireThat(checkpoint.head === head, 'The implementation changed. Review grouping again.');
  const evidence = await issueEvidence(service, flow, worktree, artifacts);
  const chat = conversation(service.root, worktree, issue.id);
  requireThat(
    evidenceDigest(evidence) === inspection.evidenceDigest && inputDigest(chat) === inspection.conversationDigest,
    'Evidence or conversation changed. Review grouping again.'
  );
  const snapshot = { issue, flow, ...chat };
  const history = await artifacts.put({ body: Buffer.from(JSON.stringify(snapshot)), mediaType: 'application/json' });
  const manifest = {
    ...inspection,
    operationId,
    ref,
    checkpoint,
    evidence,
    history,
    attachments: references(snapshot),
  };
  return { ...manifest, integrity: inputDigest(manifest) };
}

async function openManifest(service, { integrity, ...manifest }) {
  requireThat(inputDigest(manifest) === integrity, 'The contribution manifest changed. Recover the original record.');
  const storageInfo = await storage(service);
  requireThat(
    storageInfo.projectId === manifest.projectId && repository(service.root, manifest.remote) === manifest.repository,
    'Restore this contribution in its original project and repository.'
  );
  return storageInfo;
}

async function temporary(root, action) {
  const directory = mkdtempSync(join(root, '.issues/group-verify-'));
  try {
    return await action(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function readContributionFile({ service }, manifest, path) {
  const { artifacts } = await openManifest(service, manifest);
  const file = manifest.evidence.files.find((entry) => entry.path === path);
  requireThat(file, 'Select evidence from the preserved issue.');
  return temporary(service.root, async (directory) =>
    readFileSync((await materializeEvidenceFile({ file, artifacts, directory })).localPath)
  );
}

async function reconstruct(service, manifest, directory) {
  const { artifacts, projectId } = await openManifest(service, manifest);
  const checkout = join(directory, 'source');
  const checkpoint = { ...manifest.checkpoint, incremental: undefined };
  requireThat(
    ['head', 'tree', 'base'].every((key) => checkpoint[key] === manifest[key]),
    'The bundle does not match the reviewed contribution.'
  );
  await restoreSourceCheckpoint({ artifacts, projectId, checkpoint, checkout });
  const history = JSON.parse((await artifacts.get(manifest.history)).toString('utf8'));
  requireThat(
    history.flow.issueId === manifest.id && history.flow.revision === manifest.revision,
    'The preserved history belongs to another issue revision.'
  );
  for (const ref of manifest.attachments) await artifacts.get(ref);
  const evidence = await hydrateEvidence({ manifest: manifest.evidence, artifacts, directory });
  requireThat(
    !evidence.gaps.length,
    'Missing or corrupt retained evidence: ' + evidence.gaps.map((gap) => gap.path).join(', ')
  );
  git(service.root, 'fetch', '--no-tags', '--no-write-fetch-head', checkout, 'HEAD');
  protect(service.root, manifest);
  return { history, evidence };
}

export async function verifyContribution({ service }, manifest) {
  return temporary(service.root, async (directory) => (await reconstruct(service, manifest, directory)).history);
}

function restoreCheckout(root, manifest, foreign) {
  const { head, branch } = manifest;
  const checkout = foreign ? join(realpathSync(root), '.issues/issue-work', manifest.id) : manifest.worktree;
  const current = git(root, 'for-each-ref', '--format=%(objectname)', 'refs/heads/' + branch);
  requireThat(!current || current === head, 'The branch now has newer work. Reconcile it before restoring.');
  if (!existsSync(checkout)) addCheckout(root, checkout, current, branch, head);
  assertRestoredCheckout(checkout, head, branch);
  return checkout;
}

function addCheckout(root, checkout, current, branch, head) {
  git(root, 'worktree', 'add', ...(current ? [checkout, branch] : ['-b', branch, checkout, head]));
}

function assertRestoredCheckout(checkout, head, branch) {
  requireThat(
    git(checkout, 'rev-parse', 'HEAD') === head &&
      git(checkout, 'branch', '--show-current') === branch &&
      !git(checkout, 'status', '--porcelain'),
    'The worktree changed. Preserve the newer work before restoring.'
  );
}

function restoreFile(checkout, path, file) {
  const target = resolve(checkout, path);
  requireThat(target.startsWith(checkout + sep), 'Invalid evidence path.');
  mkdirSync(dirname(target), { recursive: true });
  requireThat(
    realpathSync(dirname(target)) === dirname(target),
    'Reconcile symbolic links in the restored evidence directory.'
  );
  if (existsSync(target)) {
    requireThat(digest(readFileSync(target)) === file.sha256, 'Newer evidence exists at ' + target);
    return;
  }
  writeFileSync(target, readFileSync(file.localPath), { flag: 'wx', mode: 0o600 });
}

function restoreMessages(root, manifest, history) {
  if (!history.messages.length) return;
  const log = join(root, '.issues/conversations', manifest.id, 'messages.jsonl');
  const current = conversation(root, history.flow.workspace.checkout, manifest.id);
  if (current.messages.length) {
    requireThat(
      inputDigest(current.messages) === inputDigest(history.messages),
      'The conversation changed. Reconcile the new messages before restoring.'
    );
    return;
  }
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, history.messages.map((message) => JSON.stringify(message) + '\n').join(''), {
    flag: 'wx',
    mode: 0o600,
  });
}

export async function restoreContribution({ service }, manifest, foreign) {
  return temporary(service.root, async (directory) => {
    const { history, evidence } = await reconstruct(service, manifest, directory);
    const checkout = restoreCheckout(service.root, manifest, foreign);
    for (const file of evidence.files) {
      if (file.path.startsWith(manifest.worktree + sep))
        restoreFile(checkout, relative(manifest.worktree, file.path), file);
    }
    history.flow.workspace = { ...history.flow.workspace, branch: manifest.branch, base: manifest.base, checkout };
    restoreMessages(service.root, manifest, history);
    history.flow.sourceCheckpoint = manifest.checkpoint;
    if (service.projectStores) history.flow.workspaceRunnerId = service.projectStores.runnerId;
    return history;
  });
}
