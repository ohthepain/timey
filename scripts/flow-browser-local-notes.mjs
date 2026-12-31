import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeChatRecommendations } from './factory-ui/chat-recommendations.mjs';
import { captureTutorial } from './capture-tutorial.mjs';
import { storedIssueId } from './factory-ui/issue-storage-actions.mjs';
import { LocalNotes } from './factory-ui/local-notes.mjs';
import { resolveIssueStorage } from './factory-ui/stores/settings.mjs';
import { listAvailableSkills } from './factory-ui/skills.mjs';
import { assertUserMessageBox } from './flow-browser-chat-style.mjs';
import { removeBrowserIssue, revealInboxRow, writeBrowserIssue } from './flow-browser-fixture.mjs';

const uiChange = 'Add an Undo button above Archived issues that restores only the last archived issue.';
const prototypePrompt = `Build a prototype of this change. ${uiChange}`;
const yesQuestions = 'Should Undo restore only the last archived issue? Should it appear above Archived issues?';
const agreed = 'The scope is agreed. What can I do next?';
const resolved = 'This duplicates a resolved issue.';
const noteReplies = new Map([
  [
    agreed,
    {
      text: 'The note is ready to file.',
      recommendations: normalizeChatRecommendations(
        [
          { steps: ['create'] },
          { label: 'Review scope', prompt: 'Summarize the scope.' },
          { steps: ['create', 'next'] },
          { steps: ['create', 'delete', 'next'] },
          { steps: ['create', 'delete'] },
          { catchUp: true },
        ],
        { skills: ['catch-up'], tools: [], projectSuggestions: true, noteSteps: ['create', 'delete', 'next', 'prev'] }
      ),
    },
  ],
  [
    resolved,
    { text: 'You can remove the duplicate.', recommendations: [{ steps: ['delete'] }, { steps: ['delete', 'next'] }] },
  ],

  [
    uiChange,
    {
      text: 'The Undo behavior is clear enough to prototype.',
      recommendations: [{ id: 'context-prototype', label: 'Prototype', prompt: prototypePrompt }],
    },
  ],
  [
    'Ask me to confirm both Undo details',
    {
      text: yesQuestions,
      recommendations: [{ id: 'context-yes-to-all', label: 'Yes to all', prompt: 'Yes to all' }],
    },
  ],
  [prototypePrompt, { text: 'Started the Undo prototype.' }],
  ['Yes to all', { text: 'Both Undo details confirmed.' }],
  [
    'How can I clarify this note?',
    {
      text: 'Clarify the expected save behavior before capturing the issue.',
      recommendations: [
        { id: 'context-0', label: 'Clarify save behavior', prompt: 'What save behavior should the issue describe?' },
      ],
    },
  ],
]);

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
      ['Float note', 'Cancel', 'Save'].map(async (name) => {
        const button = await inline.getByRole('button', { name, exact: true }).boundingBox();
        return button.y + button.height / 2;
      })
    );
    assert.ok(controlCenters.every((center) => center === controlCenters[0]));
    const buttonBackground = await float.evaluate((button) => getComputedStyle(button).backgroundColor);
    assert.equal(buttonBackground, 'rgba(0, 0, 0, 0)');
    await field.press('Tab');
    assert.equal(await field.inputValue(), '  ');
    assert.equal(await field.evaluate((editor) => document.activeElement === editor), true);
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
    const origin = await revealInboxRow(page, { id: issueId });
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
    await floating.getByRole('button', { name: 'Save' }).click();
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
    await floating.getByRole('button', { name: 'Save' }).click();
    const issueRow = page
      .getByRole('listitem')
      .filter({ has: page.getByRole('button', { name: issueText, exact: true }) });
    await issueRow.waitFor();
    const issueRowLinks = await issueRow.getByRole('link').count();
    assert.equal(issueRowLinks, 0);
    const savedOriginIssueId = notes.get(await issueRow.getAttribute('data-note-id')).originIssueId;
    assert.equal(savedOriginIssueId, issueId);
    await issueRow.getByRole('button', { name: issueText }).click();

    await field.fill('Discard this floating edit.');
    await float.click();
    await floating.getByRole('button', { name: 'Cancel', exact: true }).click();
    await floating.waitFor({ state: 'hidden' });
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
          saves: {
            project: text,
            issue: { text: issueText, originIssueId: savedOriginIssueId, rowLinks: issueRowLinks },
          },
          cancel: { afterDiscard },
        },
        null,
        2
      ) + '\n'
    );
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
        const action = replyToNote(service, session, context, message.recommendation?.id);
        return action ?? noteReplies.get(message.text) ?? { text: 'Let’s discuss this note.' };
      },
      close() {},
    }),
  };
  const notes = new LocalNotes(project);
  const shortcut = await page.evaluate(() =>
    /^Mac/i.test(navigator.userAgentData?.platform || navigator.platform) ? 'Meta+Enter' : 'Control+Enter'
  );
  const second = await checkInlineEditor({
    page,
    notes,
    project,
    poll,
    screenshot,
    output,
    candidate,
    runner,
    shortcut,
  });
  const field = page.locator('#local-note-text');
  const quick = page.locator('#local-note-quick');
  const row = page.locator(`[data-note-id="${second.id}"]`);
  const controls = await checkSidebarControls({ output, page, quick, field, shortcut, poll });
  await checkCompletion({ page, row, notes, second, poll, output });
  await page.reload();
  await row.waitFor();
  assert.equal(await row.getByRole('checkbox').isChecked(), true);
  await screenshot('local-notes-sidebar');
  await row.getByRole('button', { name: 'Discuss note' }).click();
  await page.locator('#discuss-draft').waitFor();
  await poll(
    () => page.locator('#discuss-draft').inputValue(),
    (value) => value === 'Ask me questions before creating the issue.',
    'Suggested first prompt'
  );
  assert.equal(turns.length, 0);
  assert.match(await page.locator('#discuss-messages').innerText(), /Edited second thought/);
  const draft = page.locator('#discuss-draft');
  assert.equal(
    await page.locator('#discuss-recommendations').getByRole('button', { name: 'Create issue', exact: true }).count(),
    0
  );
  await draft.fill(agreed);
  await page.locator('#discuss-send').click();
  await poll(
    () => turns.length,
    (value) => value === 1,
    'Only explicit Send starts a reply'
  );
  await page.getByText('The note is ready to file.', { exact: true }).waitFor();
  await page.locator('#discuss-recommendations').getByRole('button', { name: 'Create issue', exact: true }).click();
  const link = page.locator('#discuss-messages').getByRole('link', { name: 'the new issue', exact: true });
  await link.waitFor();
  assert.match(await link.getAttribute('href'), /\?issue=/);
  assert.ok(notes.get(second.id).issueId);
  const createdPrompts = page.locator('#discuss-recommendations');
  await createdPrompts.locator('[data-prompt-id="delete"]').waitFor();
  assert.equal(await createdPrompts.locator('[data-prompt-id="create"]').count(), 0);
  assert.equal(await createdPrompts.locator('[data-prompt-id="create-delete-next"]').count(), 0);
  assert.equal(turns.length, 2);
  await screenshot('local-note-created-issue');
  const issueId = notes.get(second.id).issueId;
  const { issueNumber } = service.flows.selected(issueId);
  assert.ok(Number.isSafeInteger(issueNumber));
  assert.ok(issueNumber > 0);
  const sidebarLink = row.getByRole('link', { name: `Open issue #${issueNumber}`, exact: true });
  await sidebarLink.waitFor();
  const conversationUrl = page.url();
  await page.reload();
  await sidebarLink.waitFor();
  const label = await sidebarLink.getAttribute('aria-label');
  const visibleIssueNumber = (await sidebarLink.innerText()).trim();
  assert.equal(visibleIssueNumber, `#${issueNumber}`);
  const linkedIcon = sidebarLink.locator('img');
  assert.equal(await linkedIcon.isVisible(), true);
  const href = await sidebarLink.getAttribute('href');
  assert.equal(href, '/?issue=' + issueNumber);
  await screenshot('local-note-issue-number');
  const [issueTab] = await Promise.all([page.context().waitForEvent('page'), linkedIcon.click({ button: 'middle' })]);
  try {
    await issueTab.waitForURL(new URL(href, conversationUrl).href);
    assert.equal(page.url(), conversationUrl);
  } finally {
    await issueTab.close();
  }
  await linkedIcon.click();
  await page.locator('#issue-heading:not([hidden])').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('issue'), String(issueNumber));
  assert.equal(await page.locator('#issue-number').textContent(), `#${issueNumber}`);
  assert.equal(await page.locator('#issue-title').innerText(), 'An issue from the quick note');
  writeFileSync(
    join(output, 'local-note-issue-number.json'),
    JSON.stringify(
      {
        sourceCommit: candidate.revision,
        candidate,
        observedAt: new Date().toISOString(),
        ...controls,
        previewOpenedFullText: second.text,
        completionCheckedAfterReload: true,
        discussionUrl: conversationUrl,
        noteId: second.id,
        issueId,
        label,
        visibleIssueNumber,
        href,
        retainedAfterReload: true,
        openedUrl: page.url(),
        openedIssueNumber: await page.locator('#issue-number').textContent(),
        openedIssueTitle: await page.locator('#issue-title').innerText(),
        screenshot: join(output, 'local-note-issue-number.png'),
        controlsScreenshot: join(output, 'local-notes-sidebar.png'),
      },
      null,
      2
    ) + '\n'
  );
  await page.goto(conversationUrl);
  await clickNoteDelete(createdPrompts.getByRole('button', { name: 'Delete note', exact: true }));
  await poll(
    () => notes.view().notes.length,
    (value) => value === 1,
    'Explicit original note deletion'
  );
  await page.getByText('Deleted the source note.', { exact: true }).waitFor();
  assert.equal(turns.length, 2);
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
    await field.press(shortcut);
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
  await checkOnlyNote(page, notes, issueId, turns);
  await checkCreationChoices(page, notes, service, output);
  return [
    'The hidden inline editor opens and receives focus from + Note and Alt+N',
    'Create, edit in place, cancel, and stale edit protection preserve the intended saved text',
    'An unsaved draft stays visible and can be saved after using the issue sidebar',
    'Always-visible note controls support completion, pointer and keyboard ordering, and immediate deletion',
    'Discuss prepares quietly and only Send starts a reply',
    'Issue creation from the discussion links back before optional deletion',
    `The sidebar issue icon shows #${issueNumber} after reload and opens that issue`,
    'Unsaved capture draft survives reload',
    'Multi-sentence notes show only their first sentence and retain the full text in the editor',
  ];
}

