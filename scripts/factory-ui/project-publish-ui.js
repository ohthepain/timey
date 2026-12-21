(() => {
  function node(tag, text) {
    const element = document.createElement(tag);
    if (text != null) element.textContent = text;
    return element;
  }

  function link(label, url) {
    const target = new URL(url, location.href);
    if (!['https:', 'http:'].includes(target.protocol)) return node('span', label);
    const anchor = node('a', label);
    anchor.href = target;
    return anchor;
  }

  function select(label, name, options) {
    const field = node('label', label);
    const input = node('select');
    input.name = name;
    for (const [value, title] of options) input.add(new Option(title, value));
    field.append(input);
    return field;
  }

  function list(parent, label, entries = []) {
    if (!entries.length) return;
    const items = node('ul');
    for (const entry of entries) {
      const item = node('li');
      item.append(entry);
      items.append(item);
    }
    parent.append(node('h4', label), items);
  }

  const resultLabels = {
    Checks: (entry) => [checkName(entry), checkState(entry)].join(' · '),
    'Merge verification': (entry) => [entry.result, 'commit ' + entry.sha, 'tree ' + entry.tree].join(' · '),
    Deployments: (entry) => [entry.environment, entry.status?.state || 'waiting'].join(' · '),
    Verification: (entry) => [entry.result, entry.head].join(' · '),
  };
  function checkName({ workflowName, name, context }) {
    return [workflowName, name, context].find(Boolean);
  }
  function checkState({ conclusion, status, state }) {
    return [conclusion, status, state].find(Boolean);
  }
  function resultUrl({ url, detailsUrl, targetUrl, status = {} }) {
    return [url, detailsUrl, targetUrl, status?.log_url, status?.environment_url].find(Boolean);
  }
  function resultLink(title, entry) {
    if (typeof entry === 'string') return entry;
    const label = (resultLabels[title] ?? JSON.stringify)(entry);
    const url = resultUrl(entry);
    return url ? link(label, url) : label;
  }

  function results(card, title, value) {
    if (!value) return;
    const entries = Array.isArray(value) ? value : [value];
    list(
      card,
      title,
      entries.map((entry) => resultLink(title, entry))
    );
  }

  function approvals(record) {
    const pending = new Map(record.pendingIssueApprovals?.map((check) => [check.instructions, check.url]));
    return record.approvals?.map((text) => (pending.has(text) ? link(text, pending.get(text)) : text));
  }

  function releaseCard(record) {
    const card = node('article');
    card.append(
      node('h3', record.version),
      node('p', [record.source, '→', record.destination, record.phase, record.date].filter(Boolean).join(' '))
    );
    card.append(node('code', record.sourceSha), node('p', record.message));
    if (record.suggestedBump) card.append(node('p', 'Recommended version change · ' + record.suggestedBump));
    list(
      card,
      'Included issues',
      record.issues?.map((issue) => link(issue.title, issue.url))
    );
    list(
      card,
      'Included pull requests',
      record.prs?.map((pr) => link(pr.title, pr.url))
    );
    list(card, 'Unattributed changes', record.unattributed);
    list(card, 'Potential breaking changes', record.breaking);
    list(card, 'Required approvals', approvals(record));
    deliveryDetails(card, record);
    return card;
  }

  function deliveryDetails(card, record) {
    if (record.notes) card.append(node('h4', 'Release notes'), node('pre', record.notes));
    if (record.pr?.url) card.append(link('Open delivery pull request', record.pr.url));
    releaseIdentity(card, record);
    results(card, 'Changes to candidate', record.candidateChanges);
    results(card, 'Verification', record.verification);
    results(card, 'Merge verification', record.verifiedMerge);
    results(card, 'Repairs', record.repairs);
    results(card, 'Checks', record.checks);
    results(card, 'Deployments', record.deployments);
    list(card, 'Previous deliveries', record.deliveries?.map(priorDelivery));
    list(
      card,
      'Progress',
      record.events?.map((event) => [event.at, event.phase, event.message].filter(Boolean).join(' · '))
    );
  }

  function priorDelivery(record) {
    const details = node('details');
    details.append(node('summary', 'Delivery at ' + record.mergeCommit), link('Open pull request', record.pr.url));
    results(details, 'Merge verification', record.verifiedMerge);
    results(details, 'Checks', record.checks);
    results(details, 'Deployments', record.deployments);
    return details;
  }

  function releaseIdentity(card, record) {
    if (record.mergeCommit) card.append(node('p', 'Merge commit ' + record.mergeCommit));
    if (record.tag) card.append(node('p', 'Git tag ' + record.tag));
  }

  function releaseUrl(id) {
    return '/?projectTab=publish&release=' + encodeURIComponent(id);
  }

  window.createProjectPublishUI = ({ request, post }) => {
    const byId = (id) => document.getElementById(id);
    const panel = byId('project-publish');
    const form = byId('release-form');
    const details = byId('release-details');
    const status = byId('release-status');
    const issueLinks = byId('issue-releases');
    const selected = new URL(location.href).searchParams.get('release');
    let view = selected ? 'history' : 'publish';
    let generation = 0;
    let timer;
    let data = { branches: [], records: [] };
    let issueId;

    function sourceFields(branches) {
      if (view === 'publish') {
        form.append(select('Source branch', 'source', branches));
        form.append(
          select('Version change', 'bump', [
            ['', 'Suggested'],
            ['patch', 'Patch'],
            ['minor', 'Minor'],
            ['major', 'Major'],
          ])
        );
      } else {
        const candidates = data.records.filter(
          (record) => record.phase === 'verified' && /-rc\.\d+$/.test(record.version)
        );
        form.append(
          select(
            'Verified candidate',
            'candidateId',
            candidates.map((record) => [record.id, record.version])
          )
        );
        if (!candidates.length) status.textContent = 'No verified candidates available.';
      }
    }

    function renderForm() {
      form.replaceChildren();
      const branches = data.branches.map((branch) => [branch, branch]);
      if (!branches.length) status.textContent = 'No branches available on origin.';
      sourceFields(branches);
      form.append(select('Destination branch', 'destination', branches));
      const button = node('button', 'Preview release');
      form.append(button);
      button.disabled = !form.elements[0].value || !branches.length;
      if (view === 'publish') form.elements.destination.selectedIndex = Math.min(1, branches.length - 1);
    }

    function historyCard(record) {
      const card = releaseCard(record);
      card.id = 'release-' + record.id;
      const related = data.records.filter(
        (other) => other.id === record.candidateId || other.candidateId === record.id
      );
      list(
        card,
        'Related releases',
        related.map((other) => link(other.version, releaseUrl(other.id)))
      );
      if (record.phase === 'blocked') {
        const button = node('button', 'Retry delivery');
        button.onclick = () => action(button, 'retry', { id: record.id });
        card.append(button);
      }
      return card;
    }

    function renderHistory() {
      details.replaceChildren(...data.records.map(historyCard));
      status.textContent = data.records.length ? '' : 'No releases yet.';
      const target = byId('release-' + selected);
      if (target && !panel.dataset.scrolled) {
        target.scrollIntoView();
        panel.dataset.scrolled = 'true';
      }
    }

    function showError(revision, error) {
      if (revision === generation) status.textContent = error.message;
    }
    function renderPage(result) {
      data = result;
      if (view === 'history') renderHistory();
      else renderForm();
    }
    function scheduleRefresh(revision) {
      if (revision === generation && view === 'history') timer = setTimeout(refresh, 5000);
    }

    async function refresh() {
      const revision = ++generation;
      clearTimeout(timer);
      try {
        const result = await request('/api/releases' + (view === 'history' ? '?history=1' : ''));
        if (revision !== generation) return;
        renderPage(result);
      } catch (error) {
        showError(revision, error);
      } finally {
        scheduleRefresh(revision);
      }
    }

    function changeView(next, message = '') {
      view = next;
      form.replaceChildren();
      details.replaceChildren();
      status.textContent = message;
      for (const button of panel.querySelectorAll('[data-release-view]')) {
        button.setAttribute('aria-pressed', String(button.dataset.releaseView === view));
      }
      void refresh();
    }

    async function action(button, path, payload) {
      button.disabled = true;
      clearTimeout(timer);
      const revision = ++generation;
      status.textContent = path === 'confirm' ? 'Confirming release…' : 'Retrying delivery…';
      try {
        const record = await post('releases/' + path, payload);
        if (revision === generation) changeView('history', record.version + ' saved. Loading release history…');
      } catch (error) {
        showError(revision, error);
        button.disabled = false;
      }
    }

    panel.querySelector('nav').onclick = (event) => {
      const next = event.target.dataset.releaseView;
      if (next && next !== view) changeView(next);
    };
    form.onchange = () => {
      generation++;
      details.replaceChildren();
      status.textContent = '';
    };
    form.onsubmit = async (event) => {
      event.preventDefault();
      form.onchange();
      const revision = generation;
      try {
        const payload = Object.fromEntries(new FormData(form));
        const preview = await post('releases/preview', { ...payload, mode: view });
        if (generation !== revision) return;
        const confirm = node('button', view === 'publish' ? 'Confirm Publish' : 'Confirm Promote');
        confirm.type = 'button';
        confirm.onclick = () => action(confirm, 'confirm', { token: preview.token });
        details.append(confirm, releaseCard(preview));
      } catch (error) {
        showError(revision, error);
      }
    };

    function renderIssueLinks(records) {
      if (!records.length) return;
      issueLinks.append('Releases ');
      for (const record of records) issueLinks.append(link(record.version, releaseUrl(record.id)), ' ');
    }

    function showIssue(id) {
      if (issueId === id) return;
      issueId = id;
      issueLinks.replaceChildren();
      if (id) void loadIssue(id);
    }

    async function loadIssue(id) {
      try {
        const { records } = await request('/api/releases?issue=' + encodeURIComponent(id));
        if (id === issueId) renderIssueLinks(records);
      } catch (error) {
        if (id === issueId) issueLinks.textContent = 'Release history unavailable';
      }
    }

    return {
      showIssue,
      setVisible(visible) {
        if (panel.hidden === !visible) return;
        panel.hidden = !visible;
        generation++;
        clearTimeout(timer);
        if (visible) changeView(view);
      },
    };
  };
})();
