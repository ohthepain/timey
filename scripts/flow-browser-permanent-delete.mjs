import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { revealInboxRow, writeBrowserIssue, removeBrowserIssues } from './flow-browser-fixture.mjs';
import { LocalNotes } from './factory-ui/local-notes.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { cleanReleasedIssueUploads, ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { uploadKey } from './factory-ui/stores/asset-claims.mjs';

export async function confirmPermanentDelete(page, dialog) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (candidate) =>
        candidate.url().endsWith('/api/project-issue-deletion') &&
        candidate.request().method() === 'POST' &&
        candidate.request().postDataJSON().action === 'delete'
    ),
    dialog.getByRole('button', { name: 'Delete permanently', exact: true }).click(),
  ]);
  assert.ok(response.ok(), await response.text());
  await dialog.waitFor({ state: 'hidden' });
  return response.json();
}

export async function permanentDeleteAction(page, target, status) {
  const dialog = page.getByRole('dialog', { name: 'Action list', exact: true });
  if (!(await dialog.isVisible())) {
    await page.getByRole('switch', { name: 'Dev mode' }).check();
    await page.locator('#project-actions').click();
  }
  const card = dialog.locator('.server-action-card').filter({
    has: page.getByRole('heading', { name: 'Permanent Delete', exact: true }),
    hasText: target,
  });
  try {
    await card.getByText(status + ' · project-issue-deletion', { exact: true }).waitFor({ timeout: 15_000 });
  } catch (error) {
    const feedback = await card.allInnerTexts();
    throw new Error(`Actions did not show ${target} as ${status}. ${feedback}`, { cause: error });
  }
  return { card, close: () => dialog.getByRole('button', { name: 'Close action list' }).click() };
}

function heldPhase() {
  const release = Promise.withResolvers();
  return {
    entered: false,
    release: release.resolve,
    async pause() {
      this.entered = true;
      await release.promise;
    },
  };
}

function holdIssueRemoval(stores, issueId, removal) {
  const { coordination } = stores;
  const commit = coordination.commit;
  coordination.commit = async function (operation, expected, writes, token) {
    if (writes.some(({ key, value }) => key === 'catalog/' + issueId && value?.state === 'deleted'))
      await removal.pause();
    return commit.call(this, operation, expected, writes, token);
  };
  return () => {
    coordination.commit = commit;
  };
}

async function installS3Fixture(stores, caseName, cleanup) {
  const bucket = 'permanent-delete-' + caseName;
  const objects = new Map();
  let fail = caseName === 'failure';
  const commands = {
    PutObjectCommand({ Key, ContentLength }) {
      objects.set(Key, ContentLength);
      return {};
    },
    HeadObjectCommand({ Key }) {
      if (!objects.has(Key)) throw Object.assign(Error('Missing fixture object'), { name: 'NotFound' });
      return { ContentLength: objects.get(Key), ETag: '"disposable-fixture"' };
    },
    GetBucketVersioningCommand() {
      return {};
    },
    async DeleteObjectsCommand({ Delete }) {
      const [{ Key, ETag }, ...remaining] = Delete.Objects;
      assert.equal(ETag, '"disposable-fixture"');
      assert.equal(remaining.length, 0);
      assert.ok(objects.has(Key));
      await cleanup.pause();
      if (fail) return { Errors: [{ Key, Code: 'AccessDenied' }] };
      objects.delete(Key);
      return {};
    },
  };
  const client = {
    async send(command) {
      const { name } = command.constructor;
      assert.equal(command.input.Bucket, bucket);
      assert.ok(Object.hasOwn(commands, name), 'Unexpected S3 command ' + name);
      return commands[name](command.input);
    },
  };
  const store = await openArtifactStore(
    { id: bucket, kind: 's3', bucket, region: 'us-east-1' },
    { root: stores.root, projectId: stores.projectId, s3Client: client }
  );
  stores.artifactStores.set(store.id, store);
  return {
    store,
    objects,
    allowDelete() {
      fail = false;
    },
    close() {
      stores.artifactStores.delete(store.id);
    },
  };
}

async function saveNoteAndOpenIssue({ page, notes, issue, text, poll }) {
  await page.locator('#local-note-quick').click();
  await page.locator('#local-note-text').fill(text);
  await page.locator('#local-note-form button[type="submit"]').click();
  await page.getByRole('button', { name: text, exact: true }).waitFor();
  assert.ok(notes.read().some((note) => note.text === text));
  await (await revealInboxRow(page, issue)).click();
  await poll(
    () => page.locator('#issue-title').innerText(),
    (title) => title === issue.title,
    'Another issue opens'
  );
  return { savedNote: text, openedIssue: issue.title };
}

