import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { digest, git } from './factory-ui/common.mjs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { flowChromeFixture, issuePage, savedIssue } from './flow-chrome-fixture.mjs';

async function checkLinks(page, dependent, prerequisite, capture) {
  for (const surface of ['#playback-status', '#open-issues', '#factory-queue-strip']) {
    const wait = page.locator(surface + ' [data-run-wait="' + dependent.id + '"]');
    const link = wait.locator('a[data-prerequisite="' + prerequisite.id + '"]');
    await link.waitFor();
    const status = surface === '#factory-queue-strip' ? page.locator(surface + ' [data-queue-status]') : wait;
    assert.match(await status.innerText(), surface === '#factory-queue-strip' ? /^Waiting for / : /Queued/i);
    assert.ok((await link.innerText()).includes(prerequisite.title));
    await capture(surface.slice(1));
    await link.click();
    await page.locator('#graph:not([inert])[data-issue="' + prerequisite.id + '"]').waitFor();
    assert.equal(await page.locator('#rename-issue').innerText(), prerequisite.title);
    await capture('opened-prerequisite');
    await page.goto(new URL('/?issue=' + dependent.id, page.url()).href);
    await page.locator('#playback-status [data-prerequisite]').waitFor();
  }
}

async function deliverWhileBusy(flows, prerequisite, page, capture) {
  const queue = flows.runCapacity.queue();
  const session = flows.runCapacity.session;
  const holder = await queue.grant(await queue.request({ issueId: 'holder', createdBy: session }), session);
  assert.ok(holder);
  const flow = flows.read(flows.selected(prerequisite.id));
  flow.merged = { pr: 42, revision: 'confirmed-merge', branch: 'dev', mergedAt: new Date().toISOString() };
  await flows.store.save(flow, flow.revision);
  await page
    .locator('#factory-queue-strip [data-queue-status]')
    .filter({ hasText: 'Waiting for Run capacity' })
    .waitFor();
  await capture('slot-wait');
  await queue.transition(holder);
}

function publishQueueProof(output, screenshots, scenario) {
  const root = process.cwd();
  const candidate = {
    revision: git(root, 'rev-parse', 'HEAD'),
    tree: git(root, 'rev-parse', 'HEAD^{tree}'),
    clean: !git(root, 'status', '--porcelain', '--untracked-files=all'),
  };
  const name = 'dependency-queue.zip';
  execFileSync('zip', ['-q', name, ...screenshots.keys()], { cwd: output });
  const archive = { name, sha256: digest(readFileSync(join(output, name))) };
  const files = Array.from(screenshots, ([name, sha256]) => ({ name, sha256 }));
  const results = [{ name: scenario, passed: true }];
  writeFileSync(
    join(output, 'focused-browser-results.json'),
    JSON.stringify({ candidate, passed: true, results, archive, files })
  );
}

test(
  'Work links its queued prerequisite on all surfaces and starts automatically after delivery and capacity',
  { timeout: 60000 },
  async (t) => {
    const output = process.env.TIMEY_FOCUSED_TEST_OUTPUT || '.issues/evidence/dependency-queue';
    mkdirSync(output, { recursive: true });
    const app = await flowChromeFixture(t);
    const { service, executions } = app;
    const prerequisite = await savedIssue(service, 'prerequisite');
    const dependent = await savedIssue(service, 'dependent', { prerequisite });
    await service.flows.runCapacity.queue().configure(1);
    const { page, errors } = await issuePage(app, dependent);
    page.setDefaultTimeout(14000);
    const screenshots = new Map();
    const capture = async (name) => {
      const file = name + '.png';
      const image = await page.screenshot({ path: join(output, file) });
      screenshots.set(file, digest(image));
    };
    try {
      const work = page.locator('#graph [data-block="' + dependent.blocks[1] + '"]');
      await work.click();
      const action = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/flow-action');
      await page.locator('#run-block').click();
      const response = await action;
      assert.equal(response.status(), 200, (await response.json()).error);
      await checkLinks(page, dependent, prerequisite, capture);
      assert.deepEqual(executions, []);
      await deliverWhileBusy(service.flows, prerequisite, page, capture);
      await work.locator('.block-status').filter({ hasText: 'Finished in' }).waitFor();
      assert.deepEqual(
        executions.map((x) => x.block),
        [dependent.blocks[1]]
      );
      await capture('pickup');
      assert.deepEqual(errors, []);
      if (process.env.TIMEY_FOCUSED_TEST_OUTPUT) publishQueueProof(output, screenshots, t.name);
    } catch (error) {
      await capture('failure');
      t.diagnostic(await page.locator('body').innerText());
      throw error;
    }
  }
);
