import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LocalNotes } from './factory-ui/local-notes.mjs';
import { resolveIssueStorage } from './factory-ui/stores/settings.mjs';
import { listAvailableSkills } from './factory-ui/skills.mjs';
import { assertUserMessageBox } from './flow-browser-chat-style.mjs';
import { removeBrowserIssue, writeBrowserIssue } from './flow-browser-fixture.mjs';

export async function floatNoteBrowserChecks({ page, project, poll, screenshot, output, candidate }) {
  const issueId = '20261130-floating-note-fixture';
  const title = 'Original issue for floating notes';
  const text = 'Keep this floating draft.\nThe second line stays too.';
  const issueText = 'A note started on the original issue.';
  const notes = new LocalNotes(project);
  await writeBrowserIssue(project, { id: issueId, title, body: 'Exercise the original destination.' });
  try {
    await page.goto('/');
    await page.locator('#home-title').waitFor();
    const quick = page.getByRole('button', { name: '＋ Note' });
    const field = page.getByRole('textbox', { name: 'Note text' });
    const inline = page.locator('.local-notes form');
    const float = page.getByRole('button', { name: 'Float note' });
    const floating = page.getByRole('region', { name: 'Floating note' });
    const home = page.locator('.brand');
    const origin = page.locator(`#issue-list button[data-issue="${issueId}"]`);
    const waitForOrigin = () =>
      poll(
        () => page.locator('#issue-title').innerText(),
        (value) => value === title,
        title
      );
    await quick.click();
    const initialEditor = await inline.boundingBox();
    assert.ok(initialEditor);
    const controlCenters = await Promise.all(
      ['Float note', 'Cancel', 'Save note'].map(async (name) => {
        const button = await inline.getByRole('button', { name, exact: true }).boundingBox();
        return button.y + button.height / 2;
      })
    );
    assert.ok(controlCenters.every((center) => center === controlCenters[0]));
    const buttonBackground = await float.evaluate((button) => getComputedStyle(button).backgroundColor);
    assert.equal(buttonBackground, 'rgba(0, 0, 0, 0)');
    await field.fill(text);
    await float.click();
    const opened = await floating.boundingBox();
    assert.ok(opened);
    assert.ok(Math.abs(opened.width - initialEditor.width) <= 1);
    assert.ok(Math.abs(opened.height - 2 * initialEditor.height) <= 1);
    assert.equal(await field.inputValue(), text);

    await dragNoteWindow(page, page.locator('#floating-local-note-title'), 100, 60);
    const moved = await floating.boundingBox();
    assert.ok(moved.x > opened.x && moved.y > opened.y);
    assert.equal(moved.width, opened.width);
    assert.equal(moved.height, opened.height);
    await dragNoteWindow(page, page.locator('#floating-local-note-resize'), 80, 50);
    const resized = await floating.boundingBox();
    assert.ok(resized.width > moved.width && resized.height > moved.height);

    await page.goto('/?projectTab=reports');
    assert.deepEqual(await floating.boundingBox(), resized);
    assert.equal(await field.inputValue(), text);
    await origin.click();
    await waitForOrigin();
    assert.deepEqual(await floating.boundingBox(), resized);
    assert.equal(await field.inputValue(), text);
    await screenshot('floating-local-note');
    await floating.getByRole('button', { name: 'Dock note' }).click();
    assert.equal(await floating.isVisible(), false);
    const docked = await inline.getByRole('textbox', { name: 'Note text' }).inputValue();
    assert.equal(docked, text);
    await float.click();
    await floating.getByRole('button', { name: 'Save note' }).click();
    const projectRow = page
      .getByRole('listitem')
      .filter({ has: page.getByRole('button', { name: 'Keep this floating draft.' }) });
    await projectRow.waitFor();
    assert.equal(await projectRow.getByRole('link').count(), 0);

    await quick.click();
    await field.fill(issueText);
    await float.click();
    await home.click();
    await page.locator('#home-title').waitFor();
    assert.equal(await field.inputValue(), issueText);
    await floating.getByRole('button', { name: 'Save note' }).click();
    const issueRow = page
      .getByRole('listitem')
      .filter({ has: page.getByRole('button', { name: issueText, exact: true }) });
    await issueRow.waitFor();
    const issueLink = issueRow.getByRole('link', { name: /^Original issue/ });
    const savedIssueHref = await issueLink.getAttribute('href');
    assert.equal(savedIssueHref, '/?issue=' + issueId);
    await issueLink.click();
    await waitForOrigin();
    await issueRow.getByRole('button', { name: issueText }).click();

    const prompts = [];
    let acceptDiscard = false;
    const handleDiscard = async (dialog) => {
      prompts.push({ type: dialog.type(), message: dialog.message(), accepted: acceptDiscard });
      await (acceptDiscard ? dialog.accept() : dialog.dismiss());
    };
    page.on('dialog', handleDiscard);
    try {
      await float.click();
      const cancel = floating.getByRole('button', { name: 'Cancel note' });
      await cancel.click();
      await floating.waitFor({ state: 'hidden' });
      assert.deepEqual(prompts, []);

      await issueRow.getByRole('button', { name: issueText }).click();
      await field.fill('Discard this edit after declining once.');
      await float.click();
      await cancel.click();
      assert.equal(await floating.isVisible(), true);
      const afterDecline = await field.inputValue();
      assert.equal(afterDecline, 'Discard this edit after declining once.');
      acceptDiscard = true;
      await cancel.click();
      await floating.waitFor({ state: 'hidden' });
      assert.deepEqual(
        prompts.map(({ type, accepted }) => [type, accepted]),
        [
          ['confirm', false],
          ['confirm', true],
        ]
      );
      assert.match(prompts[0].message, /discard/i);
      await issueRow.getByRole('button', { name: issueText }).click();
      const afterDiscard = await field.inputValue();
      assert.equal(afterDiscard, issueText);
      await inline.getByRole('button', { name: 'Cancel', exact: true }).click();

      writeFileSync(
        join(output, 'float-note-proof.json'),
        JSON.stringify(
          {
            candidate,
            dimensions: { initialEditor, opened, moved, resized },
            buttonBackground,
            draftAfterNavigationAndDock: docked,
            saves: { project: text, issue: { text: issueText, href: savedIssueHref, title } },
            cancel: { unchangedPromptCount: 0, prompts, afterDecline, afterDiscard },
          },
          null,
          2
        ) + '\n'
      );
    } finally {
      page.off('dialog', handleDiscard);
    }
  } finally {
    for (const note of notes.view().notes.filter((note) => [text, issueText].includes(note.text))) {
      notes.action({ action: 'delete', id: note.id, basis: notes.view().basis });
    }
    await removeBrowserIssue(project, issueId);
  }
}

