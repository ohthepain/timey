import { deliveryProofRevisions, proofJson } from './delivery-proof-revisions.mjs';
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { digest, requireThat, writeJson } from './common.mjs';
import { retainedEvidencePath } from './stores/evidence.mjs';

const digestPattern = /^[a-f0-9]{64}$/;
const proofFields = new Set([
  'artifact',
  'artifacts',
  'evidence',
  'file',
  'files',
  'fixture',
  'deliveryFixture',
  'log',
  'logs',
  'mergeLog',
  'proof',
  'results',
  'supportingProof',
]);

function within(root, path) {
  const child = relative(root, path);
  return child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child);
}

function regularFile(path, roots) {
  const real = realpathSync(path);
  requireThat(
    roots.some((root) => within(root, real)),
    'The attachment is outside issue storage.'
  );
  requireThat(lstatSync(path).isFile(), 'The attachment must be a regular file.');
  return readFileSync(real);
}

function verifiedSource(path, roots, sha256) {
  const body = regularFile(path, roots);
  const actualSha256 = digest(body);
  if (!sha256 || actualSha256 === sha256) return { body, actualSha256 };
  return { reason: 'digest-mismatch', actualSha256 };
}

function hydratedSource(root, path, sha256) {
  if (!digestPattern.test(sha256)) return;
  try {
    const location = retainedEvidencePath(root, path, sha256);
    return verifiedSource(location, [realpathSync(join(root, '.issues'))], sha256);
  } catch {
    // A hydrated attachment may be unavailable on this runner.
  }
}

