import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { readJson, requireThat, writeJson } from './common.mjs';
import { requireAvailableDirectory } from './folder-trash.mjs';
import { githubIssuesClient } from './github-issues-client.mjs';
import { factoryIssueRecords } from './github-issue-records.mjs';
import { githubIssueLinks, githubMovePlan } from './github-issue-move-plan.mjs';
import { readIssueFolderSettings } from './issue-folder-settings.mjs';
import {
  commentBody,
  issueBody,
  preservedIssue,
  preservedIssueId,
  readGitHubFactoryRecord,
  visibleComments,
  visibleIssue,
} from './github-issue-envelope.mjs';

const issueFields = z
  .strictObject({
    title: z.string().trim().min(1),
    body: z.string(),
    labels: z.array(z.string().trim().min(1)),
    assignees: z.array(z.string().trim().min(1)),
  })
  .partial();
const issueActions = new Set(['create', 'edit', 'comment', 'edit-comment', 'attach', 'detach']);
const linkActions = new Set(['attach', 'detach']);
const moveActions = new Set(['preview-move', 'move']);
const readActions = new Set(['view', 'view-all', 'details']);

function checkedFields(input, { create = false } = {}) {
  const parsed = issueFields.safeParse(input.fields);
  requireThat(parsed.success, 'Supply valid GitHub issue fields.');
  requireThat(create ? parsed.data.title : Object.keys(parsed.data).length, 'Supply GitHub issue changes.');
  return parsed.data;
}

function checkedIssue(issue) {
  requireThat(!issue.pull_request, 'Choose a GitHub issue.');
  return issue;
}

function cacheView(snapshot) {
  return { ...snapshot, issues: snapshot.issues.map(visibleIssue) };
}

async function repositorySnapshot(client, repository) {
  const issues = await client.list();
  const members = new Map(issues.map((issue) => [issue.number, issue]));
  requireThat(members.size === issues.length, 'GitHub returned duplicate issues during refresh.');
  const result = [];
  for (const issue of issues) result.push(await issueWithChildren(client, issue, members, repository));
  return { repository, issues: result };
}

async function issueWithChildren(client, issue, members, repository) {
  if (issue.sub_issues_summary?.total === 0) return { ...issue, children: [] };
  const children = (await client.children(issue.number)).filter((child) => belongsToRepository(child, repository));
  requireThat(
    children.every(({ number, id }) => members.get(number)?.id === id),
    'GitHub changed during the issue refresh. Refresh again.'
  );
  return { ...issue, children: children.map(({ number }) => number) };
}

function belongsToRepository(issue, repository) {
  return !issue.repository_url || issue.repository_url.toLowerCase().endsWith('/' + repository.toLowerCase());
}

function replaceCachedIssue(snapshot, issue) {
  const previous = snapshot.issues.find(({ number }) => number === issue.number);
  const updated = { ...issue, children: previous?.children ?? [] };
  const issues = previous
    ? snapshot.issues.map((row) => (row === previous ? updated : row))
    : [...snapshot.issues, updated];
  return { ...snapshot, issues };
}

function updateCachedLink(snapshot, parent, child, attach) {
  const issues = snapshot.issues.map((issue) => {
    if (issue.number !== parent) return issue;
    const children = new Set(issue.children);
    if (attach) children.add(child);
    else children.delete(child);
    return { ...issue, children: [...children] };
  });
  return { ...snapshot, issues };
}

async function factorySourcePlan(bridge, input, destination) {
  const { records, links } = await bridge.list();
  return githubMovePlan({ records, links, input, destination });
}

async function remoteCopy(client, record, snapshot) {
  const { body, proof } = preservedIssue(record);
  const matches = snapshot.issues.filter((issue) => preservedIssueId(issue) === record.id);
  requireThat(matches.length < 2, 'More than one GitHub issue claims this Factory issue.');
  const issue = matches[0] ?? (await client.create({ title: record.title, body }));
  requireThat(
    issueBody('', issue.body) === issueBody('', body),
    'The Factory record changed since its GitHub copy was made. Reconcile the copies before retrying.'
  );
  await addMissingComments(client, issue.number, proof);
  await copyIssueState(client, issue, record);
  return verifyRemoteCopy(client, issue.number, record, proof);
}

async function addMissingComments(client, number, proof) {
  const comments = await client.comments(number);
  const existing = new Set(comments.map(({ body }) => body));
  for (const text of proof) {
    if (!existing.has(text)) await client.comment(number, text);
  }
}

async function copyIssueState(client, issue, record) {
  if (record.location === 'closed' && issue.state === 'open') await client.update(issue.number, { state: 'closed' });
}

