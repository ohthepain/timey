import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { importBrowserIssue, removeBrowserIssue } from './flow-browser-fixture.mjs';

const threadId = '0199537e-0300-7100-a123-abc14567def2';
const serialize = (records) => records.map((record) => JSON.stringify(record)).join('\n') + '\n';
const message = (role, text) => ({ type: 'message', role, content: [{ type: 'input_text', text }] });
const item = (payload) => ({ type: 'response_item', payload });
const meter = (total_tokens, model_context_window) => ({
  type: 'event_msg',
  payload: { type: 'token_count', info: { last_token_usage: { total_tokens }, model_context_window } },
});

async function openContext(composer, count) {
  const button = composer.getByRole('button', { name: 'Context usage' });
  await button.filter({ hasText: count }).waitFor();
  assert.equal(
    await button.evaluate((node) =>
      Boolean(node.previousElementSibling.querySelector('button[aria-label="Start dictation"]'))
    ),
    true
  );
  await button.click();
  const panel = composer.getByRole('region', { name: 'Context breakdown' });
  await panel.getByText('Messages', { exact: false }).first().waitFor();
  return { button, panel };
}

async function inspectEntry(panel, category, text) {
  const group = panel.locator('[data-context-category="' + category + '"]');
  await group.locator(':scope > summary').click();
  await group.locator('details > summary').click();
  await group.getByText(text, { exact: true }).waitFor();
}

function seedRollout(project) {
  const directory = join(project, '.issues/browser-context-source');
  mkdirSync(directory, { recursive: true });
  const path = join(directory, 'rollout-context-' + threadId + '.jsonl');
  writeFileSync(
    path,
    serialize([
      { type: 'session_meta', payload: { id: threadId, base_instructions: { text: 'Follow fixture guidance.' } } },
      item(message('user', 'Old context marker.')),
      item(message('user', 'Attached file "example.md" (saved original):\nThe full file.')),
      item({ type: 'function_call_output', output: 'The full tool result.' }),
      meter(250, 1000),
    ])
  );
  return { directory, path };
}

async function checkProjectComposer(page, path, session, discuss, screenshot) {
  await page.goto('/?projectTab=discuss&conversation=' + session.id);
  const dock = page.locator('#chat-composer-dock');
  await dock.locator('textarea').fill('Unsent fixture draft');
  const { button, panel } = await openContext(dock, '250 tokens · 25%');
  await inspectEntry(panel, 'tools', 'The full tool result.');
  await screenshot('chat-context-project-before-compaction');
  assert.doesNotMatch(await panel.textContent(), /Unsent fixture draft/);
  appendFileSync(path, serialize([item(message('assistant', 'A new assistant message.')), meter(310, 1000)]));
  discuss.change(session.id, (saved) => {
    saved.contextRevision = 1;
    saved.contextUsage = { tokens: 310, limit: 1000 };
  });
  await button.filter({ hasText: '310 tokens · 31%' }).waitFor();

  appendFileSync(
    path,
    serialize([
      {
        type: 'compacted',
        payload: {
          message: 'Current compaction summary.',
          replacement_history: [message('user', 'Current compaction summary.')],
        },
      },
      item(message('assistant', 'A new reply after compaction.')),
      meter(85, 1000),
    ])
  );
  discuss.change(session.id, (saved) => {
    saved.contextRevision = 2;
    saved.contextUsage = { tokens: 85, limit: 1000 };
  });
  await button.filter({ hasText: '85 tokens · 9%' }).waitFor();
  await inspectEntry(panel, 'summaries', 'Current compaction summary.');
  assert.doesNotMatch(await panel.textContent(), /Old context marker|The full tool result\.|Unsent fixture draft/);
  await screenshot('chat-context-project-after-compaction');
}

const inPlaceComposers = ['folder', 'folder-chat', 'report', 'night', 'markdown-chat', 'pinned'];

async function mountComposers(page, session) {
  await page.evaluate(
    ({ session, inPlaceComposers }) => {
      const frame = document.createElement('main');
      frame.id = 'context-composers-fixture';
      frame.style.cssText = 'height:100vh;overflow:auto;';
      document.body.prepend(frame);
      document.querySelectorAll('body > :not(#context-composers-fixture)').forEach((node) => {
        if (node.tagName !== 'TEMPLATE') node.hidden = true;
      });
      for (const prefix of inPlaceComposers) {
        const host = document.createElement('section');
        host.id = 'context-fixture-' + prefix;
        host.style.minHeight = '152px';
        frame.append(host);
        const chat = window.createProjectDiscussUI({
          rootId: host.id,
          idPrefix: prefix + '-context-fixture-',
          exactConversation: session,
          fixedConversation: true,
          request: async (url) => (await fetch(url)).json(),
        });
        window.contextProofChats ??= [];
        window.contextProofChats.push(chat);
      }
      void Promise.all(window.contextProofChats.map((chat) => chat.setVisible(true)));
    },
    { session: session.id, inPlaceComposers }
  );
}

