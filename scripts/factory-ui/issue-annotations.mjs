import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import { requireThat } from './common.mjs';
import { storedIssuePath } from './issue-report-storage.mjs';
import { readStoreConfig, requireStore } from './stores/config.mjs';
import { createCoordination, inputDigest } from './stores/coordination.mjs';
import {
  annotationPrefix,
  incomingKey,
  incomingPrefix,
  incomingReferences,
  retainingTypes,
  withCatalogMembership,
} from './issue-annotation-references.mjs';
import { openRecordStore } from './stores/providers.mjs';
import { ensureProjectStores } from './stores/runtime.mjs';

const identity = z.string().regex(/^[\w-]{1,150}$/);
const actorSchema = z
  .object({
    kind: z.enum(['user', 'chat', 'issue']),
    id: z.string().min(1).max(200),
  })
  .strict();
const message = z
  .string()
  .refine((value) => value.trim().length > 0, 'Enter annotation text.')
  .max(8000);
const label = z.enum(['blocked', 'not-ready', 'investigate']);
const version = z
  .string()
  .max(150)
  .regex(/^(?:[a-fA-F0-9]{7,64}|v?\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?)$/);
export const annotationToolSchema = z
  .object({
    action: z.enum(['add', 'clear']),
    issueId: identity,
    type: z.enum(['label', 'comment', 'factory-version', ...retainingTypes]).optional(),
    label: label.optional(),
    note: message.optional(),
    text: message.optional(),
    relatedIssueId: identity.optional(),
    targetIssueId: identity.optional(),
    requireRestart: z.boolean().optional(),
    annotationId: identity.optional(),
    dependencyId: identity.optional(),
    requiredVersion: version.optional(),
  })
  .strict();
const add = {
  action: z.literal('add'),
  issueId: identity,
  annotationId: identity.optional(),
};
const annotationInput = z.union([
  z
    .object({ ...add, type: z.literal('label'), label, note: message.optional(), relatedIssueId: identity.optional() })
    .strict(),
  z.object({ ...add, type: z.literal('comment'), text: message, relatedIssueId: identity.optional() }).strict(),
  z
    .object({
      ...add,
      type: z.enum(retainingTypes),
      annotationId: identity,
      targetIssueId: identity,
      requireRestart: z.boolean().optional(),
      note: message.optional(),
    })
    .strict(),
  z
    .object({
      ...add,
      type: z.literal('factory-version'),
      annotationId: identity,
      dependencyId: identity,
      requiredVersion: version,
    })
    .strict(),
  z.object({ action: z.literal('clear'), issueId: identity, annotationId: identity }).strict(),
]);
export const annotationTool = {
  name: 'issue_annotation',
  description:
    'Add labels or comments with an optional relatedIssueId. Add reference, dependency, or review-hold with targetIssueId and an optional note. A review note can identify an attempt or evidence. Set requireRestart on a dependency to wait for its delivery revision on the running Factory. Add factory-version with dependencyId and requiredVersion. Use a stable annotationId for retaining annotations or a version requirement. Reuse annotationId when retrying an add. To clear, pass action clear and annotationId.',
  inputSchema: z.toJSONSchema(annotationToolSchema, { target: 'draft-7' }),
};

const instances = new WeakMap();
const ordered = (records) => records.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
async function selectedRecords(reader, id) {
  const records = await reader.list(annotationPrefix(id), ({ value }) => value);
  return expandMemberships(records);
}

function expandMemberships(records) {
  return records.flatMap((record) => record.memberships ?? [record]);
}

async function annotationBatch(reader, ids) {
  const [namespaces, catalogs] = await Promise.all([
    reader.listNamespaces(ids.flatMap((id) => [annotationPrefix(id), incomingPrefix(id)])),
    reader.getMany(ids.map((id) => 'catalog/' + id)),
  ]);
  return ids.map((id, index) => {
    const records = namespaces.get(annotationPrefix(id)).map(({ value }) => value);
    const incoming = namespaces.get(incomingPrefix(id)).map(({ value }) => value);
    return { records: expandMemberships(records), incoming: withCatalogMembership(incoming, catalogs[index]) };
  });
}

function restartFlag(required) {
  return required ? { requireRestart: true } : {};
}

function sameAdd(saved, value) {
  const { createdAt, cleared, ...original } = saved;
  const { createdAt: addedAt, ...requested } = value;
  requireThat(inputDigest(original) === inputDigest(requested), 'This annotation ID already names different input.');
  return saved;
}