async function dragNoteWindow(page, handle, dx, dy) {
  const box = await handle.boundingBox();
  assert.ok(box);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 5 });
  await page.mouse.up();
}

export async function localNotesBrowserChecks({ page, service, project, poll, screenshot, output, candidate, runner }) {
  if (await page.locator('#discuss-draft').isVisible())
    await page.locator('#discuss-draft').fill('Pending draft at the Notes fixture boundary');
  await page.goto('about:blank');
  service.projectDiscuss?.close();
  service.projectDiscuss = null;
  const turns = [];
  const connection = { ready: async () => {}, call: async () => ({ data: [] }) };
  service.projectDiscussOptions = {
    modelSettings: () => ({
      defaults: { model: 'test', effort: 'high' },
      models: [{ id: 'test', name: 'Test' }],
      efforts: ['high'],
    }),
    skills: (scope) => listAvailableSkills(connection, project, scope),
    createProvider: () => ({
      async turn(session, message, context) {
        turns.push(message);
        if (message.text === 'How can I clarify this note?')
          return {
            text: 'Clarify the expected save behavior before capturing the issue.',
            recommendations: [
              {
                id: 'context-0',
                label: 'Clarify save behavior',
                prompt: 'What save behavior should the issue describe?',
              },
            ],
          };
        if (message.recommendation?.id === 'create-delete-next')
          return fixtureCreateAndAdvance(service, session, context);
        return { text: 'Let’s discuss this note.' };
      },
      close() {},
    }),
  };
  const notes = new LocalNotes(project);
  const second = await checkInlineEditor({ page, notes, project, poll, screenshot, output, candidate, runner });
  const field = page.locator('#local-note-text');
  const quick = page.locator('#local-note-quick');
  const row = page.locator(`[data-note-id="${second.id}"]`);
  await row.locator('summary').click();
  await row.locator('[data-note-action="down"]').click();
  await poll(
    () => notes.view().notes[1]?.id,
    (value) => value === second.id,
    'Manual note order'
  );
  await row.getByRole('checkbox').check();
  await poll(() => notes.get(second.id).done, Boolean, 'Note completion');
  await screenshot('local-notes-sidebar');
  await row.locator('[data-note-action="discuss"]').click();
  await page.locator('#discuss-draft').waitFor();
  await poll(
    () => page.locator('#discuss-draft').inputValue(),
    (value) => value === 'Ask me questions before creating the issue.',
    'Suggested first prompt'
  );
  assert.equal(turns.length, 0);
  assert.match(await page.locator('#discuss-messages').innerText(), /Edited second thought/);
  const draft = page.locator('#discuss-draft');
  await draft.fill('My own question about this note');
  await page.locator('#discuss-send').click();
  await poll(
    () => turns.length,
    (value) => value === 1,
    'Only explicit Send starts a reply'
  );
  await page.getByText('Let’s discuss this note.', { exact: true }).waitFor();
  const noteRow = page.locator(`[data-note-id="${second.id}"]`);
  await noteRow.locator('summary').click();
  await noteRow.locator('[data-note-action="issue"]').click();
  await page.locator('#capture-dialog[open]').waitFor();
  assert.equal(await page.locator('#capture-description').inputValue(), 'Edited second thought');
  await page.locator('#capture-description').fill('An issue from the quick note');
  await page.locator('#capture-form button[type="submit"]').click();
  await page.locator('[data-discuss-delete-note]').waitFor();
  const link = page.locator('#discuss-messages').getByRole('link', { name: 'the new issue', exact: true });
  assert.match(await link.getAttribute('href'), /\?issue=/);
  assert.ok(notes.get(second.id).issueId);
  const createdPrompts = page.locator('#discuss-note-actions');
  await createdPrompts.locator('[data-prompt-id="delete"]').waitFor();
  assert.equal(await createdPrompts.locator('[data-prompt-id="create"]').count(), 0);
  assert.equal(await createdPrompts.locator('[data-prompt-id="create-delete-next"]').count(), 0);
  assert.equal(turns.length, 1);
  await screenshot('local-note-created-issue');
  const issueId = notes.get(second.id).issueId;
  const { issueNumber } = service.flows.selected(issueId);
  assert.ok(Number.isSafeInteger(issueNumber));
  assert.ok(issueNumber > 0);
  const sidebarLink = page.locator(`[data-note-id="${second.id}"]`).getByRole('link', { name: /^Open issue/ });
  await sidebarLink.waitFor();
  const conversationUrl = page.url();
  await page.reload();
  await sidebarLink.waitFor();
  const label = await sidebarLink.textContent();
  assert.equal(label, `Open issue #${issueNumber}`);
  const href = await sidebarLink.getAttribute('href');
  assert.equal(href, '/?issue=' + encodeURIComponent(issueId));
  await screenshot('local-note-issue-number');
  await sidebarLink.click();
  await page.locator('#issue-heading:not([hidden])').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('issue'), issueId);
  assert.equal(await page.locator('#issue-number').textContent(), `#${issueNumber}`);
  assert.equal(await page.locator('#issue-title').innerText(), 'An issue from the quick note');
  writeFileSync(
    join(output, 'local-note-issue-number.json'),
    JSON.stringify(
      {
        sourceCommit: candidate.revision,
        candidate,
        observedAt: new Date().toISOString(),
        noteId: second.id,
        issueId,
        label,
        href,
        retainedAfterReload: true,
        openedUrl: page.url(),
        openedIssueNumber: await page.locator('#issue-number').textContent(),
        openedIssueTitle: await page.locator('#issue-title').innerText(),
        screenshot: join(output, 'local-note-issue-number.png'),
      },
      null,
      2
    ) + '\n'
  );
  await page.goto(conversationUrl);
  await page.locator('[data-discuss-delete-note]').waitFor();
  await page.locator('[data-discuss-delete-note]').click();
  await poll(
    () => notes.view().notes.length,
    (value) => value === 1,
    'Explicit original note deletion'
  );
  await page.getByText('Original note deleted.', { exact: true }).waitFor();
  assert.equal(turns.length, 1);
  await quick.click();
  await field.fill('Draft survives reload');
  await page.reload();
  assert.equal(await field.inputValue(), 'Draft survives reload');
  const sentenceNotes = [
    { text: 'Practice at 2.5 bpm. Keep the second sentence hidden.', preview: 'Practice at 2.5 bpm.' },
    { text: 'Ready to rehearse? Keep this sentence hidden.', preview: 'Ready to rehearse?' },
    { text: '"Keep the beat!" This sentence stays in the editor.', preview: '"Keep the beat!"' },
    { text: '<Count> & listen.\nKeep this next line hidden.', preview: '<Count> & listen.' },
  ];
  for (const note of sentenceNotes) {
    await quick.click();
    await field.fill(note.text);
    await field.press('Enter');
    await page.getByRole('button', { name: note.preview, exact: true }).waitFor();
  }
  await page.reload();
  for (const note of sentenceNotes) {
    const { id } = notes.view().notes.find(({ text }) => text === note.text);
    const button = page.locator(`[data-note-edit="${id}"]`);
    await button.waitFor();
    assert.equal(await button.textContent(), note.preview);
    await button.click();
    assert.equal(await field.inputValue(), note.text);
    await page.locator('#local-note-edit-cancel').click();
  }
  await screenshot('local-notes-first-sentences');
  await checkNoteRecommendations({ page, notes, turns, poll, screenshot, output });
  return [
    'The hidden inline editor opens and receives focus from + Note and Alt+N',
    'Create, edit in place, cancel, and stale edit protection preserve the intended saved text',
    'An unsaved draft stays visible and can be saved after using the issue sidebar',
    'Note completion and order are retained',
    'Discuss prepares quietly and only Send starts a reply',
    'Issue creation is prefilled and links back before optional deletion',
    `The sidebar retains Open issue #${issueNumber} after reload and opens that issue`,
    'Unsaved capture draft survives reload',
    'Multi-sentence notes show only their first sentence and retain the full text in the editor',
  ];
}