async function checkOnlyNote(page, notes, issueId, turns) {
  const [only] = notes.view().notes;
  assert.equal(notes.view().notes.length, 1);
  const prompts = page.locator('#discuss-recommendations');
  const create = prompts.getByRole('button', { name: 'Create issue', exact: true });
  const prev = prompts.getByRole('button', { name: 'Prev', exact: true });
  await create.waitFor();
  const before = turns.length;
  const original = page.url();
  const [neighbor] = notes.action({ action: 'create', text: 'Temporary neighbour.' }).notes;
  await prev.waitFor();
  notes.action({ action: 'delete', id: neighbor.id, basis: notes.view().basis });
  await prev.waitFor({ state: 'detached' });
  assert.deepEqual(await prompts.getByRole('button').allTextContents(), [
    'Create issue',
    'Review scope',
    'Create & delete',
    'Catch up',
  ]);
  notes.link(only.id, issueId, notes.view().basis);
  await create.waitFor({ state: 'detached' });
  assert.deepEqual(await prompts.getByRole('button').allTextContents(), ['Review scope', 'Catch up']);
  assert.equal(page.url(), original);
  assert.equal(turns.length, before);
}

async function checkCreationChoices(page, notes, service, output) {
  notes.action({ action: 'create', text: 'Remove this note after filing.' });
  const {
    notes: [middle, last, first],
    basis,
  } = notes.action({ action: 'create', text: 'Keep this note for reference.' });
  notes.action({ action: 'move', id: first.id, targetId: middle.id, basis });
  const prompts = page.locator('#discuss-recommendations');
  const messages = page.locator('#discuss-messages');
  const capture = async (name, expected, act) => {
    await askAboutNote(page, agreed);
    const control = prompts.getByRole('button', { name, exact: true });
    await control.waitFor();
    const tutorial = await captureTutorial('Factory', [
      {
        screen: page.locator('#discuss-form').locator('..'),
        control,
        instruction: 'Select ' + name + ' after agreeing on the scope.',
        expected,
        act: () => act(control, page.url()),
      },
    ]);
    return { ...tutorial, command: ['node', 'scripts/flow-browser.mjs', '--local-notes'] };
  };
  await openNoteFromSidebar(page, middle.id);
  await messages.getByText(middle.text, { exact: false }).first().waitFor();
  const retain = await capture(
    'Create issue & next',
    'The note stays linked to its issue and the last discussion opens.',
    async (control, url) => {
      await control.click();
      await page.waitForURL((next) => next.href !== url);
      await messages.getByText(last.text, { exact: false }).first().waitFor();
      assert.ok(service.flows.selected(notes.get(middle.id).issueId).issueNumber > 0);
    }
  );
  const remove = await capture(
    'Create & delete',
    'The issue link stays in this discussion and the last note disappears.',
    async (control, url) => {
      await clickNoteDelete(control);
      await messages.getByText('Fixture issue created.', { exact: true }).waitFor();
      const href = await messages.getByRole('link', { name: 'the new issue', exact: true }).getAttribute('href');
      const reference = new URL(href, url).searchParams.get('issue');
      const id = storedIssueId(service.root, reference);
      assert.ok(service.flows.selected(id).issueNumber > 0);
      assert.notEqual(id, notes.get(middle.id).issueId);
      assert.deepEqual(
        notes.read().map((note) => note.id),
        [first.id, middle.id]
      );
      assert.equal(page.url(), url);
    }
  );
  writeFileSync(join(output, 'note-creation-choices.json'), JSON.stringify({ walkthroughs: [retain, remove] }));
}

