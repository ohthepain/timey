import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { stringify } from 'yaml';
import { digest, requireThat, writeJson } from './common.mjs';
import { conversationMessages, restoreIssueComments } from './conversation-store.mjs';
import { annotationPrefix, membershipType } from './issue-annotation-references.mjs';
import { issueAnnotations } from './issue-annotations.mjs';
import { issueHasActiveWork } from './issue-cleanup.mjs';
import { requireLocalIssueFolder } from './issue-folder-settings.mjs';
import { groupChildScopes, groupChildren } from './issue-group.mjs';
import { ensureIssueNumbers } from './issue-numbers.mjs';
import {
  configuredClosedState,
  listStoredIssues,
  moveStoredIssue,
  reportMetadata,
  storedIssuePath,
} from './issue-report-storage.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { sharedIssueQueueEnabled } from './shared-issue-config.mjs';
import { commitStoredReport } from './stores/report-access.mjs';
import { inputDigest } from './stores/coordination.mjs';
import { resolveIssueStorage } from './stores/settings.mjs';
import { inferType } from './flow-store.mjs';

const header = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;
const locate = ['open', 'closed', 'archive', 'github'];
const bodyOf = (report) => report.replace(header, '');
const encodeReport = (metadata, body) => `---\n${stringify(metadata)}---\n${body}`;
const commentMessage = ({ kind }) => kind === 'flow-block-comment' || kind === 'comment';
const restorableAnnotation = ({ type }) => type === 'comment' || type === 'label';
const sourceLabel = (label) => (typeof label === 'string' ? label : label.name);
const sourceAssignee = (assignee) => (typeof assignee === 'string' ? assignee : assignee.login);

function localRecord(root, id) {
  const paths = locate.map((location) => ({ location, path: storedIssuePath(root, id, location) }));
  const present = paths.filter(({ path }) => existsSync(path));
  requireThat(present.length <= 1, 'Reconcile the duplicate Factory issue reports before moving this issue.');
  if (!present.length) return;
  const [{ path, location }] = present;
  requireThat(lstatSync(path).isFile(), 'The source issue report must be an ordinary file.');
  return { id, location, content: readFileSync(path, 'utf8') };
}

function groupMetadata(master, children, detachedAt = new Date().toISOString()) {
  const desired = new Map(children.map((child) => [child.id, child]));
  const saved = new Map(groupChildScopes(master).map((child) => [child.id, child]));
  const active = children.map((child) => activeScope(child, saved.get(child.id)));
  const detached = [...saved.values()]
    .filter(({ id }) => !desired.has(id))
    .map((child) => (child.detachedAt ? child : { ...child, detachedAt }));
  const { children: _legacy, childScopes: _scopes, ...group } = master.issue_group ?? { sequential: true };
  return { ...group, [group.sequential ? 'childScopes' : 'children']: [...active, ...detached] };
}

function activeScope(child, previous) {
  if (previous) {
    const { detachedAt: _at, detach: _reason, ...retained } = previous;
    return retained;
  }
  return {
    id: child.id,
    title: child.title,
    wording: bodyOf(child.content),
    fields: {},
    requestedProof: '',
    appended: true,
    previousState: child.state,
    appended: true,
  };
}

function sourceMetadata(issue) {
  const labels = (issue.labels ?? []).map(sourceLabel);
  const assignees = (issue.assignees ?? []).map(sourceAssignee);
  return {
    id: issue.node_id,
    repository: issue.repository,
    url: issue.html_url,
    number: issue.number,
    labels,
    assignees,
    revision: inputDigest([issue.node_id, issue.title, issue.body ?? '', issue.state, labels, assignees]),
  };
}

function restoredIdentity(issue, record, id) {
  const stamp = new Date(issue.created_at).toISOString().replaceAll(/[-:.Z]/g, '');
  return id ?? record?.id ?? stamp + '-' + digest(issue.node_id).slice(0, 16);
}

function originalMetadata(record, id) {
  if (!record) return {};
  const metadata = reportMetadata(record.report);
  requireThat(metadata?.id === id, 'The saved Factory record has a different identity.');
  return metadata;
}

function restoredState(original, issue, closedState) {
  if (issue.state === 'closed') return closedState;
  if (original.state && original.state !== closedState) return original.state;
  return 'backlog';
}

function restoredDates(original, issue) {
  return {
    created: original.created ?? issue.created_at,
    updated: issue.updated_at ?? original.updated ?? issue.created_at,
  };
}