async function checkInlineEditor({ page, notes, project, poll, screenshot, output, candidate, runner }) {
  const issues = ['First issue for the notes draft', 'Second issue for the notes draft'];
  const issueIds = issues.map((_, index) => '20261129-inline-notes-fixture-' + index);
  for (const [index, title] of issues.entries())
    await writeBrowserIssue(project, { id: issueIds[index], title, body: 'Navigation keeps the Notes draft.' });
  const original = notes.action({ action: 'create', text: 'Remember the quick thought' }).notes[0];
  await page.goto('/?issue=' + issueIds[0]);
  const field = page.locator('#local-note-text');
  const quick = page.locator('#local-note-quick');
  const cancel = page.getByRole('button', { name: 'Cancel', exact: true }).and(page.locator('#local-note-edit-cancel'));
  const saveChanges = page
    .getByRole('button', { name: 'Save changes', exact: true })
    .and(page.locator('#local-note-form button[type="submit"]'));
  const originalRow = page.getByRole('button', { name: original.text, exact: true });
  await originalRow.waitFor();
  assert.equal(await quick.isVisible(), true);
  assert.equal(await field.isVisible(), false);
  await screenshot('local-notes-initial');
  const verifyBlankFocus = async () => {
    await field.waitFor();
    assert.equal(await field.evaluate((element) => document.activeElement === element), true);
    assert.equal(await field.inputValue(), '');
  };
  await page.keyboard.press('Alt+n');
  await verifyBlankFocus();
  await cancel.click();
  assert.equal(await field.isVisible(), false);
  await quick.click();
  await verifyBlankFocus();

  const newText = 'Second thought. Keep the entire note.\nIt spans multiple lines.';
  await field.fill(newText);
  const titles = [];
  for (const index of [1, 0]) {
    await page.locator('#issue-list button[data-issue="' + issueIds[index] + '"]').click();
    await poll(
      () => page.locator('#issue-title').innerText(),
      (value) => value === issues[index],
      issues[index]
    );
    assert.equal(await field.isVisible(), true);
    assert.equal(await field.inputValue(), newText);
    titles.push(await page.locator('#issue-title').innerText());
  }
  await screenshot('local-notes-draft-after-navigation');
  await field.press('Enter');
  const preview = page.getByRole('button', { name: 'Second thought.', exact: true });
  await preview.waitFor();
  const created = notes.view().notes.find(({ text }) => text === newText);
  assert.ok(created);
  assert.equal(await field.isVisible(), false);

  await preview.click();
  assert.equal(await field.inputValue(), newText);
  await field.fill('Edited second thought');
  await saveChanges.click();
  const edited = page.locator('[data-note-id="' + created.id + '"]').getByRole('button', {
    name: 'Edited second thought',
    exact: true,
  });
  await edited.waitFor();
  const saved = notes.get(created.id);
  assert.equal(saved.text, 'Edited second thought');
  assert.equal(notes.view().notes.length, 2);
  await edited.click();
  await field.fill('Discard this draft');
  page.once('dialog', (dialog) => void dialog.accept());
  await cancel.click();
  assert.equal(await field.isVisible(), false);
  assert.deepEqual(notes.get(created.id), saved);
  await edited.click();
  const textAfterCancel = await field.inputValue();
  assert.equal(textAfterCancel, saved.text);
  await cancel.click();

  await originalRow.click();
  const staleDraft = 'Edited in the browser';
  await field.fill(staleDraft);
  notes.action({ action: 'edit', id: original.id, text: 'Edited elsewhere', basis: notes.view().basis });
  await page.getByRole('button', { name: 'Edited elsewhere', exact: true }).waitFor();
  await saveChanges.click();
  const conflict = page.getByText('Local notes changed. Refresh before saving this edit.', { exact: true });
  await conflict.waitFor();
  assert.equal(await field.isVisible(), true);
  assert.equal(await field.inputValue(), staleDraft);
  const textAfterConflict = notes.get(original.id).text;
  assert.equal(textAfterConflict, 'Edited elsewhere');
  const conflictMessage = await conflict.innerText();
  await screenshot('local-notes-stale-draft');
  page.once('dialog', (dialog) => void dialog.accept());
  await cancel.click();

  await checkNotesDisclosure({ page, screenshot, candidate, output });
  writeFileSync(
    join(output, 'local-notes-inline-editor-proof.json'),
    JSON.stringify(
      {
        candidate,
        sourceCommit: candidate.revision,
        sourceTree: candidate.tree,
        sourceClean: candidate.clean,
        sourceEnvironment: { ...runner, platform: process.platform, arch: process.arch },
        initially: 'Notes list and + Note visible, editor hidden',
        openedBlankAndFocused: ['Alt+N', '+ Note'],
        draftAfterIssueNavigation: { issues: titles, text: newText },
        created,
        edited: saved,
        textAfterCancel,
        conflict: { message: conflictMessage, draft: staleDraft, saved: textAfterConflict },
      },
      null,
      2
    ) + '\n'
  );
  return saved;
}