async function checkCompletion({ page, row, notes, second, poll, output }) {
  const checkbox = row.getByRole('checkbox');
  await captureTutorial(
    'Factory',
    [
      {
        screen: page.locator('#local-notes'),
        control: checkbox,
        instruction: 'Click the checkbox on the left to complete the note.',
        expected: 'The note is checked and its text is crossed out.',
        async act() {
          await checkbox.click();
          await poll(() => notes.get(second.id).done, Boolean, 'Note completion');
          await poll(
            () => row.locator('[data-note-edit]').evaluate((el) => getComputedStyle(el).textDecorationLine),
            (value) => value === 'line-through',
            'Completed note style'
          );
        },
      },
    ],
    undefined,
    process.env.TIMEY_FOCUSED_TEST_OUTPUT || output
  );
}

async function openNoteEditor({ page, preview, field, newText, output }) {
  await captureTutorial(
    'Factory',
    [
      {
        screen: page.locator('#local-notes'),
        control: preview,
        instruction: 'Click the note text to edit it.',
        expected: 'The editor opens with the full note.',
        async act() {
          await preview.click();
          assert.equal(await field.inputValue(), newText);
        },
      },
    ],
    undefined,
    process.env.TIMEY_FOCUSED_TEST_OUTPUT || output
  );
}

