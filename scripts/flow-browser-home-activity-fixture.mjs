import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ProjectHome } from './factory-ui/project-home.mjs';
import { prepareClosureReview, retainClosureReviews } from './factory-ui/closure-review.mjs';
import { queueIssueNumbers } from './factory-ui/issue-numbers.mjs';
import { importBrowserIssue, removeBrowserIssue, removeBrowserIssues } from './flow-browser-fixture.mjs';

const now = '2025-12-08T11:00:00+01:00';
const timeZone = 'Europe/Berlin';
const issueId = (id) => '20251208-home-activity-' + id;
const issueTitle = (id) => 'Home activity ' + id;
const at = (day, time) => `2025-12-${day}T${time}:00+01:00`;
const closure = (day, time, reason = 'fixed') => ({ at: at(day, time), reason });
const reports = [
  { id: 'old-fixed', location: 'archive', closure: { at: '2025-10-01T10:00:00Z', reason: 'fixed' } },
  { id: 'fixed-dec2', location: 'closed', closure: closure('02', '12:00') },
  { id: 'fixed-before-six', location: 'archive', closure: closure('05', '05:50') },
  { id: 'fixed-at-six', location: 'closed', closure: closure('05', '06:00') },
  { id: 'fixed-after-six', location: 'archive', closure: closure('05', '12:00') },
  { id: 'fixed-today', location: 'closed', closure: closure('08', '08:00') },
  { id: 'duplicate', location: 'archive', closure: closure('07', '12:00', 'duplicate') },
  { id: 'wont-do', location: 'archive', closure: closure('08', '10:00', 'wont-do') },
  { id: 'future-fixed', location: 'closed', closure: closure('08', '11:01') },
];
const attempts = [
  {
    startedAt: at('05', '05:30'),
    endedAt: at('05', '10:00'),
    humanInputWaits: [{ startedAt: at('05', '07:00'), endedAt: at('05', '09:00') }],
  },
  { startedAt: at('05', '06:30'), endedAt: at('05', '07:30') },
  { startedAt: at('06', '12:00'), endedAt: at('06', '13:00') },
  { startedAt: at('08', '09:30'), endedAt: at('08', '11:30') },
];
const expected = {
  closureTotals: { fixed: 6, duplicate: 1, 'wont-do': 1 },
  reporting: {
    timeZone,
    days: [
      ['02', 1, 0],
      ['03', 0, null],
      ['04', 1, 30],
      ['05', 2, 75],
      ['06', 0, null],
      ['07', 0, null],
      ['08', 1, 90],
    ].map(([day, fixed, averageMinutes]) => ({ date: '2025-12-' + day, fixed, averageMinutes })),
  },
};

async function importActivityReports(root, imported) {
  for (const { id, location, closure } of reports) {
    const reportId = issueId(id);
    const metadata = JSON.stringify(closure);
    const history = id === 'fixed-at-six' ? 'closure_history:\n  - ' + metadata + '\n' : '';
    await importBrowserIssue(
      root,
      reportId,
      `---\nid: ${reportId}\ntitle: ${issueTitle(id)}\nstate: closed\nclosure: ${metadata}\n${history}---\n`,
      location
    );
    imported.push(reportId);
  }
  const workIssue = imported[2];
  const path = join(root, '.issues/flows', workIssue, 'flow.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      revision: 1,
      issueId: workIssue,
      blocks: [
        { id: 'request', kind: 'request', data: {}, attempts: [] },
        {
          id: 'work',
          kind: 'work',
          attempts: attempts.map((attempt, index) => ({
            id: 'work-' + index,
            status: 'completed',
            ...attempt,
          })),
        },
      ],
    })
  );
}

async function retainDeletedClosure(root, imported, reviews) {
  const name = 'fixed-after-six';
  const id = issueId(name);
  const issueNumber = queueIssueNumbers(root, [id])[id];
  const entry = { ...reports.find((report) => report.id === name).closure };
  prepareClosureReview(root, { id, title: issueTitle(name), issueNumber }, entry);
  retainClosureReviews(root, { id, closure: entry });
  reviews.push(join(root, '.issues/closure-review', entry.review_id + '.json'));
  await removeBrowserIssue(root, id);
  imported.splice(imported.indexOf(id), 1);
}

async function observeActivity(page) {
  const response = page.waitForResponse('**/api/project-home');
  await page.goto('/');
  const {
    stats: { closureTotals, reporting },
  } = await (await response).json();
  const { timeZone, days } = reporting;
  assert.deepEqual({ closureTotals, reporting: { timeZone, days: days.map(dailyValues) } }, expected);

  const activity = page.locator('#home-closure-activity');
  await activity.waitFor();
  await activity.locator('#home-daily-values summary').click();
  const totals = {};
  for (const reason of Object.keys(closureTotals))
    totals[reason] = Number(await activity.locator('#home-closure-' + reason).innerText());
  assert.deepEqual(totals, expected.closureTotals);
  const rows = await activity.locator('tr[data-reporting-day]').evaluateAll((nodes) =>
    nodes.map((row) => ({
      date: row.dataset.reportingDay,
      fixed: Number(row.cells[1].textContent),
      averageMinutes: row.cells[2].title === 'No Fixed closures' ? null : Number(row.cells[2].textContent),
    }))
  );
  assert.deepEqual(rows, expected.reporting.days);
  return { activity, reporting, observed: { closureTotals: totals, reporting: { timeZone, days: rows } } };
}

