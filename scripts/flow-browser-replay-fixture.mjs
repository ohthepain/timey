import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';

function replaceInFixture(path, anchor, replace) {
  registerHooks({
    load(url, context, next) {
      const loaded = next(url, context);
      if (!url.endsWith('/scripts/' + path)) return loaded;
      const source = Buffer.from(loaded.source).toString('utf8');
      assert.equal(source.split(anchor).length, 2, 'The fixture replay needs one anchor in ' + path);
      return { ...loaded, source: source.replace(anchor, () => replace(anchor)) };
    },
  });
}

function delayReopenedWork() {
  replaceInFixture(
    'factory-ui/flow-service.mjs',
    'const admitted = await this.attemptMetadata(block, () =>',
    (anchor) => `if (issue.id === '20261126-follow-up-archived' && block.kind === 'work') {
      console.log('Fixture: delaying follow-up Work admission for 16 seconds');
      await new Promise((resolve) => setTimeout(resolve, 16_000));
    }
    ${anchor}`
  );
}

function useClassicScrollbars() {
  replaceInFixture(
    'flow-browser.mjs',
    'page = await context.newPage();',
    (anchor) => `
    runner.scrollbar = 'classic-15px';
    await context.route('**/flow.css*', async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      await route.fulfill({
        response,
        body: body + '\\n.sidebar-content::-webkit-scrollbar { width: 15px; }\\n',
      });
    });
    ${anchor}`
  );
}

function dropReplyWatchNotification() {
  const append = fs.appendFileSync;
  const watch = fs.watch;
  let mutedUntil = 0;
  fs.appendFileSync = function (path, data, options) {
    if (
      typeof path === 'string' &&
      path.endsWith('/messages.jsonl') &&
      String(data).includes('A saved response arrived while the comment was being drafted.')
    ) {
      mutedUntil = Date.now() + 18_000;
      console.log('Fixture: suppressing filesystem notifications for the saved reply');
    }
    return append.call(this, path, data, options);
  };
  fs.watch = function (path, options, listener) {
    if (typeof listener !== 'function') return watch.call(this, path, options, listener);
    return watch.call(this, path, options, (...args) => {
      if (Date.now() >= mutedUntil) listener(...args);
    });
  };
  syncBuiltinESMExports();
  replaceInFixture(
    'flow-browser-chat-progress.mjs',
    'await noteField.fill(userNote);',
    (anchor) => anchor + '\n    await page.waitForTimeout(1500);'
  );
}

if (process.env.TIMEY_FLOW_BROWSER_FIXTURE === 'delayed-work-admission') delayReopenedWork();
if (process.env.TIMEY_FLOW_BROWSER_FIXTURE === 'missed-conversation-notification') dropReplyWatchNotification();
if (process.env.TIMEY_FLOW_BROWSER_CLASSIC_SCROLLBAR === '1') useClassicScrollbars();
