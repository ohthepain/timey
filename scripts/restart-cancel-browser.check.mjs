import assert from 'node:assert/strict';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';
import { serverControl } from './factory-ui/server-control.mjs';
import { createBossAutoRestart } from './factory-ui/boss-auto-restart.mjs';
import { saveAutoRestartSetting } from './factory-ui/project-settings.mjs';
import { git } from './factory-ui/common.mjs';

async function cancelRequest(page, service, phase) {
  const control = page.getByRole('button', { name: 'Cancel restart' });
  const restart = page.getByRole('button', { name: 'Restart server', exact: true });
  await control.waitFor();
  assert.equal(await control.isEnabled(), true);
  assert.equal(service.autoRestart.status().phase, phase);
  await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Select Cancel restart while the restart is ' + phase + '.',
      expected: 'Restart server returns and Factory stays online.',
      async act() {
        await control.click();
        await restart.waitFor();
        assert.equal(service.serverControl.status().autoRestart, null);
      },
    },
  ]);
  service.autoRestart = createBossAutoRestart(service);
  await page.reload();
  await restart.waitFor();
  assert.equal(service.autoRestart.status(), null);
}

test('Factory cancels pending, draining and blocked restarts until handoff', async (t) => {
  const { service, browser, server } = await flowChromeFixture(t);
  service.runtimeIdentity = { checkout: service.root, branch: 'dev', revision: git(service.root, 'rev-parse', 'HEAD') };
  service.bossBusy = () => true;
  saveAutoRestartSetting(service.root, true, false);
  service.autoRestart = createBossAutoRestart(service);
  service.serverControl.close();
  service.serverControl = serverControl(service, () => assert.fail('unexpected restart'));
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(6000);
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.getByRole('button', { name: 'Restart server', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Restart server' })
    .getByRole('button', { name: 'Restart', exact: true })
    .click();
  await cancelRequest(page, service, 'draining');

  service.autoRestart.enqueue({
    id: 'merge',
    source: 'issue',
    branch: 'dev',
    revision: 'c'.repeat(40),
    delivery: { issues: [] },
  });
  await page.reload();
  await cancelRequest(page, service, 'pending');

  service.autoRestart.requireDelivery('b'.repeat(40));
  await page.reload();
  await cancelRequest(page, service, 'draining');

  service.autoRestart.requireDelivery('d'.repeat(40));
  await service.autoRestart.start(
    () => assert.fail('no upstream'),
    () => true
  );
  await page.reload();
  await page.getByRole('button', { name: 'Retry restart' }).waitFor();
  await cancelRequest(page, service, 'blocked');

  service.serverControl.request(false);
  let handedOff = false;
  await service.autoRestart.start(
    () => {
      handedOff = true;
    },
    () => true
  );
  assert.ok(handedOff);
  await page.reload();
  const restarting = page.getByRole('button', { name: 'Restarting…' });
  await restarting.waitFor();
  assert.ok(await restarting.isDisabled());
  assert.throws(() => service.serverControl.cancel(), /already started/);
});