function dailyValues({ date, fixed, averageMinutes }) {
  return { date, fixed, averageMinutes };
}

async function observePointLabels(activity) {
  const fixed = await pointLabels(activity.locator('.home-report-fixed'));
  const average = await pointLabels(activity.locator('.home-report-average'));
  assert.deepEqual(
    fixed.map(({ value }) => value),
    [1, 0, 1, 2, 0, 0, 1]
  );
  assert.deepEqual(
    average.map(({ value, placement }) => [value, placement]),
    [
      [0, 'above'],
      [30, 'above'],
      [75, 'below'],
      [90, 'below'],
    ]
  );
  assert.equal(fixed[1].placement, 'above');
  assert.equal(fixed[3].placement, 'below');
  return { fixed, average };
}

function pointLabels(series) {
  return series
    .locator('[data-home-chart-value]')
    .evaluateAll((nodes) =>
      nodes.map((node) => ({ value: Number(node.textContent), placement: node.dataset.placement }))
    );
}

async function hoverReportingDay(page, day, chart) {
  const column = await day.boundingBox();
  const plot = await page.locator(chart).boundingBox();
  assert.ok(column && plot);
  const y = plot.y + plot.height / 2;
  assert.ok(y > column.y && y < column.y + column.height, 'The same day column spans both plots.');
  await page.mouse.move(column.x + column.width / 2, y);
}

async function observeDayDetails(page, reporting, output) {
  const day = page.locator('[data-home-reporting-day="2025-12-05"]');
  const detail = page.locator('#home-reporting-day-detail');
  const { issues } = reporting.days.find(({ date }) => date === '2025-12-05');
  const existing = issues.find(({ id }) => id === issueId('fixed-at-six'));
  const removed = issues.find(({ id }) => id === issueId('fixed-after-six'));
  assert.equal(issues.length, 2);
  assert.ok(existing?.exists && Number.isSafeInteger(existing.number));
  assert.ok(removed?.exists === false && Number.isSafeInteger(removed.number));
  await hoverReportingDay(page, day, '#home-fixed-chart');
  await detail.getByText(existing.title, { exact: true }).waitFor();
  await hoverReportingDay(page, day, '#home-average-chart');
  await detail.getByText(removed.title, { exact: true }).waitFor();
  assert.equal(await detail.getByRole('link').count(), 1);
  await detail.getByText(`#${removed.number}`, { exact: true }).waitFor();
  const link = detail.getByRole('link', { name: `#${existing.number}`, exact: true });
  assert.equal(await link.getAttribute('href'), '/?issue=' + encodeURIComponent(existing.id));
  await link.hover();
  await link.waitFor();
  const details = await detail.innerText();
  await detail.screenshot({ path: join(output, 'home-closure-day-details.png') });
  const empty = page.locator('[data-home-reporting-day="2025-12-06"]');
  await hoverReportingDay(page, empty, '#home-average-chart');
  await detail.getByText('No Fixed closures', { exact: true }).waitFor();
  assert.equal(await detail.getByRole('link').count(), 0);
  await day.focus();
  await detail.getByText(existing.title, { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await detail.waitFor({ state: 'hidden' });
  await hoverReportingDay(page, day, '#home-fixed-chart');
  await link.click();
  await page.waitForURL(new URL('/?issue=' + encodeURIComponent(existing.id), page.url()).href);
  return { existing, removed, details };
}

export async function projectHomeActivityBrowserCheck({ page, service, output }) {
  const previous = service.projectHome;
  service.projectHome = new ProjectHome(service, service.flows, { now: () => now, timeZone });
  const imported = [];
  const reviews = [];
  try {
    await importActivityReports(service.root, imported);
    await retainDeletedClosure(service.root, imported, reviews);
    const { activity, observed, reporting } = await observeActivity(page);
    const labels = await observePointLabels(activity);
    await activity.screenshot({ path: join(output, 'home-closure-activity.png') });
    const day = await observeDayDetails(page, reporting, output);
    writeFileSync(
      join(output, 'home-closure-activity.json'),
      JSON.stringify({ now, reports, attempts, expected, observed, labels, day }, null, 2)
    );
  } finally {
    service.projectHome.close();
    service.projectHome = previous;
    await removeBrowserIssues(service.root, imported);
    for (const path of reviews) rmSync(path, { force: true });
  }
}
