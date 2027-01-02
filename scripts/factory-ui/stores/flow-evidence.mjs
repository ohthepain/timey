import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isWorkBlock } from '../flow-store.mjs';
import { createSourceCheckpoint } from './source-checkpoints.mjs';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { git } from '../common.mjs';
import { collectEvidence, evidenceArtifactRefs } from './evidence.mjs';
import { inputDigest } from './coordination.mjs';

function unique(values, identity) {
  return [...new Map(values.map((value) => [identity(value), value])).values()];
}

export function stageMergeEvidence(stores, active, owner, evidence) {
  if (!owner || active?.attemptId !== owner.attemptId || !evidence.length) return;
  const stage = (active.evidenceStage ??= { files: [], pending: Promise.resolve(), retries: 0 });
  stage.pending = stage.pending
    .then(async () => {
      const artifacts = await stores.issueArtifacts(owner.issueId);
      if ((artifacts.physical ?? artifacts).kind !== 's3') return;
      const manifest = await collectEvidence({
        root: stores.root,
        flow: { evidence },
        artifacts,
        previousFiles: stage.files,
      });
      stage.files.push(...manifest.files);
    })
    .catch(() => {
      stage.retries++;
    });
  return stage.pending;
}

export async function retainFlowEvidence(stores, issueId, flow, operationId, owner, journal, staged = []) {
  const key = 'evidence/' + issueId;
  const [released, previous, artifacts] = await Promise.all([
    stores.coordination.list('artifact-releases/' + issueId + '/'),
    stores.coordination.get(key),
    stores.issueArtifacts(issueId),
  ]);
  const retired = new Set(released.map(({ value }) => JSON.stringify([value.path, value.sha256])));
  const incoming = await collectEvidence({
    root: stores.root,
    flow,
    artifacts,
    originId: issueId,
    allowedRoots: [join(stores.root, '.issues')],
    released: retired,
    previousFiles:
      (artifacts.physical ?? artifacts).kind === 's3' ? [...(previous?.value.files ?? []), ...staged] : undefined,
    journal,
  });
  const manifest = mergeEvidenceManifests(previous?.value, incoming, owner?.attemptId);
  if (sameEvidenceManifest(previous, manifest)) return incoming.gaps;
  await publishEvidenceManifest(stores, issueId, owner, operationId, key, previous, manifest);
  return incoming.gaps;
}

export async function releaseIssueArtifact(stores, issueId, originalPath, sha256) {
  const key = 'evidence/' + issueId;
  const current = await stores.coordination.get(key);
  if (!Array.isArray(current?.value.files)) return;
  const path = resolve(current.value.root || stores.root, originalPath);
  const matches = current.value.files.filter((file) => file.path === path && file.sha256 === sha256);
  if (!matches.length) return;
  const marker = 'artifact-releases/' + issueId + '/' + inputDigest([path, sha256]);
  const registry = stores.assetUploadRegistry?.();
  if (registry) {
    for (const store of stores.artifactStores.values()) {
      if (store.kind !== 's3') continue;
      for (const ref of evidenceArtifactRefs(matches[0]))
        await registry.registerArtifactUpload(await store.describeUpload(ref), { released: true });
    }
  }
  const previous = await stores.coordination.get(marker);
  await stores.coordination.commit(
    'release-issue-artifact/' + inputDigest([marker, current.revision]),
    [
      { key, revision: current.revision },
      { key: marker, revision: previous?.revision ?? null },
      await evidenceClaim(stores, issueId),
    ],
    [
      { key, value: { ...current.value, files: current.value.files.filter((file) => !matches.includes(file)) } },
      { key: marker, value: { path, sha256 } },
    ]
  );
}

function sameEvidenceManifest(previous, manifest) {
  return inputDigest(previous?.value ?? null) === inputDigest(manifest);
}

async function publishEvidenceManifest(stores, issueId, owner, operationId, key, previous, manifest) {
  const claim = await evidenceClaim(stores, issueId, owner);
  await stores.coordination.commit(
    'evidence-' + operationId + '-' + inputDigest(manifest),
    [{ key, revision: previous?.revision ?? null }, claim],
    [{ key, value: manifest }]
  );
}

function mergeEvidenceFiles(previous, incoming, attemptId) {
  const key = (file) => file.path + '\0' + file.sha256;
  const merged = new Map(previous.map((file) => [key(file), file]));
  for (const file of incoming) {
    const old = merged.get(key(file));
    if (!attemptId && !old?.attemptIds?.length) {
      merged.set(key(file), file);
      continue;
    }
    const attemptIds = unique([...(old?.attemptIds || []), ...(attemptId ? [attemptId] : [])], (id) => id);
    const unowned = !attemptId || old?.unowned || (old && !old.attemptIds?.length);
    merged.set(key(file), { ...file, attemptIds, ...(unowned && { unowned: true }) });
  }
  return [...merged.values()];
}

function mergeEvidenceManifests(previous = {}, incoming, attemptId) {
  const { files = [], gaps = [] } = previous;
  return {
    ...previous,
    ...incoming,
    files: mergeEvidenceFiles(files, incoming.files, attemptId),
    gaps: unique([...gaps, ...incoming.gaps], (gap) => JSON.stringify(gap)),
  };
}

