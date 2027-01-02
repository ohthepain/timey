import { recordOutputs } from './cleanup-output.mjs';
import { closeDecisionAttribution } from '../factory-authorization.mjs';
import { deliveryProofRevisions, proofJson } from './delivery-proof-revisions.mjs';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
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
  'deliveryReceipt',
  'observation',
  'screenshot',
  'runnerLog',
  'summaryPath',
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
    const hydrated = root && hydratedSource(root, path, sha256);
    return hydrated || { reason: sourceFailure(error) };
  }
}

function sourceFailure(error) {
  return (
    { ENOENT: 'missing', ENOTDIR: 'missing', EACCES: 'permission-denied', EPERM: 'permission-denied' }[error.code] ??
    error.message
  );
}

function identity(value, fallback) {
  const candidate = value.candidate;
  const { revision, head, commit, tree } = candidateIdentity(value);
  return {
    revision: [
      value.sourceCommit,
      commit,
      head,
      revision,
      typeof candidate === 'string' && candidate,
      fallback.revision,
    ].find(Boolean),
    tree: [value.sourceTree, tree, value.snapshot_tree, fallback.tree].find(Boolean),
    uncommitted: value.uncommitted ?? fallback.uncommitted,
  };
}

function candidateIdentity(value) {
  return value.candidate && typeof value.candidate === 'object' ? value.candidate : value;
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

function attachmentFields(value, key) {
  if (key === 'requirements') return requirementFields(value);
  const fields = Object.entries(value);
  return sourceInventory(value, key) ? fields.filter(([field]) => field !== 'files') : fields;
}

function sourceInventory(value, key) {
  return (
    key === 'css_analytics' ||
    (key === 'prePush' && value.audit) ||
    [value.baseline, value.comparison].some((report) => report?.audit)
  );
}

function requirementFields(value) {
  const { result, evidence } = value;
  if (!result?.candidate) return Object.entries(value);
  if (![result.evidence, evidence].every(Array.isArray)) return Object.entries(value);
  const replay = new Set(result.evidence.filter((file) => file?.path).map(proofKey));
  const originals = evidence.filter(Boolean).filter((file) => !replay.has(proofKey(file)));
  return Object.entries({ ...value, evidence: originals });
}

function readJson(body, path) {
  if (extname(path) !== '.json') return;
  try {
    return JSON.parse(body);
  } catch {
    // JSON evidence can also be retained as raw output.
  }
}

function saveAttachment(directory, source, body, sha256, layoutRoot) {
  if (dirname(source) === directory) return basename(source);
  const path = attachmentPath(source, sha256, layoutRoot);
  const target = join(directory, path);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const root = realpathSync(directory);
  requireThat(within(root, realpathSync(dirname(target))), 'The archive path is outside the evidence directory.');
  if (!existsSync(target)) writeFileSync(target, body, { mode: 0o600, flag: 'wx' });
  requireThat(digest(regularFile(target, [root])) === sha256, 'The archived attachment hash changed.');
  return path;
}

function attachmentPath(source, sha256, layoutRoot) {
  if (layoutRoot && within(layoutRoot, source)) return relative(layoutRoot, source);
  const extension = /^\.[\w-]{1,10}$/.test(extname(source)) ? extname(source) : '';
  return sha256 + extension;
}

function replayMismatch(expected, observed) {
  return expected.revision !== observed.revision || expected.tree !== observed.tree;
}

function requiredBrowserOutput({ output, preferOutput }, sha256) {
  if (preferOutput && !digestPattern.test(sha256)) return output;
}

function attachmentEntry(root, { path, sha256 }, context) {
  const { expected, parent } = context;
  const source = resolve(requiredBrowserOutput(context, sha256) || (parent ? dirname(parent) : root), path);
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
  const { checkout = storage.checkout } = context;
  const sources = [{ source: entry.source, roots }];
  if (!relativeReference(reference) || requiredBrowserOutput(context, entry.sha256)) return sources;
  addBrowserSource(sources, context, reference, roots);
  const workSource = checkoutSource(checkout, roots, entry, checkoutScope(entry, context, key));
  if (workSource) sources.push(workSource);
  return sources;
}

function addBrowserSource(sources, { output, preferOutput }, reference, roots) {
  if (!output) return;
  const browser = { source: resolve(output, reference), roots };
  if (preferOutput) sources.unshift(browser);
  else sources.push(browser);
}

function checkoutScope(entry, { workProof }, key) {
  if (digestPattern.test(entry.sha256)) return [];
  if ([workProof, proofFields.has(key), entry.sha256 === undefined].every(Boolean)) return ['.issues', 'evidence'];
}

function checkoutSource(checkout, roots, { reference }, scope) {
  if (![checkout, scope].every(Boolean)) return;
  const canonical = availableCheckout(checkout);
  if (!canonical) return;
  const boundary = join(canonical, ...scope);
  const source = resolve(canonical, reference);
  if ([within(boundary, source), roots.some((root) => within(root, boundary))].every(Boolean))
    return { source: resolve(checkout, reference), roots: [boundary] };
}

function attachmentGap(entry, { source, reason, actualSha256 }) {
  return { ...entry, ...(actualSha256 && { source }), reason, actualSha256 };
}

function retainAttachment(directory, entry, found, layoutRoot) {
  const { source, body, actualSha256: sha256 } = found;
  return { ...entry, source, sha256, path: saveAttachment(directory, source, body, sha256, layoutRoot) };
}

function browserResult(data, key) {
  return data?.candidate?.revision && (key === 'results' || key === 'artifacts');
}

function recordResultMismatch(gaps, entry, data, key) {
  if (!browserResult(data, key)) return;
  const observed = identity(data, entry);
  if (replayMismatch(entry, observed)) gaps.push({ ...entry, reason: 'different-candidate', observed });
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

function archiveAttachments(root, checkout, directory, record, options = {}) {
  const { parent, output, workProof = false, layoutRoot } = options;
  const checkoutRoot = availableCheckout(checkout);
  const roots = layoutRoot
    ? [realpathSync(layoutRoot)]
    : [realpathSync(join(root, '.issues')), checkoutRoot].filter(Boolean);
  const storage = { root, roots, checkout: checkoutRoot };
  const attachments = [];
  const gaps = [];
  const visited = new Set();
  const indexedPaths = options.browserCandidate ? new Set() : undefined;
  const workProofs = savedWorkProofs(record);
  const base = identity(record.testedIssueCandidate ?? record, {});
  function alreadyCollected(entry, context, key) {
    if (key === 'files' && indexedPaths?.has(entry.source)) return true;
    const id = JSON.stringify([entry, key === 'results', context.output, context.preferOutput]);
    if (visited.has(id)) return true;
    visited.add(id);
    return false;
  }
  function collect(reference, context, key) {
    const entry = attachmentEntry(root, reference, context);
    if (alreadyCollected(entry, context, key)) return;
    const found = attachmentBytes(storage, entry, context, key);
    if (!found.body) {
      gaps.push(attachmentGap(entry, found));
      return;
    }
    const data = readJson(found.body, found.source);
    recordResultMismatch(gaps, entry, data, key);
    const expected = attachmentRevision(data, key, context.expected);
    save({ ...entry, ...expected }, found);
    const next = nestedContext(context, expected, found.source, data, workProofs.has(proofKey(reference)));
    visitAttachment(reference, data, context, next);
  }
  function visitAttachment(reference, data, context, next) {
    if (reference.attachmentIndex) return collect(reference.attachmentIndex, context, 'attachmentIndex');
    if (!reference.archived) visitAttachmentData(data ?? {}, next);
  }
  function visitAttachmentData(data = {}, next) {
    if (data.attachmentIndex) return collect(data.attachmentIndex, next, 'attachmentIndex');
    if (['proof-attachments', 'close-delivery'].includes(data.kind)) return importArchive(data, next);
    visit(data, next);
  }
  function importArchive({ attachments = [], gaps: archivedGaps = [] }, context) {
    for (const attachment of attachments) importAttachment(attachment, context);
    gaps.push(...archivedGaps);
  }
  function importAttachment({ path, sha256, ...original }, context) {
    const entry = attachmentEntry(root, { path, sha256 }, context);
    indexedPaths?.add(entry.source);
    const { source = entry.source } = original;
    const observed = identity(original, entry);
    if (options.browserCandidate && replayMismatch(entry, observed)) {
      gaps.push({ ...entry, source, reason: 'different-candidate', observed });
      return;
    }
    const found = attachmentBytes(storage, entry, context);
    if (found.body) save(entry, found, original);
    else gaps.push(attachmentGap({ ...entry, ...original }, { ...found, source }));
  }
  function save(entry, found, original = {}) {
    try {
      const copy = retainAttachment(directory, entry, found, layoutRoot);
      attachments.push({ ...copy, ...original, path: copy.path, sha256: copy.sha256 });
    } catch (error) {
      gaps.push(attachmentGap({ ...entry, ...original }, { reason: sourceFailure(error) }));
    }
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
    const child = childContext(value, context, key);
    const digests = referenceDigests(value);
    for (const [field, item] of attachmentFields(value, key)) visit(item, child, field, digests[field]);
  }
  visit({ ...record, proofRevisions: undefined }, { expected: base, parent, output, workProof });
  const unique = new Map(attachments.map((entry) => [archivedAttachmentKey(entry), entry]));
  return { attachments: [...unique.values()], gaps };
}

function nestedContext(context, expected, parent, data, workProof) {
  return {
    ...context,
    expected,
    parent,
    output: browserOutput(data, context.output),
    preferOutput: false,
    workProof: context.workProof || workProof,
  };
}

function childContext(value, context, key) {
  const child = { ...context, ...embeddedOutput(value, key), expected: identity(value, context.expected) };
  if (context.workProof || key === 'attempts') child.checkout = value.checkout ?? context.checkout;
  return child;
}

function attachmentRevision(data, key, expected) {
  if (browserResult(data, key)) return identity(data, expected);
  return expected;
}

export function retainProofAttachments(root, checkout, directory, index, proof, options) {
  const { attachments, gaps } = archiveAttachments(root, checkout, directory, proof, options);
  if (!attachments.length && !gaps.length) return;
  recordAttachments(checkout, directory, attachments);
  return writeAttachmentIndex(directory, index, attachments, gaps);
}

function recordAttachments(checkout, directory, attachments) {
  if (checkout)
    recordOutputs(
      checkout,
      attachments.map(({ source, path, sha256 }) => ({ path: source, retained: join(directory, path), sha256 }))
    );
}

function uniqueGaps(gaps) {
  const seen = new Set();
  return gaps.filter((gap) => {
    const key = JSON.stringify(gap, (_, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((field) => [field, value[field]])
      );
    });
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function writeAttachmentIndex(directory, index, attachments, gaps) {
  const path = join(directory, index);
  writeJson(path, { kind: 'proof-attachments', version: 1, attachments, gaps: uniqueGaps(gaps) });
  return { path, sha256: digest(readFileSync(path)), label: 'Retained proof attachments' };
}

function browserInventory({ candidate, attachmentIndex, files }) {
  if (attachmentIndex?.path) return { candidate, attachmentIndex };
  if ([candidate, Array.isArray(files)].every(Boolean)) return { candidate, files: indexFirst(files) };
}

function indexFirst(files) {
  const index = files.find(
    (file) => file && basename(referenceOf(file, 'files')?.path ?? '') === 'browser-attachments.json'
  );
  return index ? [index, ...files.filter((file) => file !== index)] : files;
}

export function retainBrowserResultAttachments(result, original, checkout) {
  const inventory = browserInventory(readJson(readFileSync(result.path), result.path) ?? {});
  if (!inventory) return [];
  const directory = dirname(result.path);
  const { attachments, gaps } = archiveAttachments(undefined, undefined, directory, inventory, {
    parent: original,
    layoutRoot: dirname(original),
    browserCandidate: inventory.candidate,
  });
  if (attachments.length + gaps.length === 0) return [];
  recordAttachments(checkout, directory, attachments);
  result.attachmentIndex = writeAttachmentIndex(
    directory,
    basename(result.path) + '-attachments.json',
    attachments,
    gaps
  );
  return attachments.map(({ path, sha256 }) => ({ path: join(directory, path), sha256, archived: true }));
}

function embeddedOutput(value, key) {
  if (value.candidate && typeof value.output === 'string') return { output: value.output, preferOutput: key !== '' };
}

function browserOutput(data, fallback) {
  return typeof data?.output === 'string' ? data.output : fallback;
}

function changedRepositoryPath(file) {
  return typeof file === 'string' && !isAbsolute(file) && !file.split('/').includes('..');
}

export function withPullRequestFiles(record) {
  const { files, ...rest } = record;
  if (![Number.isSafeInteger(record.number), record.mergeCommit, Array.isArray(files)].every(Boolean)) return record;
  if (!files.every(changedRepositoryPath)) return record;
  return { ...rest, changedFiles: files };
}

export function retainCloseDeliveryRecord(root, directory, artifact, closure) {
  const original = artifact.deliveryRecord;
  const { browserCandidateGap, proofRevisions, ...record } = JSON.parse(
    readFileSync(retainedEvidencePath(root, original.path, original.sha256))
  );
  const childProof = artifact.groupProof;
  const snapshot = {
    ...withPullRequestFiles(record),
    childProof,
    closure: recordedClosure(closure, record.autoCloseOptIn),
  };
  const { attachments, gaps } = archiveAttachments(root, artifact.checkout, directory, snapshot);
  const path = join(directory, 'merged-delivery.json');
  writeJson(path, {
    ...snapshot,
    kind: 'close-delivery',
    version: 1,
    attachments,
    proofRevisions: savedProofRevisions(childProof, proofRevisions),
    gaps: uniqueGaps([...gaps, ...[browserCandidateGap].filter(Boolean)]),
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

function savedProofRevisions({ proofRevisions, proofDecision } = {}, fallback) {
  const revisions = proofRevisions ?? fallback;
  return revisions && { ...revisions, exception: proofDecision };
}

function deliveredReplays({ children = [], requirements = [] }) {
  const results = requirements.map(({ result }) => result).filter((result) => result?.authorizationId);
  return [...results, ...children.flatMap(deliveredReplays)];
}

function sameDelivery({ commit, tree } = {}, observed = {}) {
  return [commit, tree, commit === observed.commit, tree === observed.tree].every(Boolean);
}

export function exportCloseReplayAttachments(
  root,
  directory,
  { attachments: prior = [], gaps: priorGaps = [], ...record },
  groupProof
) {
  if (!sameDelivery(record.delivered, groupProof?.delivered)) return;
  const replays = deliveredReplays(groupProof);
  if (!replays.length) return;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const { attachments, gaps } = archiveAttachments(root, null, directory, { replays });
  const copied = new Map([...prior, ...attachments].map((entry) => [archivedAttachmentKey(entry), entry]));
  return {
    ...record,
    childProof: groupProof,
    attachments: [...copied.values()],
    gaps: uniqueGaps([...priorGaps, ...gaps]),
    proofRevisions: savedProofRevisions(groupProof, record.proofRevisions),
  };
}

export function archivedAttachmentKey({ source, sha256 }) {
  return JSON.stringify([source, sha256]);
}

function recordedClosure(closure = {}, autoCloseOptIn) {
  return { ...closure, ...closeDecisionAttribution(closure.source ?? 'manual'), autoCloseOptIn };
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

export function closeRecordAttachmentReader(directory, record, root = directory) {
  const sources = new Map((record.attachments ?? []).map((entry) => [entry.sha256, entry]));
  return (file = {}) => {
    const entry = sources.get(file.sha256);
    if (!entry) return archivedGap(record.gaps, file.path);
    const { body, reason } = sourceBytes(root, [directory], resolve(directory, entry.path), entry.sha256);
    return body ? { status: 'verified', bytes: body } : { status: reason };
  };
}

function archivedGap(gaps = [], path) {
  const match = gaps.find(({ source }) => source === path) ?? {};
  return { status: match.reason ?? 'missing' };
}