async function checkNoteLayout(page, temporary, output) {
  const screen = page.locator('#local-notes');
  await screen.evaluate((element) => (element.style.width = '240px'));
  const layout = await temporary.evaluate((row) => {
    const column = row.closest('#local-notes').getBoundingClientRect();
    const rect = (selector) => row.querySelector(selector).getBoundingClientRect();
    const text = rect('[data-note-edit]');
    return {
      width: column.width,
      checkbox: rect('input').left - column.left,
      start: text.left - column.left,
      textWidth: text.width,
      handle: rect('[data-note-drag]').left - column.left,
    };
  });
  await screen.screenshot({ path: join(output, 'note-layout.png') });
  writeFileSync(join(output, 'note-layout.json'), JSON.stringify(layout));
  assert.equal(layout.width, 240);
  assert.ok(layout.checkbox < layout.start && layout.start < 59);
  assert.ok(layout.textWidth > 115 && layout.handle >= layout.start + layout.textWidth);
  await screen.evaluate((element) => element.style.removeProperty('width'));
}

async function checkSidebarControls({ output, page, quick, field, shortcut, poll }) {
  const text = 'Disposable note for the sidebar controls check.';
  await quick.click();
  await field.fill(text);
  await field.press(shortcut);
  const rows = page.locator('#local-note-list > li');
  const temporary = rows.filter({ has: page.getByRole('button', { name: text, exact: true }) });
  await temporary.waitFor();
  await checkNoteLayout(page, temporary, output);
  const visibleButtons = ['Discuss note', 'Reorder note', 'Delete note'];
  for (const row of await rows.all()) {
    assert.equal(await row.getByRole('checkbox').isVisible(), true);
    assert.equal(await row.getByRole('button', { name: 'Create issue from note' }).count(), 0);
    for (const name of visibleButtons)
      assert.equal(await row.getByRole('button', { name, exact: true }).isVisible(), true);
  }
  const previews = () => rows.locator('.local-note-title').allTextContents();
  const initialOrder = await previews();
  assert.equal(initialOrder.length, 3);
  assert.equal(initialOrder[0], text);
  const [, middle, last] = initialOrder;
  const handle = temporary.getByRole('button', { name: 'Reorder note', exact: true });
  const verifyOrder = async (expected, description) => {
    const matches = (order) => order.join('\n') === expected.join('\n');
    await poll(previews, matches, description);
    await page.reload();
    return poll(previews, matches, description + ' after reload');
  };
  let pointerOrder, keyboardOrder;
  const screen = page.locator('#local-notes');
  await captureTutorial(
    'Factory',
    [
      {
        screen,
        control: handle,
        instruction: 'Drag the right-hand grip to the last note.',
        expected: 'The first note moves to the bottom.',
        async act() {
          await handle.click();
          await handle.dragTo(rows.last());
          pointerOrder = await verifyOrder([middle, last, text], 'Pointer order');
        },
      },
      {
        screen,
        control: handle,
        instruction: 'Focus the grip and press Alt+Up.',
        expected: 'The note moves up one place.',
        async act() {
          await handle.click();
          await handle.press('Alt+ArrowUp');
          await poll(
            () =>
              handle.evaluate(
                (element) => document.activeElement === element && element.closest('li').matches(':nth-child(2)')
              ),
            Boolean,
            'Keyboard focus follows the moved note'
          );
          keyboardOrder = await verifyOrder([middle, text, last], 'Keyboard order');
        },
      },
    ],
    undefined,
    process.env.TIMEY_FOCUSED_TEST_OUTPUT || output
  );
  await temporary.getByRole('button', { name: text, exact: true }).click();
  assert.equal(await field.inputValue(), text);
  await clickNoteDelete(temporary.getByRole('button', { name: 'Delete note', exact: true }));
  await temporary.waitFor({ state: 'detached' });
  await field.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('dialog[open]').count(), 0);
  const deletionOrder = await verifyOrder([middle, last], 'Single-click deletion');
  return { visibleButtons, completionVisible: true, initialOrder, pointerOrder, keyboardOrder, deletionOrder };
}

