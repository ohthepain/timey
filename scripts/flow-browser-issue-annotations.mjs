import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { importBrowserIssue, removeBrowserIssue } from './flow-browser-fixture.mjs';
import { factoryVersionBrowserChecks } from './flow-browser-issue-dependencies.mjs';
import { withQueueConfiguration } from './flow-browser-queue-configuration.mjs';

const master = '20261125-annotation-master';
const child = '20261125-annotation-child';
const empty = '20261125-annotation-empty';
const standalone = '20261125-annotation-standalone';
const other = '20261125-annotation-other';
const approval = '20261125-annotation-approval';
const titles = {
  [master]: 'Annotation fixture master',
  [child]: 'Annotation fixture child',
  [empty]: 'Annotation fixture empty master',
  [standalone]: 'Annotation fixture standalone',
  [other]: 'Annotation fixture second standalone',
  [approval]: 'Annotation fixture approval',
};
const issueIds = Object.keys(titles);
const badge = (label) => `[data-issue-badge="${label}"]`;
const fixtureGrouping = {
  [master]: `issue_group:\n  children:\n    - id: ${child}\n`,
  [empty]: 'issue_group: { children: [] }\n',
};

function installHumanInput(project, root) {
  const helper = '.agents/skills/issues/scripts';
  mkdirSync(join(project, helper), { recursive: true });
  for (const file of ['human-input.mjs', 'human-input-version.json']) {
    copyFileSync(join(root, helper, file), join(project, helper, file));
  }
}

async function createFixtures(project) {
  for (const [id, title] of Object.entries(titles)) {
    const grouping = fixtureGrouping[id] ?? '';
    const state = id === approval ? 'needs-approval' : 'backlog';
    await importBrowserIssue(
      project,
      id,
      `---\nid: ${id}\ntitle: ${title}\nstate: ${state}\n${grouping}---\n\n${title}.\n`
    );
  }
}

async function openIssue(page, id) {
  await page.goto('/?issue=' + id);
  await waitForLiveIssue(page, id);
}

async function waitForLiveIssue(page, id) {
  await page.locator('#issue-heading').getByRole('heading', { name: titles[id], exact: true }).waitFor();
  await page.locator('#connection-status').filter({ hasText: 'Live' }).waitFor();
}

async function mutation(page, click) {
  const pending = page.waitForResponse(
    (response) => response.url().endsWith('/api/issue-annotation') && response.request().method() === 'POST'
  );
  await click();
  const response = await pending;
  assert.equal(response.status(), 200, await response.text());
  const result = await response.json();
  return result.annotation || result;
}

async function chooseAnnotation(form, kind) {
  await form.locator('select[name="kind"]').selectOption(kind);
  const restart = form.getByRole('checkbox', { name: 'Require Factory restart after merge' });
  if (kind === 'dependency') await restart.check();
  else assert.equal(await restart.isVisible(), false);
}

async function addAnnotation(page, kind, message, relatedIssueId, dependencyId) {
  const panel = page.locator('#issue-annotations');
  if (!(await panel.isVisible())) await page.getByRole('tab', { name: 'Annotations', exact: true }).click();
  const form = panel.locator('form');
  await chooseAnnotation(form, kind);
  await form.locator('textarea').fill(message);
  if (relatedIssueId) await form.locator('input[name="relatedIssueId"]').fill(relatedIssueId);
  if (dependencyId) await form.locator('select[name="dependencyId"]').selectOption(dependencyId);
  const record = await mutation(page, () => form.locator('button[type="submit"]').click());
  await panel.locator(`#active-issue-annotations [data-annotation-id="${record.id}"]`).waitFor();
  return record;
}

async function clearAnnotation(page, record) {
  const row = page.locator(`#active-issue-annotations [data-annotation-id="${record.id}"]`);
  const result = await mutation(page, () => row.locator(`[data-clear-annotation="${record.id}"]`).click());
  await row.waitFor({ state: 'detached' });
  return result;
}

async function badgeCounts(page, expected) {
  await openIssue(page, child);
  const sidebarRow = page.locator(`#open-issues [data-issue="${child}"]`);
  await sidebarRow.waitFor({ state: 'attached' });
  const detail = await page.locator('#issue-heading').locator(badge('blocked')).count();
  const sidebar = await sidebarRow.locator(badge('blocked')).count();
  await openIssue(page, master);
  const groupRow = page.locator(`[data-group-child="${child}"]`);
  await groupRow.waitFor({ state: 'attached' });
  const group = await groupRow.locator(badge('blocked')).count();
  const counts = { detail, sidebar, group };
  assert.deepEqual(counts, { detail: expected, sidebar: expected, group: expected });
  return counts;
}

