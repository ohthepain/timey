import { makeBlock } from './factory-ui/flow-store.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { importBrowserIssues } from './flow-browser-fixture.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

const master = '20261223T164150784-f83c679a28cf870e';
const children = [
  {
    id: '20261223T021011266-6c80c11e278c72ba',
    title: 'Change layout',
    wording: '#359 requests a box below the dashboard',
  },
  {
    id: '20261223T163110709-80a260bc3f3760cb',
    title: 'Review controls',
    wording: '#366 requests a card alongside Investigate and Review',
  },
];
const unrelated = { id: '20261223T163110709-80a260bc3f3760cc', title: 'Export reports', wording: 'Export a report' };
const scope = [...children, unrelated];
const placement = 'Conflicting placement for Automate me. ' + children.map((c) => c.wording).join(' and ') + '.';
const policy = 'A product decision is required. Should we keep or archive prior reports?';

async function seed({ root, flows }, decision) {
  const group = { id: master, title: 'Group Inbox', wording: decision?.question ?? placement };
  const members = decision
    ? children.map((child, index) => ({
        ...child,
        wording: index ? 'Put Edit in the editor toolbar.' : 'Add an Edit tab to navigation.',
      }))
    : scope;
  const issues = { [children[0].id]: 359, [children[1].id]: 366, [unrelated.id]: 367, [master]: 368 };
  await importBrowserIssues(
    root,
    [...members, group].map(({ id, title, wording }) => ({
      number: issues[id],
      id,
      report: `---
id: ${id}
title: ${title}
state: backlog
request_type: feature
${id === master ? 'issue_group: ' + JSON.stringify({ children: members }) : ''}
---

## Original request

${wording}
`,
    }))
  );
  if (!flows.service.projectStores)
    writeFileSync(
      root + '/.issues/issue-numbers.json',
      JSON.stringify({
        version: 1,
        next: 369,
        issues,
      })
    );
  const flow = flows.read(flows.selected(master));
  const work = makeBlock('work');
  const verify = makeBlock('understand');
  const request = flow.blocks[0];
  request.data.fields = { type: 'feature' };
  work.after = [request.id];
  verify.after = [work.id];
  flow.blocks = [request, work, verify];
  work.attempts.push({
    id: 'placement',
    startedAt: '2026-12-23T12:01:00Z',
    endedAt: '2026-12-23T12:02:00Z',
    status: 'blocked',
    summary: decision?.question ?? placement,
    ...(decision && { blocker: 'human-input', decision }),
  });
  if (!decision)
    verify.attempts.push({
      id: 'reports',
      startedAt: '2026-12-23T12:03:00Z',
      endedAt: '2026-12-23T12:04:00Z',
      status: 'blocked',
      summary: policy,
    });
  await flows.store.save(flow, flow.revision);
}

function recorder(walkthroughs, issueId) {
  return async (control, instruction, expected, check) => {
    await control.scrollIntoViewIfNeeded();
    const step = {
      control,
      screen: control.page().locator('body'),
      instruction,
      expected,
      async act() {
        await control.click();
        await check();
      },
    };
    const tutorial = await captureTutorial('Factory', [step], issueId);
    walkthroughs.push({ ...tutorial, command: ['node', '--test', 'scripts/flow-decisions-browser.check.mjs'] });
  };
}