async function checkNotesDisclosure({ page, screenshot, candidate, output }) {
  const field = page.locator('#local-note-text');
  const disclosure = page.locator('#local-notes-toggle');
  const otherDisclosure = page.locator('.sidebar-files .folder-disclosure').first();
  await otherDisclosure.waitFor();
  const caretStyle = (button) => {
    const style = getComputedStyle(button, '::before');
    return { clipPath: style.clipPath, width: style.width, height: style.height, background: style.backgroundColor };
  };
  assert.deepEqual(await disclosure.evaluate(caretStyle), await otherDisclosure.evaluate(caretStyle));
  const transform = () => disclosure.evaluate((button) => getComputedStyle(button, '::before').transform);
  const expandedTransform = await transform();
  await page.locator('#local-note-quick').click();
  await field.fill('Unfinished local note');
  await disclosure.click();
  assert.equal(await disclosure.getAttribute('aria-expanded'), 'false');
  assert.equal(await disclosure.getAttribute('aria-label'), 'Expand Local notes');
  assert.equal(await field.isVisible(), false);
  assert.equal(await page.locator('#local-note-list').isVisible(), false);
  assert.notEqual(await transform(), expandedTransform);
  await page.reload();
  const collapsedAfterReload = await disclosure.getAttribute('aria-expanded');
  assert.equal(collapsedAfterReload, 'false', 'Notes stay collapsed after refresh.');
  await screenshot('local-notes-collapsed');
  await disclosure.click();
  assert.equal(await disclosure.getAttribute('aria-expanded'), 'true');
  assert.equal(await field.isVisible(), true);
  assert.equal(await field.inputValue(), 'Unfinished local note');
  assert.equal(await transform(), expandedTransform);
  await page.reload();
  const expandedAfterReload = await disclosure.getAttribute('aria-expanded');
  assert.equal(expandedAfterReload, 'true', 'Notes stay expanded after refresh.');
  assert.equal(await disclosure.getAttribute('aria-label'), 'Collapse Local notes');
  assert.equal(await field.isVisible(), true);
  assert.equal(await field.inputValue(), 'Unfinished local note');
  await screenshot('local-notes-expanded');
  writeFileSync(
    join(output, 'local-notes-disclosure.json'),
    JSON.stringify(
      { candidate, collapsedAfterReload, expandedAfterReload, draftAfterReload: await field.inputValue() },
      null,
      2
    ) + '\n'
  );
  page.once('dialog', (dialog) => void dialog.accept());
  await page.locator('#local-note-edit-cancel').click();
}

