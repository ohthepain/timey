(() => {
  const button = document.getElementById('postgres-calls-button');
  const panel = document.getElementById('postgres-calls');
  const reads = document.getElementById('postgres-call-reads');
  const writes = document.getElementById('postgres-call-writes');
  const list = document.getElementById('postgres-calls-list');
  const message = document.getElementById('postgres-calls-message');
  const reset = document.getElementById('postgres-calls-reset');
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
  const kinds = { read: 'Read', write: 'Write', control: 'Control' };
  let loading;
  let resetting = false;
  let previousCalls;

  function element(tag, value) {
    const node = document.createElement(tag);
    node.textContent = value;
    return node;
  }

  function durationText(ms) {
    if (ms == null) return '';
    return ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : Math.round(ms) + ' ms';
  }

  function resultFor(call) {
    if (call.error) {
      const result = element('span', 'Failed · ' + call.error);
      result.className = 'github-call-failed';
      return result;
    }
    return element('span', call.durationMs == null ? 'In progress' : 'Succeeded');
  }

  function callRow(call) {
    const row = document.createElement('li');
    row.dataset.callId = call.id;
    const details = [call.source, date.format(call.startedAt), durationText(call.durationMs)].filter(Boolean);
    row.append(
      element('strong', kinds[call.kind] + ' · ' + call.operation),
      element('p', details.join(' · ')),
      resultFor(call)
    );
    return row;
  }

  function showMessage(text) {
    if (message.textContent !== text) message.textContent = text;
    message.hidden = !text;
  }

  function render(data) {
    if (data.unavailable) {
      unavailable();
      return;
    }
    reads.textContent = data.reads.toLocaleString();
    writes.textContent = data.writes.toLocaleString();
    button.setAttribute('aria-label', `PostgreSQL calls: ${reads.textContent} reads, ${writes.textContent} writes`);
    reset.disabled = !data.calls.length;
    renderCalls(data.calls);
  }

  function renderCalls(calls) {
    showMessage(calls.length ? '' : 'No PostgreSQL calls yet.');
    const serialized = JSON.stringify(calls);
    if (serialized === previousCalls) return;
    previousCalls = serialized;
    list.replaceChildren(...calls.map(callRow));
  }

  async function request(url, options) {
    const response = await fetch(url, options);
    if (!response.ok) throw Error();
    return response.json();
  }

  function unavailable() {
    reset.disabled = true;
    showMessage('PostgreSQL call history is unavailable.');
  }

  function load() {
    if (!loading && !resetting && !document.hidden) void loadHistory();
  }

  async function loadHistory() {
    const controller = new AbortController();
    loading = controller;
    try {
      const data = await request('/api/postgres-calls', { signal: controller.signal });
      renderIfCurrent(controller, () => render(data));
    } catch {
      renderIfCurrent(controller, unavailable);
    } finally {
      loading = undefined;
    }
  }

  function renderIfCurrent(controller, update) {
    if (!controller.signal.aborted) update();
  }

  reset.addEventListener('click', async () => {
    if (resetting || !window.confirm('Reset PostgreSQL call history and counts for this Timey installation?')) return;
    resetting = true;
    loading?.abort();
    reset.disabled = true;
    try {
      render(
        await request('/api/postgres-calls-reset', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-factory-action': 'manual' },
          body: '{}',
        })
      );
      button.focus();
    } catch {
      showMessage('Could not reset PostgreSQL call history.');
    } finally {
      resetting = false;
    }
  });

  function position() {
    const bounds = button.getBoundingClientRect();
    panel.style.setProperty('--call-history-top', bounds.bottom + 5 + 'px');
    panel.style.setProperty('--call-history-left', Math.min(bounds.left, Math.max(8, innerWidth - 428)) + 'px');
  }

  panel.addEventListener('beforetoggle', (event) => {
    const opening = event.newState === 'open';
    button.setAttribute('aria-expanded', String(opening));
    if (opening) {
      position();
      void load();
    }
  });
  window.addEventListener('resize', position);
  document.addEventListener('visibilitychange', load);
  function watchCalls() {
    setInterval(load, 2000);
    void load();
  }
  const ready = window.factoryIssueStartup?.ready;
  if (ready) void ready.then(watchCalls);
  else watchCalls();
})();