function expectRecord(expected, { key, revision }) {
  expected.push({ key, revision });
}

async function dependencyIndex(coordination, value, expected) {
  const dependency = await coordination.get(annotationPrefix(value.issueId) + value.dependencyId);
  requireThat(
    dependency?.value.type === 'dependency' && !dependency.value.cleared,
    'Choose an active dependency on this issue.'
  );
  const index = await coordination.get(incomingKey(dependency.value));
  requireThat(index?.value.id === dependency.value.id, 'The active dependency changed. Refresh before editing.');
  expectRecord(expected, dependency);
  expectRecord(expected, index);
  return index;
}

async function attachVersion(coordination, value, expected, writes) {
  const index = await dependencyIndex(coordination, value, expected);
  requireThat(!index.value.requirement, 'Clear the current Factory version requirement before adding another.');
  writes.push({ key: index.key, value: { ...index.value, requirement: value } });
}

async function detachVersion(coordination, value, expected, writes) {
  const index = await dependencyIndex(coordination, value, expected);
  const { requirement, ...reference } = index.value;
  requireThat(requirement?.id === value.id, 'The active version requirement changed. Refresh before clearing.');
  writes.push({ key: index.key, value: reference });
}

async function clearAttachedVersion(coordination, requirement, cleared, expected, writes) {
  if (!requirement) return;
  const saved = await coordination.get(annotationPrefix(requirement.issueId) + requirement.id);
  requireThat(saved && !saved.value.cleared, 'The active version requirement changed. Refresh before clearing.');
  expectRecord(expected, saved);
  writes.push({ key: saved.key, value: { ...saved.value, cleared } });
}

async function findIndexedReference(coordination, value) {
  const key = incomingKey(value);
  if (!key) return;
  const index = await coordination.get(key);
  return index?.value.id === value.id ? index : undefined;
}

class IssueAnnotations {
  constructor(service) {
    this.service = service;
    this.display = new Map();
  }

  async coordination() {
    if (this.service.projectStores) return this.service.projectStores.coordination;
    const config = readStoreConfig(this.service.root);
    const store = requireStore(config, config.coordination, 'coordination');
    if (store.kind === 'files' || (store.kind === 'git' && this.service.sharedIssues))
      return this.standaloneCoordination(store, config.projectId);
    return this.sharedCoordination();
  }

  standaloneCoordination(store, projectId) {
    this.standalone ||= openRecordStore(store, {
      root: this.service.root,
      projectId,
      inlinePayloads: true,
    }).then(createCoordination);
    return this.standalone;
  }

  async sharedCoordination() {
    return (await ensureProjectStores(this.service, { display: true }))?.coordination;
  }

  async list(issueId) {
    const coordination = await this.coordination();
    requireThat(coordination, 'Connect the project Coordination store to read issue annotations.');
    return ordered(await selectedRecords(coordination, identity.parse(issueId)));
  }

  async view(issueIds) {
    const ids = [...new Set(issueIds)];
    try {
      if (!ids.length) return { records: [], incoming: new Map() };
      const coordination = await this.coordination();
      const store = coordination.records;
      const read = async (reader) => {
        if (reader.listNamespaces) return annotationBatch(reader, ids);
        const entries = [];
        for (let i = 0; i < ids.length; i += 16) {
          entries.push(
            ...(await Promise.all(
              ids.slice(i, i + 16).map(async (id) => {
                const [records, incoming] = await Promise.all([
                  selectedRecords(reader, id),
                  incomingReferences(reader, id),
                ]);
                return { records, incoming };
              })
            ))
          );
        }
        return entries;
      };
      const entries = store.readSnapshot ? await store.readSnapshot(read) : await read(store);
      ids.forEach((id, index) => this.display.set(id, entries[index].records));
      return {
        records: ordered(entries.flatMap(({ records }) => records)),
        incoming: new Map(ids.map((id, index) => [id, entries[index].incoming])),
      };
    } catch {
      return {
        records: ordered(ids.flatMap((id) => this.display.get(id) ?? [])),
        incoming: new Map(),
        warning: 'Issue annotations could not be refreshed. Showing the last available history.',
      };
    }
  }

  async issueCondition(issueId, project = this.service.projectStores) {
    if (project) {
      const catalog = await project.catalog(issueId);
      return [{ key: catalog.key, revision: catalog.revision }];
    }
    requireThat(
      ['open', 'closed', 'archive'].some((location) =>
        existsSync(storedIssuePath(this.service.root, issueId, location))
      ),
      'Choose a saved issue.'
    );
    return [];
  }