async function clickNoteDelete(button) {
  await button.waitFor();
  assert.ok(await button.locator('svg').isVisible(), 'Local Note deletion displays the trash-can icon');
  await button.click();
}

async function checkInlineEditor({ page, notes, project, poll, screenshot, output, candidate, runner, shortcut }) {
  const issues = ['First issue for the notes draft', 'Second issue for the notes draft'];
  const issueIds = issues.map((_, index) => '20261129-inline-notes-fixture-' + index);
  for (const [index, title] of issues.entries())
    await writeBrowserIssue(project, { id: issueIds[index], title, body: 'Navigation keeps the Notes draft.' });
  const original = notes.action({ action: 'create', text: 'Remember the quick thought' }).notes[0];
  await page.goto('/?issue=' + issueIds[0]);
  const field = page.locator('#local-note-text');
  const quick = page.locator('#local-note-quick');
  const cancel = page.getByRole('button', { name: 'Cancel', exact: true }).and(page.locator('#local-note-edit-cancel'));
  const save = page
    .getByRole('button', { name: 'Save', exact: true })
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
  await field.fill('Second thought. Keep the entire note.');
  await field.press('Enter');
  assert.equal(await field.inputValue(), 'Second thought. Keep the entire note.\n');
  await page.keyboard.insertText('It spans multiple lines.');
  assert.equal(await field.inputValue(), newText);
  const buttons = [];
  for (const [name, button] of [
    ['Save', save],
    ['Cancel', cancel],
  ]) {
    const background = await button.evaluate((element) => getComputedStyle(element).backgroundColor);
    assert.equal(background, 'rgba(0, 0, 0, 0)');
    buttons.push({ name, background });
  }
  const titles = [];
  for (const index of [1, 0]) {
    const row = await revealInboxRow(page, { id: issueIds[index] });
    await row.click();
    await poll(
      () => page.locator('#issue-title').innerText(),
      (value) => value === issues[index],
      issues[index]
    );
    assert.equal(await field.isVisible(), true);
    assert.equal(await field.inputValue(), newText);
    titles.push(await page.locator('#issue-title').innerText());
  }
  const outline = () => page.locator('#local-note-form').evaluate((form) => getComputedStyle(form).outlineStyle);
  assert.equal(await outline(), 'solid', 'The outline remains after the draft loses focus');
  const startup = (url) => url.pathname === '/api/flow' && url.searchParams.get('view') === 'selected';
  const request = Promise.withResolvers();
  await page.route(startup, request.resolve, { times: 1 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  const heldStartup = await request.promise;
  let restoredOutline;
  try {
    await field.waitFor();
    assert.equal(await field.inputValue(), newText, 'Autosave restores the draft');
    restoredOutline = await outline();
    assert.equal(restoredOutline, 'solid', 'The autosaved draft still has an outline');
  } finally {
    await heldStartup.continue();
  }
  await screenshot('local-notes-draft-after-navigation');
  await checkNoteSaveTimeout(page, notes, save, field, newText);
  const preview = page.getByRole('button', { name: 'Second thought.', exact: true });
  await preview.waitFor();
  const created = notes.view().notes.find(({ text }) => text === newText);
  assert.ok(created);
  assert.equal(await field.isVisible(), false);

  await openNoteEditor({ page, preview, field, newText, output });
  const editedText = 'Edited second thought.\nKeep the line break.';
  await field.fill(editedText);
  await save.click();
  const edited = page.locator('[data-note-id="' + created.id + '"]').getByRole('button', {
    name: 'Edited second thought.',
    exact: true,
  });
  await edited.waitFor();
  assert.equal(notes.get(created.id).text, editedText);
  assert.equal(notes.view().notes.length, 2);
  assert.equal(await outline(), 'none', 'Save clears the outline');
  await edited.click();
  await field.fill(editedText);
  await field.press(shortcut);
  await field.waitFor({ state: 'hidden' });
  assert.equal(await outline(), 'none', 'The save shortcut clears the outline');
  const saved = notes.get(created.id);
  const cancellations = await checkCancelEdit({ edited, field, cancel, notes, saved });
  await checkCompactNotes(page);
  await screenshot('local-notes-compact');

  await originalRow.click();
  const staleDraft = 'Edited in the browser';
  await field.fill(staleDraft);
  notes.action({ action: 'edit', id: original.id, text: 'Edited elsewhere', basis: notes.view().basis });
  await page.getByRole('button', { name: 'Edited elsewhere', exact: true }).waitFor();
  await save.click();
  const conflict = page.getByText('Local notes changed. Refresh before saving this edit.', { exact: true });
  await conflict.waitFor();
  assert.equal(await field.isVisible(), true);
  assert.equal(await field.inputValue(), staleDraft);
  const textAfterConflict = notes.get(original.id).text;
  assert.equal(textAfterConflict, 'Edited elsewhere');
  const conflictMessage = await conflict.innerText();
  await screenshot('local-notes-stale-draft');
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
        restoredOutlineWhileIssueRequestPending: restoredOutline,
        created,
        edited: saved,
        shortcut,
        buttons,
        cancellations,
        conflict: { message: conflictMessage, draft: staleDraft, saved: textAfterConflict },
      },
      null,
      2
    ) + '\n'
  );
  return saved;
}

