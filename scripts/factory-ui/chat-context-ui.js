(() => {
  const number = new Intl.NumberFormat();
  const categories = [
    ['messages', 'Messages'],
    ['instructions', 'Instructions'],
    ['files', 'Files'],
    ['tools', 'Tool results'],
    ['summaries', 'Summaries'],
  ];

  function usedLabel(tokens, estimated) {
    if (tokens == null) return 'Tokens unavailable';
    return (estimated ? '≈' : '') + number.format(tokens) + ' tokens';
  }

  function shareLabel(tokens, limit) {
    if (!limit || tokens == null) return '—%';
    return number.format(Math.round((tokens / limit) * 100)) + '%';
  }

  function detail(label, content, key, expanded) {
    const node = document.createElement('details');
    node.dataset.contextKey = key;
    node.open = expanded.has(key);
    const summary = document.createElement('summary');
    summary.textContent = label;
    node.append(summary, content);
    return node;
  }

  function contextCategory(entries, category, label, expanded) {
    const contents = document.createElement('div');
    let total = 0;
    for (const [index, entry] of entries.entries()) {
      total += entry.tokens;
      const full = document.createElement('pre');
      full.textContent = entry.content;
      contents.append(
        detail(entry.label + ' · ≈' + number.format(entry.tokens) + ' tokens', full, category + index, expanded)
      );
    }
    const group = detail(label + ' · ≈' + number.format(total) + ' tokens', contents, category, expanded);
    group.dataset.contextCategory = category;
    return group;
  }

  function renderBreakdown(panel, snapshot) {
    const expanded = new Set([...panel.querySelectorAll('details[open]')].map((node) => node.dataset.contextKey));
    const note = document.createElement('p');
    note.textContent = snapshot.available
      ? 'Category counts are estimates. Provider totals can include additional overhead.'
      : 'The provider has not supplied an inspectable context.';
    panel.replaceChildren(note);
    if (!snapshot.available) return;
    for (const [category, label] of categories) {
      const entries = snapshot.entries.filter((entry) => entry.category === category);
      panel.append(contextCategory(entries, category, label, expanded));
    }
  }

  const emptySnapshot = { tokens: 0, limit: null, entries: [], available: true };
  const labels =
    '<button type="button" class="small-button" data-discuss-context aria-label="Context usage" aria-expanded="false"></button>' +
    '<div data-context-breakdown popover="auto" role="region" aria-label="Context breakdown"></div>';

  window.createChatContext = ({ anchor, load }) => {
    anchor.insertAdjacentHTML('afterend', labels);
    const button = anchor.nextElementSibling;
    const panel = button.nextElementSibling;
    let selected, version, inFlight;
    const opened = () => panel.matches(':popover-open');
    function showUsage(usage) {
      button.textContent = usedLabel(usage.tokens, usage.estimated) + ' · ' + shareLabel(usage.tokens, usage.limit);
      button.title = usage.limit ? 'Context usage' : 'Context limit unavailable';
    }
    showUsage(emptySnapshot);
    function receive(current, snapshot, details) {
      if (inFlight !== current) return;
      showUsage(snapshot);
      if (details) renderBreakdown(panel, snapshot);
    }
    function failed(current) {
      if (inFlight === current && opened()) panel.textContent = 'Context could not be loaded.';
    }
    function refresh(details) {
      const current = {};
      inFlight = current;
      const snapshot = selected ? load(selected, details) : Promise.resolve(emptySnapshot);
      void snapshot.then(
        (value) => receive(current, value, details),
        () => failed(current)
      );
    }
    button.addEventListener('click', () => {
      if (opened()) {
        panel.hidePopover();
        return;
      }
      const { left, top } = button.getBoundingClientRect();
      panel.style.insetInlineStart = Math.max(12, Math.min(left, window.innerWidth - 448)) + 'px';
      panel.style.insetBlockEnd = Math.max(12, window.innerHeight - top + 8) + 'px';
      panel.textContent = 'Loading context…';
      panel.showPopover({ source: button });
      refresh(true);
    });
    panel.addEventListener('toggle', () => button.setAttribute('aria-expanded', String(opened())));
    function select(id, usage) {
      selected = id;
      inFlight = null;
      if (opened()) panel.hidePopover();
      showUsage(usage ?? (id ? { tokens: null } : emptySnapshot));
    }
    function sync(usage) {
      if (usage) showUsage(usage);
      if (opened() || !usage) refresh(opened());
    }
    return (id, revision, usage) => {
      if (selected === id && version === revision) return;
      if (selected !== id) select(id, usage);
      version = revision;
      sync(usage);
    };
  };

  window.createChatReply = (draft, send) => {
    const drafts = new Map();
    let owner, reply;
    const inline = window.createInlinePrompt(draft, () => reply);
    function suggestionId() {
      return draft.value ? undefined : reply.at;
    }
    draft.form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if ([!owner, draft.disabled, draft.form.querySelector('[type=submit]').disabled].some(Boolean)) return;
      const message = inline.text();
      if (!message.trim()) return;
      const id = owner;
      const value = draft.value;
      if (!(await send(id, message, suggestionId()))) return;
      clearSentDraft(id, value);
    });
    function clearSentDraft(id, value) {
      if (id !== owner) {
        if (drafts.get(id) === value) drafts.delete(id);
        return;
      }
      if (draft.value === value) draft.value = '';
      inline.render();
    }
    return (id, message) => {
      if (owner !== id) {
        if (owner) drafts.set(owner, draft.value);
        owner = id;
        draft.value = drafts.get(id) || '';
      }
      reply = message;
      inline.render();
    };
  };

  window.createChatContextControls = ({ form, draft, prefix, selected, load }) => {
    const tools = document.createElement('div');
    tools.className = 'discuss-toolbar';
    const template = document.getElementById('shared-discuss-template');
    const mic = template.content.querySelector('.discuss-dictation-control').cloneNode(true);
    const button = mic.querySelector('button');
    const tooltip = mic.querySelector('[role=tooltip]');
    button.id = prefix + '-mic';
    tooltip.id = prefix + '-mic-tooltip';
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    const submit = form.querySelector('button[type=submit]');
    submit.before(tools);
    tools.append(mic, status);
    window.createChatDictation({
      button,
      tooltip,
      draft,
      status,
      getConversationId: selected,
      changed: () => draft.dispatchEvent(new Event('input', { bubbles: true })),
      submit: () => form.requestSubmit(),
    });
    return { button, submit, update: window.createChatContext({ anchor: mic, load }) };
  };
})();