  async mutationStore(target) {
    const project = this.service.projectStores ?? (target && (await ensureProjectStores(this.service)));
    const coordination = project ? project.coordination : await this.coordination();
    requireThat(coordination, 'Connect the project Coordination store to write issue annotations.');
    return { project, coordination };
  }

  async mutate(input, authenticatedActor, signal) {
    requireThat(this.service.reviewMode !== 'preview', 'Project preview cannot change issue annotations.');
    const { action, issueId, annotationId, ...content } = annotationInput.parse(input);
    const actor = actorSchema.parse(authenticatedActor);
    const target = content.targetIssueId;
    requireThat(!content.requireRestart || content.type === 'dependency', 'Only dependencies can require a restart.');
    requireThat(target !== issueId, 'Choose another issue as the reference target.');
    const { project, coordination } = await this.mutationStore(target);
    const expected = await this.issueCondition(issueId, project);
    const id = annotationId ?? randomUUID();
    const key = annotationPrefix(issueId) + id;
    signal?.throwIfAborted();
    const value =
      action === 'add'
        ? await this.add(
            coordination,
            project,
            expected,
            key,
            {
              id,
              issueId,
              author: actor,
              createdAt: coordination.now(),
              ...content,
            },
            signal
          )
        : await this.clear(coordination, expected, key, actor, signal);
    this.service.flowChanges?.notify();
    return value;
  }

  async addReference(coordination, project, value, expected, writes) {
    if (value.type === 'factory-version') return attachVersion(coordination, value, expected, writes);
    const key = incomingKey(value);
    if (!key) return;
    expected.push(...(await this.issueCondition(value.targetIssueId, project)), { key, revision: null });
    const { id, issueId, type, note, requireRestart } = value;
    writes.push({
      key,
      value: { id, issueId, type, ...restartFlag(requireRestart), ...(note && { note }) },
    });
  }

  async checkDuplicateReference(coordination, value, error) {
    const key = incomingKey(value);
    if (key && error.code === 'STORE_CONFLICT')
      requireThat(!(await coordination.get(key)), 'An active annotation of this type already references that issue.');
  }

  async add(coordination, project, expected, key, value, signal) {
    const previous = await coordination.get(key);
    if (previous) return sameAdd(previous.value, value);
    const writes = [{ key, value }];
    expected.push({ key, revision: null });
    try {
      await this.addReference(coordination, project, value, expected, writes);
      signal?.throwIfAborted();
      await coordination.commit('annotation-add/' + randomUUID(), expected, writes);
      return value;
    } catch (error) {
      const confirmed = await coordination.get(key);
      if (confirmed) return sameAdd(confirmed.value, value);
      await this.checkDuplicateReference(coordination, value, error);
      throw error;
    }
  }

  async clearReference(coordination, value, expected, writes) {
    if (value.type === 'factory-version') return detachVersion(coordination, value, expected, writes);
    const index = await findIndexedReference(coordination, value);
    if (!index) return;
    expectRecord(expected, index);
    writes.push({ key: index.key, value: null });
    await clearAttachedVersion(coordination, index.value.requirement, value.cleared, expected, writes);
  }

  async clear(coordination, expected, key, actor, signal) {
    const saved = await coordination.get(key);
    requireThat(saved, 'Choose an annotation on this issue.');
    if (saved.value.cleared) return saved.value;
    const value = { ...saved.value, cleared: { at: coordination.now(), by: actor } };
    const writes = [{ key, value }];
    expected.push({ key, revision: saved.revision });
    try {
      await this.clearReference(coordination, value, expected, writes);
      signal?.throwIfAborted();
      await coordination.commit('annotation-clear/' + randomUUID(), expected, writes);
      return value;
    } catch (error) {
      const confirmed = await coordination.get(key);
      if (confirmed?.value.cleared) return confirmed.value;
      throw error;
    }
  }
}

export function issueAnnotations(service) {
  if (!instances.has(service)) instances.set(service, new IssueAnnotations(service));
  return instances.get(service);
}

export function annotationTools(service, actor, signal) {
  return {
    definitions: [{ type: 'function', ...annotationTool }],
    invoke(name, input) {
      requireThat(name === annotationTool.name, 'Choose a registered annotation tool.');
      signal?.throwIfAborted();
      return issueAnnotations(service).mutate(input, actor, signal);
    },
  };
}
