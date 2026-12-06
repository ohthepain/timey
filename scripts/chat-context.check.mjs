import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { discussionContext, ProjectDiscuss } from './factory-ui/project-discuss.mjs';

const threadId = '0199537e-0300-7100-a123-abc14567def0';
const message = (role, text) => ({ type: 'message', role, content: [{ type: 'input_text', text }] });
const item = (payload) => ({ type: 'response_item', payload });
const usage = (total_tokens, model_context_window) => ({
  type: 'event_msg',
  payload: { type: 'token_count', info: { last_token_usage: { total_tokens }, model_context_window } },
});
const serialize = (records) => records.map((record) => JSON.stringify(record)).join('\n') + '\n';

function fixture(t) {
  const proofs = new URL('../.issues/evidence', import.meta.url).pathname;
  mkdirSync(proofs, { recursive: true });
  const root = mkdtempSync(join(proofs, 'context-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const path = join(root, 'rollout-context-' + threadId + '.jsonl');
  const discuss = new ProjectDiscuss({ root });
  const sessionId = 'context-conversation';
  discuss.save({
    id: sessionId,
    threadId,
    contextPath: path,
    draft: { text: 'Unsent draft marker.' },
    queue: [{ text: 'Queued message marker.' }],
  });
  writeFileSync(
    path,
    serialize([
      { type: 'session_meta', payload: { id: threadId, base_instructions: { text: 'Base working instructions.' } } },
      item(message('developer', 'Initial working instructions.')),
      item(message('user', 'Old context marker.')),
      item(message('user', 'Attached file "example.md" (saved original):\nThe full file.')),
      item({ type: 'function_call_output', output: 'The full tool result.\nSecond line.' }),
      usage(250, 1000),
    ])
  );
  return { path, load: (_, details) => discussionContext(discuss, sessionId, details) };
}

test('the conversation context returns provider usage, entries and the post-compaction replacement history', async (t) => {
  const { path, load } = fixture(t);
  const initial = await load();
  assert.equal(initial.tokens, 250);
  assert.equal(initial.limit, 1000);
  assert.deepEqual(
    initial.entries.map(({ category }) => category),
    ['instructions', 'instructions', 'messages', 'files', 'tools']
  );
  assert.ok(initial.entries.some(({ content }) => content === 'The full tool result.\nSecond line.'));
  assert.doesNotMatch(JSON.stringify(initial), /Unsent draft marker|Queued message marker/);
  appendFileSync(
    path,
    serialize([
      {
        type: 'compacted',
        payload: {
          message: 'Conversation summary marker.',
          replacement_history: [
            message('user', 'Conversation summary marker.'),
            message('developer', 'Replacement working instructions.'),
          ],
        },
      },
      item(message('user', 'New context marker.')),
      usage(75),
    ])
  );
  const compacted = await load();
  assert.equal(compacted.tokens, 75);
  assert.equal(compacted.limit, null);
  assert.deepEqual(
    compacted.entries.map(({ category, content }) => [category, content]),
    [
      ['instructions', 'Base working instructions.'],
      ['summaries', 'Conversation summary marker.'],
      ['instructions', 'Replacement working instructions.'],
      ['messages', 'New context marker.'],
    ]
  );
  assert.equal((await load('context-conversation', false)).entries.length, 0);
});

function polyfillPopover(window) {
  const { HTMLElement } = window;
  const matches = HTMLElement.prototype.matches;
  HTMLElement.prototype.matches = function matchesPopover(selector) {
    if (selector === ':popover-open') return this.hasAttribute('data-open');
    return matches.call(this, selector);
  };
  HTMLElement.prototype.showPopover = function showPopover() {
    this.setAttribute('data-open', '');
    this.dispatchEvent(new window.Event('toggle'));
  };
  HTMLElement.prototype.hidePopover = function hidePopover() {
    this.removeAttribute('data-open');
    this.dispatchEvent(new window.Event('toggle'));
  };
}

async function until(predicate) {
  for (let count = 0; count < 100; count++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('Context rendering did not reach the expected state');
}

test('the indicator appears beside the microphone and the open menu follows context changes', async (t) => {
  const { path, load } = fixture(t);
  const dom = new JSDOM('<div class="discuss-toolbar"><span id="mic"><button>Dictate</button></span></div>', {
    runScripts: 'outside-only',
  });
  t.after(() => dom.window.close());
  polyfillPopover(dom.window);
  dom.window.eval(readFileSync(new URL('./factory-ui/chat-context-ui.js', import.meta.url), 'utf8'));
  const anchor = dom.window.document.getElementById('mic');
  const update = dom.window.createChatContext({ anchor, load });
  const button = anchor.nextElementSibling;
  assert.equal(button.getAttribute('aria-label'), 'Context usage');
  update('context-conversation', 1);
  await until(() => button.textContent.includes('250 tokens · 25%'));
  button.click();
  const panel = button.nextElementSibling;
  await until(() => panel.querySelector('[data-context-category="messages"]'));
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.equal(panel.querySelectorAll('[data-context-category]').length, 5);
  const tool = panel.querySelector('[data-context-category="tools"]');
  tool.open = true;
  tool.querySelector('details').open = true;
  assert.equal(tool.querySelector('pre').textContent, 'The full tool result.\nSecond line.');

  appendFileSync(path, serialize([{ type: 'compacted', payload: { message: 'Newest summary marker.' } }, usage(10)]));
  update('context-conversation', 2);
  await until(() => button.textContent.includes('10 tokens · —%'));
  assert.match(panel.querySelector('[data-context-category="summaries"] pre').textContent, /Newest summary marker/);
  assert.doesNotMatch(panel.textContent, /Old context marker|Unsent draft marker/);
  assert.equal(button.title, 'Context limit unavailable');
});
