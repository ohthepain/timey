import assert from 'node:assert/strict';

export async function observeFixerChats(page, url, issues, assignments, expectedNotes = []) {
  const chats = page.getByRole('navigation', { name: 'Issue conversations' });
  const observations = [];
  for (const { id, number, title } of issues) {
    const issue = new URL('/', url);
    issue.search = new URLSearchParams({ issue: id, chat: 'issue' });
    await page.goto(issue.href);
    const expectedTitle = `Fixer · Issue #${number} ${title}`;
    const link = chats.getByRole('link', { name: expectedTitle, exact: true });
    await link.waitFor();
    const href = await link.evaluate((node) => node.href);
    const { searchParams } = new URL(href, url);
    const assignmentId = assignments.find(({ issueId }) => issueId === id).id;
    assert.equal(searchParams.get('issue'), String(number));
    assert.equal(searchParams.get('conversation'), 'fixer-' + assignmentId);
    await link.click();
    await page.waitForURL(href);
    const heading = page.getByRole('heading', { name: expectedTitle, exact: true });
    await heading.waitFor();
    const log = page.locator('#issue-discuss-messages');
    await log.getByText(/^Boss assigned this Fixer to recover the run\./).waitFor();
    for (const note of expectedNotes) await log.getByText(note, { exact: true }).waitFor();
    observations.push({
      issueId: id,
      assignmentId,
      title: await heading.innerText(),
      href,
      messages: await log.locator('[data-chat-body]').allTextContents(),
    });
  }
  return observations;
}

export async function observeBossQueue(page, url, issues, { admitted } = {}) {
  await page.goto(new URL('/?projectTab=boss', url).href);
  const log = page.locator('#boss-messages');
  const restart = log.getByText('Coordinated one Factory restart for 2 Fixer assignments.', { exact: true });
  await restart.waitFor();
  const exchanges = [];
  for (const { number, title } of issues) {
    const completion = `“Issue #${number} ${title}” is finished.`;
    const exchange = log.locator(':scope > section').filter({ has: page.getByText(completion, { exact: true }) });
    const notice = exchange.locator('article.user [data-chat-body]');
    const reply = exchange.locator('article.assistant [data-chat-body]');
    await notice.getByText(completion, { exact: true }).waitFor();
    await reply.getByText('Thanks.', { exact: true }).waitFor();
    const observed = { notice: await notice.innerText(), reply: await reply.innerText() };
    assert.deepEqual(observed, { notice: completion, reply: 'Thanks.' });
    exchanges.push(observed);
  }

  const target = await observeQueue(
    page,
    admitted ? [admitted.id] : [],
    admitted ? /Delivery in progress$/ : /Delivery slot open$/
  );
  return { restart: await restart.innerText(), exchanges, ...target };
}

async function observeQueue(page, issueIds, status) {
  const target = page.locator('#boss-targets > section');
  const targetHeading = target.locator(':scope > p').filter({ hasText: status });
  await targetHeading.waitFor();
  assert.equal(await target.count(), 1);
  const rows = target.locator(':scope > ul > li');
  for (const id of issueIds) await rows.getByRole('link', { name: id, exact: true }).waitFor();
  const queue = await rows.allTextContents();
  assert.deepEqual(
    queue,
    issueIds.map((id) => id + ' · active')
  );
  return { target: await targetHeading.innerText(), queue };
}
