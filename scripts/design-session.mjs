import { previewTools } from './preview-tools.mjs';
import { publicDesignVersion } from './design-approval.mjs';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { buildDesignPreview } from './design-preview.mjs';

function diagnostic(value) {
  return String(value)
    .split('\n')[0]
    .replace(/(?:https?:\/\/|\/)[^\s]+/g, '[location]')
    .slice(0, 500);
}

function version(history, id) {
  const entry = history.versions.find((item) => item.id === id);
  if (!entry) throw Error('Choose a saved prototype version.');
  return entry;
}

function reviewable(entry) {
  return entry.html && !entry.discarded && entry.status !== 'failed';
}

function setReviewed(history, ids) {
  history.reviewed = ids;
  for (const entry of history.versions.filter(reviewable)) {
    const selected = ids.includes(entry.id);
    Object.assign(
      entry,
      selected ? { status: 'running', progress: 'Restored' } : { status: 'suspended', progress: 'Suspended' }
    );
  }
}

function hasSelection(capture) {
  return Boolean(capture?.members?.length);
}

function refinementCapture(previous, input) {
  return [input.capture, previous].find(hasSelection) ?? input.capture ?? previous;
}

function versionContent(previous = {}, input) {
  return {
    instructions: input.instructions || previous.instructions,
    capture: refinementCapture(previous.capture, input),
    design: input.design ?? previous.design,
    edits: input.edits ?? previous.edits,
  };
}

function basis(input, previous = {}) {
  if (input.command === 'update') return { ...previous.source, revision: input.source?.revision };
  return previous.source || input.source;
}

function captureMatches(capture, source) {
  if (!capture || capture.revision !== source.revision) return false;
  return URL.canParse(capture.url) && new URL(capture.url).pathname === source.page;
}

function componentNames(capture) {
  return new Set(
    (capture?.elements || []).map((item) => [item.component, item.role, item.label].filter(Boolean).join(' · '))
  );
}

function visualDifferences(oldCapture, newCapture) {
  if (!newCapture) return ['Current screen state unavailable. The updated preview uses isolated fallback data.'];
  const before = componentNames(oldCapture),
    after = componentNames(newCapture);
  const removed = [...before.difference(after)].map((name) => 'Removed: ' + name);
  const added = [...after.difference(before)].map((name) => 'Added: ' + name);
  return [...removed, ...added];
}

function revisionUpdate(input, previous, source) {
  if (input.command !== 'update') return {};
  if (!previous) throw Error('Choose a prototype version to update.');
  const capture = captureMatches(input.capture, source) ? input.capture : null;
  return {
    capture,
    differences: visualDifferences(previous.capture, capture),
    conflict:
      'Updating ' +
      previous.source.revision +
      ' to ' +
      source.revision +
      ' on ' +
      source.page +
      '. Review the saved versions side by side.',
  };
}
function newVersion(history, input) {
  const parents = (input.ids || []).map((id) => version(history, id));
  const previous = parents.at(-1);
  const source = basis(input, previous);
  if (!source?.page) throw Error('A submitted screen is required.');
  const entry = {
    id: randomUUID(),
    clientId: input.clientId,
    parents: parents.map((item) => item.id),
    source,
    ...versionContent(previous, input),
    ...revisionUpdate(input, previous, source),
    runtimeRepair: input.command === 'runtime-repair',
    status: 'queued',
    diagnostics: [],
    progress: 'Queued',
  };
  history.versions.push(entry);
  return entry;
}

function suspensionTargets(history, command, ids) {
  if (!['discard', 'cancel'].includes(command)) throw Error('Unknown prototype command.');
  return ids.map((id) => version(history, id));
}
function confirmedDiscard({ versions, approvals = [] }, { ids = [], confirmVersionId }) {
  const entry = version({ versions }, ids[0]);
  if (![confirmVersionId === entry.id, entry.discarded].every(Boolean))
    throw Error('Confirm deletion of this discarded experiment.');
  if (approvals.some((a) => a.versionId === entry.id)) throw Error('Approved versions must be retained.');
  return entry;
}
export class DesignSessions {
  constructor(
    discuss,
    conversations,
    build = buildDesignPreview,
    concurrency = process.env.TIMEY_DESIGN_CONCURRENCY ?? 2
  ) {
    this.discuss = discuss;
    this.build = build;
    this.conversations = conversations;
    this.concurrency = Number(concurrency);
    if (!Number.isSafeInteger(this.concurrency) || this.concurrency < 1) throw Error('Invalid design concurrency.');
    this.generating = new Set();
    this.queue = Promise.resolve();
    this.pending = new Map();
  }

