import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { captureTutorial } from './capture-tutorial.mjs';
import { confirmPermanentDelete } from './flow-browser-permanent-delete.mjs';

const key = 'project/migration';

async function setRecords(records, values) {
  const writes = Object.entries(values).map(([key, value]) => ({ key, value }));
  const expected = await Promise.all(
    writes.map(async ({ key }) => ({ key, revision: (await records.get(key))?.revision ?? null }))
  );
  await records.commit({ operationId: randomUUID(), expected, writes });
}

async function raceDeletion(page, stores, target) {
  const original = stores.deleteIssue;
  stores.deleteIssue = async function (input) {
    assert.equal(input.issueId, target.id);
    await setRecords(stores.records, {
      [key]: {
        state: 'sealed',
        role: 'delete-evidence',
        id: 'peer',
        operationId: 'peer-delete',
        token: 'seal',
        issueIds: ['peer'],
      },
    });
    return original.call(this, input);
  };
  try {
    await page.goto('/?issue=' + target.id);
    await page.locator('#delete-issue').click();
    await confirmPermanentDelete(page, page.locator('#folder-delete-issues'));
    const feedback = page.locator('.deletion-feedback [role=alert]').filter({ hasText: 'peer-delete' });
    await feedback.waitFor({ timeout: 60000 });
    const message = await feedback.innerText();
    assert.match(message, /Permanent Delete.*unverified ownership.*verify the owner/);
    assert.ok(await stores.readIssue(target.id));
    console.log(target.id, message);
  } finally {
    stores.deleteIssue = original;
    await setRecords(stores.records, { [key]: null });
  }
}

async function blockedConfirmation(page, stores, target, reason) {
  const gate = await stores.records.get(key);
  const dialog = page.locator('#folder-delete-issues');
  await page.locator('#delete-issue').click();
  const control = dialog.locator('#folder-delete-confirm');
  await control.waitFor();
  await captureTutorial('Factory', [
    {
      screen: dialog,
      control,
      instruction: 'Confirm Permanent Delete for ' + target.title + '.',
      expected: 'The dialog explains why deletion is blocked and how to retry safely.',
      async act() {
        await control.click();
        await dialog.locator('#folder-delete-status').filter({ hasText: reason }).waitFor({ timeout: 10000 });
        assert.equal(await control.isVisible(), false);
        console.log(target.id, await dialog.innerText());
      },
    },
  ]);
  assert.deepEqual(await stores.records.get(key), gate);
  assert.ok(await stores.readIssue(target.id));
  await dialog.locator('#folder-delete-dismiss').click();
}

export async function checkDeletionGate(page, stores, target) {
  await raceDeletion(page, stores, target);
  await page.goto('/?issue=' + target.id);
  await page.locator('#delete-issue').waitFor();
  const role = 'artifacts';
  const storeId = stores.artifacts.id;
  const id = 'move-' + target.number;
  const operation = 'operations/' + id;
  const owner = {
    id,
    token: 'owner',
    runnerId: 'fixture-runner',
    kind: 'move-project-store',
    input: { role, storeId },
  };
  const seal = { state: 'sealed', role, storeId, id: owner.token, token: 'lock', operationId: id };
  await setRecords(stores.records, { [key]: seal });
  await blockedConfirmation(page, stores, target, /Permanent Delete.*unverified ownership.*verify the owner/);
  await setRecords(stores.records, { [operation]: { ...owner, status: 'pending' } });
  for (let attempt = 0; attempt < 2; attempt++)
    await blockedConfirmation(
      page,
      stores,
      target,
      /Permanent Delete.*migration.*fixture-runner.*Wait for it to finish/
    );
  const rolesKey = 'project/store-roles';
  const roles = (await stores.records.get(rolesKey)).value;
  await setRecords(stores.records, {
    [operation]: { ...owner, status: 'confirmed', confirmedAt: new Date().toISOString() },
    [rolesKey]: {
      ...roles,
      [role]: storeId,
      migrations: { ...roles.migrations, [role]: { operationId: id, token: owner.token } },
    },
  });
  assert.ok(await stores.records.get(key));
}

export async function verifyDeleted(page, stores, target, poll) {
  await poll(
    async () => (await stores.records.get('catalog/' + target.id))?.value.state,
    (state) => state === 'deleted',
    'Deletion did not finish',
    60000
  );
  await poll(
    () => stores.records.get(key),
    (gate) => !gate,
    'Seal was not released',
    60000
  );
  await page.reload();
  await page.locator('#issue-list').waitFor({ state: 'attached' });
  assert.equal((await stores.records.get('catalog/' + target.id)).value.state, 'deleted');
  assert.equal(await page.locator('#issue-list [data-issue="' + target.id + '"]').count(), 0);
  console.log(target.id, 'deleted after reload');
}