async function verifyDeletePhase({ page, poll, screenshot, caseName, target, phase, label, issue, notes }) {
  await poll(() => phase.entered, Boolean, 'Deletion reached ' + label);
  const action = await permanentDeleteAction(page, target.title, 'running');
  await action.card.getByText(label, { exact: true }).waitFor();
  await action.close();
  const changed = await saveNoteAndOpenIssue({ page, notes, issue, text: caseName + ' while ' + label, poll });
  const stillRunning = await permanentDeleteAction(page, target.title, 'running');
  await stillRunning.card.getByText(label, { exact: true }).waitFor();
  const actionText = await stillRunning.card.innerText();
  await screenshot('permanent-delete-' + caseName + '-' + issue.id);
  return { action: actionText, ...changed };
}

async function runPermanentDelete({ page, service, project, stores, poll, screenshot, notes, others, caseName }) {
  const target = { id: '20261130-permanent-delete-' + caseName, title: 'Disposable Permanent Delete ' + caseName };
  await writeBrowserIssue(project, { ...target, body: 'Owns the disposable S3 object for this browser scenario.' });
  const removal = heldPhase();
  const cleanup = heldPhase();
  const fixture = await installS3Fixture(stores, caseName, cleanup);
  const restore = holdIssueRemoval(stores, target.id, removal);
  try {
    const artifact = await fixture.store.put({ body: 'Exclusive object for Permanent Delete ' + caseName });
    const key = 'evidence/' + target.id;
    await stores.records.commit({
      operationId: 'fixture-evidence-' + target.id,
      expected: [{ key, revision: null }],
      writes: [{ key, value: { refs: [artifact] } }],
    });
    await page.goto('/?issue=' + target.id);
    const sidebarIssue = await revealInboxRow(page, target);
    await page.getByRole('button', { name: 'Delete issue', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Permanently delete issue', exact: true });
    await dialog.getByText(target.title, { exact: false }).waitFor();
    await confirmPermanentDelete(page, dialog);
    await sidebarIssue.waitFor({ state: 'detached' });
    const catalog = () => stores.coordination.get('catalog/' + target.id);
    assert.notEqual((await catalog()).value.state, 'deleted', 'The issue is hidden before the tombstone commits.');
    const check = { page, poll, screenshot, caseName, target, notes };
    const removing = await verifyDeletePhase({
      ...check,
      phase: removal,
      label: 'Removing issues…',
      issue: others[0],
    });
    await sidebarIssue.waitFor({ state: 'detached' });
    removal.release();
    const cleaning = await verifyDeletePhase({
      ...check,
      phase: cleanup,
      label: 'Cleaning up S3 objects…',
      issue: others[1],
    });
    assert.equal((await catalog()).value.state, 'deleted');
    assert.equal(fixture.objects.size, 1, 'The fixture object remains until the S3 response is released.');
    cleanup.release();
    const failed = caseName === 'failure';
    const action = await permanentDeleteAction(page, target.title, failed ? 'failed' : 'completed');
    const terminal = await action.card.innerText();
    if (failed) assert.match(terminal, /AccessDenied/);
    assert.equal(fixture.objects.size, Number(failed));
    await screenshot('permanent-delete-' + caseName + '-result');
    await action.close();
    if (failed) {
      fixture.allowDelete();
      await cleanReleasedIssueUploads(service, [uploadKey(fixture.store.describeUpload(artifact))]);
      assert.equal(fixture.objects.size, 0);
    }
    fixture.close();
    return { modalDismissedWhileIssuePresent: true, hiddenBeforeTombstone: true, removing, cleaning, terminal };
  } finally {
    removal.release();
    cleanup.release();
    restore();
  }
}

export async function permanentDeleteBrowserChecks({
  page,
  service,
  project,
  poll,
  screenshot,
  output,
  candidate,
  command,
}) {
  const stores = await ensureProjectStores(service);
  const notes = new LocalNotes(project);
  const others = [
    { id: '20261130-delete-other-removal', title: 'Open during issue removal' },
    { id: '20261130-delete-other-cleanup', title: 'Open during S3 cleanup' },
  ];
  for (const issue of others) await writeBrowserIssue(project, { ...issue, body: 'Navigation fixture.' });
  const before = new Set(notes.read().map(({ id }) => id));
  const options = { page, service, project, stores, poll, screenshot, notes, others };
  const success = await runPermanentDelete({ ...options, caseName: 'success' });
  const failure = await runPermanentDelete({ ...options, caseName: 'failure' });
  writeFileSync(
    join(output, 'permanent-delete.json'),
    JSON.stringify({ candidate, command, success, failure }, null, 2) + '\n'
  );
  await page.goto('about:blank');
  for (const { id } of notes.read()) {
    if (!before.has(id)) notes.action({ action: 'delete', id, basis: notes.view().basis });
  }
  await removeBrowserIssues(
    project,
    others.map(({ id }) => id)
  );
}