function sourceBytes(root, roots, path, sha256) {
  try {
    return verifiedSource(path, roots, sha256);
  } catch (error) {
    return hydratedSource(root, path, sha256) ?? { reason: error.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
}

function identity(value, fallback) {
  const candidate = value.candidate;
  const { revision, head, commit, tree } = candidate && typeof candidate === 'object' ? candidate : value;
  return {
    revision: [
      value.sourceCommit,
      commit,
      head,
      revision,
      typeof candidate === 'string' && candidate,
      fallback.revision,
    ].find(Boolean),
    tree: [value.sourceTree, tree, fallback.tree].find(Boolean),
  };
}

function namedFile(value, key) {
  if (key !== 'files') return;
  const { name, sha256 } = value;
  if (sha256 && basename(String(name)) === name) return { path: name, sha256 };
}

function objectReference(value, key) {
  if (typeof value.path === 'string' && (value.sha256 || proofFields.has(key))) return value;
  return namedFile(value, key);
}

function referenceOf(value, key, sha256) {
  if (typeof value !== 'string') return objectReference(value, key);
  if (proofFields.has(key) && /\.(?:json|log|txt|png|jpe?g|zip)$/i.test(value)) return { path: value, sha256 };
}

function referenceDigests(value) {
  const { sha256 } = value;
  if (typeof sha256 !== 'string' || !digestPattern.test(sha256)) return {};
  const fields = ['evidence', 'log'].filter((field) => value[field] != null);
  return fields.length === 1 ? { [fields[0]]: sha256 } : {};
}

function readJson(body, path) {
  if (extname(path) !== '.json') return;
  try {
    return JSON.parse(body);
  } catch {
    // JSON evidence can also be retained as raw output.
  }
}

function saveAttachment(directory, source, body, sha256) {
  const extension = /^\.[\w-]{1,10}$/.test(extname(source)) ? extname(source) : '';
  const path = sha256 + extension;
  const target = join(directory, path);
  if (!existsSync(target)) writeFileSync(target, body, { mode: 0o600 });
  return path;
}

function replayMismatch(expected, observed) {
  return expected.revision !== observed.revision || expected.tree !== observed.tree;
}

function resultsMismatch(data, expected) {
  if (data?.candidate?.revision && replayMismatch(expected, identity(data, expected)))
    return { reason: 'different-candidate', observed: identity(data, expected) };
}

function attachmentEntry(root, { path, sha256 }, { expected, parent }) {
  const source = resolve(parent ? dirname(parent) : root, path);
  return { source, sha256, ...expected, ...(parent && { parent, reference: path }) };
}

function attachmentBytes(storage, entry, context, key) {
  let gap = { source: entry.source, reason: 'missing' };
  for (const { source, roots } of attachmentSources(storage, entry, context, key)) {
    const found = sourceBytes(storage.root, roots, source, entry.sha256);
    if (found.body) return { source, ...found };
    if (gap.reason === 'missing') gap = { source, ...found };
  }
  return gap;
}

function relativeReference(path) {
  return path && !isAbsolute(path);
}

function attachmentSources(storage, entry, context, key) {
  const { reference } = entry;
  const { roots } = storage;
  const { output } = context;
  const sources = [{ source: entry.source, roots }];
  if (!relativeReference(reference)) return sources;
  if (output) sources.push({ source: resolve(output, reference), roots });
  const checkout = checkoutSource(storage, entry, checkoutScope(entry, context, key));
  if (checkout) sources.push(checkout);
  return sources;
}

function checkoutScope(entry, { workProof }, key) {
  if (digestPattern.test(entry.sha256)) return [];
  if (workProof && proofFields.has(key) && entry.sha256 === undefined) return ['.issues', 'evidence'];
}

function checkoutSource({ checkout, checkoutRoot }, { reference }, scope) {
  if (!checkoutRoot || !scope) return;
  const source = resolve(checkout, reference);
  if (within(join(checkout, ...scope), source)) return { source, roots: [join(checkoutRoot, ...scope)] };
}

function attachmentGap(entry, { source, reason, actualSha256 }) {
  return { ...entry, ...(actualSha256 && { source }), reason, actualSha256 };
}

function retainAttachment(directory, entry, found) {
  const { source, body, actualSha256: sha256 } = found;
  return { ...entry, source, sha256, path: saveAttachment(directory, source, body, sha256) };
}

function recordResultMismatch(gaps, entry, data, key) {
  if (key !== 'results') return;
  const mismatch = resultsMismatch(data, entry);
  if (mismatch) gaps.push({ ...entry, ...mismatch });
}

function availableCheckout(checkout) {
  if (checkout && existsSync(checkout)) return realpathSync(checkout);
}

function proofKey({ path, sha256 }) {
  return JSON.stringify([path, sha256]);
}

function savedWorkProofs(record) {
  const attempts = record.workProof?.attempts ?? [];
  return new Set(attempts.flatMap(({ file }) => (digestPattern.test(file?.sha256) ? [proofKey(file)] : [])));
}

function archiveAttachments(root, checkout, directory, record) {
  const checkoutRoot = availableCheckout(checkout);
  const roots = [realpathSync(join(root, '.issues')), checkoutRoot].filter(Boolean);
  const storage = { root, roots, checkout, checkoutRoot };
  const attachments = [];
  const gaps = [];
  const visited = new Set();
  const workProofs = savedWorkProofs(record);
  const base = identity(record.testedIssueCandidate, {});
  function collect(reference, context, key) {
    const entry = attachmentEntry(root, reference, context);
    const id = JSON.stringify([entry, key === 'results']);
    if (visited.has(id)) return;
    visited.add(id);
    const found = attachmentBytes(storage, entry, context, key);
    if (!found.body) {
      gaps.push(attachmentGap(entry, found));
      return;
    }
    const data = readJson(found.body, found.source);
    recordResultMismatch(gaps, entry, data, key);
    const expected = attachmentRevision(data, key, context.expected);
    attachments.push(retainAttachment(directory, { ...entry, ...expected }, found));
    const workProof = context.workProof || workProofs.has(proofKey(reference));
    if (data) visit(data, { expected, parent: found.source, output: browserOutput(data) ?? context.output, workProof });
  }
  function visit(value, context, key = '', sha256) {
    if (value == null) return;
    const reference = referenceOf(value, key, sha256);
    if (reference) return collect(reference, context, key);
    visitChildren(value, context, key);
  }
  function visitChildren(value, context, key) {
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, context, key));
      return;
    }
    if (typeof value !== 'object') return;
    const child = { ...context, expected: identity(value, context.expected) };
    const digests = referenceDigests(value);
    for (const [field, item] of Object.entries(value)) visit(item, child, field, digests[field]);
  }
  visit({ ...record, files: undefined, proofRevisions: undefined }, { expected: base });
  const unique = new Map(attachments.map((entry) => [JSON.stringify([entry.source, entry.sha256]), entry]));
  return { attachments: [...unique.values()], gaps };
}