async function compare(page, form, record) {
  const opened = page.context().waitForEvent('page');
  await record(
    form.getByRole('button', { name: 'Prototype', exact: true }),
    'Open Prototype to compare the proposed placements.',
    'A separate tab opens and the question keeps a preview.',
    async () => {
      await form.locator('iframe').waitFor();
    }
  );
  const tab = await opened;
  tab.setDefaultTimeout(6000);
  const choices = tab.locator('[data-prototype-option]');
  await choices.first().waitFor();
  assert.equal(await choices.count(), 3);
  for (const [index, label, card, box] of [
    [0, 'Card', true, false],
    [1, 'Separate box', false, true],
    [2, 'Both', true, true],
  ]) {
    await record(
      choices.nth(index),
      'Choose ' + label + ' in the comparison.',
      'Automate me appears in ' + ['the dashboard', 'a separate box', 'both places'][index] + '.',
      async () => {
        assert.equal(await tab.locator('[data-placement=card]').isVisible(), card);
        assert.equal(await tab.locator('[data-placement=box]').isVisible(), box);
      }
    );
  }
  await tab.getByLabel('Refine this option').fill('Rename it to Run automation');
  await record(
    tab.getByRole('button', { name: 'Refine', exact: true }),
    'Refine the selected option.',
    'The preview shows the new name.',
    async () => {
      await tab.locator('[data-placement] h2').filter({ hasText: 'Run automation' }).first().waitFor();
    }
  );
  await tab.close();
  await page.reload();
  await form.locator('iframe').waitFor();
  const reopening = page.context().waitForEvent('page');
  await form.getByRole('link', { name: 'Reopen prototype' }).click();
  const reopened = await reopening;
  reopened.setDefaultTimeout(6000);
  await reopened.locator('[data-prototype-option]').nth(2).click();
  await reopened.locator('[data-placement] h2').filter({ hasText: 'Run automation' }).first().waitFor();
  await reopened.getByRole('button', { name: 'Use this option' }).click();
  await page.bringToFront();
  await page.waitForFunction(() =>
    [...document.querySelectorAll('[data-decision-id] textarea')].some((field) =>
      field.value.includes('Run automation')
    )
  );
}

async function confirm(form, record) {
  const saved = form
    .page()
    .waitForResponse(
      (r) => r.url().endsWith('/api/flow-action') && r.request().postDataJSON()?.action === 'answer-decision'
    );
  await record(
    form.getByRole('button', { name: 'Reply and continue' }),
    'Confirm the answer with Reply and continue.',
    'The answered request leaves the pending list.',
    async () => {
      const response = await saved;
      assert.equal(response.status(), 200, await response.text());
      await form.waitFor({ state: 'hidden' });
    }
  );
}