async function checkNoteSaveTimeout(page, notes, save, field, text) {
  const intercepted = Promise.withResolvers();
  await page.route('**/api/local-notes-action', intercepted.resolve, { times: 1 });
  await save.click();
  const submitted = await intercepted.promise;
  try {
    const response = await submitted.fetch();
    assert.ok(response.ok());
    assert.equal(await save.isDisabled(), true);
    await page
      .getByText('Factory did not confirm the save. Your draft is still here. Try saving again.', {
        exact: true,
      })
      .waitFor({ timeout: 12_000 });
    assert.equal(await field.inputValue(), text);
    assert.equal(await save.isEnabled(), true);
  } finally {
    await submitted.abort('aborted').catch(() => {});
  }
  await save.click();
  await field.waitFor({ state: 'hidden' });
  assert.equal(notes.view().notes.filter((note) => note.text === text).length, 1);
}

async function checkCompactNotes(page) {
  const spacing = await page.locator('#local-notes').evaluate((section) => {
    const { borderTopWidth, borderBottomWidth } = getComputedStyle(section);
    return {
      sectionBorders: [borderTopWidth, borderBottomWidth],
      rows: [...section.querySelectorAll('.local-note')].map((row) => {
        const { borderTopWidth, borderBottomWidth, paddingTop, paddingBottom } = getComputedStyle(row);
        return { borders: [borderTopWidth, borderBottomWidth], padding: [paddingTop, paddingBottom] };
      }),
    };
  });
  assert.deepEqual(spacing.sectionBorders, ['0px', '0px']);
  assert.ok(spacing.rows.length >= 2);
  for (const row of spacing.rows) {
    assert.deepEqual(row.borders, ['0px', '0px']);
    assert.ok(row.padding.every((padding) => parseFloat(padding) <= 2));
  }
}

async function checkCancelEdit({ edited, field, cancel, notes, saved }) {
  const cancellations = {};
  await edited.click();
  for (const method of ['Escape', 'Cancel']) {
    await field.fill('Discard this draft with ' + method);
    await (method === 'Escape' ? field.press('Escape') : cancel.click());
    assert.equal(await field.isVisible(), false);
    assert.deepEqual(notes.get(saved.id), saved);
    await edited.click();
    cancellations[method] = await field.inputValue();
    assert.equal(cancellations[method], saved.text);
  }
  await cancel.click();
  return cancellations;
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
  await page.locator('#local-note-edit-cancel').click();
}

