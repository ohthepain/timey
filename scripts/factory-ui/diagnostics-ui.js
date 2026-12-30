(() => {
  const panel = document.getElementById('diagnostics-panel');
  const trigger = document.getElementById('diagnostics-trigger');
  const view = document.getElementById('diagnostics-view');
  const refresh = document.getElementById('diagnostics-refresh');
  const reset = document.getElementById('diagnostics-reset');
  const total = document.getElementById('codex-call-total');
  let resetting = false;
  let generation = 0;
  const quota = document.getElementById('diagnostics-quota');
  const content = document.getElementById('diagnostics-content');
  const number = new Intl.NumberFormat();
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  let activity;
  let quotaRequest;
  let quotaGeneration = 0;
  let activityRequest;

  function node(tag, value = '', className = '') {
    const element = document.createElement(tag);
    element.textContent = value;
    element.className = className;
    return element;
  }

  function time(ms) {
    return ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : Math.round(ms) + ' ms';
  }

  async function get(url) {
    const response = await fetch(url);
    if (!response.ok) throw Error();
    return response.json();
  }

  function row(title, ...lines) {
    const item = node('li', '', 'diagnostics-row');
    item.append(node('strong', title), ...lines.filter(Boolean).map((line) => node('p', line)));
    return item;
  }

  function renderRows(rows, empty, prefix) {
    const list = node('ol', '', 'diagnostics-list');
    list.append(...rows);
    content.replaceChildren(node('p', prefix), rows.length ? list : node('p', empty));
  }

  function tokens(usage) {
    const fields = [
      ['inputTokens', 'input'],
      ['cachedInputTokens', 'cached input'],
      ['outputTokens', 'output'],
      ['reasoningOutputTokens', 'reasoning output'],
    ];
    const values = fields.filter(([key]) => Number.isFinite(usage?.[key]));
    return (
      values.map(([key, label]) => number.format(usage[key]) + ' ' + label).join(' · ') || 'Token usage unavailable'
    );
  }

  function scope(row) {
    return [row.project, row.issueId, row.step].filter(Boolean).join(' / ');
  }

  function timing(entry) {
    return [entry.status, time(entry.durationMs), date.format(entry.startedAt)].join(' · ');
  }

  function turnRow(entry) {
    const first = Number.isFinite(entry.firstOutputMs) ? time(entry.firstOutputMs) + ' to first output' : '';
    return row(
      scope(entry) || 'Codex turn',
      [entry.model, timing(entry), first].filter(Boolean).join(' · '),
      tokens(entry.usage),
      entry.dispatchRetries ? entry.dispatchRetries + ' dispatch retries (active writer)' : ''
    );
  }

  function rollup(turns) {
    const totals = {};
    let reported = 0;
    for (const { usage } of turns) {
      if (!usage || !Object.values(usage).some(Number.isFinite)) continue;
      reported++;
      for (const [key, count] of Object.entries(usage)) {
        if (Number.isFinite(count)) totals[key] = (totals[key] ?? 0) + count;
      }
    }
    const label = number.format(turns.length) + ' turns · ' + number.format(reported) + ' with token reports';
    return [label, tokens(totals)];
  }

  function group(rows, key) {
    return Array.from(Map.groupBy(rows, key), ([label, entries]) => ({ label, entries }));
  }

  function money(amount) {
    return '$' + amount.toFixed(6);
  }
  function apiEstimate(entry) {
    if (!entry.apiTurns) return entry.unknownTurns ? 'API spend unknown' : 'Estimated API cost $0.00';
    const price = entry.priced ? money(entry.estimatedUsd) : 'unavailable';
    return 'Estimated API cost ' + price + ' · ' + entry.priced + ' of ' + entry.apiTurns + ' API turns priced';
  }
  function groupLabel(entry) {
    const names = { runs: entry.nightRunId || 'Outside a known run', issues: entry.issueId || 'No issue' };
    const name = names[view.value];
    return [entry.project || 'No project', name].filter(Boolean).join(' / ');
  }
  function issueRow(entry) {
    const comparable = entry.comparable ? money(entry.equivalentUsd) : 'unavailable';
    return row(
      groupLabel(entry),
      entry.turns + ' turns · ' + entry.reported + ' with input and output reports',
      tokens(entry),
      apiEstimate(entry),
      entry.unknownTurns ? entry.unknownTurns + ' turns with unknown billing' : '',
      'API equivalent ' + comparable + ' · ' + entry.comparable + ' of ' + entry.turns + ' turns priced'
    );
  }
  function usageView({ issueUsage }) {
    renderRows(
      (issueUsage ?? []).map(issueRow),
      issueUsage ? 'No Codex turns recorded yet.' : 'Loading totals…',
      'Up to 500 recent groups recorded here since tracking began or reset. Standard short-context USD estimates exclude extras. API equivalent compares all turns at API rates. Do not add it to spend. Input includes cached tokens and output includes reasoning.'
    );
  }

  function attemptRows(turns) {
    const blocks = group(
      turns.filter((turn) => turn.blockId),
      (turn) => JSON.stringify([turn.project, turn.issueId, turn.blockId])
    );
    return blocks
      .map(({ entries }) => ({ entries, attempts: new Set(entries.map(({ attemptId }) => attemptId)).size }))
      .filter(({ attempts }) => attempts > 1)
      .map(({ entries, attempts }) => {
        const identical = entries.length - new Set(entries.map(({ inputFingerprint }) => inputFingerprint)).size;
        return row(
          scope(entries[0]),
          attempts + ' attempts · ' + identical + ' repeated submissions',
          ...rollup(entries)
        );
      });
  }

  function repeatedInputs(turns) {
    const inputs = turns.flatMap((turn) => (turn.inputParts ?? []).map((part) => ({ turn, part })));
    return group(inputs, ({ turn, part }) =>
      JSON.stringify([turn.project, turn.issueId, turn.blockId ?? turn.threadId, part.hash])
    )
      .filter(({ entries }) => entries.length > 1)
      .map(({ entries }) => {
        const { turn, part } = entries[0];
        return row(
          part.kind + ' repeated',
          scope(turn) || 'Codex conversation',
          number.format(entries.length) + ' occurrences · ' + number.format(part.bytes) + ' bytes each'
        );
      });
  }

  function repeatedChecks(rows) {
    const executed = rows.filter(
      (entry) => entry.category === 'verification' && entry.candidate && !entry.phase && entry.status !== 'Reused'
    );
    return group(executed, (entry) => JSON.stringify([entry.project, entry.operation, entry.candidate]))
      .filter(({ entries }) => entries.length > 1)
      .map(({ entries }) =>
        row(
          entries[0].operation + ' rerun',
          scope(entries[0]),
          entries.length + ' runs with the same verification inputs'
        )
      );
  }

  function operationRow(entry) {
    const { reason, totalCount, idleCount, waitingCount, waitMs } = entry;
    const pool =
      reason && [totalCount, idleCount, waitingCount].every(Number.isInteger)
        ? `${reason} · Pool ${totalCount} total, ${idleCount} idle, ${waitingCount} waiting`
        : '';
    const wait = Number.isFinite(waitMs) ? `Pool wait ${time(waitMs)}` : '';
    return row(entry.operation, [scope(entry), entry.store].filter(Boolean).join(' · '), timing(entry), pool, wait);
  }

  function storeSummary(stores) {
    return Object.entries(stores || {}).map(([project, counts]) =>
      row(
        project,
        number.format(counts['Cached views'] ?? 0) +
          ' cached views · ' +
          number.format(counts['Joined refreshes'] ?? 0) +
          ' joined refreshes since server start'
      )
    );
  }

  function s3Summary(totals = []) {
    return totals.map((total) => {
      const { project, store, operation, calls, attempts, failures, bytesRead, bytesWritten } = total;
      return row(
        [project, store, operation].join(' · '),
        number.format(calls) +
          ' calls · ' +
          number.format(attempts) +
          ' SDK attempts · ' +
          number.format(failures) +
          ' failed calls',
        number.format(bytesRead) + ' object bytes read · ' + number.format(bytesWritten) + ' object bytes written',
        s3Breakdown(total)
      );
    });
  }

  function s3Breakdown(total) {
    if (total.operation === 'PutObject') {
      const { failures, putConflicts, otherPutFailures } = total;
      const unclassified = failures - putConflicts - otherPutFailures;
      const parts = [
        number.format(putConflicts) + ' conditional conflicts',
        number.format(otherPutFailures) + ' other PUT failures',
      ];
      if (unclassified > 0) parts.push(number.format(unclassified) + ' unclassified PUT failures');
      return parts.join(' · ');
    }
    if (total.operation === 'GetObject')
      return (
        number.format(total.conflictReadbackCalls) +
        ' conflict readback calls · ' +
        number.format(total.conflictReadbackBytes) +
        ' conflict readback object bytes'
      );
    return '';
  }

  const views = {
    codex: ({ turns, retained }) => renderRows(turns.map(turnRow), 'No Codex turns recorded yet.', retained),
    issues: usageView,
    projects: usageView,
    runs: usageView,
    repeats: ({ turns, rows }) =>
      renderRows(
        [...attemptRows(turns), ...repeatedInputs(turns), ...repeatedChecks(rows)],
        'No repeated work found in this history.',
        'Repeated work can be necessary. Cached input is shown separately where reported.'
      ),
    stores: ({ stores, rows, retained }) =>
      renderRows(
        [...storeSummary(stores), ...rows.filter((entry) => entry.category === 'stores').map(operationRow)],
        'No shared-store activity recorded yet.',
        retained
      ),
    s3: ({ s3 }) =>
      renderRows(
        s3Summary(s3),
        'No S3 requests recorded yet.',
        'Totals persist across Factory restarts on this machine.'
      ),
    git: ({ rows, retained }) =>
      renderRows(
        rows.filter((entry) => ['git', 'verification'].includes(entry.category)).map(operationRow),
        'No Git or verification activity recorded yet.',
        retained
      ),
  };

  function display() {
    if (!activity) return;
    if (activity.unavailable) return content.replaceChildren(node('p', 'Activity history is unavailable.'));
    const render = Object.hasOwn(views, view.value) ? views[view.value] : views.codex;
    render({
      ...activity,
      turns: activity.rows.filter((entry) => entry.category === 'codex'),
      retained: 'Up to ' + activity.retained + ' records per activity type.',
    });
  }

  const quotaMessages = {
    disabled: 'OpenAI is disabled in Factory settings.',
    'api-key': 'Codex is using an API key. Check API organization and project limits in the OpenAI platform.',
    'no-chatgpt-account': 'Sign in to Codex with ChatGPT to see plan usage.',
    unavailable: 'Could not read Codex plan usage. Try refreshing.',
  };

  function creditSummary(data) {
    const stale = !Number.isFinite(data.checkedAt) || Date.now() - data.checkedAt >= 120000;
    const balance = Number.isFinite(data.credits) ? number.format(data.credits) : 'unavailable';
    return node('p', 'Additional credits · ' + balance + (stale ? ' · stale, refresh usage' : ''));
  }
  function billingDetails(section, data) {
    if (!['available', 'api-key'].includes(data.status)) return;
    const api = data.status === 'api-key';
    const [title, url] = api
      ? ['OpenAI API billing', 'https://platform.openai.com/settings/organization/billing/overview']
      : ['ChatGPT usage settings', 'https://chatgpt.com/codex/settings/usage'];
    const link = node('a', title);
    link.href = url;
    link.target = '_blank';
    link.rel = 'noreferrer';
    if (!api) section.append(creditSummary(data));
    section.append(link);
  }

  function quotaHeading(data) {
    return data.status === 'api-key'
      ? 'OpenAI API billing'
      : ['Codex plan usage', data.plan].filter(Boolean).join(' · ');
  }
  function showQuota(data) {
    const section = node('section', '', 'diagnostics-quota');
    section.append(node('h3', quotaHeading(data)));
    if (data.status !== 'available') {
      section.append(node('p', quotaMessages[data.status] || 'Plan usage is unavailable.'));
    } else {
      section.append(...data.limits.flatMap(({ windows, label }) => windows.map((limit) => quotaWindow(label, limit))));
      if (data.limits.length === 0) section.append(node('p', 'Codex did not report a usage window.'));
    }
    billingDetails(section, data);
    if (data.checkedAt) section.append(node('p', 'Checked ' + date.format(data.checkedAt)));
    quota.replaceChildren(section);
  }

  function quotaWindow(label, limit) {
    const windowName = limit.durationMinutes ? ' · ' + windowDuration(limit.durationMinutes) + ' window' : '';
    const description = label + windowName + ' · ' + number.format(limit.remainingPercent) + '% left';
    const reset = limit.resetsAt ? ' · resets ' + date.format(limit.resetsAt * 1000) : '';
    const meter = node('progress');
    meter.max = 100;
    meter.value = limit.remainingPercent;
    meter.setAttribute('aria-label', description);
    meter.classList.toggle('diagnostics-low', meter.value <= 15);
    const result = node('div');
    result.append(node('p', description + reset), meter);
    return result;
  }

  function windowDuration(minutes) {
    if (minutes % 1440 === 0) return minutes / 1440 + ' day';
    if (minutes % 60 === 0) return minutes / 60 + ' hour';
    return minutes + ' minute';
  }

  const groups = { issues: '?issues', projects: '?group=projects', runs: '?group=runs' };
  function fetchActivity() {
    return get('/api/diagnostic-activity' + (groups[view.value] || ''));
  }

  async function loadActivity() {
    if (activityRequest || resetting) return;
    const current = generation;
    const requested = view.value;
    activityRequest = true;
    const data = await fetchActivity().catch(() => ({ unavailable: true }));
    activityRequest = false;
    if (current !== generation) return;
    if (requested !== view.value) return loadActivity();
    showActivity(data);
  }

  async function loadQuota(force = false) {
    if (quotaRequest) return;
    const current = quotaGeneration;
    quotaRequest = true;
    refresh.disabled = true;
    if (!quota.childElementCount) quota.replaceChildren(node('p', 'Checking Codex plan usage…'));
    try {
      const data = await get('/api/codex-quota' + (force ? '?refresh=1' : '')).catch(() => ({
        status: 'unavailable',
      }));
      if (current === quotaGeneration) showQuota(data);
    } finally {
      quotaRequest = false;
      refresh.disabled = false;
    }
  }

  function showServerCpu(percent) {
    const meter = document.getElementById('server-cpu');
    meter.hidden = !Number.isFinite(percent);
    if (!meter.hidden) meter.value = percent;
    document.getElementById('server-cpu-value').textContent = meter.hidden ? '–' : percent + '%';
  }

  function showActivity(data) {
    activity = data;
    showServerCpu(data.serverCpuPercent);
    if (!data.unavailable) {
      total.textContent = number.format(data.codexTotal);
      trigger.setAttribute('aria-label', 'Codex API requests: ' + data.codexTotal + ' recorded turns');
    }
    reset.disabled = data.unavailable || data.codexTotal === 0;
    display();
  }

  function position() {
    const bounds = trigger.getBoundingClientRect();
    panel.style.setProperty('--diagnostics-top', bounds.bottom + 5 + 'px');
    panel.style.setProperty('--diagnostics-left', Math.min(bounds.left, Math.max(8, innerWidth - 428)) + 'px');
  }

  panel.addEventListener('beforetoggle', (event) => {
    if (event.newState === 'open') {
      position();
      void loadActivity();
      void loadQuota();
    }
  });
  window.addEventListener('factory-provider-settings-saved', (event) => {
    const codex = event.detail?.find(({ id }) => id === 'codex');
    if (codex?.active !== false) return;
    quotaGeneration++;
    showQuota({ status: 'disabled' });
  });
  window.addEventListener('resize', position);
  reset.addEventListener('click', async () => {
    if (resetting) return;
    if (!window.confirm('Reset Codex request history, count and issue totals for this Timey installation?')) return;
    resetting = true;
    generation++;
    reset.disabled = true;
    try {
      const response = await fetch('/api/codex-activity-reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-factory-action': 'manual' },
        body: '{}',
      });
      if (!response.ok) throw Error();
      showActivity(await response.json());
    } catch {
      content.replaceChildren(node('p', 'Could not reset Codex request history.'));
      reset.disabled = false;
    } finally {
      resetting = false;
    }
  });
  view.addEventListener('change', () => {
    if (groups[view.value]) {
      if (activity) delete activity.issueUsage;
      void loadActivity();
    }
    display();
  });
  refresh.addEventListener('click', () => {
    void loadActivity();
    void loadQuota(true);
  });
  function watchActivity() {
    setInterval(() => {
      if (!document.hidden) void loadActivity();
    }, 4000);
    void loadActivity();
  }
  const ready = window.factoryIssueStartup?.ready;
  if (ready) void ready.then(watchActivity);
  else watchActivity();
})();