  change(id, fn) {
    return this.discuss.change(id, (session) => {
      session.design ||= { versions: [], creator: session.creator };
      fn(session.design);
    });
  }

  allocate(id, input) {
    if (!input.clientId) throw Error('A prototype request ID is required.');
    let entry;
    this.change(id, (history) => {
      if (history.deletedExperiments?.some((item) => item.clientId === input.clientId)) return;
      if (!history.versions.some((item) => item.clientId === input.clientId)) entry = newVersion(history, input);
    });
    return entry;
  }

  create(id, input) {
    const entry = this.allocate(id, input);
    if (!entry) return;
    if (this.discuss.read(id).design.stoppedRequests?.includes(input.submissionId || input.clientId)) {
      this.change(id, (history) => this.suspend(id, version(history, entry.id), 'cancel'));
      return;
    }
    this.pending.set(id + '/' + entry.id, new AbortController());
    this.enqueue(id, entry, input.submissionId);
  }

  enqueue(id, entry, submissionId) {
    const key = id + '/' + (submissionId || entry.id);
    if (this.batch?.key === key) {
      this.batch.entries.push(entry);
      return;
    }
    const batch = { key, entries: [entry] };
    this.batch = batch;
    this.queue = this.queue.then(() => {
      if (this.batch === batch) this.batch = null;
      const count = Math.min(batch.entries.length, this.concurrency);
      return Promise.all(Array.from({ length: count }, () => this.runBatch(id, batch.entries)));
    });
  }

  async runBatch(id, entries) {
    while (entries.length) {
      const entry = entries.shift();
      const key = id + '/' + entry.id;
      this.generating.add(key);
      try {
        await this.generate(id, entry);
      } catch (error) {
        console.error('Prototype build failed', diagnostic(error.message));
      } finally {
        this.generating.delete(key);
        this.pending.delete(key);
      }
    }
  }

  update(id, entry, fields) {
    this.change(id, (history) => {
      const saved = version(history, entry.id);
      if (this.pending.has(id + '/' + entry.id)) Object.assign(saved, fields);
    });
  }

  async generate(id, entry) {
    const diagnostics = [];
    const onProgress = (progress) => this.update(id, entry, { progress: String(progress) });
    for (const attempt of ['Generating', 'Repairing']) {
      if (!this.pending.has(id + '/' + entry.id)) return;
      this.update(id, entry, { status: 'generating', progress: attempt, diagnostics });
      try {
        const result = await this.buildVersion(id, entry, attempt, onProgress);
        this.finished(id, entry, result, diagnostics);
        return;
      } catch (error) {
        diagnostics.push(diagnostic(error.message));
      }
    }
    this.update(id, entry, { status: 'failed', progress: 'Repair failed', diagnostics });
  }

  finished(id, entry, result, diagnostics) {
    if (!this.pending.has(id + '/' + entry.id)) return;
    this.suspendInactive(id);
    this.update(id, entry, {
      ...result,
      diagnostics: diagnostics.concat(result.diagnostics),
      status: 'running',
      progress: 'Ready',
    });
  }

  async buildVersion(id, entry, attempt, onProgress) {
    const folder = join(this.discuss.directory, id, 'versions', entry.id);
    const { signal } = this.pending.get(id + '/' + entry.id);
    await mkdir(folder, { recursive: true });
    signal.throwIfAborted();
    return this.build({
      signal,
      projectRoot: this.discuss.service.root,
      workspaceDir: join(folder, attempt),
      revision: entry.source.revision,
      capture: entry.capture,
      design: entry.design,
      edits: entry.edits,
      repair: entry.runtimeRepair,
      onProgress,
      records: entry.capture?.records || [],
    });
  }