async function verifyRemoteCopy(client, number, record, proof) {
  const { issue, comments } = await remoteDetails(client, number);
  requireThat(
    issue.title === record.title &&
      visibleIssue(issue).body === record.body &&
      JSON.stringify(readGitHubFactoryRecord(issue, comments)) === JSON.stringify(record) &&
      proof.every((text) => comments.some(({ body }) => body === text)),
    'GitHub did not preserve the complete Factory record and its comments.'
  );
  return issue;
}

async function reportResult(result, action) {
  if (result.error) return;
  try {
    await action();
  } catch (error) {
    result.error = error.message;
  }
}

function connectedFailures(links, results) {
  let changed;
  do {
    changed = links
      .map(({ parent, child }) => markLinkedFailure(results.get(parent), results.get(child)))
      .includes(true);
  } while (changed);
}

function markLinkedFailure(first, second) {
  if (Boolean(first.error) === Boolean(second.error)) return false;
  const available = first.error ? second : first;
  available.error = 'A linked issue could not be moved. Its Factory report was kept.';
  return true;
}

function moveResults(plan) {
  return new Map(plan.moving.map(({ id, title }) => [id, { id, title }]));
}

async function copyFactoryIssues(transfer) {
  const { bridge, client, copies, originals, results } = transfer;
  for (const [id, result] of results) {
    await reportResult(result, async () => {
      const record = await bridge.export(id);
      originals.set(id, record);
      const copy = await remoteCopy(client, record, transfer.snapshot);
      copies.set(id, copy);
      transfer.refresh(replaceCachedIssue(transfer.snapshot, copy));
    });
  }
}

async function attachCopiedIssues(transfer) {
  const { client, copies, plan, results } = transfer;
  for (const { parent, child } of plan.joining) {
    if (!copies.has(parent) || !copies.has(child)) continue;
    await reportResult(results.get(parent), async () => {
      const parentNumber = copies.get(parent).number;
      const childIssue = copies.get(child);
      await attachConfirmed(client, parentNumber, childIssue.id);
      transfer.refresh(updateCachedLink(transfer.snapshot, parentNumber, childIssue.number, true));
    });
  }
}

async function attachConfirmed(client, parent, childId) {
  const matches = ({ id }) => id === childId;
  if ((await client.children(parent)).some(matches)) return;
  await client.attach(parent, childId);
  requireThat((await client.children(parent)).some(matches), 'GitHub did not confirm the linked issue.');
}

async function retireFactoryIssues(transfer) {
  const { bridge, plan, originals, results } = transfer;
  const moved = new Set();
  for (const [id, result] of results) {
    await reportResult(result, async () => {
      await bridge.retire(originals.get(id));
      moved.add(id);
    });
  }
  const severed = [...plan.breaking, ...plan.joining].filter(
    ({ parent, child }) => moved.has(parent) !== moved.has(child)
  );
  if (severed.length) await removeFactoryLinks(bridge, severed, moved, results);
}

async function removeFactoryLinks(bridge, links, moved, results) {
  try {
    await bridge.pruneLinks(links);
  } catch (error) {
    for (const id of moved) results.get(id).error = 'GitHub copy saved. Factory link update failed: ' + error.message;
  }
}

async function moveIntoGitHub(transfer) {
  transfer.copies = new Map();
  transfer.originals = new Map();
  await copyFactoryIssues(transfer);
  await attachCopiedIssues(transfer);
  connectedFailures(transfer.plan.joining, transfer.results);
  await retireFactoryIssues(transfer);
}

async function remoteDetails(client, number) {
  const [issue, comments] = await Promise.all([client.get(number), client.comments(number)]);
  return { issue: checkedIssue(issue), comments };
}

function preservedDetails({ issue, comments }) {
  const { node_id, title, body, labels, assignees, state } = issue;
  return JSON.stringify([
    node_id,
    title,
    body,
    labels,
    assignees,
    state,
    comments.map(({ id, body, updated_at }) => [id, body, updated_at]),
  ]);
}

async function saveFactoryCopies(transfer) {
  for (const reviewed of transfer.plan.moving) {
    await reportResult(transfer.results.get(reviewed.id), async () => {
      const details = await remoteDetails(transfer.client, reviewed.id);
      const id = await saveFactoryCopy(transfer, details, reviewed);
      transfer.saved.set(reviewed.id, id);
      transfer.observed.set(reviewed.id, details);
    });
  }
}

async function saveFactoryCopy({ bridge, destination, snapshot }, { issue, comments }, reviewed) {
  requireThat(
    issue.node_id === reviewed.node_id && issue.updated_at === reviewed.updated_at,
    'The GitHub issue changed after review. Review the move again.'
  );
  const record = readGitHubFactoryRecord(issue, comments);
  return bridge.restore({
    issue: { ...visibleIssue(issue), repository: snapshot.repository },
    record,
    comments: visibleComments(comments, record),
    id: record?.id,
    folder: destination.name,
  });
}

