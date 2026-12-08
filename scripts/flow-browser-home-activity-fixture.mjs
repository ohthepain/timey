import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ProjectHome } from './factory-ui/project-home.mjs';
import { importBrowserIssue, removeBrowserIssues } from './flow-browser-fixture.mjs';

const now = '2025-12-08T11:00:00+01:00';
const timeZone = 'Europe/Berlin';
const at = (day, time) => `2025-12-${day}T${time}:00+01:00`;
const closure = (day, time, reason = 'fixed') => ({ at: at(day, time), reason });
const reports = [
  { id: 'old-fixed', location: 'archive', closure: { at: '2025-10-01T10:00:00Z', reason: 'fixed' } },
  { id: 'fixed-dec2', location: 'closed', closure: closure('02', '12:00') },
  { id: 'fixed-before-six', location: 'archive', closure: closure('05', '05:50') },
  { id: 'fixed-at-six', location: 'closed', closure: closure('05', '06:00') },
  { id: 'fixed-after-six', location: 'closed', closure: closure('05', '12:00') },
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
    const issueId = '20251208-home-activity-' + id;
    const metadata = JSON.stringify(closure);
    const history = id === 'fixed-at-six' ? 'closure_history:\n  - ' + metadata + '\n' : '';
    await importBrowserIssue(
      root,
      issueId,
      `---\nid: ${issueId}\ntitle: Home activity ${id}\nstate: closed\nclosure: ${metadata}\n${history}---\n`,
      location
    );
    imported.push(issueId);
  }
  const issueId = imported[2];
  const path = join(root, '.issues/flows', issueId, 'flow.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      revision: 1,
      issueId,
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

async function observeActivity(page) {
  const response = page.waitForResponse('**/api/project-home');
  await page.goto('/');
  const {
    stats: { closureTotals, reporting },
  } = await (await response).json();
  assert.deepEqual({ closureTotals, reporting }, expected);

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
  return { activity, observed: { closureTotals: totals, reporting: { timeZone: reporting.timeZone, days: rows } } };
}

export async function projectHomeActivityBrowserCheck({ page, service, output }) {
  const previous = service.projectHome;
  service.projectHome = new ProjectHome(service, service.flows, { now: () => now, timeZone });
  const imported = [];
  try {
    await importActivityReports(service.root, imported);
    const { activity, observed } = await observeActivity(page);
    await activity.screenshot({ path: join(output, 'home-closure-activity.png') });
    writeFileSync(
      join(output, 'home-closure-activity.json'),
      JSON.stringify({ now, reports, attempts, expected, observed }, null, 2)
    );
  } finally {
    service.projectHome.close();
    service.projectHome = previous;
    await removeBrowserIssues(service.root, imported);
  }
}