function preservedAnnotations(record) {
  const retained = (record?.annotations ?? []).filter((annotation) => !restorableAnnotation(annotation));
  return retained.length ? { github_preserved_annotations: retained } : {};
}

function restoredReport(issue, record, id, folderId) {
  const original = originalMetadata(record, id);
  const metadata = {
    ...original,
    ...restoredDates(original, issue),
    ...preservedAnnotations(record),
    id,
    title: issue.title,
    request_type: original.request_type ?? 'feature',
    folder_id: folderId,
    github_issue: sourceMetadata(issue),
  };
  return encodeReport(metadata, issue.body ?? '');
}

function withRestoredLifecycle(content, issue, closedState) {
  const metadata = reportMetadata(content);
  metadata.state = restoredState(metadata, issue, closedState);
  if (issue.state === 'open') delete metadata.closure;
  return encodeReport(metadata, bodyOf(content));
}

function restoredFlow(record, id) {
  const flow = record?.flow ?? null;
  requireThat(!flow || flow.issueId === id, 'The saved Factory flow has a different identity.');
  return flow;
}

function newLocalReport(root, id, location, content) {
  const path = storedIssuePath(root, id, location);
  const temporary = `${path}.${randomUUID()}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 });
    linkSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function movedComments(issue, record, comments) {
  const saved = (record?.comments ?? []).filter(({ message }) => message);
  const edited = new Map(
    comments
      .filter(({ factoryComment }) => factoryComment?.message)
      .map(({ factoryComment, body }) => [factoryComment.message.id, body])
  );
  const originals = saved.map(({ message }) => ({
    original: message,
    message: { ...message, body: edited.get(message.id) ?? message.body },
  }));
  const remote = comments
    .filter(({ factoryComment }) => !factoryComment)
    .map((comment) => ({
      message: {
        id: 'github-' + digest(JSON.stringify([issue.node_id, comment.id])).slice(0, 32),
        at: comment.created_at,
        actor: 'human',
        role: comment.user?.login ?? 'GitHub',
        kind: 'comment',
        body: comment.body,
      },
    }));
  return [...originals, ...remote];
}

function matchingExport(current, original) {
  if (!original) return false;
  const { issue_group: _current, ...currentMetadata } = reportMetadata(current);
  const { issue_group: _original, ...originalMetadata } = reportMetadata(original);
  return bodyOf(current) === bodyOf(original) && inputDigest(currentMetadata) === inputDigest(originalMetadata);
}

function restoredFingerprint(content) {
  const { github_issue, folder_id, title, state } = reportMetadata(content);
  return inputDigest([github_issue?.revision, folder_id, title, state, bodyOf(content)]);
}

function canResumeDormant(current, issue, record) {
  const metadata = reportMetadata(current.content);
  return matchingExport(current.content, record?.report) || metadata.github_issue?.id === issue.node_id;
}

function capturedComments(root, id, annotations) {
  return [
    ...conversationMessages(root, id)
      .filter(commentMessage)
      .map((message) => ({ body: message.body, message })),
    ...annotations
      .filter(({ type, cleared }) => type === 'comment' && !cleared)
      .map((annotation) => ({ body: annotation.text, annotation })),
  ];
}

function savedFlow(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

function restorableAnnotations(record) {
  return (record?.annotations ?? []).filter(restorableAnnotation);
}

function annotationEdits(comments) {
  return new Map(
    comments
      .filter(({ factoryComment }) => factoryComment?.annotation)
      .map(({ factoryComment, body }) => [factoryComment.annotation.id, body])
  );
}

function alreadyRestoredLinks(active, resumed, desired) {
  return active.filter(({ parent, child }) => !desired.has(child) && (resumed.has(parent) || resumed.has(child)));
}

function annotationRestoreKey(id, original) {
  requireThat(
    original.issueId === id && /^[\w-]{1,150}$/.test(original.id),
    'An annotation belongs to a different Factory issue.'
  );
  return annotationPrefix(id) + original.id;
}

async function restoreAnnotation(reader, id, original, value) {
  const key = annotationRestoreKey(id, original);
  const previous = await reader.get(key);
  if (!previous) return saveAnnotation(reader, key, value, null);
  if (inputDigest(value) === inputDigest(previous.value)) return;
  requireThat(
    inputDigest(previous.value) === inputDigest(original),
    'A different Factory annotation exists at the destination.'
  );
  return saveAnnotation(reader, key, value, previous.revision);
}

function editedAnnotation(original, edited) {
  return edited.has(original.id) ? { ...original, text: edited.get(original.id) } : original;
}

function saveAnnotation(reader, key, value, revision) {
  return reader.commit(
    'github-restore-annotation-' + inputDigest([key, value, revision]),
    [{ key, revision }],
    [{ key, value }]
  );
}

class FactoryIssueRecords {
  constructor(service, flows) {
    this.service = service;
    this.flows = flows;
    this.root = service.root;
    this.stores = service.projectStores;
    this.resumed = new Set();
  }

  requireStorage() {
    requireThat(
      this.stores || !sharedIssueQueueEnabled(this.root),
      'Connect the authoritative Issue Store before moving issues.'
    );
  }

  async current(id) {
    if (!this.stores) return localRecord(this.root, id);
    const catalog = await this.stores.coordination.get('catalog/' + id);
    if (!catalog || catalog.value.state === 'creating') return;
    const issue = await this.stores.readIssue(id);
    return { ...issue, content: issue.report };
  }

  list() {
    const records = this.flows.issues();
    const ids = new Set(records.map(({ id }) => id));
    const links = records.flatMap((record) =>
      groupChildren(record)
        .filter(({ id }) => ids.has(id))
        .map(({ id: child }) => ({ parent: record.id, child }))
    );
    return { records, links };
  }

  async requireIdle(issue) {
    requireThat(!issueHasActiveWork(this.service, issue.id), `Wait for ${issue.title} to be idle before moving it.`);
    const claim = await this.stores?.coordination.get('claims/' + issue.id);
    requireThat(!claim, `Wait for the other runner to finish working on ${issue.title}.`);
  }

  async export(id) {
    this.requireStorage();
    const issue = this.flows.selected(id);
    requireThat(issue.location !== 'archive', 'Choose an open or closed issue to move.');
    await this.requireIdle(issue);
    await this.flows.requireEditableIssue(id);
    requireThat(!this.flows.read(issue).folderLocked, 'This issue is protected from moves into folders.');
    const saved = await this.current(id);
    requireThat(
      saved?.content === issue.content && saved.location === issue.location,
      'The issue changed. Refresh before moving.'
    );
    return this.preservedRecord(issue, saved);
  }

  async preservedRecord(issue, saved) {
    const { id } = issue;
    const flow = this.stores ? saved.flow : savedFlow(this.flows.store.path(id));
    const annotations = (await issueAnnotations(this.service).list(id)).filter(({ type }) => type !== membershipType);
    const comments = capturedComments(this.root, id, annotations);
    return {
      id,
      title: issue.title,
      body: bodyOf(issue.content),
      report: issue.content,
      location: issue.location,
      state: issue.closed ? 'closed' : 'open',
      number: saved.number ?? issue.issueNumber,
      storeId: issue.storeId,
      artifactStoreId: issue.artifactStoreId,
      flow,
      annotations,
      comments,
    };
  }

  async retire(record) {
    const current = await this.export(record.id);
    requireThat(
      digest(JSON.stringify(current)) === digest(JSON.stringify(record)),
      'The Factory issue changed before its move was saved.'
    );
    await moveStoredIssue(this.root, record.id, record.location, 'github', { expectedContent: record.report });
  }

  async restore({ issue, record, comments = [], id, folder }) {
    this.requireStorage();
    const identity = restoredIdentity(issue, record, id);
    requireThat(/^[0-9][\w-]{0,99}$/.test(identity), 'The Factory issue identity is invalid.');
    await this.restoreDestination({ identity, issue, record, folder });
    restoreIssueComments(this.root, identity, movedComments(issue, record, comments));
    await this.restoreAnnotations(identity, record, comments);
    return identity;
  }

  async restoreDestination({ identity, issue, record, folder }) {
    const { id: folderId } = requireLocalIssueFolder(this.root, folder);
    const current = await this.current(identity);
    const workflow = sameWorkflowSource(current, issue);
    const report = workflow ? { ...record, report: current.content } : record;
    const content = this.convertedReport(issue, report, identity, folderId);
    const location = workflowLocation(undefined, issue.state);
    if (workflow) {
      await this.requireIdle({ id: identity, title: issue.title });
      return this.saveWorkflowProjection(current, content, location);
    }
    return this.saveRestored({
      id: identity,
      current,
      content,
      location,
      folder,
      issue,
      record,
      flow: restoredFlow(record, identity),
    });
  }

  convertedReport(issue, record, id, folderId) {
    const closedState = configuredClosedState(this.root) ?? 'closed';
    return withRestoredLifecycle(restoredReport(issue, record, id, folderId), issue, closedState);
  }

  async openWorkflow(issue, folder, record) {
    this.requireStorage();
    const id = restoredIdentity(issue, record);
    requireThat(/^[0-9][\w-]{0,99}$/.test(id), 'The Factory issue identity is invalid.');
    const current = await this.current(id);
    const original = workflowMetadata(current, record, id, issue.node_id);
    if (current && (await this.workflowBusy(id))) return id;
    const projection = this.workflowProjection({ issue, folder, current, original, id });
    if (projection.changed)
      await this.storeWorkflowProjection({ ...projection, id, issue, current, folder: folder.name, record });
    return id;
  }

  async workflowBusy(id) {
    return issueHasActiveWork(this.service, id) || Boolean(await this.stores?.coordination.get('claims/' + id));
  }

  workflowProjection({ issue, folder, current, original, id }) {
    const source = workflowSource(issue);
    const closedState = configuredClosedState(this.root) ?? 'closed';
    const next = projectedMetadata({ issue, folder, original, id, source, closedState });
    const content = encodeReport(next, current ? bodyOf(current.content) : source.body);
    const location = activeWorkflowLocation(current);
    return { content, location, changed: workflowChanged(current, location, original, next) };
  }

  async storeWorkflowProjection(input) {
    const { id, current, location, content, record } = input;
    if (!current) return this.saveNew({ ...input, flow: restoredFlow(record, id) });
    if (current.location === 'github') return this.saveDormant(input);
    if (!this.workflowMerged(current)) return this.saveWorkflowProjection(current, content, location);
  }

  workflowMerged(current) {
    const flow = this.stores ? current.flow : savedFlow(this.flows.store.path(current.id));
    return flow && mergedDelivery(flow);
  }

  async saveWorkflowProjection(current, content, location) {
    await commitStoredReport(this.root, current, content, {
      purpose: 'storage',
      location: this.stores ? location : current.location,
    });
    if (!this.stores && current.location !== location)
      await moveStoredIssue(this.root, current.id, current.location, location, {
        expectedContent: content,
      });
  }

  async saveRestored(input) {
    const { current, location, content } = input;
    if (!current) return this.saveNew(input);
    if (current.location === 'github') return this.saveDormant(input);
    requireThat(
      current.location === location && restoredFingerprint(current.content) === restoredFingerprint(content),
      'A different Factory issue already exists at the local destination.'
    );
    this.resumed.add(input.id);
  }

  async saveDormant({ id, current, content, location, issue, record }) {
    requireThat(
      canResumeDormant(current, issue, record),
      'A different Factory issue already exists at the local destination.'
    );
    if (this.stores) return commitStoredReport(this.root, current, content, { purpose: 'storage', location });
    await commitStoredReport(this.root, current, content, { purpose: 'storage' });
    return moveStoredIssue(this.root, id, 'github', location, { expectedContent: content });
  }

  async saveNew({ id, content, location, folder, issue, flow }) {
    const initial = this.withoutMembership(content);
    if (!this.stores) {
      this.restoreLocalFlow(id, flow);
      ensureIssueNumbers(this.root, [id]);
      newLocalReport(this.root, id, location, initial);
      return;
    }
    const storage = resolveIssueStorage(this.root, { folder });
    await this.stores.importIssue({
      id,
      report: initial,
      flow,
      location,
      ...storage,
      operationId: 'github-import-' + digest(JSON.stringify([id, issue.node_id])),
    });
    await this.stores.refresh({ issueIds: [id] });
  }

  withoutMembership(content) {
    const metadata = reportMetadata(content);
    if (!metadata.issue_group) return content;
    return encodeReport({ ...metadata, issue_group: groupMetadata(metadata, [], metadata.updated) }, bodyOf(content));
  }

  restoreLocalFlow(id, flow) {
    if (!flow) return;
    const path = this.flows.store.path(id);
    if (existsSync(path)) {
      requireThat(
        digest(JSON.stringify(JSON.parse(readFileSync(path, 'utf8')))) === digest(JSON.stringify(flow)),
        'Another Factory flow exists at the destination.'
      );
      return;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeJson(path, flow);
  }

  async restoreAnnotations(id, record, comments) {
    const retained = restorableAnnotations(record);
    if (!retained.length) return;
    const edited = annotationEdits(comments);
    const reader = await issueAnnotations(this.service).coordination();
    for (const original of retained) await restoreAnnotation(reader, id, original, editedAnnotation(original, edited));
  }

  async groupChild(id) {
    const child = await this.current(id);
    requireThat(child, 'A Factory sub-issue report was not saved.');
    return { ...reportMetadata(child.content), ...child };
  }

  async setChildren(id, ids) {
    const master = await this.groupChild(id);
    if (master.issue_group || ids.length) await this.saveChildren(master, ids);
  }

  async saveChildren(master, ids) {
    const children = await Promise.all(ids.map((child) => this.groupChild(child)));
    const issue_group = groupMetadata(master, children);
    const metadata = reportMetadata(master.content);
    if (inputDigest(metadata.issue_group ?? null) === inputDigest(issue_group)) return;
    const content = encodeReport({ ...metadata, issue_group }, bodyOf(master.content));
    await commitStoredReport(this.root, master, content, { purpose: 'storage' });
  }

  async pruneLinks(links) {
    for (const [id, edges] of Map.groupBy(links, ({ parent }) => parent)) {
      const master = await this.current(id);
      const removed = new Set(edges.map(({ child }) => child));
      const children = groupChildren({ ...reportMetadata(master.content), ...master });
      await this.setChildren(
        id,
        children.map(({ id }) => id).filter((child) => !removed.has(child))
      );
    }
  }

  async restoreLinks(links, movedIds) {
    const moved = new Set(movedIds);
    const active = this.list().links;
    const desired = new Map(links.map(({ child, parent }) => [child, parent]));
    const retained = alreadyRestoredLinks(active, this.resumed, desired);
    for (const { parent, child } of retained) desired.set(child, parent);
    const existing = await this.priorLinks(active, movedIds);
    await this.pruneLinks(existing.filter(({ parent, child }) => moved.has(child) && desired.get(child) !== parent));
    const children = Map.groupBy([...links, ...retained], ({ parent }) => parent);
    for (const id of moved)
      await this.setChildren(
        id,
        (children.get(id) ?? []).map(({ child }) => child)
      );
  }

  async priorLinks(active, ids) {
    const remote = this.stores ? await this.indexedParentLinks(ids) : this.dormantParentLinks();
    return [...active, ...remote];
  }

  async indexedParentLinks(ids) {
    const edges = [];
    for (const child of ids) {
      const { catalog } = await this.current(child);
      if (catalog.membership) edges.push({ parent: catalog.membership.issueId, child });
    }
    return edges;
  }

  dormantParentLinks() {
    return listStoredIssues(this.root, 'github').flatMap((path) => {
      const master = reportMetadata(readFileSync(path, 'utf8'));
      const parent = basename(path, '.md');
      return groupChildren(master).map(({ id: child }) => ({ parent, child }));
    });
  }
}

function workflowMetadata(current, record, id, nodeId) {
  if (!current) return originalMetadata(record, id);
  const metadata = reportMetadata(current.content);
  if (current.location === 'github') return metadata;
  requireThat(metadata.github_issue?.workflow === true, 'A Factory issue already uses this identity.');
  requireThat(metadata.github_issue.id === nodeId, 'This GitHub issue changed identity.');
  return metadata;
}

function workflowLocation(current, state) {
  if (state === 'open') return 'open';
  return current === 'archive' ? 'archive' : 'closed';
}

function workflowSource(issue) {
  return {
    ...sourceMetadata(issue),
    workflow: true,
    body: issue.body ?? '',
    state: issue.state,
    ...workflowStatus(issue),
  };
}

function workflowStatus({ status, state_reason: stateReason = null }) {
  return { status: status?.name ?? null, stateReason };
}

function activeWorkflowLocation({ location = 'open' } = {}) {
  return location === 'github' ? 'open' : location;
}

function projectedMetadata({ issue, folder, original, id, source, closedState }) {
  const next = {
    ...original,
    ...restoredDates(original, issue),
    id,
    title: issue.title,
    state: original.state ?? 'backlog',
    folder_id: folder.id,
    request_type: original.request_type ?? inferType(issue.title + '\n' + source.body),
    github_issue: source,
  };
  if (next.state !== closedState) delete next.closure;
  return next;
}

function workflowChanged(current, location, original, next) {
  return current?.location !== location || inputDigest(original) !== inputDigest(next);
}

function sameWorkflowSource(current, issue) {
  if (!current) return false;
  const { github_issue: source = {} } = reportMetadata(current.content);
  return source.workflow === true && source.id === issue.node_id;
}

export function factoryIssueRecords(service, flows) {
  return new FactoryIssueRecords(service, flows);
}
