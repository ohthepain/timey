const testKey = ({ suite, name }) => JSON.stringify([suite, name]);

function blank({ suite, name }) {
  return { suite, name, runs: 0, failures: [], prs: new Set(), outcomes: new Map(), intervals: new Map(), lostMs: 0 };
}

function trackFlakiness(test, { config, commit, status }) {
  const key = JSON.stringify([config, commit]);
  test.outcomes.set(key, (test.outcomes.get(key) ?? 0) | (status === 'failed' ? 1 : 2));
}

function openFailure(test, key, at) {
  if (!test.intervals.has(key)) test.intervals.set(key, Date.parse(at));
}

function closeFailure(test, key, at) {
  const start = test.intervals.get(key);
  if (start === undefined) return;
  test.lostMs += Date.parse(at) - start;
  test.intervals.delete(key);
}

function trackTimeLoss(test, { config, prs, status }, at) {
  const track = status === 'failed' ? openFailure : closeFailure;
  for (const pr of prs) track(test, JSON.stringify([config, pr]), at);
}

function observe(test, { at, run, attempt, payload }) {
  test.runs += 1;
  trackFlakiness(test, payload);
  trackTimeLoss(test, payload, at);
  if (payload.status === 'failed') {
    for (const pr of payload.prs) test.prs.add(pr);
    test.failures.push({ at, run, attempt, ...payload });
  }
}

function result([id, test]) {
  const { suite, name, runs, failures, prs, outcomes, intervals, lostMs } = test;
  return {
    id,
    suite,
    name,
    runs,
    failures: failures.length,
    failureRate: failures.length / runs,
    affectedPRs: prs.size,
    suspectedFlaky: [...outcomes.values()].includes(3),
    lostMs,
    openIntervals: intervals.size,
    recentFailures: failures.slice(-50).reverse(),
  };
}

export function summarizeFactoryTests(executions) {
  const tests = new Map();
  for (const entry of executions) {
    const key = testKey(entry.payload);
    if (!tests.has(key)) tests.set(key, blank(entry.payload));
    observe(tests.get(key), entry);
  }
  return [...tests].map(result);
}
