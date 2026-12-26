import { isDeepStrictEqual } from 'node:util';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { assertStoreState } from './coordination.mjs';
import { openGitRecords } from './providers/git.mjs';
import { parseIssueRegistry } from '../issue-numbers.mjs';
import { git, readJson, requireThat } from '../common.mjs';
import { readDocument } from '../folder-document.mjs';
import { readIssueFolderSettings } from '../issue-folder-settings.mjs';
import { queueMetadataPath, sharedIssueQueueConfig } from '../shared-issue-config.mjs';
import { issueFiles, readQueueBlob } from '../shared-issue-sync.mjs';
import { requireProfile, resolveStoreConnection } from './config.mjs';
import { groupReportMetadata } from '../issue-group-metadata.mjs';
import { validateCatalog, validateGroups } from './profile-activation.mjs';

function pendingReceipt(path, name, directory) {
  if (directory !== 'shared-queue') return true;
  if (name === 'target-files.json') return false;
  if (!name.endsWith('.json')) return true;
  return readJson(join(path, name)).status !== 'published';
}
function checkReceipts(root, directory, action) {
  const path = join(root, '.issues', directory);
  if (!existsSync(path)) return;
  for (const name of readdirSync(path).filter((name) => /\.(json|lock)$/.test(name))) {
    if (!pendingReceipt(path, name, directory)) continue;
    throw Error(
      `Reconcile the pending ${action} in .issues/${directory}/${name} on its owning runner. Confirm the report landed before releasing any claim.`
    );
  }
}

function checkFolders(root, config, selectedStores) {
  const folders = readIssueFolderSettings(root, { includeBroken: true, includeCopies: true });
  for (const directory of [root, ...folders.map((f) => f.directory)]) {
    const doc = readDocument(directory);
    const selected = doc.data?.storage_profile;
    if ([undefined, 'default'].includes(selected)) continue;
    const profile = config.profiles.find((p) => !p.retired && p.id === selected);
    requireThat(
      profile,
      `Repair ${relative(root, doc.path)} by selecting an active storage profile before upgrading the Git queue.`
    );
    selectedStores.add(profile.issueStore);
    selectedStores.add(profile.artifactStore);
  }
}

function checkConnection(root, store) {
  const connection = resolveStoreConnection(root, store);
  if (store.kind === 'postgres')
    requireThat(
      /^postgres(?:ql)?:\/\//.test(connection.connectionString),
      `Configure ${store.urlEnv} with a dedicated Factory database URL for ${store.id}.`
    );
  if (store.kind === 's3')
    requireThat(connection.bucket, `Configure ${store.bucketEnv} for ${store.id} before activating Git storage.`);
  if (['s3', 'dynamodb'].includes(store.kind))
    requireThat(connection.region, `Configure ${store.regionEnv} for ${store.id} before activating Git storage.`);
}

export async function checkGitCheckout(root, config) {
  sharedIssueQueueConfig(root);
  const tracked = git(root, 'ls-files', '-z', '--', '.issues/').split('\0');
  const committed = git(root, 'ls-tree', '-rz', '--name-only', 'HEAD', '--', '.issues/').split('\0');
  const conflict = [...tracked, ...committed].find(queueMetadataPath);
  assertStoreState(
    !conflict,
    'STORE_IMPORT_CONFLICT',
    `Verify ${conflict} against the dedicated queue, run scripts/detach-issue-reports.mjs with the verified ref and commit the cutover before starting writers.`
  );
  checkReceipts(root, 'shared-issue-claims', 'claim');
  checkReceipts(root, 'shared-publication', 'publication');
  checkReceipts(root, 'shared-queue', 'publication');
  const profile = requireProfile(config, config.profileDefault);
  const selected = new Set([profile.issueStore, profile.artifactStore, config.artifacts]);
  checkFolders(root, config, selected);
  selected.delete(config.coordination);
  for (const store of config.stores.filter((store) => selected.has(store.id))) {
    if (store.kind === 'git') await checkGitDestination(root, config.projectId, store);
    else checkConnection(root, store);
  }
}

function checkVersions(bootstrap, profiles) {
  requireThat(
    !profiles || profiles.version === 2,
    'Stop incompatible runners and upgrade Factory to the shared storage profile version before writing.'
  );
  requireThat(
    !bootstrap || (bootstrap.version === 1 && ['pending', 'confirmed'].includes(bootstrap.status)),
    'Stop older runners and reconcile the Git bootstrap version before writing.'
  );
}
function checkPendingRunner(bootstrap, root) {
  if (bootstrap?.status === 'pending') {
    const path = join(root, '.issues/store-runtime/runner.json');
    requireThat(
      existsSync(path) && readJson(path).id === bootstrap.runnerId,
      'Resume the pending Git import on its original runner before activating another runner.'
    );
  }
}
async function readValue(records, key) {
  return (await records.get(key))?.value;
}
async function checkClaims(records) {
  const [claim] = await records.list('claims/');
  if (claim) throw Error(`Reconcile ${claim.key} on the owning runner before upgrading storage profiles.`);
}
export async function checkRunner(project, root, config) {
  const records = project.records;
  const bootstrap = await readValue(records, 'project/bootstrap');
  const profiles = await readValue(records, 'project/storage-profiles');
  checkVersions(bootstrap, profiles);
  checkPendingRunner(bootstrap, root);
  const confirmed = bootstrap?.status === 'confirmed';
  if (!(profiles && confirmed)) await checkUpgrade(project, config, confirmed);
  return confirmed;
}

