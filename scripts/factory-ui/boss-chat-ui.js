(() => {
  'use strict';
  const byId = (id) => document.getElementById(id);
  const icons = {
    project: 'chat_project.png',
    boss: 'chat_king.png',
    issue: 'chat_issue.png',
    night: 'chat_night-run.png',
    note: 'icon_chat_notepad.png',
  };

  function chatLink({ kind, id, owner, title }) {
    const url = new URL(location.pathname, location.href);
    const routes = {
      project: { projectTab: 'discuss', conversation: 'project-discussion' },
      boss: { projectTab: 'boss' },
      issue: { issue: owner, chat: 'issue' },
      night: { projectTab: 'night', run: owner, nightChat: id },
      note: { projectTab: 'discuss', conversation: id },
    };
    url.search = new URLSearchParams(routes[kind]);
    const link = document.createElement('a');
    const icon = document.createElement('img');
    icon.src = '/assets/chat-icons/' + icons[kind];
    icon.alt = '';
    icon.width = icon.height = 20;
    link.href = url.href;
    link.append(icon, title);
    return link;
  }

  function showChats(request) {
    const nav = byId('sidebar-chat-list');
    const pinned = [
      { kind: 'project', title: 'Project Discussion' },
      { kind: 'boss', title: 'The Boss' },
    ];
    let signature;
    const render = (chats) => {
      const next = JSON.stringify(chats);
      if (next === signature) return;
      signature = next;
      nav.replaceChildren(...[...pinned, ...chats].map(chatLink));
    };
    render([]);
    const refresh = () => {
      if (!document.hidden)
        request('/api/chat-index')
          .then(render)
          .catch(() => {});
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
    refresh();
    setInterval(refresh, 5000);
  }

  function renderTargets(targets) {
    const container = byId('boss-targets');
    const rows = targets.map(({ repository, branch, active, queue, handoff, cutoff, hold, batches = [] }) => {
      const p = document.createElement('p');
      p.textContent =
        repository + ' / ' + branch + ' · ' + (active.length ? 'Delivery in progress' : 'Delivery slot open');
      const list = document.createElement('ul');
      for (const entry of queue) {
        const item = document.createElement('li');
        const link = document.createElement('a');
        link.href = '/?issue=' + encodeURIComponent(entry.issue);
        link.textContent = entry.issue;
        item.append(link, ' · ' + entry.state);
        list.append(item);
      }
      const section = document.createElement('section');
      section.append(p, list);
      if (batches.length) section.append(renderBatches(batches));
      appendTargetDetails(section, { handoff, cutoff, hold });
      return section;
    });
    container.replaceChildren(...rows);
  }

  function renderBatches(batches) {
    const list = document.createElement('ul');
    list.append(...[...batches].reverse().map(batchRow));
    const operation = new URL(location.href).searchParams.get('operation');
    const selected = [...list.children].find(({ id }) => id === operation);
    if (selected) requestAnimationFrame(() => selected.scrollIntoView({ block: 'nearest' }));
    return list;
  }

  function batchRow(batch) {
    const row = document.createElement('li');
    row.id = 'boss-batch-' + batch.issue;
    const title = 'Batch ' + batch.id.slice(0, 8);
    const status = batch.delivery ? 'Delivered' : batch.sealedAt ? 'Sealed' : 'Integrating';
    row.append(batchTitle(batch, title), ' · ' + status);
    return row;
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

  function renderMessages(messages) {
    const escape = window.timeyEscapeHTML;
    const markup = messages
      .map(({ id, type, message, outcome }) => {
        const question = window.chatMessageMarkup({
          id: message.id,
          user: message.role === 'user',
          label: message.identity.name,
          icon: message.identity.icon,
          content: window.timeyChatMarkdown(message.text),
        });
        if (!outcome || type === 'delivery-outcome') return question;
        const confirmation = window.chatMessageMarkup({
          id,
          label: 'The Boss',
          icon: icons.boss,
          content: escape(outcome.summary),
        });
        return `<section id="${escape(id)}">${question}${confirmation}</section>`;
      })
      .join('');
    window.timeyView.render(byId('boss-messages'), markup, 'boss-messages');
    const operation = new URL(location.href).searchParams.get('operation');
    if (operation && !renderMessages.scrolled) {
      const entry = byId(operation);
      if (entry) {
        entry.scrollIntoView({ block: 'nearest' });
        renderMessages.scrolled = true;
      }
    }
  }

  async function controlInput(request, form, action) {
    const fields = Object.fromEntries(new FormData(form).entries());
    const id = crypto.randomUUID();
    const confirmed = true;
    for (const key of ['fullSuite', 'branchAssignments', 'automaticCleanup']) fields[key] = form.elements[key].checked;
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
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const button = event.submitter;
      button.disabled = true;
      error.hidden = true;
      status.textContent = '';
      try {
        const input = await controlInput(request, form, button.value);
        render(await post('boss-action', input));
        status.textContent = button.value === 'schedule-asset' ? 'Cleanup scheduled.' : 'Coordination saved.';
      } catch (failure) {
        error.hidden = false;
        error.textContent = failure.message;
      } finally {
        button.disabled = false;
      }
    });
  }

  window.createBossChatUI = ({ request, post }) => {
    showChats(request);
    const panel = byId('project-boss');
    const error = byId('boss-read-error');
    const render = ({ status, targets, messages }) => {
      error.hidden = true;
      byId('boss-status').textContent = status === 'awake' ? 'Awake' : 'Sleeping';
      renderTargets(targets);
      renderMessages(messages);
    };
    const showError = (failure) => {
      error.hidden = false;
      error.textContent = failure.message;
    };
    const refresh = () => request('/api/boss-chat').then(render).catch(showError);
    bindControls(request, post, render);
    setInterval(() => {
      if (!panel.hidden && !document.hidden) void refresh();
    }, 1500);
    return {
      setVisible(visible) {
        if (panel.hidden === !visible) return;
        panel.hidden = !visible;
        if (visible) void refresh();
      },
    };
  };
})();