function replyToNote(service, session, context, recommendation) {
  if (['create', 'create-next', 'create-delete'].includes(recommendation))
    return fixtureCreateNoteIssue(service, context);
  if (recommendation === 'create-delete-next') return fixtureCreateAndAdvance(service, session, context);
}

async function fixtureCreateNoteIssue(service, context) {
  const input = context.prepareIssueCreation({
    action: 'capture',
    description: 'An issue from the quick note',
    storageProfile: resolveIssueStorage(service.root).profileId,
  });
  const { issue } = await service.flows.action(input);
  await context.issueCreated(issue.id);
  return { text: 'Fixture issue created.', recommendations: [{ steps: ['delete'] }] };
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
  await row.getByRole('button', { name: 'Discuss note' }).click();
}

async function askAboutNote(page, text) {
  await page.locator('#discuss-draft').fill(text);
  await page.locator('#discuss-send').click();
  await page.locator('#discuss-messages').getByText(noteReplies.get(text).text, { exact: true }).last().waitFor();
}

async function captureCombinedAction(page, notes, second, third, secondUrl, combined) {
  const tutorial = await captureTutorial('Factory', [
    {
      screen: page.locator('#discuss-form').locator('..'),
      control: combined,
      instruction: 'Select Create, delete & next after agreeing on the scope.',
      expected: 'Factory creates the issue, removes the source note and opens the next discussion.',
      async act() {
        await clickNoteDelete(combined);
        await page.waitForURL((url) => url.href !== secondUrl);
        await page.locator('#discuss-messages').getByText(third.text, { exact: false }).first().waitFor();
        assert.equal(
          notes.view().notes.some(({ id }) => id === second.id),
          false
        );
      },
    },
  ]);
  return { ...tutorial, command: ['node', 'scripts/flow-browser.mjs', '--local-notes'] };
}

async function checkNoteRecommendations({ page, notes, turns, poll, screenshot, output }) {
  const currentNotes = notes.view().notes;
  const [first, second, third] = currentNotes;
  const prompts = page.locator('#discuss-recommendations');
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
  notes.action({ action: 'move', id: first.id, direction: 'down', basis: notes.view().basis });
  await prompts.locator('[data-prompt-id="prev"]').waitFor();
  assert.equal(page.url(), firstUrl);
  notes.action({ action: 'move', id: first.id, direction: 'up', basis: notes.view().basis });
  await prompts.locator('[data-prompt-id="prev"]').waitFor({ state: 'detached' });
  await openNoteFromSidebar(page, currentNotes.at(-1).id);
  await prompts.locator('[data-prompt-id="prev"]').waitFor();
  await askAboutNote(page, agreed);
  const last = await names();
  assert.ok(last.includes('Create & delete'));
  assert.ok(last.every((label) => !/next/i.test(label)));
  assert.ok(!last.includes('Next'));
  await page.goto(firstUrl);
  await prompts.locator('[data-prompt-id="next"]').click();
  await page.waitForURL((url) => url.href !== firstUrl);
  const secondUrl = page.url();
  await prompts.locator('[data-prompt-id="prev"]').waitFor();
  assert.ok((await names()).includes('Next'));
  await prompts.locator('[data-prompt-id="prev"]').click();
  await page.waitForURL(firstUrl);
  await page.goto(secondUrl);
  await askAboutNote(page, agreed);
  const combined = prompts.getByRole('button', { name: 'Create, delete & next', exact: true });
  assert.deepEqual(await names(), [
    'Create issue',
    'Review scope',
    'Create issue & next',
    'Create, delete & next',
    'Create & delete',
    'Catch up',
    'Next',
    'Prev',
  ]);
  await clickNoteDelete(combined);
  await page.getByText('Fixture issue creation failed.', { exact: true }).waitFor();
  assert.equal(page.url(), secondUrl);
  assert.equal(notes.get(second.id).issueId, undefined);
  const sent = turns.at(-1).text;
  assert.equal(turns.at(-1).recommendation.targetId, third.id);
  await askAboutNote(page, agreed);
  await combined.waitFor();
  const walkthrough = await captureCombinedAction(page, notes, second, third, secondUrl, combined);
  await askAboutNote(page, resolved);
  await clickNoteDelete(prompts.getByRole('button', { name: 'Delete note', exact: true }));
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
  const suggestions = await checkContextualActions(page, turns, screenshot);
  await screenshot('local-note-discussion-user-message');
  writeFileSync(
    join(output, 'note-recommendations.json'),
    JSON.stringify(
      {
        walkthroughs: [walkthrough],
        aboveComposer: above,
        noteTabTitle,
        contextual,
        suggestions,
        top,
        nextAndPrev: true,
        sent,
        failureKeptSource: true,
        successDeletedAndNavigated: true,
        standaloneDelete: true,
        skillDeletedAndNavigated: true,
        buttonDeletedAndNavigated: await checkNoteAdvanceButton(page, notes, turns),
      },
      null,
      2
    )
  );
}