async function checkIncomingReference(page, output, comment) {
  const heading = page.locator('#issue-heading [data-incoming-reference-count]');
  const sidebar = page.locator(`#open-issues [data-issue="${other}"] [data-incoming-reference-count]`);
  await page.locator(`#active-issue-annotations [data-annotation-id="${comment.id}"]`).getByRole('link').click();
  await waitForLiveIssue(page, other);
  assert.equal(await sidebar.count(), 0, 'An ordinary mention does not contribute a reference.');
  const note = 'Keep the issue while reviewing this change.';
  const response = await page.request.post('/api/issue-annotation', {
    headers: { origin: new URL(page.url()).origin, 'x-factory-action': 'manual' },
    data: {
      action: 'add',
      type: 'reference',
      issueId: master,
      targetIssueId: other,
      annotationId: randomUUID(),
      note,
    },
  });
  assert.ok(response.ok(), await response.text());
  const record = await response.json();

  await openIssue(page, other);
  const badges = await Promise.all([heading.innerText(), sidebar.innerText()]);
  assert.deepEqual(badges, ['1 reference', '1 reference']);
  const panel = page.locator('#issue-annotations');
  await page.getByRole('tab', { name: 'Annotations', exact: true }).click();
  const row = panel.locator(`[data-incoming-reference="${record.id}"]`);
  const title = await row.getByRole('link').innerText();
  assert.ok(title.includes(titles[master]));
  const holder = await row.innerText();
  assert.ok(holder.includes('Reference from') && holder.includes(note));
  await panel.screenshot({ path: join(output, 'incoming-issue-references.png') });

  await openIssue(page, master);
  await page.getByRole('tab', { name: 'Annotations', exact: true }).click();
  await clearAnnotation(page, record);
  await openIssue(page, other);
  assert.equal(await sidebar.count(), 0);
  assert.equal(await heading.count(), 0);
  assert.equal(await row.count(), 0);
  return { badges, holder, cleared: true };
}

async function checkListControls(page, output, poll) {
  const sidebar = page.locator('#open-issues');
  const sidebarFilter = page.locator('#issue-badge-controls').locator('[data-issue-badge-filter]');
  const inboxToggle = page.getByRole('button', { name: 'Inbox filters', exact: true });
  if ((await inboxToggle.getAttribute('aria-expanded')) === 'false') await inboxToggle.click();
  await sidebarFilter.selectOption('empty');
  assert.equal(await sidebar.locator(`[data-issue="${master}"]`).count(), 0);
  assert.equal(await sidebar.locator(`[data-issue="${standalone}"]`).count(), 0);
  await sidebar.locator(`[data-issue="${empty}"]`).click();
  const heading = page.locator('#issue-heading');
  await waitForLiveIssue(page, empty);
  await heading.locator(badge('empty')).waitFor({ state: 'attached' });
  assert.equal(await heading.locator(badge('master-issue')).count(), 1);
  assert.equal(await heading.locator(badge('empty')).count(), 1);
  await sidebarFilter.selectOption('');
  await inboxToggle.click();
  await page.goto('/?projectTab=issues');
  const frame = page.frameLocator('#project-issues iframe');
  await frame.locator('[data-project-issue-mode="open"]').waitFor();
  const rows = frame.locator('[data-issue-row]');
  const ids = async () =>
    (await rows.evaluateAll((elements) => elements.map((row) => row.dataset.issueRow))).filter((id) =>
      issueIds.includes(id)
    );
  const normal = await poll(ids, (values) => values.length === issueIds.length, 'Project Issues loaded all fixtures.');
  const rank = new Map([
    [master, 0],
    [child, 0],
    [standalone, 1],
    [other, 1],
    [approval, 2],
  ]);
  const expected = normal.toSorted((left, right) => (rank.get(left) ?? 3) - (rank.get(right) ?? 3));
  await frame.locator('[data-issue-attention-first]').check();
  const ordered = await poll(
    ids,
    (values) => JSON.stringify(values) === JSON.stringify(expected),
    'Attention first preserves ties.'
  );
  const selects = frame.locator('[data-issue-badge-filter]');
  const filterObservations = {};
  for (const [filter, matching] of [
    ['blocked', [child]],
    ['not-ready', normal.filter((id) => [standalone, other].includes(id))],
    ['empty', [empty]],
    ['master-issue', normal.filter((id) => [master, empty].includes(id))],
    ['sub-issue', [child]],
    ['needs-approval', [approval]],
  ]) {
    await selects.selectOption(filter);
    filterObservations[filter] = await poll(
      ids,
      (values) => JSON.stringify(values) === JSON.stringify(matching),
      `Filter by ${filter} returns its issue rows.`
    );
  }
  await selects.selectOption('blocked');
  await frame
    .getByRole('navigation', { name: 'Issues', exact: true })
    .screenshot({ path: join(output, 'annotation-badge-filter.png') });
  await frame.locator(`[data-issue-row="${child}"] .issue-sidebar-link`).click();
  await page.locator('#issue-heading').getByRole('heading', { name: titles[child], exact: true }).waitFor();
  return { normal, ordered, filters: filterObservations };
}

