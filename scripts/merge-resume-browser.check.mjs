import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { createFlowObserver } from './factory-ui/flow-observer.mjs';
import { makeBlock } from './factory-ui/flow-store.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

async function pausedMerge(service) {
  const { flows } = service;
  const issue = await savedIssue(service, 'release');
  const flow = flows.read(flows.selected(issue.id));
  const request = flow.blocks[0];
  const merge = makeBlock('merge', [request.id]);
  merge.attempts.push({
    id: 'paused-merge',
    status: 'stopped',
    startedAt: '2026-12-23T21:02:57Z',
    endedAt: '2026-12-23T21:03:10Z',
    summary: 'Merge paused. Resume to continue from saved progress.',
  });
  flow.blocks = [request, merge];
  flow.destination = { branch: 'dev', pr: 42 };
  return flows.store.save(flow, flow.revision);
}

function installProvider(service) {
  const config = { provider: 'github', repository: 'fixture/repo', remote: 'origin', target: 'dev' };
  writeFileSync(join(service.root, '.issues/git-settings.json'), JSON.stringify(config));
  const repo = { full_name: config.repository };
  const reads = [];
  const provider = {
    config,
    async inspect(number) {
      reads.push(number);
      if (reads.length === 2) throw Object.assign(Error('fetch failed'), { code: 'ENETUNREACH' });
      return {
        number,
        html_url: 'https://github.com/fixture/repo/pull/42',
        state: 'open',
        head: { sha: 'candidate', repo },
        base: { ref: 'dev', repo },
      };
    },
  };
  service.flows.observer.close();
  service.flows.observer = createFlowObserver(service, { provider });
  return reads;
}

test('Resume retries an interrupted GitHub lookup and runs Merge once', async (t) => {
  const { service, browser, server, executions } = await flowChromeFixture(t);
  const flow = await pausedMerge(service);
  const reads = installProvider(service);
  const finish = Promise.withResolvers();
  const executor = service.flows.executor;
  const run = executor.run.bind(executor);
  executor.run = async (ctx) => {
    const result = await run(ctx);
    await finish.promise;
    return result;
  };
  t.after(() => finish.resolve());
  await service.flows.observer.observe(flow);
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(10000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?issue=' + flow.issueId);
  const control = page.locator('#issue-playback[data-playback-mode="resume"]');
  await control.waitFor();
  await control.scrollIntoViewIfNeeded();
  const tutorial = await captureTutorial(
    'Factory',
    [
      {
        screen: page.locator('body'),
        control,
        instruction: 'Select Resume to continue the paused Merge.',
        expected: 'Factory retries the interrupted GitHub lookup and starts a single new Merge attempt.',
        async act() {
          assert.deepEqual(reads, [42]);
          await control.click();
          await page.locator('.block-card[data-block="' + flow.blocks[1].id + '"] .block-status.running').waitFor();
          await t.waitFor(() => assert.equal(executions.length, 1));
          assert.deepEqual(
            executions.map((entry) => entry.block),
            [flow.blocks[1].id]
          );
          assert.deepEqual(reads, [42, 42, 42, 42]);
        },
      },
    ],
    '20261228T191803025-d6c27eefa3436f75'
  );
  finish.resolve();
  await service.flows.active.get(flow.issueId)?.task;
  assert.equal(executions.length, 1);
  const command = ['node', '--test', 'scripts/merge-resume-browser.check.mjs'];
  mkdirSync('.issues/evidence', { recursive: true });
  writeFileSync(
    '.issues/evidence/resume-browser.json',
    JSON.stringify({ reads, executions, walkthroughs: [{ ...tutorial, command }] })
  );
});
