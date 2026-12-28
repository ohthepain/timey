import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';

const folder = 'Save settings';
const child = '20261224T145800354-5813cddb7f1f02d2';

async function example(flows, description, kind, needsApproval = false, status = 'stopped') {
  const { issue, flow } = await flows.action({
    action: 'capture',
    folder,
    requestId: randomUUID(),
    description,
    type: 'feature',
    needsApproval,
    storageProfile: 'files',
  });
  if (kind) {
    flow.blocks
      .find((block) => block.kind === kind)
      .attempts.push({ id: randomUUID(), status, startedAt: new Date().toISOString() });
    await flows.store.save(flow, flow.revision);
  }
  return issue.id;
}

function verifyAttached(flows, master, ids) {
  for (const id of ids) {
    const issue = flows.selected(id);
    assert.equal(flows.groups.masterId(id), master);
    assert.equal(issue.state, 'backlog');
    assert.ok(flows.read(issue).blocks.every((block) => !block.attempts.length));
  }
}

async function cancelRewind(page, button, flows, id) {
  const before = flows.read(flows.selected(id));
  const message = Promise.withResolvers();
  page.once('dialog', async (dialog) => {
    await dialog.dismiss();
    message.resolve(dialog.message());
  });
  await button.click();
  assert.match(await message.promise, /Uncommitted changes in those worktrees will be lost/);
  assert.deepEqual(flows.read(flows.selected(id)), before);
  assert.equal(flows.groups.masterId(id), null);
}

async function createMaster(page, flows) {
  const ids = [
    await example(flows, 'Persist settings'),
    await example(flows, 'Show save progress', 'request', true),
    await example(flows, 'Show save failures', 'work'),
  ];
  await page.goto('/?folder=' + encodeURIComponent(folder));
  for (const id of ids) await page.locator('#member-' + id).check();
  await page.locator('[data-folder-command="group"]').click();
  await page.getByLabel('Discard existing work').check();
  const submit = page.locator('#folder-group-form button[type=submit]');
  await cancelRewind(page, submit, flows, ids[2]);
  assert.equal(flows.selected(ids[1]).state, 'needs-approval');
  for (const id of ids) assert.equal(flows.groups.masterId(id), null);
  await captureTutorial(
    'Factory',
    [
      {
        screen: page.locator('body'),
        control: submit,
        instruction:
          'Choose Discard existing work for this empty attempt. Create the master and confirm the rewind for Show save failures.',
        expected: 'All three issues join the master. Only the issue with Work attempts asks for a rewind.',
        async act() {
          const response = page.waitForResponse(
            (r) =>
              r.url().endsWith('/api/flow-action') &&
              r.request().postDataJSON()?.action === 'folder-group-create' &&
              r.ok()
          );
          await submit.click();
          const { issue } = await (await response).json();
          await page.locator('#issue-sub-issues [data-issue="' + ids[2] + '"]').waitFor();
          verifyAttached(flows, issue.id, ids);
        },
      },
    ],
    child
  );
  return flows.groups.masterId(ids[0]);
}

async function addToMaster(page, flows, master) {
  const id = await example(flows, 'Retry an interrupted save', 'work', true);
  const proposal = await example(flows, 'Remember selection', 'request', true);
  const running = await example(flows, 'Running draft', 'request', false, 'running');
  const fresh = await example(flows, 'Restore defaults');
  await page.goto('/?issue=' + master);
  const choice = page.locator('#issue-attach-choice');
  const attach = page.locator('#issue-attach-form button[type=submit]');
  await choice.selectOption(running);
  await attach.click();
  await page
    .getByText(/Running draft.*is running/)
    .first()
    .waitFor();
  assert.equal(flows.groups.masterId(running), null);
  assert.equal(flows.read(flows.selected(running)).blocks[0].attempts[0].status, 'running');
  for (const candidate of [fresh, proposal]) {
    await choice.selectOption(candidate);
    await attach.click();
    await page.locator('#issue-sub-issues [data-issue="' + candidate + '"]').waitFor();
    verifyAttached(flows, master, [candidate]);
  }
  await choice.selectOption(id);
  assert.equal(await attach.innerText(), 'Approve and attach');
  await cancelRewind(page, attach, flows, id);
  await captureTutorial(
    'Factory',
    [
      {
        screen: page.locator('body'),
        control: attach,
        instruction: 'Click Approve and attach, then confirm the separate rewind prompt.',
        expected: 'The master lists Retry an interrupted save without a second attachment attempt.',
        async act() {
          await attach.click();
          await page.locator('#issue-sub-issues [data-issue="' + id + '"]').waitFor();
          verifyAttached(flows, master, [id]);
        },
      },
    ],
    child
  );
}

test(
  'Mixed master creation and existing master attachment require separate consent only beyond Request',
  { timeout: 45000 },
  async (t) => {
    const { service, browser, server } = await flowChromeFixture(t);
    await ensureProjectStores(service);
    const { flows } = service;
    await flows.action({ action: 'create-folder', name: folder });
    const page = await browser.newPage({
      baseURL: 'http://127.0.0.1:' + server.address().port,
      viewport: { width: 1440, height: 1000 },
    });
    page.setDefaultTimeout(6000);
    const standalone = await example(flows, 'Keep my work', 'work');
    await page.goto('/?issue=' + standalone);
    await cancelRewind(page, page.locator('#discard-issue-work'), flows, standalone);
    const prompts = [];
    page.on('dialog', async (dialog) => {
      if (page.listenerCount('dialog') > 1) return;
      prompts.push(dialog.message());
      await dialog.accept();
    });
    const master = await createMaster(page, flows);
    await addToMaster(page, flows, master);
    assert.equal(prompts.length, 2);
    assert.match(prompts[0], /Show save failures/);
    assert.match(prompts[1], /Retry an interrupted save/);
  }
);