async function checkInboxFilters(page, output, candidate) {
  const context = page.context();
  const url = new URL('/?issue=' + standalone, page.url()).href;
  const firstPage = await context.newPage();
  const toggleFor = (tab) => tab.getByRole('button', { name: 'Inbox filters', exact: true });
  const filterFor = (tab) => tab.getByRole('combobox', { name: 'Filter by badge', includeHidden: true });
  const attentionFor = (tab) => tab.getByRole('checkbox', { name: 'Attention first', includeHidden: true });
  const rowIds = (tab) =>
    tab.locator('#open-issues [data-issue]').evaluateAll((rows) => rows.map((row) => row.dataset.issue));

  await firstPage.goto(url);
  await firstPage.locator('#open-issues [data-issue="' + standalone + '"]').waitFor();
  const toggle = toggleFor(firstPage);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await filterFor(firstPage).isVisible(), false);
  assert.equal(await attentionFor(firstPage).isVisible(), false);
  const appearance = await toggle.evaluate((button) => ({
    background: getComputedStyle(button).backgroundColor,
    count: button.nextElementSibling?.textContent,
    immediatelyLeft:
      button.nextElementSibling?.id === 'inbox-count' &&
      button.getBoundingClientRect().right <= button.nextElementSibling.getBoundingClientRect().left,
  }));
  assert.equal(appearance.background, 'rgba(0, 0, 0, 0)');
  assert.equal(appearance.immediatelyLeft, true);
  assert.ok(Number(appearance.count) > 0);

  await toggle.click();
  await filterFor(firstPage).selectOption('not-ready');
  const normal = await rowIds(firstPage);
  assert.deepEqual(normal.toSorted(), [standalone, other].toSorted());
  const [unblocked, blocked] = normal;
  await openIssue(firstPage, blocked);
  const record = await addAnnotation(firstPage, 'blocked', '');
  await firstPage.locator(`#open-issues [data-issue="${blocked}"] ${badge('blocked')}`).waitFor();
  await attentionFor(firstPage).check();
  assert.deepEqual(await rowIds(firstPage), [blocked, unblocked]);
  await firstPage.close();

  const observations = {};
  for (const expanded of [true, false]) {
    const reopened = await context.newPage();
    await reopened.goto(url);
    await reopened.locator(`#open-issues [data-issue="${blocked}"]`).waitFor();
    const reopenedToggle = toggleFor(reopened);
    const observation = {
      expanded: await reopenedToggle.getAttribute('aria-expanded'),
      badgeVisible: await filterFor(reopened).isVisible(),
      badge: await filterFor(reopened).inputValue(),
      attentionVisible: await attentionFor(reopened).isVisible(),
      attentionFirst: await attentionFor(reopened).isChecked(),
      rows: await rowIds(reopened),
    };
    assert.deepEqual(observation, {
      expanded: String(expanded),
      badgeVisible: expanded,
      badge: 'not-ready',
      attentionVisible: expanded,
      attentionFirst: true,
      rows: [blocked, unblocked],
    });
    observations[expanded ? 'expanded' : 'collapsed'] = observation;
    await reopenedToggle.click();
    if (!expanded) {
      await attentionFor(reopened).uncheck();
      await filterFor(reopened).selectOption('');
      await reopenedToggle.click();
      await openIssue(reopened, blocked);
      await reopened.getByRole('tab', { name: 'Annotations', exact: true }).click();
      await clearAnnotation(reopened, record);
    }
    await reopened.close();
  }
  writeFileSync(
    join(output, 'inbox-filter-proof.json'),
    JSON.stringify({ candidate, appearance, normal, observations }, null, 2)
  );
}