function queueIdentity(name, report, id) {
  requireThat(
    groupReportMetadata(report)?.id === id,
    `Reconcile the queue report identity in ${name} before importing.`
  );
}
function seedReport(root, revision, name, number) {
  const path = join(root, '.issues', name);
  const id = name.split('/').at(-1).slice(0, -3);
  const flowPath = join(root, '.issues/flows', id, 'flow.json');
  const flowBytes = existsSync(flowPath) ? readFileSync(flowPath, 'utf8') : null;
  const report = readQueueBlob(root, revision, name);
  queueIdentity(name, report, id);
  requireThat(
    Number.isSafeInteger(number),
    `Restore the original issue number for ${id} on the queue before importing.`
  );
  return {
    id,
    number,
    location: name.startsWith('closed/') ? 'closed' : 'open',
    report,
    path,
    flowPath,
    flowBytes,
    flow: flowBytes ? JSON.parse(flowBytes) : null,
    remoteOnly: true,
  };
}

export function queueReports(root, revision, local) {
  if (!revision) return null;
  const files = issueFiles(root, revision);
  if (!files.size) return null;
  const numbers = queueNumbers(root, revision, files);
  const reports = local.filter((r) => !['open', 'closed'].includes(r.location));
  const byId = new Map(local.map((r) => [r.id, r]));
  const seen = new Set();
  for (const name of files.keys()) {
    const id = name.split('/').at(-1).slice(0, -3);
    requireThat(!seen.has(id), `Reconcile duplicate reports for ${id} on the queue before importing.`);
    seen.add(id);
    const remote = seedReport(root, revision, name, numbers[id]);
    const current = byId.get(id);
    reports.push(mergeReport(current, remote));
    byId.delete(id);
  }
  requireThat(
    ![...byId.values()].some((r) => ['open', 'closed'].includes(r.location)),
    'Publish or reconcile local reports missing from the queue before importing.'
  );
  return reports;
}

export function checkImportGroups(reports, profile) {
  const homes = reports.map((r) => ({ ...r, storeId: profile.issueStore, artifactStoreId: profile.artifactStore }));
  validateGroups(homes, profile.artifactStore);
}

function queueNumbers(root, revision, files) {
  const registry = 'issue-numbers.json';
  requireThat(
    files.delete(registry),
    'Restore the verified issue-numbers.json registry on the Git queue before importing.'
  );
  const raw = readQueueBlob(root, revision, registry);
  const parsed = parseIssueRegistry(raw);
  const numbers = parsed.issues;
  const path = join(root, '.issues', registry);
  requireThat(
    !existsSync(path) || isDeepStrictEqual(parseIssueRegistry(readFileSync(path, 'utf8')), parsed),
    'Reconcile local and queue issue-numbers.json before importing. Preserve all reserved numbers.'
  );
  const assigned = Object.values(numbers);
  requireThat(
    assigned.every((number) => number < parsed.next),
    'Restore the next issue number above all reserved numbers on the queue before importing.'
  );
  return numbers;
}

function mergeReport(current, remote) {
  if (!current) return remote;
  requireThat(
    current.path === remote.path && current.report === remote.report,
    `Reconcile local report ${remote.id} and its location with the verified queue before importing.`
  );
  return { ...current, number: remote.number };
}

async function checkUpgrade(project, config, confirmed) {
  await checkClaims(project.records);
  validateCatalog(config, await project.records.list('catalog/'), config.artifacts);
  if (confirmed) validateGroups(await project.listIssues(), config.artifacts);
}

async function checkGitDestination(root, projectId, store) {
  const records = await openGitRecords(store, { root, projectId });
  try {
    await records.get('project/bootstrap');
  } finally {
    records.close();
  }
}

export async function checkGitMove(project, config, destination, operationId) {
  if (destination.kind !== 'git' || destination.id === config.coordination) return;
  await checkGitCheckout(project.root, config);
  await checkClaims(project.records);
  const target = project.recordStores.get(destination.id);
  requireThat(target, 'Refresh the configured Git destination before moving Coordination.');
  await target.transaction(async () => {
    await checkClaims(target);
    const marker = await readValue(target, 'project/bootstrap');
    const profiles = await readValue(target, 'project/storage-profiles');
    checkVersions(marker, profiles);
    const prior = await readValue(project.records, 'operations/' + encodeURIComponent(operationId));
    if (!prior)
      requireThat(
        !marker && !profiles,
        'Reconcile existing Coordination records on the Git destination or choose an empty store before moving.'
      );
  });
}
