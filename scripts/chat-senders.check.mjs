import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';
import { runRequestMessage } from './factory-ui/boss-chat.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';

async function historicalGrant(store, issueId) {
  const write = runRequestMessage({ id: 'old', issueId, issueNumber: 41 }, store.now());
  write.value.message.text = 'May I start?\n\n[Issue flow](/?issue=' + issueId + '&block=request)';
  write.value.completedAt = store.now();
  write.value.outcome = { status: 'granted', summary: 'I granted you a Run slot.' };
  await store.commit('old-grant', [{ key: write.key, revision: null }], [write]);
}

async function followGrant(page, origin, issueId, number, block) {
  await page.goto(origin + '/?issue=' + issueId + '&chat=issue');
  const log = page.locator('#issue-discuss-messages');
  const control = log.getByRole('link', { name: 'The Boss', exact: true });
  await control.waitFor();
  assert.equal(await log.getByRole('link', { name: /Coordination (results|outcome)|Issue flow/i }).count(), 0);
  const grant = page.locator('#boss-messages article').filter({ hasText: 'Hello issue #' + number + '.' });
  const sender = page.locator('#boss-messages').getByRole('link', { name: 'Issue #' + number, exact: true });
  const screen = page.locator('body');
  await captureTutorial('Factory', [
    {
      screen,
      control,
      instruction: 'Select The Boss on the slot grant.',
      expected: 'Boss Chat opens at the same reply.',
      async act() {
        await control.click();
        await grant.waitFor();
        assert.equal(new URL(page.url()).searchParams.get('operation'), await grant.getAttribute('id'));
        assert.deepEqual(await grant.locator('[data-chat-body] p').allTextContents(), [
          'Hello issue #' + number + '.',
          'I granted you a Run slot.',
        ]);
        assert.equal(
          await page
            .locator('#boss-messages')
            .getByRole('link', { name: /Issue flow|Coordination (results|outcome)/i })
            .count(),
          0
        );
        await sender.scrollIntoViewIfNeeded();
        assert.equal(
          await sender.locator('xpath=ancestor::article').locator('[data-chat-body]').innerText(),
          'May I start?'
        );
      },
    },
    {
      screen,
      control: sender,
      instruction: 'Select Issue #' + number + ' above “May I start?”.',
      expected: 'The issue opens with its ' + block + ' block selected.',
      async act() {
        await sender.click();
        await page.locator('.block-card[data-block="' + block + '"][aria-pressed="true"]').waitFor();
        assert.equal(new URL(page.url()).searchParams.get('issue'), issueId);
      },
    },
  ]);
}

test('Run requests and grants keep their destinations across old and new transcripts', async (t) => {
  const { browser, server, service } = await flowChromeFixture(t);
  const { coordination } = await ensureProjectStores(service);
  const old = await savedIssue(service, 'history');
  const current = await savedIssue(service, 'current');
  await historicalGrant(coordination, old.id);
  const queue = bossRunQueue(coordination);
  const request = await queue.request({ issueId: current.id, issueNumber: 42, blockId: 'work' });
  assert.ok(await queue.grant(request, service.flows.runCapacity.session));
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const origin = 'http://127.0.0.1:' + server.address().port;
  await followGrant(page, origin, current.id, 42, 'work');
  await followGrant(page, origin, old.id, 41, 'request');
});
