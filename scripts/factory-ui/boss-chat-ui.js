(() => {
  'use strict';
  const byId = (id) => document.getElementById(id);
  const icons = {
    project: 'chat_project.png',
    boss: 'chat_king.png',
    issue: 'chat_issue.png',
    fixer: 'chat_gangster.png',
    note: 'icon_chat_notepad.png',
  };

  function chatLink({ kind, id, owner, title, input }) {
    const url = new URL(location.pathname, location.href);
    const routes = {
      project: { projectTab: 'discuss', conversation: 'project-discussion' },
      boss: { projectTab: 'boss' },
      issue: { issue: owner, chat: 'issue' },
      fixer: { issue: owner, chat: 'issue', conversation: id },
      note: { projectTab: 'discuss', conversation: id },
    };
    url.search = new URLSearchParams(routes[kind]);
    const link = document.createElement('a');
    const icon = document.createElement('img');
    icon.src = '/assets/chat-icons/' + icons[kind];
    icon.alt = '';
    icon.width = icon.height = 20;
    link.href = url.href;
    const label = document.createElement('span');
    label.textContent = title;
    link.title = title;
    link.append(icon, label);
    if (!input) return link;
    return pendingChat({ kind, id, title, input, url, link });
  }
  function pendingChat({ kind, id, title, input, url, link }) {
    const decision = String(input.id).startsWith('decision-');
    url.searchParams.set(kind === 'boss' ? 'operation' : 'input', input.id);
    if (decision) link.href = url.href;
    else if (kind === 'issue') url.searchParams.set('conversation', id);
    return inputRow(title, link, url, input.notificationKey);
  }
  function inputRow(title, link, url, notificationKey) {
    const row = document.createElement('div');
    row.dataset.chatInputRow = '';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'environment-chip warning';
    button.textContent = 'Needs input';
    button.title = title;
    button.dataset.notificationKey = notificationKey;
    button.setAttribute('aria-haspopup', 'menu');
    button.onclick = () => location.assign(url.href);
    row.append(link, button);
    return row;
  }

  function notificationMenu(event, save) {
    const flag = event.target.closest('[data-notification-key]');
    if (!flag) return;
    event.preventDefault();
    const menu = document.createElement('div');
    menu.popover = 'auto';
    menu.dataset.chatMessageMenu = '';
    menu.role = 'menu';
    menu.setAttribute('aria-label', 'Needs input');
    for (const [action, label] of [
      ['dismiss', 'Dismiss'],
      ['postpone', 'Postpone for 24 hours'],
    ]) {
      const option = document.createElement('button');
      option.type = 'button';
      option.role = 'menuitem';
      option.textContent = label;
      option.onclick = () => {
        menu.hidePopover();
        save(flag.dataset.notificationKey, action);
      };
      menu.append(option);
    }
    menu.ontoggle = () => {
      if (!menu.matches(':popover-open')) menu.remove();
    };
    flag.after(menu);
    menu.showPopover({ source: flag });
    menu.firstElementChild.focus();
  }

  function notificationSchedule(chats = []) {
    const pending = chats.filter(({ input }) => input && input.hiddenUntil !== null);
    const visible = pending.filter(({ input }) => !input.remainingMs);
    const delays = pending.map(({ input }) => input.remainingMs).filter((ms) => ms > 0);
    return { visible, delay: Math.min(5000, ...delays) };
  }

  function watchChats(request, update) {
    let latest = 0;
    let timer;
    const refresh = async () => {
      clearTimeout(timer);
      const revision = ++latest;
      if (document.hidden) return;
      const started = performance.now();
      const chats = await request('/api/chat-index').catch(() => undefined);
      if (revision !== latest) return;
      const schedule = notificationSchedule(chats);
      if (chats) update(schedule.visible);
      const elapsed = performance.now() - started;
      timer = setTimeout(refresh, Math.max(0, schedule.delay - elapsed));
    };
    document.addEventListener('visibilitychange', refresh);
    void refresh();
    return refresh;
  }

  function showChats(request, post) {
    const nav = byId('sidebar-chat-list');
    const pinned = [
      { kind: 'project', title: 'Project Discussion' },
      { kind: 'boss', title: 'The Boss' },
    ];
    byId('sidebar-chat-shortcuts').replaceChildren(...pinned.map(chatLink));
    let signature;
    const update = (entries) => {
      const next = JSON.stringify(entries);
      if (next === signature) return;
      signature = next;
      const shortcuts = pinned.map((chat) =>
        chatLink({ ...chat, input: entries.find((entry) => entry.kind === chat.kind)?.input })
      );
      byId('sidebar-chat-shortcuts').replaceChildren(...shortcuts);
      nav.replaceChildren(...entries.filter(({ kind }) => !['project', 'boss'].includes(kind)).map(chatLink));
      window.sidebarListResize.updateList(nav);
    };
    const section = byId('sidebar-chats');
    section.open = window.timeyView.read('sidebar-chats-open', true);
    const disclosure = section.querySelector('.folder-disclosure');
    const toggle = () => {
      disclosure.setAttribute('aria-expanded', String(section.open));
      window.timeyView.write('sidebar-chats-open', section.open);
    };
    section.addEventListener('toggle', toggle);
    toggle();
    const watch = () => {
      const refresh = watchChats(request, update);
      const failure = document.createElement('p');
      failure.className = 'inline-error';
      failure.role = 'alert';
      const save = async (notificationKey, action) => {
        failure.remove();
        try {
          await post('chat-notification', { notificationKey, action });
        } catch (error) {
          failure.textContent = error.message;
          section.append(failure);
        }
        void refresh();
      };
      section.addEventListener('contextmenu', (event) => notificationMenu(event, save));
    };
    const ready = window.factoryIssueStartup?.ready;
    if (ready) void ready.then(watch);
    else watch();
  }

  function removeButton(branch, entry, remove) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'icon-button';
    button.textContent = '×';
    button.setAttribute('aria-label', 'Remove issue ' + entry.issue + ' from Boss queue');
    button.title = 'Remove from Boss queue';
    button.onclick = () => {
      button.disabled = true;
      void remove({ branch, queueIssueId: entry.issue, attempt: entry.attempt }).finally(
        () => (button.disabled = false)
      );
    };
    return button;
  }

  function renderRunQueue(run) {
    const panel = byId('boss-run-queue');
    if (!run) return panel.replaceChildren();
    const active = run.entries.filter(({ state }) => state === 'granted').length;
    const capacity =
      run.limit === null ? `${active} running · No limit` : `${active} of ${run.limit} Run slots granted`;
    const summary = document.createElement('p');
    summary.textContent = capacity;
    const list = document.createElement('ul');
    list.append(...run.entries.map(runQueueItem));
    panel.replaceChildren(summary, list);
  }

  function runQueueItem({ issueId, title, state, reason }) {
    const status = reason ?? batchRunStates[state];
    return issueQueueItem(issueId, title, status);
  }

  function issueQueueItem(issueId, title, status) {
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.href = '/?issue=' + encodeURIComponent(issueId);
    link.textContent = title || issueId;
    item.append(link, window.issueActivityNode?.(issueId) ?? '', ' · ' + status);
    return item;
  }

  function renderTargets(targets, remove) {
    byId('boss-targets').replaceChildren(...targets.map((target) => renderTarget(target, remove)));
  }

  function renderTarget(target, remove) {
    const section = document.createElement('section');
    section.append(targetHeading(target));
    section.append(mergeDeliveries(target, remove));
    appendTargetDetails(section, target);
    return section;
  }

  function mergeDeliveries({ deliveries = [], branch, queue, mergeOrder, maxIssuesPerPr = 5, repository }, remove) {
    const panel = document.createElement('div');
    if (deliveries.length) panel.append('Maximum issues per PR · ' + maxIssuesPerPr);
    const slots = new Map(deliveries.map((entry) => [entry.issue, entry]));
    const entries = new Map(queue.map((entry) => [entry.issue, entry]));
    const context = { slots, entries, branch, repository, remove };
    for (const group of mergeOrder) panel.append(mergeGroup(group, context));
    panel.append(unassignedRows(context));
    return panel;
  }

  function unassignedRows({ entries, branch, remove }) {
    const remaining = document.createElement('ul');
    for (const entry of entries.values()) remaining.append(queueItem(branch, entry, remove));
    return remaining;
  }

  const queueLabels = {
    recovering: 'Recovering',
    blocked: 'Blocked',
    held: 'active',
    waiting: 'waiting',
    paused: 'paused',
  };
  function mergeGroup(group, { slots, entries, branch, repository, remove }) {
    const section = document.createElement('div');
    section.dataset.mergeState = group.state;
    section.dataset.mergeIssue = group.issue;
    const list = document.createElement('ol');
    for (const issue of group.members) {
      const slot = slots.get(issue);
      const entry = entries.get(issue);
      if (slot) {
        const item = deliveryItem(slot, repository, group.state);
        appendQueueDetails(item, entry, branch, remove);
        list.append(item);
      } else if (entry) {
        const row = { ...entry, state: queueLabels[group.state] };
        list.append(queueItem(branch, row, remove));
      }
      entries.delete(issue);
    }
    section.append(group.reason, list);
    return section;
  }

  function deliveryItem({ issue, title, activity, pr, failingChecks = [] }, repository, state) {
    const item = issueQueueItem(issue, title, deliveryActivity(state, activity));
    if (pr) {
      const link = document.createElement('a');
      link.href = 'https://github.com/' + repository + '/pull/' + pr;
      link.textContent = 'PR #' + pr;
      item.append(' · ', link);
    }
    if (failingChecks.length) item.append(' · Failing checks · ' + failingChecks.join(', '));
    return item;
  }

  function appendQueueDetails(item, entry = {}, branch, remove) {
    if (entry.wait) item.append(deliveryWaitDetails(entry.queuedAt, entry.wait));
    if (entry.removable) item.append(removeButton(branch, entry, remove));
  }

  function deliveryActivity(state, activity) {
    const labels = {
      waiting: 'Waiting for a merge slot',
      paused: 'Paused',
      recovering: 'Recovering',
      blocked: 'Blocked',
    };
    return labels[state] ?? 'Waiting to merge · ' + (activity || 'Preparing PR');
  }

  function targetHeading({ repository, branch, active, holder, mergeOrder }) {
    const heading = document.createElement('p');
    const label = recoveringDelivery(mergeOrder)
      ? 'Delivery recovering'
      : mergeOrder[0]?.state === 'held'
        ? 'Delivery in progress'
        : deliveryLabel(active, holder);
    heading.textContent = repository + ' / ' + branch + ' · ' + label;
    return heading;
  }

  function recoveringDelivery(groups) {
    return !groups.some((group) => group.state === 'held') && groups.some((group) => group.state === 'recovering');
  }

  function deliveryLabel(active, holder) {
    if (active.some((attempt) => attempt !== holder)) return 'Delivery blocked pending reconciliation';
    return active.length ? 'Delivery in progress' : 'Delivery slot open';
  }

  function queueItem(branch, entry, remove) {
    const item = deliveryQueueItem(entry);
    if (entry.removable) item.append(removeButton(branch, entry, remove));
    return item;
  }

  function deliveryQueueItem({ issue, state, queuedAt, wait }, title = issue) {
    const item = issueQueueItem(issue, title, state);
    if (state === 'waiting') item.append(deliveryWaitDetails(queuedAt, wait));
    return item;
  }

  function deliveryWaitDetails(queuedAt, { ownerIssue, ownerAttempt, operation, changedAt } = {}) {
    const details = document.createElement('span');
    details.dataset.bossWait = '';
    const owner = [ownerIssue, ownerAttempt].find(Boolean);
    if (owner) details.append(' · Slot owner ' + owner);
    details.append(' · Blocking operation ' + (operation ?? 'Unknown'));
    const elapsed = document.createElement('span');
    elapsed.dataset.bossQueuedAt = queuedAt ?? '';
    details.append(' · Queued for ', elapsed, ' · Last state change ', waitChangedTime(changedAt));
    return details;
  }

  function waitChangedTime(changedAt) {
    const date = new Date(changedAt ?? '');
    if (!Number.isFinite(date.getTime())) return 'Unknown';
    const time = document.createElement('time');
    time.dateTime = date.toISOString();
    time.textContent = date.toLocaleString();
    return time;
  }

  function queueDuration(queuedAt, now) {
    const elapsed = Math.floor(Math.max(0, now - Date.parse(queuedAt)) / 1000);
    if (!Number.isFinite(elapsed)) return 'Unknown';
    const hours = Math.floor(elapsed / 3600);
    const minutes = Math.floor((elapsed % 3600) / 60);
    return [hours && hours + ' h', minutes && minutes + ' min', (elapsed % 60) + ' s'].filter(Boolean).join(' ');
  }

  function refreshQueueDurations() {
    const now = Date.now();
    for (const elapsed of document.querySelectorAll(
      '#boss-targets [data-boss-queued-at], #boss-batches [data-boss-queued-at]'
    )) {
      const duration = queueDuration(elapsed.dataset.bossQueuedAt, now);
      if (elapsed.textContent !== duration) elapsed.textContent = duration;
    }
  }

  function renderBatches(batches) {
    const strip = byId('boss-batches');
    const scrollLeft = strip.scrollLeft;
    const newestFirst = batches.reverse().sort((left, right) => right.openedAt.localeCompare(left.openedAt));
    strip.replaceChildren(...newestFirst.map(batchCard));
    strip.scrollLeft = scrollLeft;
  }

  function batchActivity(batch) {
    if ([batch.killed, batch.delivery].some(Boolean)) return '';
    return window.issueActivityNode?.(batch.issue) ?? '';
  }

  function batchCard(batch) {
    const card = document.createElement('article');
    card.id = 'boss-batch-' + batch.issue;
    const title = 'Batch ' + batch.id.slice(0, 8);
    const status = batch.killed ? 'Killed' : batch.delivery ? 'Delivered' : batch.sealedAt ? 'Sealed' : 'Integrating';
    const heading = document.createElement('h3');
    heading.append(batchTitle(batch, title), ' · ' + status);
    heading.append(batchActivity(batch));
    card.append(
      heading,
      batchQueue('Run', batch.runQueue.map(batchRunItem)),
      batchQueue(
        'Delivery',
        batch.deliveryQueue.map((entry) =>
          deliveryQueueItem(entry, entry.issue === batch.issue ? 'Batch delivery' : entry.issue)
        )
      )
    );
    return card;
  }

  const batchRunStates = {
    queued: 'Queued',
    granted: 'Run slot granted',
    waiting: 'Waiting',
    handoff: 'Finishing Work',
  };

  function batchRunItem({ issueId, title, state, reason }) {
    const status = batchRunStates[state] ?? state;
    return issueQueueItem(issueId, title, reason ? status + ' · ' + reason : status);
  }

  function batchQueue(label, items) {
    const section = document.createElement('section');
    section.setAttribute('aria-label', label + ' queue');
    const heading = document.createElement('h4');
    heading.textContent = `${label} · ${items.length}`;
    section.append(heading);
    if (items.length) {
      const list = document.createElement('ul');
      list.append(...items);
      section.append(list);
    }
    return section;
  }

  function batchTitle(batch, title) {
    if (!batch.issueReady) return title;
    const link = document.createElement('a');
    link.href = '/?issue=' + encodeURIComponent(batch.issue);
    link.textContent = title;
    return link;
  }

  function appendTargetDetails(section, { handoff, cutoff, hold }) {
    if (hold) section.append(document.createTextNode('Held · ' + hold.reason));
    if (cutoff) section.append(document.createTextNode('Morning cutoff is in effect.'));
    if (!handoff) return;
    const p = document.createElement('p');
    const outcome = handoff.outcome;
    const deadline = handoff.local.replace('T', ' ') + ' ' + handoff.timeZone;
    p.textContent = 'Morning handoff ' + deadline + ' · ' + handoffStatus(outcome);
    section.append(p);
  }

  function handoffStatus(outcome) {
    if (!outcome) return 'scheduled or waiting for a safe checkpoint';
    const identity = outcome.current ? ' · ' + outcome.current : '';
    const timing = outcome.missedWindow ? ' · missed the window' : '';
    return outcome.status + identity + timing + ' · ' + outcome.unfinished.length + ' unfinished';
  }

  function messageMarkup(messages) {
    const escape = window.timeyEscapeHTML;
    const renderMessage = window.createChatMessageRenderer();
    return messages
      .map(({ id, entries }) => {
        const messages = entries.map((message) =>
          renderMessage({
            id: message.id,
            anchor: message.id,
            at: message.createdAt,
            user: message.role === 'user',
            label: message.identity.name,
            speakerHref: message.speakerHref,
            icon: message.identity.icon,
            content: window.timeyChatMarkdown(message.text),
          })
        );
        return `<section data-view-key="${escape(id)}">${messages.join('')}</section>`;
      })
      .join('');
  }

  function operationTarget(panel, operation) {
    const key = CSS.escape(operation);
    const exchange = panel.querySelector(`#boss-messages > [data-view-key="${key}"]`);
    return exchange?.querySelector('article.assistant') || panel.querySelector('#' + key) || exchange;
  }

  function followOperation(panel) {
    let opened;
    return () => {
      const operation = new URL(location.href).searchParams.get('operation');
      if (!operation || operation === opened) return false;
      const target = operationTarget(panel, operation);
      if (!target) return false;
      target.scrollIntoView({ block: 'center' });
      target.focus({ preventScroll: true });
      opened = operation;
      return true;
    };
  }

  function renderQueues(remove) {
    let renderedRun;
    let renderedTargets;
    let renderedBatches;
    return (run, targets) => {
      const runSignature = JSON.stringify(run);
      if (runSignature !== renderedRun) {
        renderRunQueue(run);
        renderedRun = runSignature;
      }
      const signature = JSON.stringify(targets);
      if (signature !== renderedTargets) {
        const batches = targets.flatMap((target) => target.batches ?? []);
        const batchSignature = JSON.stringify(batches);
        if (batchSignature !== renderedBatches) {
          renderBatches(batches);
          renderedBatches = batchSignature;
        }
        renderTargets(targets, remove);
        renderedTargets = signature;
      }
      refreshQueueDurations();
    };
  }

  function scrollAfterRender(panel) {
    const openOperation = followOperation(panel);
    return (follow, previousHeight, messages) => {
      if (panel.hidden || openOperation()) return;
      if ([follow, panel.scrollHeight !== previousHeight, messages.length].every(Boolean))
        panel.scrollTop = panel.scrollHeight;
    };
  }

  async function controlInput(request, form, action) {
    const fields = Object.fromEntries(new FormData(form).entries());
    const id = crypto.randomUUID();
    const confirmed = true;
    for (const key of ['fullSuite', 'branchAssignments', 'automaticCleanup']) fields[key] = form.elements[key].checked;
    if (action === 'max-issues-per-pr') fields.maxIssuesPerPr = byId('boss-max-issues-per-pr').valueAsNumber;
    if (action === 'assign-branch') {
      const current = await request('/api/flow?issue=' + encodeURIComponent(fields.issueId));
      fields.revision = current.flow.revision;
    }
    return { ...fields, action, id, confirmed };
  }

  function bindControls(request, post, render) {
    const form = byId('boss-enable');
    const error = byId('boss-error');
    const status = byId('boss-control-status');
    const limit = byId('boss-max-issues-per-pr');
    const limitStatus = byId('boss-limit-status');
    form.elements.branch.addEventListener('change', () => {
      limit.value = form.elements.branch.selectedOptions[0]?.dataset.limit ?? '5';
      limitStatus.textContent = '';
    });
    function reportSaved(input, selected) {
      if (input.action === 'max-issues-per-pr') {
        selected.dataset.limit = input.maxIssuesPerPr;
        limitStatus.textContent = 'Saved ' + input.maxIssuesPerPr + ' for ' + input.branch + '.';
      } else status.textContent = input.action === 'schedule-asset' ? 'Cleanup scheduled.' : 'Coordination saved.';
    }
    byId('boss-settings').addEventListener('submit', async (event) => {
      event.preventDefault();
      const button = event.submitter;
      const settingLimit = button.value === 'max-issues-per-pr';
      limitStatus.textContent = '';
      if (settingLimit && !form.elements.branch.reportValidity()) return;
      const selected = form.elements.branch.selectedOptions[0];
      button.disabled = true;
      error.hidden = true;
      status.textContent = '';
      try {
        const input = await controlInput(request, form, button.value);
        render(await post('boss-action', input));
        reportSaved(input, selected);
      } catch (failure) {
        error.hidden = false;
        error.textContent = failure.message;
      } finally {
        button.disabled = false;
      }
    });
  }

  function loadManagedTargets(request) {
    const select = byId('boss-enable').elements.branch;
    const placeholder = select.options[0];
    let visible = false;
    let loading;
    return (next) => {
      if (visible === next) return;
      visible = next;
      if (!visible || loading) return;
      placeholder.textContent = 'Loading branches…';
      loading = request('/api/boss-branches')
        .then(({ branches, limits = {} }) => {
          const selected = select.value;
          placeholder.textContent = branches.length ? 'Choose a branch' : 'No delivery branches found';
          select.replaceChildren(
            placeholder,
            ...branches.map((branch) => {
              const option = new Option(branch, branch);
              option.dataset.limit = Object.hasOwn(limits, branch) ? limits[branch] : 5;
              return option;
            })
          );
          select.value = branches.includes(selected) ? selected : '';
          select.dispatchEvent(new Event('change'));
        })
        .catch(() => {
          placeholder.textContent = 'Could not load delivery branches';
          select.replaceChildren(placeholder);
          select.value = '';
        })
        .finally(() => {
          loading = null;
        });
    };
  }

  async function diagnosticsUnavailable() {
    const healthy = await serverControlUI.checkHealth();
    return { warnings: healthy ? ['Merge coordination unavailable. Cannot verify ownership.'] : [] };
  }

  function deliveryLink(href, label) {
    const link = document.createElement('a');
    link.href = href;
    link.textContent = label;
    return link;
  }

  function historyIssue(id) {
    const ref = window.issueLinks.reference(id);
    const link = deliveryLink('/?issue=' + encodeURIComponent(id), typeof ref === 'number' ? '#' + ref : id);
    link.title = id;
    return link;
  }

  function deliveryIssues(label, ids) {
    const line = document.createElement('p');
    line.append(label);
    for (const id of ids) line.append(' · ', historyIssue(id));
    if (!ids.length) line.append(' · None');
    return line;
  }

  function deliveryHeading({ repository, branch, pr, metrics = {}, members, limit }) {
    const heading = document.createElement('h3');
    heading.append(pr ? deliveryLink('https://github.com/' + repository + '/pull/' + pr, 'PR #' + pr) : 'PR unknown');
    heading.append(
      ' · ' +
        repository +
        ' → ' +
        branch +
        ' · ' +
        (metrics.batchSize ?? members.length) +
        ' of ' +
        (limit ?? 'unknown')
    );
    return heading;
  }
  function deliveryReport(record) {
    const { members, selected, omissions, progress = [] } = record;
    const article = document.createElement('article');
    const heading = deliveryHeading(record);
    const decision = document.createElement('p');
    decision.textContent = [record.admittedAt ?? 'Time unknown', record.trigger, record.summary]
      .filter(Boolean)
      .join(' · ');
    article.append(heading, decision, deliveryIssues('Selected', selected), deliveryIssues('Final members', members));
    progress.forEach((message) => {
      const line = document.createElement('p');
      line.textContent = message;
      article.append(line);
    });
    const list = document.createElement('ul');
    for (const { issue, phase, reason } of omissions) {
      const row = document.createElement('li');
      row.append(historyIssue(issue), ' · ' + phase + ' · ' + reason);
      list.append(row);
    }
    if (omissions.length) article.append(list);
    return article;
  }

  function setupDeliveryHistory(request) {
    const link = byId('delivery-history-link');
    const reports = byId('delivery-reports');
    link.onclick = async (event) => {
      event.preventDefault();
      reports.textContent = 'Loading delivery history…';
      byId('delivery-history').showModal();
      const report = await request(link.getAttribute('href')).catch(() => null);
      if (!report?.deliveries) reports.textContent = 'Delivery history unavailable. Selection evidence unknown.';
      else if (!report.deliveries.length) reports.textContent = 'No saved deliveries. Selection evidence unknown.';
      else reports.replaceChildren(...report.deliveries.map(deliveryReport));
    };
  }

  function monitorMerge(request) {
    const warning = byId('merge-warning');
    const heading = warning.querySelector('strong');
    const reasons = byId('merge-reasons');
    const link = byId('merge-report-link');
    const events = byId('merge-events');
    let pending;
    async function refresh() {
      if (document.hidden || serverControlUI.isWaitingForServer()) return;
      const token = (pending = {});
      const { warnings, attention = [] } = await request('/api/merge-diagnostics', {
        signal: AbortSignal.timeout(4500),
      }).catch(diagnosticsUnavailable);
      if (pending !== token) return;
      pending = null;
      showWarnings(warnings, attention);
    }
    function showWarnings(warnings, attention) {
      const label = warnings.length ? 'Merge safety warning' : 'Delivery needs attention';
      if (heading.textContent !== label) heading.textContent = label;
      const message = [...warnings, ...attention].join('\n');
      if (message !== reasons.textContent) reasons.textContent = message;
      warning.hidden = !message;
    }
    link.onclick = async (event) => {
      event.preventDefault();
      const message = reasons.textContent;
      events.textContent = message;
      byId('merge-report').showModal();
      const report = await request(link.getAttribute('href')).catch(() => null);
      events.textContent =
        message + '\n\n' + (report?.events ? JSON.stringify(report.events, null, 2) : 'History unavailable.');
    };
    void refresh();
    window.addEventListener('factory-connection-changed', () => {
      pending = null;
      warning.hidden = true;
      void refresh();
    });
    document.addEventListener('visibilitychange', refresh);
    setInterval(() => {
      if (!pending) void refresh();
    }, 5000);
  }

  window.createBossChatUI = ({ request, post }) => {
    monitorMerge(request);
    setupDeliveryHistory(request);
    showChats(request, post);
    const panel = byId('project-boss');
    const scroll = scrollAfterRender(panel);
    const log = byId('boss-messages');
    const error = byId('boss-read-error');
    let renderedMessages;
    const render = ({ status, targets, messages, run }) => {
      error.hidden = true;
      byId('boss-status').textContent = status === 'awake' ? 'Awake' : 'Sleeping';
      const previousHeight = panel.scrollHeight;
      const follow = !renderedMessages || previousHeight - panel.clientHeight - panel.scrollTop < 1;
      updateQueues(run, targets);
      const markup = messageMarkup(messages);
      if (markup !== renderedMessages) {
        window.timeyView.render(log, markup);
        renderedMessages = markup;
      }
      scroll(follow, previousHeight, messages);
    };
    const showError = (failure) => {
      error.hidden = false;
      error.textContent = failure.message;
    };
    const remove = (entry) =>
      post('boss-action', { ...entry, action: 'remove-issue', confirmed: true })
        .then(render)
        .catch(showError);
    const updateQueues = renderQueues(remove);
    let reading;
    const refresh = () =>
      (reading ??= request('/api/boss-chat')
        .then(render)
        .catch(showError)
        .finally(() => {
          reading = undefined;
        }));
    bindControls(request, post, render);
    setInterval(() => {
      if (!panel.hidden && !document.hidden) void refresh();
    }, 1500);
    return {
      setAdminVisible: loadManagedTargets(request),
      setVisible(visible) {
        if (panel.hidden === !visible) return;
        panel.hidden = !visible;
        byId('boss-chat-title').hidden = !visible;
        byId('boss-batches').hidden = !visible;
        if (visible) void refresh();
      },
    };
  };
})();