function attachmentRevision(data, key, expected) {
  if (key === 'results' && data?.candidate?.revision) return identity(data, expected);
  return expected;
}

function browserOutput(data) {
  if (typeof data.output === 'string') return data.output;
}

export function retainCloseDeliveryRecord(root, directory, artifact, closure) {
  const original = artifact.deliveryRecord;
  const { browserCandidateGap, proofRevisions, ...record } = JSON.parse(
    readFileSync(retainedEvidencePath(root, original.path, original.sha256))
  );
  const childProof = artifact.groupProof;
  const snapshot = {
    ...record,
    childProof,
    closure: { source: 'manual', ...closure, autoCloseOptIn: record.autoCloseOptIn },
  };
  const { attachments, gaps } = archiveAttachments(root, artifact.checkout, directory, snapshot);
  const path = join(directory, 'merged-delivery.json');
  writeJson(path, {
    ...snapshot,
    kind: 'close-delivery',
    version: 1,
    attachments,
    proofRevisions: proofRevisions && { ...proofRevisions, exception: childProof?.proofDecision },
    gaps: [...gaps, ...[browserCandidateGap].filter(Boolean)],
  });
  const retained = attachments.map(({ path, sha256, source }) => ({
    path: join(directory, path),
    sha256,
    source,
    recorded_sha256: sha256,
  }));
  return [
    ...new Map(retained.map((file) => [JSON.stringify(file), file])).values(),
    { path, sha256: digest(readFileSync(path)), source: original.path, recorded_sha256: original.sha256 },
  ];
}

export function inspectCloseDeliveryRecord(path) {
  const record = JSON.parse(readFileSync(path));
  requireThat(
    record.kind === 'close-delivery' && record.version === 1 && Array.isArray(record.attachments),
    'Choose a saved Close delivery record.'
  );
  const directory = realpathSync(dirname(path));
  const attachments = record.attachments.map((entry) => inspectAttachment(directory, entry));
  const read = closeRecordAttachmentReader(directory, record);
  const receipt = proofJson(read, record.deliveryReceipt).data ?? {};
  const proofRevisions = deliveryProofRevisions(read, record, receipt);
  return { ...record, attachments, proofRevisions };
}

function inspectAttachment(directory, entry) {
  const { path, sha256 } = entry;
  if (!digestPattern.test(sha256)) return { ...entry, status: 'invalid-digest' };
  const { body, reason, actualSha256 } = sourceBytes(directory, [directory], resolve(directory, path), sha256);
  if (body) return { ...entry, status: 'verified' };
  return { ...entry, status: reason, actualSha256 };
}

export function closeRecordAttachmentReader(directory, record) {
  const sources = new Map((record.attachments ?? []).map((entry) => [entry.sha256, entry]));
  return (file = {}) => {
    const entry = sources.get(file.sha256);
    if (!entry) return archivedGap(record.gaps, file.path);
    const { body, reason } = sourceBytes(directory, [directory], resolve(directory, entry.path), entry.sha256);
    return body ? { status: 'verified', bytes: body } : { status: reason };
  };
}

function archivedGap(gaps = [], path) {
  const match = gaps.find(({ source }) => source === path) ?? {};
  return { status: match.reason ?? 'missing' };
}