async function restoreFactoryLinks({ bridge, plan, saved, results }) {
  if (!saved.size) return;
  const links = plan.joining
    .filter(({ parent, child }) => saved.has(parent) && saved.has(child))
    .map(({ parent, child }) => ({ parent: saved.get(parent), child: saved.get(child) }));
  try {
    await bridge.restoreLinks(links, [...saved.values()]);
  } catch (error) {
    for (const number of saved.keys())
      results.get(number).error =
        'Local copy saved. GitHub issue kept because Factory links could not be restored: ' + error.message;
  }
}

function withoutCachedIssue(snapshot, number) {
  return {
    ...snapshot,
    issues: snapshot.issues
      .filter((issue) => issue.number !== number)
      .map((issue) => ({
        ...issue,
        children: issue.children.filter((child) => child !== number),
      })),
  };
}

async function deleteCopiedGitHubIssues(transfer) {
  const { client, observed, results } = transfer;
  for (const [number, result] of results) {
    await reportResult(result, async () => {
      const current = await remoteDetails(client, number);
      requireThat(
        preservedDetails(current) === preservedDetails(observed.get(number)),
        'Local copy saved. The GitHub issue changed before deletion and was kept.'
      );
      await client.remove(current.issue.node_id);
      transfer.refresh(withoutCachedIssue(transfer.snapshot, number));
    });
  }
}

async function moveOutOfGitHub(transfer) {
  transfer.saved = new Map();
  transfer.observed = new Map();
  await saveFactoryCopies(transfer);
  await restoreFactoryLinks(transfer);
  await deleteCopiedGitHubIssues(transfer);
}

function reviewedTransfer(input, source, destination) {
  requireThat(
    source ? source.githubRepository && !destination.githubRepository : destination.githubRepository,
    'Choose a move between a local folder and a GitHub-backed folder.'
  );
  if (source) requireDeletionConfirmation(input);
}

function requireDeletionConfirmation(input) {
  if (input.action === 'move')
    requireThat(input.confirmed === true, 'Confirm the GitHub issue deletions before moving.');
}

function githubSourcePlan(snapshot, input, destination, source) {
  return githubMovePlan({
    records: snapshot.issues.map((issue) => ({ ...issue, id: issue.number })),
    links: githubIssueLinks(snapshot.issues),
    input,
    destination,
    source,
  });
}

function updateCache(folder, snapshot) {
  if (snapshot?.repository === folder.githubRepository) return snapshot;
  return { repository: folder.githubRepository, issues: [] };
}

export class GitHubIssueFolders {
  constructor(service, { client = githubIssuesClient, records = factoryIssueRecords, flows } = {}) {
    this.service = service;
    this.client = client;
    this.records = records;
    this.flows = flows;
    this.active = false;
  }

  folder(name) {
    const { root } = this.service;
    const folder = readIssueFolderSettings(root).find((folder) => folder.name === name);
    requireThat(folder && !folder.settingsErrors.length, 'Choose a configured issue folder.');
    requireAvailableDirectory(folder.directory);
    return { id: folder.id, name: folder.name, githubRepository: folder.githubRepository };
  }

  path(folder) {
    return join(this.service.root, '.issues', 'github-issues', folder.id + '.json');
  }

