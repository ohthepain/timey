(() => {
  const day = 86_400_000;
  const esc = window.timeyEscapeHTML;
  const date = new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  const axisDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const plotData = new WeakMap();
  const plots = new ResizeObserver((entries) => entries.forEach(paintPlot));
  const number = new Intl.NumberFormat();
  const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });
  const palette = ['#74aaff', '#e5a862', '#73cb9c', '#d887c6', '#e5d377', '#a6a4ff'];
  const sorts = {
    name: 'Test',
    suite: 'Suite',
    runs: 'Runs',
    failures: 'Failures',
    failureRate: 'Failure rate',
    affectedPRs: 'PRs affected',
    lostMs: 'Est. time lost',
  };
  const layouts = { all: 'All tests', triage: 'Triage view', suites: 'By suite' };
  const inputDate = (value) => new Date(value).toISOString().slice(0, 10);
  const options = (items) =>
    Object.entries(items)
      .map(([key, label]) => `<option value="${key}">${label}</option>`)
      .join('');
  const getTemplate = (name) => document.getElementById('telemetry-' + name + '-template');
  const layoutMarkup = (name, values) => getTemplate(name).innerHTML.replace(/<!--(\w+)-->/g, (_, key) => values[key]);

  function heading(container, title) {
    container.prepend(getTemplate('heading').content.cloneNode(true));
    container.querySelector('h2').textContent = title;
    container.querySelector('[data-from]').value = inputDate(Date.now() - 30 * day);
    container.querySelector('[data-to]').value = inputDate(Date.now());
  }

  function selectedRange(container) {
    const selected = container.querySelector('[data-range]').value;
    const custom = selected === 'custom';
    container.querySelector('[data-custom]').hidden = !custom;
    const until = custom ? Date.parse(container.querySelector('[data-to]').value) + day : Date.now() + 60_000;
    const from = custom
      ? Date.parse(container.querySelector('[data-from]').value)
      : Date.now() - Number(selected) * day;
    if (!(from < until)) throw Error('Choose a valid date range.');
    return new URLSearchParams({ from: new Date(from).toISOString(), until: new Date(until).toISOString() });
  }

  function source(container, endpoint, update) {
    const status = container.querySelector('[data-status]');
    let sequence = 0;
    async function load() {
      const active = ++sequence;
      status.textContent = 'Loading…';
      requestRange(container, endpoint).then(
        (body) => {
          if (sequence !== active) return;
          status.textContent = coverage(body);
          update(body);
        },
        (error) => {
          if (sequence !== active) return;
          status.textContent = error.message;
          update(null);
        }
      );
    }

    container.addEventListener('change', (event) => {
      if (event.target.matches('[data-range], [data-from], [data-to]')) void load();
    });
    new MutationObserver(() => {
      if (!container.hidden) void load();
    }).observe(container, { attributes: true, attributeFilter: ['hidden'] });
    if (!container.hidden) void load();
  }

  async function requestRange(container, endpoint) {
    const response = await fetch(endpoint + '?' + selectedRange(container));
    const body = await response.json();
    if (!response.ok || body.unavailable) throw Error(body.error ?? body.unavailable);
    return body;
  }

  function coverage(data) {
    const note =
      Date.parse(data.from) < Date.parse(data.since)
        ? 'Coverage begins ' + date.format(new Date(data.since)) + '. Earlier data is unavailable.'
        : '';
    return [note, data.warning].filter(Boolean).join(' ');
  }

  function addHeapPoint(series, point) {
    const at = Date.parse(point.at);
    const previous = series.points.at(-1);
    if (previous && at - previous[0] > 90_000) series.points.push([previous[0] + 60_000, null]);
    series.points.push([at, Number(point.heap) / 1024 ** 2]);
  }

  function heapSeries(rows) {
    const series = Map.groupBy(rows, (point) => point.runner);
    return [...series.values()].map((points) => {
      const result = { name: points[0].name, points: [] };
      for (const point of points) addHeapPoint(result, point);
      return result;
    });
  }

  function chartSeries(data) {
    return [
      [
        'Work and issue activity',
        'Count',
        [
          series(data.work, 'Active actions', 'actions'),
          series(data.work, 'Active issues', 'issues'),
          series(
            data.activity.filter(({ kind }) => kind === 'opened'),
            'Issues opened',
            'count'
          ),
          series(
            data.activity.filter(({ kind }) => kind === 'closed'),
            'Issues closed',
            'count'
          ),
        ],
      ],
      ['GitHub CI test failures', 'Count', [countSeries(data.failures, 'Failed executions')]],
      ['GitHub Merge Conflicts', 'Count', [countSeries(data.mergeConflicts ?? [], 'Conflicted merges')]],
      ['Node.js heap usage', 'MiB', heapSeries(data.heap)],
    ];
  }

  function countSeries(rows, name) {
    const total = rows.reduce((sum, { count }) => sum + Number(count), 0);
    return { ...series(rows, `${name} (${number.format(total)})`, 'count'), total };
  }

  function series(rows, name, key) {
    return {
      name,
      points: rows.map((row) => [Number(row.at), Number(row[key])]),
    };
  }

  function metricChart(title, unit, seriesList, span) {
    const chart = getTemplate('chart').content.firstElementChild.cloneNode(true);
    chart.dataset.from = span.from;
    chart.dataset.until = span.until;
    chart.querySelector('h3').textContent = title;
    chart.querySelector('[data-unit]').textContent = unit;
    const canvas = chart.querySelector('canvas');
    canvas.setAttribute('aria-label', `${title} (${unit})`);
    const hasPoints = seriesList.some(({ points }) => points.length);
    chart.querySelector('ul').innerHTML = seriesList
      .filter(({ total }) => hasPoints || total !== undefined)
      .map(
        ({ name }, index) =>
          `<li><span data-series-color aria-hidden="true" style="color:${palette[index % palette.length]}"></span> ${esc(name)}</li>`
      )
      .join('');
    if (hasPoints) plotData.set(canvas, { seriesList, span });
    else canvas.replaceWith(Object.assign(document.createElement('p'), { textContent: 'No data in this range.' }));
    return chart;
  }

  function paintPlot({ target, contentRect: { width, height } }) {
    if (!width || !height) return;
    const ratio = window.devicePixelRatio;
    target.width = Math.round(width * ratio);
    target.height = Math.round(height * ratio);
    const context = target.getContext('2d');
    context.scale(ratio, ratio);
    const { seriesList, span } = plotData.get(target);
    const scale = chartAxes(context, seriesList, span, { width, height });
    seriesList.forEach((item, index) => drawSeries(context, item, index, scale));
  }

  function chartAxes(context, seriesList, span, { width, height }) {
    const left = 44;
    const right = width - 12;
    const bottom = height - 25;
    const top = 12;
    const high = seriesList.reduce((max, { points }) => points.reduce((value, [, y]) => Math.max(value, y), max), 1);
    const from = Date.parse(span.from),
      until = Date.parse(span.until);
    const x = (time) => left + (right - left) * Math.max(0, (time - from) / (until - from));
    const y = (value) => bottom - ((bottom - top) * value) / high;
    context.fillStyle = '#c0c0c0';
    context.strokeStyle = '#535353';
    context.font = '13px system-ui';
    for (const value of [0, high / 2, high]) {
      context.fillText(number.format(Math.round(value * 10) / 10), 9, y(value) + 4);
      context.beginPath();
      context.moveTo(left, y(value));
      context.lineTo(right, y(value));
      context.stroke();
    }
    context.fillText(axisDate.format(from), left, bottom + 20);
    context.textAlign = 'right';
    context.fillText(axisDate.format(until), right, bottom + 20);
    return { x, y };
  }

  function drawSeries(context, { points }, index, { x, y }) {
    context.fillStyle = context.strokeStyle = palette[index % palette.length];
    context.lineWidth = 2;
    let previous;
    for (const [time, value] of points) {
      if (value === null) {
        previous = null;
        continue;
      }
      point(context, x(time), y(value), previous);
      previous = [x(time), y(value)];
    }
  }

  function point(context, x, y, previous) {
    if (previous) {
      context.beginPath();
      context.moveTo(...previous);
      context.lineTo(x, y);
      context.stroke();
    }
    context.beginPath();
    context.arc(x, y, 2.5, 0, 2 * Math.PI);
    context.fill();
  }

  function initMetrics(container) {
    heading(container, 'Metrics');
    const target = container.querySelector('[data-view]');
    source(container, '/api/project-metrics', (data) => {
      for (const canvas of target.querySelectorAll('canvas')) plots.unobserve(canvas);
      target.replaceChildren(
        ...(data ? chartSeries(data).map(([title, unit, rows]) => metricChart(title, unit, rows, data)) : [])
      );
      for (const canvas of target.querySelectorAll('canvas')) plots.observe(canvas);
    });
  }

  function recentFailures(test) {
    if (!test) return '<p>Select a test to see recent failures.</p>';
    const heading = `<h3>${esc(test.name)}</h3><p>${esc(test.suite)} · ${number.format(test.failures)} failures</p>`;
    const items = test.recentFailures.map((failure) => {
      const label = `${failure.workflow} · attempt ${failure.attempt}`;
      const links = failure.prs.map(
        (pr) =>
          `<a href="https://github.com/${esc(failure.repository)}/pull/${pr}" target="_blank" rel="noopener">PR #${pr}</a>`
      );
      const url = /^https:\/\/github\.com\/[\w./-]+$/.test(failure.url) ? failure.url : null;
      return `<li>${url ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(label)}</a>` : esc(label)} · ${date.format(new Date(failure.at))}<p>${links.join(', ') || 'No linked PR'}</p></li>`;
    });
    return heading + (items.length ? `<ul>${items.join('')}</ul>` : '<p>No failures in this range.</p>');
  }

  function timeLost(test) {
    const minutes = Math.round(test.lostMs / 60_000);
    const elapsed = minutes < 60 ? `${minutes}m` : `${Math.trunc(minutes / 60)}h ${minutes % 60}m`;
    return elapsed + (test.openIntervals ? ` · ${test.openIntervals} open` : '');
  }

  const testName = (test) =>
    `<button class="small-button" type="button" data-test-id="${esc(test.id)}">${esc(test.name)}</button>${test.suspectedFlaky ? ' <small>Suspected flaky</small>' : ''}`;

  function testTable(rows, sort, ascending) {
    const header = Object.entries(sorts)
      .map(
        ([key, label]) =>
          `<th scope="col"${sort === key ? ` aria-sort="${ascending ? 'ascending' : 'descending'}"` : ''}><button class="small-button" type="button" data-sort="${key}">${label}</button></th>`
      )
      .join('');
    const data = rows
      .map(
        (test) =>
          `<tr><th scope="row">${testName(test)}</th><td>${esc(test.suite)}</td><td>${number.format(test.runs)}</td><td>${number.format(test.failures)}</td><td>${percent.format(test.failureRate)}</td><td>${number.format(test.affectedPRs)}</td><td>${timeLost(test)}</td></tr>`
      )
      .join('');
    return layoutMarkup('table', { headers: header, rows: data });
  }

  function suites(rows, sort, ascending) {
    const groups = Map.groupBy(rows, (test) => test.suite);
    return [...groups]
      .map(
        ([name, suite]) =>
          `<details open><summary>${esc(name)} · ${suite.reduce((sum, row) => sum + row.failures, 0)} failures</summary>${testTable(suite, sort, ascending)}</details>`
      )
      .join('');
  }

  function triage(rows, active) {
    const list = rows
      .map(
        (row) => `<li>${testName(row)} <small>${esc(row.suite)} · ${number.format(row.failures)} failures</small></li>`
      )
      .join('');
    return layoutMarkup('triage', { tests: list, failures: recentFailures(active) });
  }

  function filterTests(data, controls) {
    const search = controls.querySelector('[data-search]').value.trim().toLowerCase();
    const failed = controls.querySelector('[data-failed]').checked;
    const flaky = controls.querySelector('[data-flaky]').checked;
    return (data?.tests ?? []).filter((test) => matchesTest(test, search, failed, flaky));
  }

  function passesFailureFilters(test, failed, flaky) {
    return [!failed || test.failures > 0, !flaky || test.suspectedFlaky].every(Boolean);
  }

  function matchesTest(test, search, failed, flaky) {
    return [
      passesFailureFilters(test, failed, flaky),
      `${test.name} ${test.suite}`.toLowerCase().includes(search),
    ].every(Boolean);
  }

  function compareTests(a, b, key) {
    return typeof a[key] === 'number' ? a[key] - b[key] : a[key].localeCompare(b[key]);
  }

  function gapList(gaps) {
    if (!gaps.length) return '';
    const items = gaps.map(({ payload, attempt, at }) => {
      const title = esc(payload.workflow) + ' · attempt ' + attempt + ' · ' + date.format(new Date(at));
      const jobs = payload.gaps.map(({ name }) => name).join(', ');
      return `<li>${title}<p>${esc(jobs || 'No per-test report was available.')}</p></li>`;
    });
    return `<details><summary>Coverage gaps (${number.format(gaps.length)})</summary><ul>${items.join('')}</ul></details>`;
  }

  function testControls(container) {
    const section = document.createElement('div');
    section.className = 'telemetry-controls';
    section.innerHTML = `<label>Search tests or suites <input type="search" data-search></label><label><input type="checkbox" data-failed> Failures only</label><label><input type="checkbox" data-flaky> Suspected flaky</label><label>Sort by <select data-order>${options(sorts)}</select></label><button type="button" class="small-button" data-direction aria-label="Descending">↓</button>`;
    container.querySelector('[data-status]').after(section);
    return section;
  }

  function layoutControls(controls) {
    const group = document.createElement('div');
    group.className = 'telemetry-controls';
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', 'Test layouts');
    group.innerHTML = Object.entries(layouts)
      .map(
        ([key, name]) =>
          `<button type="button" class="small-button" data-layout="${key}" aria-pressed="${key === 'all'}">${name}</button>`
      )
      .join('');
    controls.after(group);
    return group;
  }

  function initTests(container) {
    heading(container, 'Tests');
    const view = container.querySelector('[data-view]');
    const sources = document.createElement('div');
    sources.className = 'telemetry-controls';
    sources.innerHTML =
      '<button type="button" class="small-button" data-test-source="github" aria-pressed="true">GitHub Actions</button><button type="button" class="small-button" data-test-source="local" aria-pressed="false">Local failures</button>';
    view.before(sources);
    const controls = testControls(container);
    const local = document.createElement('section');
    local.hidden = true;
    local.innerHTML =
      '<div class="telemetry-controls"><label>Search local tests or suites <input type="search" data-local-search></label><label>Sort by <select data-local-sort><option value="count">Failure count</option><option value="name">Test</option><option value="suite">Suite</option></select></label></div><div data-local-view></div>';
    view.after(local);
    const switcher = layoutControls(controls);
    const detail = document.createElement('dialog');
    detail.innerHTML =
      '<form method="dialog"><button class="small-button">Close</button></form><section aria-label="Recent failures"></section>';
    container.append(detail);
    const state = { data: null, id: null, layout: 'all', sort: 'affectedPRs', ascending: false };
    const render = () => renderTestLayout(view, controls, state);
    controls.querySelector('[data-order]').value = state.sort;
    source(container, '/api/project-tests', (data) => {
      state.data = data;
      render();
    });
    source(container, '/api/project-local-failures', (data) => {
      local.dataset.failures = JSON.stringify(data.failures ?? []);
      renderLocalFailures(local);
    });
    sources.addEventListener('click', (event) => {
      const button = event.target.closest('[data-test-source]');
      if (!button) return;
      const isLocal = button.dataset.testSource === 'local';
      view.hidden = isLocal;
      controls.hidden = isLocal;
      switcher.hidden = isLocal;
      local.hidden = !isLocal;
      for (const item of sources.children) item.setAttribute('aria-pressed', String(item === button));
    });
    local.addEventListener('input', () => renderLocalFailures(local));
    local.addEventListener('click', (event) => {
      const item = event.target.closest('[data-local-failure]');
      if (!item) return;
      const test = JSON.parse(local.dataset.failures || '[]').find(({ id }) => id === item.dataset.localFailure);
      if (!test) return;
      detail.querySelector('section').innerHTML = localFailureDetails(test);
      detail.showModal();
    });
    controls.addEventListener('input', (event) => {
      if (event.target.matches('[data-order]')) updateSort(state, event.target.value);
      render();
    });
    controls.querySelector('[data-direction]').addEventListener('click', () => {
      state.ascending = !state.ascending;
      render();
    });
    switcher.addEventListener('click', (event) => {
      const button = event.target.closest('[data-layout]');
      if (!button) return;
      state.layout = button.dataset.layout;
      for (const item of switcher.children) item.setAttribute('aria-pressed', String(item === button));
      render();
    });
    view.addEventListener('click', (event) => testClick(event, state, detail, render));
  }

  function renderLocalFailures(container) {
    const query = container.querySelector('[data-local-search]').value.trim().toLocaleLowerCase();
    const sort = container.querySelector('[data-local-sort]').value;
    const rows = JSON.parse(container.dataset.failures || '[]')
      .filter(({ name, suite }) => `${name} ${suite}`.toLocaleLowerCase().includes(query))
      .sort((a, b) => (sort === 'count' ? b.failureCount - a.failureCount : a[sort].localeCompare(b[sort])));
    container.querySelector('[data-local-view]').innerHTML = rows.length
      ? `<table><thead><tr><th>Test</th><th>Suite</th><th>Failures</th><th>Latest assignment</th></tr></thead><tbody>${rows.map((row) => `<tr><td><button class="small-button" type="button" data-local-failure="${esc(row.id)}">${esc(row.name)}</button></td><td>${esc(row.suite)}</td><td>${number.format(row.failureCount)}</td><td>${esc(row.latestAssignment)}</td></tr>`).join('')}</tbody></table>`
      : '<p>No local failures match this range and search.</p>';
  }

  function localObservationMarkup(observation) {
    return `<li><time>${esc(date.format(new Date(observation.at)))}</time> · ${esc(observation.shard ?? observation.assignment ?? 'unknown')} · Issue ${observationIssueLink(observation)} · Run ${esc(observation.runId ?? 'unknown')}${observationEvidenceLink(observation)}</li>`;
  }

  function observationIssueLink(observation) {
    if (!observation.issueId) return 'unknown';
    return `<a href="/?issue=${encodeURIComponent(observation.issueId)}">${esc(observation.issueId)}</a>`;
  }

  function observationEvidenceLink(observation) {
    if (!observation.evidence || !observation.issueId) return '';
    return ` · <a href="/api/flow-file?issue=${encodeURIComponent(observation.issueId)}&amp;path=${encodeURIComponent(observation.evidence)}">Evidence</a>`;
  }

  function localFailureDetails(test) {
    const groups = [...test.groups].sort((a, b) => Date.parse(b.observations[0].at) - Date.parse(a.observations[0].at));
    return `<h2>${esc(test.name)}</h2><p>${esc(test.suite)} · ${number.format(test.failureCount)} counted failure groups</p>${groups
      .map((group) => {
        const observations = [...group.observations].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
        return `<section><h3>Snapshot ${esc(group.snapshot.slice(0, 12))} · ${number.format(group.count)} observation${group.count === 1 ? '' : 's'}</h3><ol>${observations
          .map(localObservationMarkup)
          .join('')}</ol></section>`;
      })
      .join('')}`;
  }

  function updateSort(state, key) {
    const textual = key === 'name' || key === 'suite';
    state.ascending = state.sort === key ? !state.ascending : textual;
    state.sort = key;
  }

  function testClick(event, state, dialog, render) {
    const sort = event.target.closest('[data-sort]');
    if (sort) {
      updateSort(state, sort.dataset.sort);
      return render();
    }
    const test = event.target.closest('[data-test-id]');
    if (!test) return;
    state.id = test.dataset.testId;
    if (state.layout === 'triage') return render();
    dialog.querySelector('section').innerHTML = recentFailures(state.data.tests.find(({ id }) => id === state.id));
    dialog.showModal();
  }

  function selectedTest(rows, id) {
    return rows.find((test) => test.id === id) ?? rows[0];
  }

  function layoutRows(rows, state) {
    if (!rows.length) return '<p>No tests match these filters.</p>';
    const { layout, id, sort, ascending } = state;
    if (layout === 'suites') return suites(rows, sort, ascending);
    if (layout === 'triage') return triage(rows, selectedTest(rows, id));
    return testTable(rows, sort, ascending);
  }

  function renderTestLayout(view, controls, state) {
    const direction = controls.querySelector('[data-direction]');
    direction.textContent = state.ascending ? '↑' : '↓';
    direction.setAttribute('aria-label', state.ascending ? 'Ascending' : 'Descending');
    controls.querySelector('[data-order]').value = state.sort;
    const rows = filterTests(state.data, controls).sort(
      (a, b) => compareTests(a, b, state.sort) * (state.ascending ? 1 : -1)
    );
    const explanation =
      '<details><summary>How time lost and suspected flakiness are estimated</summary><p>Time lost is the elapsed time between the first failure and the next pass for the same PR and CI configuration. Open intervals are shown separately. Estimates can include queueing and debug time, and can overlap across tests. A suspected flaky test passes and fails on the same commit and configuration.</p></details>';
    view.innerHTML = state.data ? layoutRows(rows, state) + gapList(state.data.gaps) + explanation : '';
  }

  initMetrics(document.getElementById('project-metrics'));
  initTests(document.getElementById('project-tests'));
})();