test(
  'Group Inbox opens a single placement question and keeps both answers pending until confirmation',
  { timeout: 60000 },
  async (t) => {
    const app = await flowChromeFixture(t);
    const { service } = app;
    const home = await savedIssue(service, 'home', { blocked: true });
    await seed(service);
    const page = await app.browser.newPage({ viewport: { width: 1440, height: 960 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('response', async (r) => {
      if (r.status() >= 400) t.diagnostic(r.url() + ' ' + (await r.text().catch(() => '')).slice(0, 250));
    });
    assert.equal(service.flows.decisionChats().length, 1);
    await page.goto('http://127.0.0.1:' + app.server.address().port + '/?issue=' + home.id);
    page.setDefaultTimeout(8000);
    const walkthroughs = [];
    const record = recorder(walkthroughs, '20261224T040411377-ebd5b5f371f4229d');
    const flag = page
      .locator('#sidebar-chat-list [data-chat-input-row]')
      .filter({ hasText: 'Group Inbox' })
      .getByRole('button', { name: 'Needs input' });
    const forms = page.locator('[data-decision-id]');
    const placementForm = forms.filter({ hasText: 'Where should Automate me' });
    const reports = forms.filter({ hasText: 'prior reports' });
    try {
      await record(
        flag,
        'Open Needs input under Chats for Group Inbox.',
        'The placement question opens with the two conflicting issues.',
        async () => {
          await placementForm.waitFor();
          assert.equal(await forms.count(), 2);
          for (const child of children)
            await placementForm
              .locator('a[href*="' + child.id + '"]')
              .first()
              .waitFor();
          assert.equal(await placementForm.locator('a[href*="' + unrelated.id + '"]').count(), 0);
          assert.match(await placementForm.innerText(), /recommend/i);
          assert.equal(await page.locator('#sidebar-chat-list [data-chat-input-row]').count(), 1);
        }
      );
      await page.reload();
      await placementForm.waitFor();
      await flag.waitFor();
      assert.equal(await reports.getByRole('button', { name: 'Prototype' }).count(), 0);
      await compare(page, placementForm, record);
      assert.equal(await forms.count(), 2);
      assert.deepEqual(app.executions, []);
      await reports.locator('textarea').fill('Archive reports after review.');
      await confirm(reports, record);
      await page.reload();
      await flag.waitFor();
      await placementForm.waitFor();
      assert.equal(await forms.count(), 1);
      assert.deepEqual(app.executions, []);
      await record(
        placementForm.locator('[data-decision-option]').first(),
        'Select the card option.',
        'The pending answer names the card.',
        async () => {
          assert.match(await placementForm.locator('textarea').inputValue(), /card/i);
        }
      );
      await confirm(placementForm, record);
      const refreshed = page.waitForResponse((r) => r.url().endsWith('/api/chat-index'));
      await page.reload();
      const chats = await (await refreshed).json();
      assert.equal(
        chats.some((chat) => chat.owner === master && chat.input),
        false
      );
      assert.equal(await flag.count(), 0);
      for (let tries = 0; tries < 50 && app.executions.length < 2; tries++)
        await new Promise((resolve) => setTimeout(resolve, 100));
      await service.flows.active.get(master)?.task;
      const saved = service.flows.read(service.flows.selected(master));
      const expected = saved.blocks.slice(1).map((b) => b.id);
      assert.deepEqual(
        app.executions.map((e) => e.block),
        expected,
        JSON.stringify([
          (await service.flows.view(master)).autoplay,
          saved.blocks.map((b) => b.attempts.map((a) => [a.status, a.summary, a.invalidatedAt])),
        ])
      );
      assert.deepEqual(
        app.executions[0].children,
        scope.map((c) => c.id)
      );

      const answers = saved.blocks.flatMap((b) => b.attempts.map((a) => a.decisionAnswer).filter(Boolean));
      assert.equal(answers.length, 2);
      assert.deepEqual(
        answers[0].children.map((c) => c.id),
        children.map((c) => c.id)
      );
      assert.match(answers[0].answer, /card/i);
      assert.equal(answers[1].answer, 'Archive reports after review.');
      assert.deepEqual(errors, []);
      mkdirSync('.issues/evidence', { recursive: true });
      writeFileSync(
        '.issues/evidence/flow-decisions.json',
        JSON.stringify({ master, answers, executions: app.executions, walkthroughs })
      );
    } catch (error) {
      t.diagnostic(await page.locator('#sidebar-chat-list').innerHTML());
      t.diagnostic(errors.join('\n'));
      t.diagnostic((await page.locator('body').innerText()).slice(-2000));
      throw error;
    }
  }
);

async function refineEditor(tab, form, record, choices, toolbar) {
  const requests = [
    ['Change the button to a link', 'link', /Revise.*link/i, 'The editor shows a Revise link.'],
    ['Change the link to a toggle', 'switch', /Revise.*toggle/i, 'The editor shows a Revise toggle.'],
    [
      'Use a dropdown instead',
      'switch',
      /cannot preview/i,
      'The toggle stays visible and the reply explains the limitation.',
    ],
  ];
  for (const [request, role, response, expected] of requests) {
    await tab.getByLabel('Refine this option').fill(request);
    const control = toolbar.getByRole(role, { name: 'Revise' });
    await record(tab.getByRole('button', { name: 'Refine', exact: true }), request + '.', expected, async () => {
      assert.match(await tab.locator('#refinements p').last().innerText(), response);
      await control.waitFor();
      await form.frameLocator('iframe').locator('.markdown-editor').getByRole(role, { name: 'Revise' }).waitFor();
      assert.equal(await form.locator('textarea').inputValue(), '');
    });
    await choices.getByText('Tab', { exact: true }).click();
    await tab.getByRole('tab', { name: 'Edit', exact: true }).waitFor();
    await choices.getByText('Button', { exact: true }).click();
    await control.waitFor();
  }
  return requests.map(([request]) => request);
}

test('Edit previews a navigation tab or an editor button and drafts only the refined choice', async (t) => {
  const app = await flowChromeFixture(t);
  const { service } = app;
  const question = 'Which navigation control should open the editor?';
  await seed(service, {
    question,
    subject: 'Edit',
    recommendation: 'Use the button because it starts an action.',
    options: ['Tab', 'Button'],
    visual: true,
    childIds: children.map((c) => c.id),
  });
  const page = await app.browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(8000);
  await page.goto('http://127.0.0.1:' + app.server.address().port + '/?issue=' + master);
  await page.locator('#sidebar-chat-list').getByRole('button', { name: 'Needs input' }).click();
  const form = page.locator('[data-decision-id]').filter({ hasText: question });
  const opened = page.context().waitForEvent('page');
  await form.getByRole('button', { name: 'Prototype', exact: true }).click();
  const tab = await opened;
  tab.setDefaultTimeout(6000);
  const walkthroughs = [];
  const record = recorder(walkthroughs, '20261224T142341338-a666b9ac02e1971a');
  const preview = tab.locator('.decision-layout');
  const navigation = preview.getByRole('tablist');
  const editor = preview.locator('.markdown-editor');
  const toolbar = editor.locator('.markdown-editor-heading');
  const choices = tab.getByRole('navigation', { name: 'Compare alternatives' });
  await record(
    choices.getByText('Tab', { exact: true }),
    'Choose Tab.',
    'Edit appears beside the workspace tabs.',
    async () => {
      assert.equal(
        await navigation.getByRole('tab', { name: 'Edit', exact: true }).isVisible(),
        true,
        await preview.innerText()
      );
      await navigation.getByRole('tab', { name: 'Home' }).waitFor();
      assert.equal(await preview.locator('.home-operations').count(), 0);
    }
  );
  await record(
    choices.getByText('Button', { exact: true }),
    'Choose Button.',
    'Edit appears in the editor toolbar beside Save.',
    async () => {
      await toolbar.getByRole('button', { name: 'Edit', exact: true }).waitFor();
      await toolbar.getByRole('button', { name: 'Save', exact: true }).waitFor();
      await editor.getByLabel('Markdown source').waitFor();
      assert.equal(await preview.locator('.home-operations').count(), 0);
    }
  );
  const rename = 'Rename it to Revise';
  await tab.getByLabel('Refine this option').fill(rename);
  await record(
    tab.getByRole('button', { name: 'Refine', exact: true }),
    'Refine the button label.',
    'The editor button reads Revise.',
    async () => {
      await toolbar.getByRole('button', { name: 'Revise' }).waitFor();
      await form.frameLocator('iframe').locator('.markdown-editor').getByRole('button', { name: 'Revise' }).waitFor();
    }
  );
  const changes = await refineEditor(tab, form, record, choices, toolbar);
  const draft = ['Button', rename, ...changes].join('\n');
  await record(
    tab.getByRole('button', { name: 'Use this option' }),
    'Use the refined option.',
    'The choice goes to chat as a draft.',
    async () => {
      await tab.getByText(/Draft sent/).waitFor();
    }
  );
  await page.bringToFront();
  await page.waitForFunction(() => document.querySelector('[data-decision-id] textarea').value.includes('Revise'));
  assert.equal(await form.locator('textarea').inputValue(), draft);
  assert.equal(service.flows.decisionChats().length, 1);
  assert.deepEqual(app.executions, []);
  await confirm(form, record);
  assert.equal(service.flows.decisionChats().length, 0);
  await service.flows.active.get(master)?.task;
  mkdirSync('.issues/evidence', { recursive: true });
  const saved = service.flows.read(service.flows.selected(master));
  const answer = saved.blocks[1].attempts[0].decisionAnswer;
  assert.equal(answer.answer, draft);
  writeFileSync('.issues/evidence/editor-decision.json', JSON.stringify({ answer, walkthroughs }));
});