  cached(folder) {
    let file;
    try {
      file = readJson(this.path(folder));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return updateCache(folder, file);
  }

  install(folder, snapshot) {
    const path = this.path(folder);
    mkdirSync(join(this.service.root, '.issues', 'github-issues'), { recursive: true });
    writeJson(path, snapshot);
  }

  async load(folder, client) {
    const snapshot = await repositorySnapshot(client, folder.githubRepository);
    this.install(folder, snapshot);
    return snapshot;
  }

  async move(input) {
    const destination = this.folder(input.folder);
    const source = input.sourceFolder ? this.folder(input.sourceFolder) : null;
    reviewedTransfer(input, source, destination);
    const remote = source ?? destination;
    const client = this.connect(remote);
    const bridge = this.records(this.service, this.flows());
    const snapshot = await this.load(remote, client);
    const plan = source
      ? githubSourcePlan(snapshot, input, destination, source)
      : await factorySourcePlan(bridge, input, destination);
    return this.applyMove({ input, source, remote, destination, client, bridge, snapshot, plan });
  }

  async applyMove({ input, source, remote, destination, client, bridge, snapshot, plan }) {
    if (input.action === 'preview-move') return plan.preview;
    requireThat(input.basis === plan.preview.basis, 'The issues or their links changed. Review the move again.');
    const results = moveResults(plan);
    const transfer = {
      destination,
      client,
      bridge,
      snapshot,
      plan,
      results,
      refresh: (next) => {
        this.install(remote, next);
        transfer.snapshot = next;
      },
    };
    if (source) await moveOutOfGitHub(transfer);
    else await moveIntoGitHub(transfer);
    return { results: [...results.values()] };
  }

  connect(folder) {
    requireThat(folder.githubRepository, 'Choose a GitHub-backed folder.');
    return this.client(this.service.root, folder.githubRepository);
  }

  async edit(action, folder, input, client) {
    const snapshot = this.cached(folder);
    if (action === 'create') {
      const issue = await client.create(checkedFields(input, { create: true }));
      this.install(folder, replaceCachedIssue(snapshot, issue));
      return { ...cacheView(this.cached(folder)), created: { number: issue.number, url: issue.html_url } };
    } else {
      const issue = checkedIssue(await client.get(input.number));
      await this.editExisting(action, folder, issue, input, client, snapshot);
    }
    return cacheView(this.cached(folder));
  }

  async editExisting(action, folder, issue, input, client, snapshot) {
    if (action === 'edit') {
      const fields = checkedFields(input);
      if (fields.body !== undefined) fields.body = issueBody(fields.body, issue.body);
      const updated = await client.update(issue.number, fields);
      this.install(folder, replaceCachedIssue(snapshot, updated));
      return;
    }
    if (linkActions.has(action)) {
      const child = await editGitHubLink(action, issue, input.childNumber, client);
      this.install(folder, updateCachedLink(snapshot, issue.number, child.number, action === 'attach'));
      return;
    }
    return editGitHubComment(action, issue, input, client);
  }

  githubFolders() {
    return readIssueFolderSettings(this.service.root).filter(({ githubRepository }) => githubRepository);
  }

  sidebarView() {
    return Object.fromEntries(
      this.githubFolders().map((folder) => {
        const { repository, issues } = this.cached(folder);
        return [
          folder.name,
          {
            repository,
            issues: issues.map(({ number, title, state, children }) => ({ number, title, state, children })),
          },
        ];
      })
    );
  }

  async refreshAll() {
    const errors = [];
    for (const folder of this.githubFolders()) {
      try {
        await this.load(folder, this.connect(folder));
      } catch (error) {
        errors.push(folder.name + ': ' + error.message);
      }
    }
    return { folders: this.sidebarView(), errors };
  }

  async read(input) {
    if (input.action === 'view-all') return { folders: this.sidebarView() };
    const folder = this.folder(input.folder);
    requireThat(folder.githubRepository, 'Choose a GitHub-backed folder.');
    if (input.action === 'view') return cacheView(this.cached(folder));
    const { issue, comments } = await remoteDetails(this.connect(folder), input.number);
    return { issue: visibleIssue(issue), comments: visibleComments(comments) };
  }

  async dispatch(input) {
    if (moveActions.has(input.action)) return this.move(input);
    const folder = this.folder(input.folder);
    const client = this.connect(folder);
    if (input.action === 'open-workflow') return this.openWorkflow(folder, input.number, client);
    if (input.action === 'refresh') return cacheView(await this.load(folder, client));
    requireThat(issueActions.has(input.action), 'Choose a GitHub issue action.');
    return this.edit(input.action, folder, input, client);
  }

  async openWorkflow(folder, number, client) {
    const issue = checkedIssue(await client.get(number));
    const record = preservedIssueId(issue) ? readGitHubFactoryRecord(issue, await client.comments(number)) : null;
    const flows = this.flows();
    const issueId = await this.records(this.service, flows).openWorkflow(
      { ...visibleIssue(issue), repository: folder.githubRepository },
      folder,
      record
    );
    this.install(folder, replaceCachedIssue(this.cached(folder), issue));
    await flows.refreshGitHubWorkflowRequest(issueId);
    await flows.syncGitHubProgress(issueId);
    this.service.flowChanges?.notify('flow', issueId);
    return { issueId };
  }

  async action(input) {
    if (readActions.has(input.action)) return this.read(input);
    this.service.ownServer();
    requireThat(!this.active, 'Wait for the current GitHub issue operation to finish.');
    this.active = true;
    try {
      if (input.action === 'refresh-all') return await this.refreshAll();
      return await this.dispatch(input);
    } finally {
      this.active = false;
    }
  }
}

async function editGitHubLink(action, parent, childNumber, client) {
  requireThat(childNumber !== parent.number, 'An issue cannot contain itself.');
  const child = checkedIssue(await client.get(childNumber));
  await client[action](parent.number, child.id);
  return child;
}

async function editGitHubComment(action, issue, input, client) {
  requireThat(typeof input.body === 'string' && input.body.trim(), 'Enter a comment.');
  if (action === 'comment') return client.comment(issue.number, input.body);
  const comments = await client.comments(issue.number);
  const before = visibleComments(comments).find(({ id }) => id === input.commentId);
  requireThat(before, 'Choose a comment on this issue.');
  return client.updateComment(before.id, commentBody(input.body, comments.find(({ id }) => id === before.id).body));
}
