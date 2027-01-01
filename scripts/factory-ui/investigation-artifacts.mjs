import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { redactValue } from './activity.mjs';
import { digest, requireThat } from './common.mjs';
import { storedIssueId } from './issue-storage-actions.mjs';
import { inputDigest } from './stores/coordination.mjs';
import { evidenceArtifactRefs } from './stores/evidence.mjs';

const id = z.string().regex(/^[a-f0-9]{64}$/);
const limit = 4 * 1024 * 1024;
export const artifactInput = z.strictObject({
  issueId: z.string().regex(/^[\w-]{1,100}$/),
  attemptId: z
    .string()
    .regex(/^[\w-]{1,120}$/)
    .optional(),
  artifactId: id.optional(),
  parents: z.array(id).max(3).optional(),
  offset: z.int().min(0).max(limit).optional(),
});

export function redactArtifactText(text) {
  return redactValue(
    text
      .replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g, '[redacted]')
      .replace(/\b(?:authorization|cookie|set-cookie)\b["']?\s*[:=][^\r\n]*/gi, '[redacted]')
      .replace(
        /(?:token|password|secret|api[_-]?key|credential|access_key|private_key)["']?\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi,
        '[redacted]'
      )
      .replace(/(\b\w+:\/\/)[^/\s]+@/g, '$1[redacted]@')
      .replace(/\b(?:gh[pousr]_|github_pat_|sk-)[\w-]+/g, '[redacted]')
  );
}

export function linked(root, issue, issueId) {
  if (issue.source_issue === issueId) return true;
  const links = issue.content?.matchAll(/(?:^|[\s(`])\/\?issue=([\w-]{1,100})(?=$|[\s)`&#])/g) ?? [];
  return Array.from(links).some(([, value]) => storedIssueId(root, value) === issueId);
}

function localBytes(path, max = limit) {
  if (realpathSync(path) !== path) return { status: 'corrupt' };
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { status: 'corrupt' };
    requireThat(stat.nlink === 1, 'Evidence must have a single owner.');
    if (stat.size > max) return { status: 'truncated' };
    return { body: readFileSync(fd) };
  } finally {
    closeSync(fd);
  }
}

async function sourceFlow({ root, stores, issueId }) {
  const shared = await stores?.coordination.get('flows/' + issueId);
  if (shared) return shared.value;
  const file = localBytes(join(root, '.issues/flows', issueId, 'flow.json'), 8 * 1024 * 1024);
  if (!file.body) return file;
  return JSON.parse(file.body);
}

const reference = z.object({ path: z.string().max(8192), sha256: id });

function entry(attemptId, ref, parent) {
  if (!reference.safeParse(ref).success) return [];
  const path = resolve(parent, ref.path);
  if (dirname(path) !== parent) return [];
  const artifactId = digest(JSON.stringify([attemptId, path, ref.sha256]));
  return [{ artifactId, attemptId, path, sha256: ref.sha256 }];
}

function ownedEntries(base, { id: attemptId, evidence = [], artifacts = {} }) {
  const files = [...evidence, ...Object.values(artifacts.files ?? {})];
  return files.flatMap((file) => entry(attemptId, file, ownedFolder(base, attemptId, file)));
}

function ownedFolder(base, attemptId, file) {
  if (file?.key === 'retro-input') {
    const folder = dirname(file.path);
    if (/^retro-[\w-]+$/.test(relative(base, folder))) return folder;
  }
  return join(base, attemptId);
}

function nestedEntries(parent, body) {
  const entries = new Map();
  JSON.parse(body, (_, item) => {
    if (!item?.path) return item;
    for (const ref of entry(parent.attemptId, item, dirname(parent.path))) entries.set(ref.artifactId, ref);
    return item;
  });
  return [...entries.values()];
}

async function sharedBytes({ stores, issueId }, file) {
  if (file.bytes > limit) return { status: 'truncated' };
  const refs = evidenceArtifactRefs(file);
  if (refs.reduce((size, ref) => size + ref.bytes, 0) !== file.bytes) return { status: 'corrupt' };
  const artifacts = await stores.issueArtifacts(issueId);
  const parts = [];
  for (const ref of refs) parts.push(await artifacts.get(ref));
  return { body: Buffer.concat(parts) };
}

async function retainedBytes(scope, ref) {
  const result = await storedBody(scope, ref);
  if (result.body && digest(result.body) !== ref.sha256) return { status: 'corrupt' };
  return result;
}

async function storedBody(scope, { path, sha256, attemptId }) {
  const { manifest, stores, issueId } = scope;
  const marker = 'artifact-releases/' + issueId + '/' + inputDigest([path, sha256]);
  if (await stores?.coordination.get(marker)) return { status: 'expired' };
  const file = manifest?.files.find((item) => item.path === path && item.sha256 === sha256);
  if (file) return ownedSharedBody(scope, file, attemptId);
  return localBody(scope, path);
}

function ownedSharedBody(scope, file, attemptId) {
  const { attemptIds = [] } = file;
  if (attemptIds.length && !attemptIds.includes(attemptId)) return { status: 'corrupt' };
  return sharedBytes(scope, file);
}

function localBody({ manifest, root }, path) {
  if (manifest?.gaps.some((gap) => gap.path === path && gap.reason === 'digest-mismatch')) return { status: 'corrupt' };
  if (manifest && manifest.root !== root) return { status: 'missing' };
  return localBytes(path);
}

function page(value, offset, size) {
  const nextOffset = offset + size;
  const more = nextOffset < value.length;
  return {
    status: more ? 'truncated' : 'available',
    ...(more && { nextOffset }),
    value: value.slice(offset, nextOffset),
  };
}

async function readPage(scope, entries, { parents = [], artifactId, offset = 0 }) {
  for (const parentId of parents) {
    const parent = entries.find((item) => item.artifactId === parentId);
    if (!parent?.path.endsWith('.json')) return { status: 'missing' };
    const result = await retainedBytes(scope, parent);
    if (!result.body) return result;
    entries = nestedEntries(parent, result.body);
  }
  return artifactPage(scope, entries, artifactId, offset);
}

async function artifactPage(scope, entries, artifactId, offset) {
  if (!artifactId) {
    const { value, ...info } = page(entries, offset, 20);
    return {
      ...info,
      artifacts: value.map(({ path, ...item }) => ({
        ...item,
        name: redactArtifactText(basename(path)).slice(0, 256),
      })),
    };
  }
  const file = entries.find((item) => item.artifactId === artifactId);
  if (!file) return { status: 'missing' };
  const result = await retainedBytes(scope, file);
  if (!result.body) return result;
  const { value, ...info } = page(redactArtifactText(result.body.toString()), offset, 16384);
  return { ...info, text: value, sha256: file.sha256 };
}

function matchingAttempts(flow, attemptId) {
  const blocks = [...(flow.blocks ?? []), ...(flow.retiredBlocks ?? [])];
  return blocks
    .flatMap((block) => block.attempts ?? [])
    .filter((item) => /^[\w-]{1,120}$/.test(item.id) && (!attemptId || item.id === attemptId));
}

async function sourceManifest({ stores, issueId, root }) {
  const manifest = (await stores?.coordination.get('evidence/' + issueId))?.value;
  if (manifest)
    requireThat(
      [issueId, 'legacy-' + stores.projectId + '-' + issueId].includes(manifest.originId),
      'Evidence owner mismatch.'
    );
  return manifest ?? { root, files: [], gaps: [] };
}

async function readSource(scope, attemptId, input) {
  const flow = await sourceFlow(scope);
  if (flow.issueId !== scope.issueId) return { status: flow.status === 'truncated' ? 'truncated' : 'corrupt' };
  const attempts = matchingAttempts(flow, attemptId);
  if (!attempts.length) return { status: 'missing' };
  const manifest = await sourceManifest(scope);
  const base = join(manifest.root, '.issues/factory-ui/flow-evidence');
  const context = { ...scope, manifest };
  return readPage(
    context,
    attempts.flatMap((attempt) => ownedEntries(base, attempt)),
    input
  );
}

export async function readInvestigationArtifact(service, { issue }, input) {
  const { issueId } = input;
  const attemptId = linkedAttempt(service, issue, input);
  try {
    return await readSource(
      { root: realpathSync(service.root), stores: service.projectStores, issueId },
      attemptId,
      input
    );
  } catch (error) {
    return { status: error.code === 'ENOENT' || error.code === 'STORE_NOT_FOUND' ? 'missing' : 'corrupt' };
  }
}

function linkedAttempt(service, issue, input) {
  const { issueId, attemptId } = input;
  requireThat(linked(service.root, issue, issueId), 'Choose a linked source issue.');
  const owner = issue.source_issue === issueId ? issue.source_attempt : undefined;
  requireThat([undefined, owner].includes(attemptId) || !owner, 'Choose the linked source attempt.');
  return owner || attemptId;
}