async function checkSharedComposers(page, session, screenshot) {
  await mountComposers(page, session);
  try {
    for (const prefix of inPlaceComposers) {
      const composer = page.locator('#context-fixture-' + prefix);
      const { button, panel } = await openContext(composer, '85 tokens · 9%');
      await inspectEntry(panel, 'summaries', 'Current compaction summary.');
      await screenshot('chat-context-' + prefix);
      await button.click();
    }
  } finally {
    await page.goto('/');
  }
}

async function checkIssueComposer(page, project, discuss, path, screenshot) {
  const id = '20261206-issue-context-fixture';
  await importBrowserIssue(
    project,
    id,
    `---
id: ${id}
title: Issue context for browser proof
state: backlog
---

Show active context in the issue chat.
`
  );
  const { selected: session } = discuss.create(
    { requestId: 'issue-' + id },
    { ownership: { kind: 'issue', issueId: id } }
  );
  discuss.change(session.id, (saved) => Object.assign(saved, { threadId, contextPath: path }));
  try {
    await page.goto('/?issue=' + id);
    const [opened] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith('/api/issue-discuss-action')),
      page.locator('#issue-tab-chat').click(),
    ]);
    assert.equal((await opened.json()).selected?.id, session.id);
    const composer = page.locator('#chat-composer-dock');
    const { panel } = await openContext(composer, '85 tokens · 9%');
    await inspectEntry(panel, 'summaries', 'Current compaction summary.');
    await screenshot('chat-context-issue-workspace');
  } finally {
    await page.goto('/');
    rmSync(join(discuss.directory, session.id), { recursive: true, force: true });
    await removeBrowserIssue(project, id);
  }
}

async function checkAutomateInterview(page, service, path, screenshot) {
  const id = 'context-interview-fixture';
  const owner = service.projectHome.automateMe;
  const session = {
    version: 1,
    id,
    status: 'draft',
    durationValue: 4,
    durationUnit: 'weeks',
    destination: 'project',
    createdAt: new Date().toISOString(),
    messages: [],
    threadId,
    contextPath: path,
  };
  owner.sessions.set(id, session);
  owner.save(session);
  try {
    await page.goto('/?projectTab=automate');
    await page.locator('[data-home-session="automate"][data-session-id="' + id + '"]').click();
    const composer = page.locator('#home-automate-reply');
    const { panel } = await openContext(composer, '85 tokens · 9%');
    await inspectEntry(panel, 'summaries', 'Current compaction summary.');
    await screenshot('chat-context-automate-interview');
  } finally {
    await page.goto('/');
    owner.sessions.delete(id);
    rmSync(join(owner.directory, id + '.json'), { force: true });
  }
}

export async function chatContextBrowserChecks({ page, project, service, screenshot, output }) {
  const { directory, path } = seedRollout(project);
  if (!service.projectDiscuss) {
    await page.goto('/');
    const response = await page.request.get('/api/project-discuss');
    assert.ok(response.ok(), await response.text());
  }
  const discuss = service.projectDiscuss;
  const session = discuss.createSession('chat-context-fixture', {}, { title: 'Context usage fixture' });
  discuss.save({ ...session, threadId, contextPath: path });
  try {
    await checkProjectComposer(page, path, session, discuss, screenshot);
    await checkSharedComposers(page, session, screenshot);
    await checkIssueComposer(page, project, discuss, path, screenshot);
    await checkAutomateInterview(page, service, path, screenshot);
    writeFileSync(
      join(output, 'chat-context.json'),
      JSON.stringify(
        {
          actualProjectRoute:
            'The project composer showed 250 tokens (25%), then 310 (31%), then 85 (9%) after fixture compaction.',
          sharedComposerMounts: inPlaceComposers,
          actualIssueRoute: 'The issue composer opened the current compaction summary.',
          actualAutomateRoute: 'The Automate me interview composer opened the current compaction summary.',
          excluded: 'The unsent draft and replaced history were absent.',
          expanded: 'The full tool result and the replacement compaction summary were readable.',
        },
        null,
        2
      ) + '\n'
    );
  } finally {
    rmSync(join(discuss.directory, session.id), { recursive: true, force: true });
    rmSync(directory, { recursive: true, force: true });
  }
}