async function checkHistory(page, first, second, comment, output) {
  await openIssue(page, child);
  const panel = page.locator('#issue-annotations');
  await page.getByRole('tab', { name: 'Annotations', exact: true }).click();
  await panel.getByText('Cleared history', { exact: true }).click();
  const history = [];
  for (const record of [first, second]) {
    const row = panel.locator(`#cleared-issue-annotations [data-annotation-id="${record.id}"]`);
    const text = await row.innerText();
    assert.ok(text.includes(record.note));
    assert.ok(text.includes(`${record.author.kind} ${record.author.id}`));
    assert.ok(text.includes(`Cleared by ${record.cleared.by.kind} ${record.cleared.by.id}`));
    const times = await row.locator('time').evaluateAll((elements) => elements.map((element) => element.dateTime));
    assert.deepEqual(times, [record.createdAt, record.cleared.at]);
    history.push({ id: record.id, text, times });
  }
  const active = panel.locator(`#active-issue-annotations [data-annotation-id="${comment.id}"]`);
  assert.ok((await active.innerText()).includes(comment.text));
  await panel.screenshot({ path: join(output, 'annotation-history.png') });
  return history;
}

async function checkAnnotationsTab(page, output) {
  const panel = page.getByRole('tabpanel', { name: 'Annotations', includeHidden: true });
  const tabs = page.getByRole('tablist', { name: 'Issue view' });
  const request = tabs.getByRole('tab', { name: 'Request', exact: true });
  const annotations = tabs.getByRole('tab', { name: 'Annotations' });
  assert.equal(await annotations.getAttribute('aria-selected'), 'false');
  assert.equal(await panel.isVisible(), false);
  assert.equal(await annotations.getAttribute('aria-controls'), 'issue-annotations');
  assert.equal(await annotations.locator('svg').isVisible(), true);
  await annotations.press('Enter');
  assert.equal(await annotations.getAttribute('aria-selected'), 'true');
  await panel.waitFor();
  await page.locator('#graph-region').waitFor({ state: 'hidden' });
  await panel.screenshot({ path: join(output, 'annotations-tab.png') });
  await annotations.press('Home');
  assert.equal(await request.getAttribute('aria-selected'), 'true');
  assert.equal(await annotations.getAttribute('aria-selected'), 'false');
  await panel.waitFor({ state: 'hidden' });
  await page.locator('#graph-region').waitFor();
  return { name: 'Annotations', reachedWithKeyboard: true, returnsToRequest: true };
}

const referenceCount = (page) => page.locator('#issue-heading [data-incoming-reference-count]');

async function sourceDependencies(page, output, version) {
  await openIssue(page, child);
  const dependency = await addAnnotation(page, 'dependency', 'Prepare the prerequisite first.', standalone);
  const review = await addAnnotation(page, 'review-hold', 'Attempt 4 · verified snapshot pending', standalone);
  const requirement = await addAnnotation(page, 'factory-version', version, undefined, dependency.id);
  const panel = page.locator('#issue-annotations');
  const sourceDetail = await panel.locator('#active-issue-annotations').innerText();
  assert.equal(dependency.requireRestart, true);
  assert.match(sourceDetail, /Requires Factory restart after merge/);
  assert.match(sourceDetail, /Depends on[\s\S]*Prerequisite[\s\S]*Requires Factory version[\s\S]*9\.8\.7/);
  assert.match(sourceDetail, /Retains for review[\s\S]*Attempt 4 · verified snapshot pending/);
  await page.locator('#issue-heading').locator(badge('has-prerequisite')).waitFor();
  await panel.screenshot({ path: join(output, 'dependency-outgoing.png') });
  return { sourceDetail, dependency, review, requirement };
}

