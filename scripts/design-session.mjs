import { randomUUID } from 'node:crypto';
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

function versionContent(previous = {}, input) {
  return {
    instructions: input.instructions || previous.instructions,
    capture: input.capture ?? previous.capture,
    design: input.design ?? previous.design,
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
export class DesignSessions {
  constructor(discuss, conversations, build = buildDesignPreview) {
    this.discuss = discuss;
    this.build = build;
    this.conversations = conversations;
    this.queue = Promise.resolve();
    this.pending = new Set();
  }

  change(id, fn) {
    return this.discuss.change(id, (session) => {
      session.design ||= { versions: [] };
      fn(session.design);
    });
  }

  create(id, input) {
    if (!input.clientId) throw Error('A prototype request ID is required.');
    let entry;
    this.change(id, (history) => {
      if (!history.versions.some((item) => item.clientId === input.clientId)) entry = newVersion(history, input);
    });
    if (!entry) return;
    if (this.discuss.read(id).design.stoppedRequests?.includes(input.clientId)) {
      this.change(id, (history) => this.suspend(id, version(history, entry.id), 'cancel'));
      return;
    }
    this.pending.add(id + '/' + entry.id);
    this.queue = this.queue
      .then(() => this.generate(id, entry))
      .finally(() => this.pending.delete(id + '/' + entry.id))
      .catch(() => {});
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
    await mkdir(folder, { recursive: true });
    return this.build({
      projectRoot: this.discuss.service.root,
      workspaceDir: join(folder, attempt),
      revision: entry.source.revision,
      capture: entry.capture,
      design: entry.design,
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

  action(id, input) {
    const commands = new Map([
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
    this.pending.delete(id + '/' + item.id);
    if (item.status !== 'failed') Object.assign(item, { status: 'suspended', progress: 'Suspended' });
    if (command === 'discard') item.discarded = true;
  }

  public(id, history) {
    if (!history) return;
    return {
      ...history,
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
        return entry;
      }),
    };
  }
}
