import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';

function restartFixture(service) {
  const calls = [];
  let current;
  const status = service.serverControl.status;
  function show(phase, stage, extra = {}) {
    current = { phase, stage, ...extra };
    service.flowChanges.notify('actions');
  }
  service.serverControl.status = () => ({ ...status(), supported: true, restartPhase: current?.phase });
  service.serverControl.request = (pull) => {
    calls.push(pull);
    show('draining');
    return service.serverControl.status();
  };
  service.autoRestart = {
    status: () => current,
    retry(revision) {
      calls.push(revision);
      show('restarting', 'pushing');
    },
  };
  return { show, calls };
}

function step(screen, control, instruction, expected, check) {
  return {
    screen,
    control,
    instruction,
    expected,
    async act() {
      await control.click();
      await check();
    },
  };
}

async function manualRestart(page, calls) {
  const screen = page.locator('body');
  const open = page.getByRole('button', { name: 'Restart server', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Restart server' });
  const pull = dialog.getByLabel('Pull latest changes');
  const restart = dialog.getByRole('button', { name: 'Restart', exact: true });
  await open.waitFor();
  const tutorial = await captureTutorial('Factory', [
    step(screen, open, 'Open Restart server.', 'Pull latest changes starts checked.', async () =>
      assert.equal(await pull.isChecked(), true)
    ),
    step(screen, pull, 'Clear Pull latest changes.', 'Factory will use the installed checkout.', async () =>
      assert.equal(await pull.isChecked(), false)
    ),
    step(
      screen,
      restart,
      'Select Restart.',
      'Factory waits for running work to finish without requesting a pull.',
      async () => {
        await page.getByText('Waiting for running work to finish.', { exact: true }).waitFor();
        assert.deepEqual(calls, [false]);
      }
    ),
  ]);
  return tutorial;
}

async function progress(page, show) {
  const status = page.locator('[data-auto-restart-message]');
  for (const [stage, text] of [
    ['pulling', 'Pulling'],
    ['resolving', 'Resolving'],
    ['validating', 'Validating'],
    ['restarting', 'Restarting'],
    ['verifying', 'Verifying'],
  ]) {
    show('restarting', stage, { push: { status: 'running' } });
    await status.filter({ hasText: text }).waitFor();
    assert.match(await status.innerText(), /Pushing/);
    assert.equal(await page.locator('[data-server-restart]').isDisabled(), true);
  }
}

async function publication(page, show, calls) {
  const screen = page.locator('body');
  const revision = 'a'.repeat(40);
  const push = {
    approvalRequired: true,
    commits: ['123abc Local work'],
    revision,
    remote: 'origin',
    remoteRef: 'refs/heads/dev',
  };
  show('blocked', null, { reason: 'Review unpublished work.', push });
  await page.getByText(/Review unpublished work.*123abc Local work/).waitFor();
  const approve = page.getByRole('button', { name: 'Approve push' });
  const retry = page.getByRole('button', { name: 'Retry restart' });
  assert.equal(await retry.isVisible(), false);
  const pushed = page.getByText('Pushing the merge resolution.', { exact: true });
  const approval = await captureTutorial('Factory', [
    step(
      screen,
      approve,
      'Review the local commits and approve this push.',
      'Factory starts the approved push.',
      async () => {
        await pushed.waitFor();
        assert.equal(calls.at(-1), revision);
      }
    ),
  ]);
  show('blocked', null, { reason: 'Push failed. Restore remote access and retry.' });
  await retry.waitFor();
  const recovery = await captureTutorial('Factory', [
    step(
      screen,
      retry,
      'After restoring access, retry the failed push.',
      'Factory retries without granting new approval.',
      async () => {
        await pushed.waitFor();
        assert.deepEqual(calls, [false, true, revision, undefined]);
      }
    ),
  ]);
  return [approval, recovery];
}

test('Restart server remembers pull choice and distinguishes publication approval from Retry', async (t) => {
  const { service, server, browser } = await flowChromeFixture(t);
  const { calls, show } = restartFixture(service);
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(5000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/');
  const manual = await manualRestart(page, calls);
  show(undefined);
  await page.reload();
  await page.getByRole('button', { name: 'Restart server', exact: true }).click();
  const pull = page.getByLabel('Pull latest changes');
  assert.equal(await pull.isChecked(), false);
  await pull.check();
  await page
    .getByRole('dialog', { name: 'Restart server' })
    .getByRole('button', { name: 'Restart', exact: true })
    .click();
  await page.getByText('Waiting for running work to finish.', { exact: true }).waitFor();
  assert.deepEqual(calls, [false, true]);
  await progress(page, show);
  const recordings = [manual, ...(await publication(page, show, calls))];
  const command = ['node', '--test', 'scripts/restart-pull-browser.check.mjs'];
  mkdirSync('.issues/evidence', { recursive: true });
  writeFileSync(
    '.issues/evidence/restart-browser.json',
    JSON.stringify({ walkthroughs: recordings.map((recording) => ({ ...recording, command })) })
  );
});