async function checkContextualActions(page, turns, screenshot) {
  const messages = page.locator('#discuss-messages');
  const draft = page.locator('#discuss-draft');
  const recommendations = page.locator('#discuss-recommendations');
  const prototype = recommendations.getByRole('button', { name: 'Prototype', exact: true });
  const yesToAll = recommendations.getByRole('button', { name: 'Yes to all', exact: true });
  const send = async (text) => {
    await draft.fill(text);
    await page.locator('#discuss-send').click();
  };
  assert.equal(await prototype.count(), 0);
  assert.equal(await yesToAll.count(), 0);
  await send(uiChange);
  await prototype.waitFor();
  assert.equal(await yesToAll.count(), 0);
  await screenshot('local-note-prototype-suggestion');
  await prototype.click();
  await assertUserMessageBox(messages, prototypePrompt);
  await messages.getByText('Started the Undo prototype.', { exact: true }).waitFor();
  assert.equal(turns.at(-1).text, prototypePrompt);
  assert.equal(turns.at(-1).recommendation, undefined);
  const prototypeSent = turns.at(-1).text;

  await send('Ask me to confirm both Undo details');
  await messages.getByText(yesQuestions, { exact: true }).waitFor();
  await yesToAll.waitFor();
  assert.equal(await prototype.count(), 0);
  await screenshot('local-note-yes-to-all-suggestion');
  await yesToAll.click();
  await assertUserMessageBox(messages, 'Yes to all');
  await messages.getByText('Both Undo details confirmed.', { exact: true }).waitFor();
  const clicked = turns.at(-1);
  assert.equal(clicked.text, 'Yes to all');
  assert.equal(clicked.recommendation, undefined);
  assert.equal(await yesToAll.count(), 0);
  await send('Yes to all');
  await messages.getByText('Both Undo details confirmed.', { exact: true }).nth(1).waitFor();
  const typed = turns.at(-1);
  const chatInput = ({ text, role, settings, attachments, recommendation }) => ({
    text,
    role,
    settings,
    attachments,
    recommendation,
  });
  assert.deepEqual(chatInput(clicked), chatInput(typed));
  assert.equal(await prototype.count(), 0);
  assert.equal(await yesToAll.count(), 0);
  return { prototypeSent, clicked: chatInput(clicked), typed: chatInput(typed), bothAbsentAfterReply: true };
}

async function checkNoteAdvanceButton(page, notes, turns) {
  const [, next, ...later] = notes.view().notes;
  const previousUrl = page.url();
  await askAboutNote(page, resolved);
  const before = turns.length;
  const prompts = page.locator('#discuss-recommendations');
  await clickNoteDelete(prompts.getByRole('button', { name: 'Delete & next', exact: true }));
  await page.waitForURL((url) => url.href !== previousUrl);
  await page.getByText(next.text, { exact: false }).first().waitFor();
  assert.deepEqual(
    notes.view().notes.map(({ id }) => id),
    [next, ...later].map(({ id }) => id)
  );
  assert.equal(turns.length, before);
  return true;
}

async function checkNotePromptContext(page) {
  const draft = page.locator('#discuss-draft');
  const suggestions = page.locator('#discuss-recommendations').getByRole('button');
  await draft.fill('How can I clarify this note?');
  await page.locator('#discuss-send').click();
  await suggestions.filter({ hasText: 'Clarify save behavior' }).waitFor();
  const userBox = await assertUserMessageBox(page.locator('#discuss-messages'), 'How can I clarify this note?');
  assert.deepEqual(await suggestions.allTextContents(), ['Clarify save behavior', 'Next']);
  await suggestions.first().click();
  await page.getByText('Let’s discuss this note.', { exact: true }).waitFor();
  assert.deepEqual(await suggestions.allTextContents(), ['Next']);
  assert.ok(await page.locator('#discuss-recommendations').getByRole('button').count());
  return { whenOpen: ['Clarify save behavior', 'Next'], whenFinished: ['Next'], userBox };
}
