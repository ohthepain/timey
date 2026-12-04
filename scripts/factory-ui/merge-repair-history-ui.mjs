const startTimeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long' });

function suiteStart(startedAt, escape) {
  const timestamp = Date.parse(startedAt);
  if (!Number.isFinite(timestamp)) return '<span>Start time unavailable</span>';
  return `<span>Started <time datetime="${escape(startedAt)}">${escape(startTimeFormat.format(timestamp))}</time></span>`;
}

function runOutput(output = {}, escape, safeUrl) {
  if (output.path)
    return `<button type="button" class="evidence-link" data-open-file="${escape(output.path)}" data-artifact-id="${escape(output.artifactId)}">Run output</button>`;
  const url = safeUrl(output.url);
  return url ? `<a href="${escape(url)}" target="_blank" rel="noopener noreferrer">Run output</a>` : '';
}

function suiteMarkup({ name, startedAt, failedTests, output }, escape, safeUrl) {
  const failures = failedTests?.length
    ? `<ul aria-label="Failed tests">${failedTests.map((test) => `<li>${escape(test)}</li>`).join('')}</ul>`
    : '';
  return `<li data-merge-repair-suite><h5>${escape(name)}</h5>
    ${suiteStart(startedAt, escape)} ${runOutput(output, escape, safeUrl)}${failures}
  </li>`;
}

function attemptMarkup(attempt, previousRounds, escape, safeUrl) {
  const rounds = attempt.rounds.map(
    ({ suites }, index) => `<li data-merge-repair-round>
      <h4>Round ${previousRounds + index + 1}</h4>
      <ul>${suites.map((suite) => suiteMarkup(suite, escape, safeUrl)).join('')}</ul>
    </li>`
  );
  return `<section data-merge-repair-attempt="${escape(attempt.number)}">
    <h3>Merge attempt ${escape(attempt.number)}</h3>
    ${rounds.length ? `<ol start="${previousRounds + 1}">${rounds.join('')}</ol>` : '<p>No failed test runs.</p>'}
  </section>`;
}

function repairAttempts(repairHistory, escape, safeUrl) {
  let count = 0;
  const attempts = repairHistory.map((attempt) => {
    const html = attemptMarkup(attempt, count, escape, safeUrl);
    count += attempt.rounds.length;
    return html;
  });
  return {
    label: `${count} repair ${count === 1 ? 'round' : 'rounds'}`,
    content: attempts.join('') || '<p>No Merge attempts yet.</p>',
  };
}

export function mergeRepairMenu(id, card, { attempts, error }, escape, safeUrl) {
  const panel = escape('merge-repair-history-' + id);
  const { label, content } = attempts
    ? repairAttempts(attempts, escape, safeUrl)
    : { label: 'Repair history', content: historyStatus(error) };
  return `<div data-merge-repair-card data-view-key="${panel}">
    ${card}
    <button class="small-button" type="button" data-merge-repair-count popovertarget="${panel}">
      ${label} <span aria-hidden="true">▾</span>
    </button>
    <section id="${panel}" popover data-merge-repair-history aria-label="Merge repair history">
      <h2>Merge repair history</h2>
      ${content}
    </section>
  </div>`;
}

function historyStatus(error) {
  return error
    ? `<p role="status">Merge repair history is unavailable.</p>
        <button type="button" class="small-button" data-merge-repair-retry>Retry loading history</button>`
    : '<p role="status">Loading Merge repair history…</p>';
}