async function targetDependencies(page, output) {
  await openIssue(page, standalone);
  await page.locator('#issue-heading').locator(badge('has-dependent')).waitFor();
  await page.locator(`#open-issues [data-issue="${standalone}"] ${badge('requires-factory-version')}`).waitFor();
  const count = await referenceCount(page).innerText();
  assert.equal(count, '2 references');
  await page.getByRole('tab', { name: 'Annotations', exact: true }).click();
  const panel = page.locator('#incoming-issue-references');
  assert.equal(await panel.getByRole('link', { name: titles[child] }).count(), 2);
  const targetDetail = await panel.innerText();
  assert.match(targetDetail, /Dependent/);
  assert.match(targetDetail, /Retains for review[\s\S]*Attempt 4 · verified snapshot pending/);
  await panel.screenshot({ path: join(output, 'dependency-incoming.png') });
  return { targetDetail, count };
}

async function clearDependencies(page, { review, dependency, requirement }) {
  await openIssue(page, child);
  await page.getByRole('tab', { name: 'Annotations', exact: true }).click();
  await clearAnnotation(page, review);
  await openIssue(page, standalone);
  const afterRelease = await referenceCount(page).innerText();
  assert.equal(afterRelease, '1 reference');
  await openIssue(page, child);
  await page.getByRole('tab', { name: 'Annotations', exact: true }).click();
  await clearAnnotation(page, dependency);
  await page.getByText('Cleared history', { exact: true }).click();
  await page.locator(`#cleared-issue-annotations [data-annotation-id="${requirement.id}"]`).waitFor();
  await openIssue(page, standalone);
  const afterClear = await referenceCount(page).count();
  assert.equal(afterClear, 0);
  return { afterRelease, afterClear };
}

async function checkDependencies({ page, project, root, output }) {
  const version = '9.8.7';
  const { sourceDetail, ...records } = await sourceDependencies(page, output, version);
  const target = await targetDependencies(page, output);
  const runtime = await factoryVersionBrowserChecks({ page, project, root, output, issueId: standalone, version });
  const cleared = await clearDependencies(page, records);
  writeFileSync(
    join(output, 'issue-dependencies.json'),
    JSON.stringify({ sourceDetail, ...target, runtime, ...cleared }, null, 2) + '\n'
  );
}

export async function issueAnnotationBrowserChecks({
  page,
  project,
  root,
  output,
  poll,
  candidate,
  sourceEnvironment,
}) {
  installHumanInput(project, root);
  await withQueueConfiguration({ page, project, root }, async () => {
    try {
      await createFixtures(project);
      for (const id of [standalone, other]) {
        await openIssue(page, id);
        await addAnnotation(page, 'not-ready', '');
      }
      await checkInboxFilters(page, output, candidate);
      await openIssue(page, standalone);
      const investigate = await addAnnotation(page, 'investigate', '');
      await clearAnnotation(page, investigate);
      await openIssue(page, child);
      const tab = await checkAnnotationsTab(page, output);
      writeFileSync(join(output, 'annotations-tab.json'), JSON.stringify(tab, null, 2) + '\n');
      const first = await addAnnotation(page, 'blocked', 'Waiting on an API decision.', master);
      const second = await addAnnotation(page, 'blocked', 'Missing a fixture.');
      const comment = await addAnnotation(page, 'comment', 'The comment stays active.', other);
      const incoming = await checkIncomingReference(page, output, comment);
      await checkDependencies({ page, project, root, output });
      const both = await badgeCounts(page, 1);
      const list = await checkListControls(page, output, poll);
      await page.getByRole('tab', { name: 'Annotations', exact: true }).click();
      const clearedFirst = await clearAnnotation(page, first);
      const remaining = await badgeCounts(page, 1);
      await openIssue(page, child);
      await page.getByRole('tab', { name: 'Annotations', exact: true }).click();
      const clearedSecond = await clearAnnotation(page, second);
      const neither = await badgeCounts(page, 0);
      const history = await checkHistory(page, clearedFirst, clearedSecond, comment, output);
      writeFileSync(
        join(output, 'issue-annotations.json'),
        JSON.stringify(
          {
            sourceCommit: candidate.revision,
            sourceTree: candidate.tree,
            sourceClean: candidate.clean,
            sourceEnvironment,
            tab,
            both,
            remaining,
            neither,
            list,
            history,
            incoming,
          },
          null,
          2
        ) + '\n'
      );
    } finally {
      await page.goto('about:blank');
      for (const id of issueIds) await removeBrowserIssue(project, id);
    }
  });
}
