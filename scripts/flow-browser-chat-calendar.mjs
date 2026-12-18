import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const now = '2026-03-09T07:15:00.000Z';
const timeZoneId = 'America/Los_Angeles';
const entries = [
  ['2026-03-08T07:55:00.000Z', '23:55', '11:55 PM'],
  ['2026-03-08T08:05:00.000Z', '00:05', '12:05 AM'],
  ['2026-03-08T23:55:00.000Z', '16:55', '4:55 PM'],
  ['2026-03-09T00:05:00.000Z', '17:05', '5:05 PM'],
  ['2026-03-09T07:05:00.000Z', '00:05', '12:05 AM'],
];

function calendarMessages() {
  return entries.map(([createdAt], index) => {
    const user = index % 2 === 0;
    return {
      id: 'calendar-' + index,
      role: user ? 'user' : 'assistant',
      identity: user ? { name: 'You', icon: 'chat_issue.png' } : { name: 'Assistant', icon: 'chat_project.png' },
      text: 'Midnight fixture message ' + (index + 1),
      status: user ? 'sent' : 'completed',
      createdAt,
    };
  });
}

function expectedTranscript(locale, olderDate) {
  const clocks = entries.map(([datetime, clock24, clock12]) => ({
    datetime,
    text: locale === 'en-GB' ? clock24 : clock12,
  }));
  return [olderDate, clocks[0], 'Yesterday', ...clocks.slice(1, 4), 'Today', clocks[4]];
}

function renderedTranscript(log) {
  return log.locator(':scope > :is([data-chat-day-divider], .discuss-message)').evaluateAll((nodes) =>
    nodes.map((node) => {
      const time = node.querySelector('time[datetime]');
      if (!node.matches('.discuss-message')) return node.textContent.trim();
      return { datetime: time?.dateTime, text: time?.textContent.replace(/\s+/g, ' ').trim() };
    })
  );
}

async function timePlacement(log) {
  const messages = log.locator(':scope > .discuss-message');
  const placements = await messages.evaluateAll((nodes) =>
    nodes.map((node) => {
      const time = node.querySelector('time[datetime]');
      const icon = node.querySelector('[data-speaker-icon]');
      return {
        user: node.classList.contains('user'),
        visible: time.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
        bubble: node.getBoundingClientRect().toJSON(),
        clock: time.getBoundingClientRect().toJSON(),
        avatar: icon.getBoundingClientRect().toJSON(),
      };
    })
  );
  for (const { user, visible, bubble, clock, avatar } of placements) {
    assert.equal(avatar.left > bubble.right, user);
    assert.equal(avatar.right < bubble.left, !user);
    assert.equal(clock.left + clock.width / 2 < bubble.left + bubble.width / 2, user);
    assert.ok(clock.top < avatar.bottom);
    assert.ok(avatar.top < clock.bottom);
    assert.equal(visible, true);
  }
  return placements;
}

function calendarView(issueId, conversationId) {
  if (issueId) {
    return {
      name: 'issue-discuss-calendar',
      locale: 'en-GB',
      olderDate: '7 March 2026',
      path: '/?issue=' + issueId,
      selector: '#issue-discuss-messages',
    };
  }
  return {
    name: 'project-discuss-calendar',
    locale: 'en-US',
    olderDate: 'March 7, 2026',
    path: '/?projectTab=discuss&conversation=' + conversationId,
    selector: '#discuss-messages',
  };
}

export async function assertChatCalendar({ page, discuss, conversation, output, issueId }) {
  const { name, locale, olderDate, path, selector } = calendarView(issueId, conversation.id);
  const origin = new URL(page.url()).origin;
  const context = await page
    .context()
    .browser()
    .newContext({
      locale,
      timezoneId: timeZoneId,
      viewport: { width: 1440, height: 1440 },
    });
  try {
    discuss.save({ ...conversation, messages: calendarMessages() });
    const viewer = await context.newPage();
    const pageErrors = [];
    viewer.on('pageerror', (error) => pageErrors.push(error.message));
    await viewer.clock.setFixedTime(new Date(now));
    await viewer.goto(origin + path);
    if (issueId) await viewer.locator('#issue-tab-chat').click();
    const log = viewer.locator(selector);
    try {
      await log.getByText('Midnight fixture message 5', { exact: true }).waitFor();
    } catch (error) {
      const state = await viewer
        .evaluate(
          (selector) => ({
            connection: document.querySelector('#connection-status')?.textContent.trim(),
            discussError: document.querySelector(selector.replace('-messages', '-error'))?.textContent.trim(),
            messageIds: [...document.querySelectorAll(selector + ' [data-discuss-message]')].map(
              (message) => message.dataset.discussMessage
            ),
          }),
          selector
        )
        .catch((readError) => ({ readError: readError.message }));
      console.error('Chat calendar viewer', JSON.stringify({ url: viewer.url(), ...state, pageErrors }));
      throw error;
    }
    const transcript = await renderedTranscript(log);
    assert.deepEqual(transcript, expectedTranscript(locale, olderDate));
    const placements = await timePlacement(log);
    const entireTranscriptInView = await log.evaluate((node) => node.scrollHeight <= node.clientHeight);
    assert.equal(entireTranscriptInView, true, 'The evidence screenshot must show the entire transcript.');
    await viewer.screenshot({ path: join(output, name + '.png') });
    const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    writeFileSync(
      join(output, name + '.json'),
      JSON.stringify({ sourceCommit, locale, timeZoneId, now, transcript, placements }, null, 2) + '\n'
    );
  } finally {
    await context.close();
    discuss.save(conversation);
  }
}