  runtimeError(id, input) {
    const failed = version(this.discuss.read(id).design, input.ids[0]);
    if (failed.status === 'failed') return;
    this.change(id, (history) => {
      const item = version(history, failed.id);
      item.status = 'failed';
      item.progress = 'Runtime error';
      item.diagnostics.push(diagnostic(input.diagnostic || 'Preview execution failed'));
    });
    if (!failed.runtimeRepair)
      this.create(id, { ...input, command: 'runtime-repair', clientId: failed.id + '-repair' });
  }

  suspendInactive(id) {
    const siblings = this.conversations(id);
    for (const session of siblings) {
      if (!session.design) continue;
      this.change(session.id, (history) => setReviewed(history, history.reviewed || []));
    }
  }

  stopAll(id) {
    const sessions = this.conversations(id);
    for (const session of sessions) {
      const requests = [...session.queue.map((message) => message.id), session.activeMessageId].filter(Boolean);
      if (!session.design && !requests.length) continue;
      this.change(session.id, (history) => {
        history.stoppedRequests = [...new Set([...(history.stoppedRequests || []), ...requests])];
        history.reviewed = [];
        history.versions.forEach((item) => this.suspend(session.id, item, 'cancel'));
      });
    }
  }

  deleteExperiment(id, input) {
    this.change(id, (history) => {
      const entry = confirmedDiscard(history, input);
      if (this.generating.has(id + '/' + entry.id))
        throw Error('Wait for this build to finish before deleting the experiment.');
      rmSync(join(this.discuss.directory, id, 'versions', entry.id), { recursive: true, force: true });
      (history.deletedExperiments ||= []).push({ id: entry.id, clientId: entry.clientId, parents: entry.parents });
      history.versions = history.versions.filter((v) => v.id !== entry.id);
      history.reviewed = history.reviewed?.filter((versionId) => versionId !== entry.id);
    });
  }

  action(id, input) {
    const commands = new Map([
      [
        'edit',
        () => {
          const original = version(this.discuss.read(id).design, input.ids[0]);
          if (!reviewable(original)) throw Error('Open a ready version to edit.');
          this.create(id, {
            clientId: input.clientId,
            ids: [original.id],
            edits: input.edits,
            instructions: 'Edited · ' + original.instructions,
          });
        },
      ],
      ['delete-experiment', () => this.deleteExperiment(id, input)],
      ['stop-all', () => this.stopAll(id)],
      ['review', () => this.review(id, input.ids)],
      ['runtime-error', () => this.runtimeError(id, input)],
    ]);
    const command = commands.get(input.command);
    if (command) return command();
    if (['retry', 'create', 'update'].includes(input.command)) return this.create(id, input);
    const ids = input.ids || [];
    this.change(id, (history) => {
      const targets = suspensionTargets(history, input.command, ids);
      for (const item of targets) this.suspend(id, item, input.command);
    });
  }

  review(id, ids = []) {
    this.change(id, (history) => setReviewed(history, ids));
    this.suspendInactive(id);
  }

  suspend(id, item, command) {
    this.pending.get(id + '/' + item.id)?.abort();
    this.pending.delete(id + '/' + item.id);
    if (item.status !== 'failed') Object.assign(item, { status: 'suspended', progress: 'Suspended' });
    if (command === 'discard') item.discarded = true;
  }

  public(id, history) {
    if (!history) return;
    return {
      ...history,
      approvals: (history.approvals || []).map(({ version, impact, ...record }) => record),
      previousProposals: (history.previousProposals || [])
        .filter((p) => p.status === 'completed')
        .map(({ id, approvalId, status, items }) => ({
          id,
          approvalId,
          status,
          items: items
            .filter((i) => i.selected)
            .map(({ id, issueId, dependencyIssues, title, status }) => ({
              id,
              issueId,
              dependencyIssues,
              title,
              status,
            })),
        })),
      versions: history.versions.map(({ capture, design, ...entry }) => {
        if (['generating', 'queued'].includes(entry.status) && !this.pending.has(id + '/' + entry.id))
          return {
            ...entry,
            status: 'failed',
            diagnostics: [
              ...entry.diagnostics,
              'Factory restarted before generation completed. Retry to create a new version.',
            ],
          };
        const html = entry.edits
          ? entry.html
          : entry.html?.replace('</body>', () => '<script>(' + previewTools.toString() + ')({});</script></body>');
        return { ...entry, html, ...publicDesignVersion({ capture }) };
      }),
    };
  }
}