async function fixtureCreateAndAdvance(service, session, context) {
  if (session.messages.filter(({ recommendation }) => recommendation?.id === 'create-delete-next').length === 1)
    throw Error('Fixture issue creation failed.');
  const result = await service.flows.action({
    action: 'capture',
    requestId: '4a9cfdb0-6797-4eaf-8ef4-b90ff340c547',
    description: 'Create the issue from the agreed note.',
    storageProfile: resolveIssueStorage(service.root).profileId,
  });
  assert.ok(result.issue.id);
  await context.issueCreated(result.issue.id);
  return { text: 'Fixture issue created.' };
}

async function openNoteFromSidebar(page, id) {
  const row = page.locator('[data-note-id="' + id + '"]');
  await row.locator('summary').click();
  await row.locator('[data-note-action="discuss"]').click();
}

async function checkNoteRecommendations({ page, notes, turns, poll, screenshot, output }) {
  const currentNotes = notes.view().notes;
  const [first, second, third] = currentNotes;
  const prompts = page.locator('#discuss-note-actions');
  const names = () => prompts.getByRole('button').allTextContents();
  await openNoteFromSidebar(page, first.id);
  await prompts.locator('[data-prompt-id="next"]').waitFor();
  const firstUrl = page.url();
  const noteTabTitle = await page.title();
  const noteName = await page.locator(`[data-note-id="${first.id}"] .local-note-title`).innerText();
  assert.equal(noteTabTitle, 'Note: ' + noteName);
  const top = await names();
  assert.ok(!top.includes('Prev'));
  const above = await prompts.evaluate((element) => {
    const draft = document.getElementById('discuss-draft');
    return (
      element.closest('form') === draft.closest('form') &&
      element.getBoundingClientRect().bottom <= draft.getBoundingClientRect().top
    );
  });
  assert.equal(above, true);
  await screenshot('note-recommendations');
  await openNoteFromSidebar(page, currentNotes.at(-1).id);
  await prompts.locator('[data-prompt-id="prev"]').waitFor();
  const last = await names();
  assert.ok(!last.includes('Next'));
  await page.goto(firstUrl);
  await prompts.locator('[data-prompt-id="next"]').click();
  await page.waitForURL((url) => url.href !== firstUrl);
  const secondUrl = page.url();
  await prompts.locator('[data-prompt-id="prev"]').waitFor();
  await prompts.locator('[data-prompt-id="prev"]').click();
  await page.waitForURL(firstUrl);
  await page.goto(secondUrl);
  const combined = prompts.locator('[data-prompt-id="create-delete-next"]');
  await combined.click();
  await page.getByText('Fixture issue creation failed.', { exact: true }).waitFor();
  assert.equal(page.url(), secondUrl);
  assert.equal(notes.get(second.id).issueId, undefined);
  const sent = turns.at(-1).text;
  assert.match(sent, /After issue creation succeeds, Factory should delete source local note/);
  assert.match(sent, new RegExp(third.id));
  await combined.click();
  await page.waitForURL((url) => url.href !== secondUrl);
  await page.getByText(third.text, { exact: false }).first().waitFor();
  assert.equal(
    notes.view().notes.some(({ id }) => id === second.id),
    false
  );
  await prompts.locator('[data-prompt-id="delete"]').click();
  await page.getByText('Deleted the source note.', { exact: true }).waitFor();
  assert.equal(
    notes.view().notes.some(({ id }) => id === third.id),
    false
  );
  await poll(names, (labels) => labels.length === 0, 'Deleted note recommendations cleared');
  await page.goto(firstUrl);
  await prompts.locator('[data-prompt-id="next"]').waitFor();
  const [source, target, ...later] = notes.view().notes;
  assert.equal(source.id, first.id);
  const before = turns.length;
  await page.locator('#discuss-draft').fill('/dnext');
  await page.locator('#discuss-form .skill-option').filter({ hasText: 'dnextnote' }).click();
  assert.equal(await page.locator('#discuss-draft').inputValue(), '/dnextnote ');
  assert.equal(notes.get(source.id).id, source.id, 'Autocomplete must leave the note in place until send.');
  await page.locator('#discuss-send').click();
  await page.waitForURL((url) => url.href !== firstUrl);
  await page.getByText(target.text, { exact: false }).first().waitFor();
  assert.deepEqual(
    notes.view().notes.map(({ id }) => id),
    [target.id, ...later.map(({ id }) => id)]
  );
  assert.equal(turns.length, before);
  const contextual = await checkNotePromptContext(page);
  await screenshot('local-note-discussion-user-message');
  writeFileSync(
    join(output, 'note-recommendations.json'),
    JSON.stringify(
      {
        aboveComposer: above,
        noteTabTitle,
        contextual,
        top,
        nextAndPrev: true,
        sent,
        failureKeptSource: true,
        successDeletedAndNavigated: true,
        standaloneDelete: true,
        skillDeletedAndNavigated: true,
      },
      null,
      2
    )
  );
}

async function checkNotePromptContext(page) {
  const draft = page.locator('#discuss-draft');
  const suggestions = page.locator('#discuss-recommendations').getByRole('button');
  await draft.fill('How can I clarify this note?');
  await page.locator('#discuss-send').click();
  await suggestions.filter({ hasText: 'Clarify save behavior' }).waitFor();
  const userBox = await assertUserMessageBox(page.locator('#discuss-messages'), 'How can I clarify this note?');
  assert.deepEqual(await suggestions.allTextContents(), ['Clarify save behavior']);
  await suggestions.first().click();
  await page.getByText('Let’s discuss this note.', { exact: true }).waitFor();
  assert.equal(await suggestions.count(), 0);
  assert.ok(await page.locator('#discuss-note-actions').getByRole('button').count());
  return { whenOpen: ['Clarify save behavior'], whenFinished: [], userBox };
}