async function evidenceClaim(stores, issueId, owner) {
  const key = 'claims/' + issueId;
  if (owner) return { key, revision: (await stores.coordination.owned(owner)).revision };
  if (await stores.coordination.get(key)) throw Error('Wait for the owning attempt before attaching proof.');
  return { key, revision: null };
}

export async function prepareAttemptCommit(flows, issue, owner, outcome, block) {
  const stores = flows.service.projectStores;
  const receipt = flows.active.get(issue.id)?.mergedReceipt;
  if (receipt)
    flows.changeAttempt(issue, block.id, owner.attemptId, (_, flow) => {
      flow.merged = receipt;
    });
  const journal = stores.openJournal(owner);
  let progress;
  if (existsSync(journal.path)) {
    progress = await stores.flushProgress(owner, { drain: true });
    const sha256 = createHash('sha256').update(readFileSync(journal.path)).digest('hex');
    outcome.evidence = [
      ...(outcome.evidence || []).filter((entry) => entry.path !== journal.path),
      { path: journal.path, sha256, label: 'Full shared attempt log' },
    ];
    flows.changeAttempt(
      issue,
      block.id,
      owner.attemptId,
      (attempt) => {
        attempt.evidence = outcome.evidence;
      },
      owner
    );
  }
  await shareCommittedSource(flows, issue, owner, outcome, block);
  const { evidence, result, artifacts } = outcome;
  const stage = flows.active.get(issue.id)?.evidenceStage;
  if (stage) {
    const start = performance.now();
    await stage.pending;
    outcome.evidenceStaging = {
      files: new Set(stage.files.map((file) => file.sha256)).size,
      failures: stage.retries,
      drainMs: Math.round(performance.now() - start),
    };
  }
  const gaps = await retainFlowEvidence(
    stores,
    owner.issueId,
    { evidence, result, artifacts },
    owner.attemptId,
    owner,
    {
      path: journal.path,
      progress,
    },
    stage?.files
  );
  if (gaps.length) {
    outcome.evidenceGaps = gaps;
    if (block.kind !== 'merge' && outcome.status === 'completed' && outcome.result?.verification?.status === 'passed') {
      outcome.status = 'blocked';
      outcome.summary = 'Required proof files could not be retained. Inspect the evidence gaps before continuing.';
    }
    flows.changeAttempt(issue, block.id, owner.attemptId, (attempt) => Object.assign(attempt, outcome), owner);
  }
}

function managedCheckout(flows, checkout) {
  if (!checkout || !existsSync(checkout)) return false;
  const child = relative(realpathSync(join(flows.service.root, '.issues')), realpathSync(checkout));
  return child && child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child);
}

async function shareCommittedSource(flows, issue, owner, outcome, block) {
  const classic = outcome.result?.classic;
  if (classic?.sourceUnavailable) {
    flows.changeAttempt(issue, block.id, owner.attemptId, (_, flow) => {
      flow.sourceUnavailable = classic.sourceUnavailable;
      flow.sourceUnavailableRunnerId = classic.originRunnerId || owner.runnerId;
    });
    return;
  }
  if (!isWorkBlock(block) && !block.shareSourceCheckpoint) return;
  const workspace = flows.read(issue).workspace;
  if (!managedCheckout(flows, workspace?.checkout)) return;
  if (git(workspace.checkout, 'status', '--porcelain', '--untracked-files=all')) {
    const unavailable = 'Uncommitted source remains local to its owning runner.';
    if (classic) classic.sourceUnavailable = unavailable;
    flows.changeAttempt(issue, block.id, owner.attemptId, (_, flow) => {
      flow.sourceUnavailable = unavailable;
      flow.sourceUnavailableRunnerId = owner.runnerId;
    });
    return;
  }
  if (outcome.status !== 'completed') return;
  const checkpoint = await createSourceCheckpoint({
    checkout: workspace.checkout,
    artifacts: await flows.service.projectStores.issueArtifacts(owner.issueId),
    projectId: flows.service.projectStores.projectId,
    base: workspace.base,
  });
  if (classic) classic.sourceCheckpoint = checkpoint;
  flows.changeAttempt(issue, block.id, owner.attemptId, (_, flow) => {
    flow.sourceCheckpoint = checkpoint;
    flow.workspaceRunnerId = owner.runnerId;
    delete flow.sourceUnavailable;
    delete flow.sourceUnavailableRunnerId;
  });
}

export async function transitionGroupEvidence(stores, owner, manifest, restoring) {
  const { id, evidence } = manifest;
  const key = 'evidence/' + id;
  const previous = await stores.coordination.get(key);
  const next = restoring ? mergeEvidenceManifests(previous?.value, evidence) : retireGroupFiles(previous, evidence);
  if (!next) return;
  await verifyTransfer(stores, owner, id, key, previous, next);
}
async function verifyTransfer(stores, owner, id, key, previous, next) {
  if (sameEvidenceManifest(previous, next)) return;
  await publishEvidenceManifest(stores, id, owner, owner.token + '-' + id, key, previous, next);
  const saved = await stores.coordination.get(key);
  if (!sameEvidenceManifest(saved, next))
    throw Error('Verify ownership of the evidence for ' + id + ' before continuing.');
}

function retireGroupFiles(previous, evidence) {
  if (!previous) return;
  const protectedFiles = new Set(evidence.files.map((file) => inputDigest(file)));
  return {
    ...previous.value,
    files: previous.value.files.filter((file) => !protectedFiles.has(inputDigest(file)) || file.unowned),
  };
}
