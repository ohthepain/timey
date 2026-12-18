import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { advanceRelease } from '../factory-release-delivery.mjs';
import { previewRelease, releaseBranches } from '../factory-release-preview.mjs';
import { readJson, requireThat, writeJson } from './common.mjs';
import { groupReportMetadata } from './issue-group-metadata.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { ensureProjectStores } from './stores/runtime.mjs';
import { inputDigest } from './stores/coordination.mjs';

async function releaseCatalog(stores) {
  if (!stores) return;
  const [reports, batches] = await Promise.all([
    stores.listIssues(),
    stores.coordination.list('boss/targets/', ({ value }) => value.batches ?? []),
  ]);
  const delivered = new Map(
    batches
      .flat()
      .filter((batch) => batch.delivery)
      .map((batch) => [batch.issue, batch])
  );
  return reports.map(({ report, id, flow, number }) => ({
    ...groupReportMetadata(report),
    id,
    number,
    ...deliveryDetails(flow, delivered.get(id)),
  }));
}

function deliveryDetails(flow, batch) {
  if (batch)
    return {
      mergeCommit: batch.delivery.revision,
      prNumber: batch.delivery.pr,
      batchChildren: Object.keys(batch.included),
    };
  if (!flow) return {};
  return mergedDetails(mergedDelivery(flow) ?? {}, flow.bossContributions);
}

function mergedDetails(merge, children = []) {
  const { bossContributions = children } = merge;
  return {
    mergeCommit: merge.revision,
    prNumber: merge.pr,
    prUrl: merge.url,
    batchChildren: bossContributions.map(({ id }) => id),
  };
}

const runnable = ({ phase }) => !['blocked', 'verified'].includes(phase);

export function projectReleases(
  service,
  { advance = advanceRelease, preview: compare = previewRelease, branches = releaseBranches } = {}
) {
  const directory = join(service.root, '.issues', 'releases');
  const previews = new Map();
  let running = false;

  function readRecords() {
    if (!existsSync(directory)) return [];
    return readdirSync(directory)
      .filter((name) => name.endsWith('.json'))
      .map((name) => readJson(join(directory, name)))
      .sort((a, b) => b.date.localeCompare(a.date));
  }

  async function view(query) {
    const issue = query.get('issue');
    const records = readRecords();
    if (issue) return { records: records.filter((record) => record.issues.some(({ id }) => id === issue)) };
    if (query.has('history')) return { records };
    return { records, branches: await branches(service.root) };
  }

  async function comparison(input) {
    const records = readRecords();
    const { mode, source, destination, bump, candidateId } = input;
    const candidate = records.find(({ id }) => id === candidateId);
    const catalog = await releaseCatalog(service.projectStores);
    return compare({
      root: service.root,
      mode,
      source,
      destination,
      bump,
      candidate,
      records,
      catalog,
    });
  }

  async function preview(input) {
    const result = await comparison(input);
    const token = randomUUID();
    previews.set(token, { input, digest: inputDigest(result) });
    if (previews.size > 256) previews.delete(previews.keys().next().value);
    return { ...result, token };
  }

  async function confirm({ token }, factoryUrl) {
    service.ownServer();
    const prior = readRecords().find(({ id }) => id === token);
    if (prior) return prior;
    const saved = previews.get(token);
    requireThat(saved, 'Preview the release again before confirming.');
    const result = await comparison(saved.input);
    const records = readRecords();
    const repeated = records.find(({ id }) => id === token);
    if (repeated) return repeated;
    requireThat(inputDigest(result) === saved.digest, 'The release comparison changed. Review a new preview.');
    requireThat(
      !records.some(({ version }) => version === result.version),
      'This version already has a release record.'
    );
    requireThat(
      !records.some((record) => runnable(record) && record.destination === result.destination),
      'A release is already delivering to this branch.'
    );
    const date = new Date().toISOString();
    const record = { ...result, id: token, date, factoryUrl, events: [] };
    mkdirSync(directory, { recursive: true });
    save(record, { phase: 'confirmed', message: 'Release confirmed.' });
    previews.delete(token);
    return record;
  }

  function save(record, patch) {
    if (Object.entries(patch).every(([key, value]) => isDeepStrictEqual(record[key], value))) return;
    const next = { ...record, ...patch };
    if (patch.phase === 'blocked') next.resumePhase = record.phase;
    if (!isDeepStrictEqual([next.message, next.phase], [record.message, record.phase])) {
      next.events = [...record.events, { at: new Date().toISOString(), phase: next.phase, message: next.message }];
    }
    writeJson(join(directory, record.id + '.json'), next);
    Object.assign(record, next);
  }

  function retry({ id }) {
    service.ownServer();
    const records = readRecords();
    const record = records.find((item) => item.id === id);
    requireThat(record?.phase === 'blocked', 'Select a blocked release to retry.');
    requireThat(
      !records.some((item) => runnable(item) && item.destination === record.destination),
      'Another release is delivering to this branch.'
    );
    save(record, {
      phase: record.resumePhase,
      repairCondition: null,
      readRetries: 0,
      message: 'Retrying the confirmed release.',
    });
    return record;
  }

  async function needsApproval({ id, checkId }) {
    const stores = service.projectStores ?? (await ensureProjectStores(service));
    const { report } = await stores.readIssue(id);
    const checks = groupReportMetadata(report).human_checks ?? [];
    return !checks.some((item) => item.id === checkId && item.status === 'passed');
  }

  async function awaitIssueApprovals(record) {
    for (const approval of record.pendingIssueApprovals ?? []) {
      if (await needsApproval(approval)) {
        save(record, { message: 'Waiting for issue approval: ' + approval.instructions });
        return true;
      }
    }
    return false;
  }

  async function advanceConfirmed(record) {
    service.ownServer();
    service.serverControl?.allow('/api/releases/confirm');
    try {
      if (record.phase === 'confirmed' && (await awaitIssueApprovals(record))) return;
      await advance({ root: service.root, record, save: (patch) => save(record, patch) });
    } catch (error) {
      save(record, { phase: 'blocked', message: error.message });
    }
  }

  async function tick() {
    if (running || service.reviewMode === 'preview') return;
    running = true;
    try {
      for (const record of readRecords().filter(runnable)) await advanceConfirmed(record);
    } finally {
      running = false;
    }
  }
  return {
    view,
    preview,
    confirm,
    retry,
    tick,
    get running() {
      return running;
    },
  };
}
