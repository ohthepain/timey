(() => {
  const files = (attachments = []) => attachments.map(({ id, name, mime }) => ({ id, name, mime }));
  const messages = (entries) =>
    entries.map(({ id, role, text, body, status, error, createdAt, attachments }) => ({
      id,
      role,
      text: text || body || '',
      status,
      error: status === 'failed' ? error : undefined,
      createdAt,
      attachments: files(attachments),
    }));

  function verifySelection(selected, expected, created) {
    if (!selected || (!created && selected.id !== expected)) throw Error('The connected conversation is unavailable.');
  }

  function forked(operation, payload) {
    return operation === 'create' || (operation === 'design' && ['duplicate', 'branch'].includes(payload.command));
  }
  window.timeyChatBridge = async (request, post, conversationId, operation, payload = {}) => {
    if (!conversationId) throw Error('Select a project conversation.');
    const action = (fields) => post('project-discuss-action', { conversationId, ...fields });
    const read = (id) => request('/api/project-discuss?conversation=' + encodeURIComponent(id));
    const operations = {
      select: async () => {
        const { conversations } = await read(conversationId);
        if (!conversations.some((item) => item.id === payload.id)) throw Error('Choose an open project conversation.');
        return read(payload.id);
      },
      create: () => {
        if (typeof payload.clientId !== 'string' || !payload.clientId)
          throw Error('Missing new conversation request ID.');
        return action({ action: 'create', requestId: payload.clientId });
      },
      view: () => read(conversationId),
      design: () => action({ ...payload, conversationId, action: 'design' }),
      draft: () => action({ action: 'draft', draft: { text: payload.text, attachments: payload.attachments } }),
      mode: () => action({ action: 'mode', mode: payload.mode }),
      send: () => {
        if (typeof payload.clientId !== 'string' || !payload.clientId) throw Error('Missing submission ID.');
        return action({
          action: 'send',
          clientId: payload.clientId,
          text: payload.text,
          suggestionId: payload.suggestionId,
          source: payload.source,
          ids: payload.ids,
          attachments: payload.attachments,
        });
      },
    };
    if (!Object.hasOwn(operations, operation)) throw Error('Unknown connected chat operation.');
    const { selected, conversations } = await operations[operation]();
    verifySelection(selected, operation === 'select' ? payload.id : conversationId, forked(operation, payload));
    return chatView(selected, conversations);
  };

  function runningStatus({ progress, text }) {
    if (!progress) return text ? 'Working' : 'Thinking…';
    return progressStatus(progress);
  }

  function progressStatus(progress) {
    const { label, milestones, commands } = progress;
    const milestone = milestones.at(-1);
    const detail = [progress.text, label === 'Working' ? '' : label, milestone?.text].find(Boolean);
    if (![commands.length, detail].some(Boolean)) return 'Thinking…';
    return ['Working', detail].filter(Boolean).join(' · ');
  }

  function responseStatus({ messages, status, approvals, queue, paused }) {
    if (status === 'interrupted') return 'Interrupted';
    if (approvals?.length) return 'Waiting for input';
    const reply = messages.findLast((entry) => entry.role === 'assistant');
    return turnStatus(reply, status, queue, paused);
  }

  function turnStatus(reply, status, queue, paused) {
    if (status === 'running') return runningStatus(reply);
    if (queue.length && !paused) return 'Thinking…';
    return replyStatus(reply, status);
  }

  function replyStatus(reply, status) {
    if (!reply) return status;
    const labels = {
      completed: reply.needsInput ? 'Waiting for input' : 'Reply complete',
      stopped: 'Cancelled',
      interrupted: 'Interrupted',
      failed: 'Failed',
    };
    return labels[reply.status] || status;
  }

  function inlineSuggestion(session) {
    const { approvals = [] } = session;
    const blocked = [
      session.status !== 'idle',
      session.queue.length,
      approvals.length,
      session.threadLock,
      session.flowLocked,
    ];
    if (blocked.some(Boolean)) return;
    const { role, status, suggestion } = session.messages.at(-1) ?? {};
    if ([role === 'assistant', status === 'completed'].every(Boolean)) return suggestion;
  }

  function chatView(selected, conversations) {
    return {
      id: selected.id,
      title: selected.title,
      conversations: conversations.map(({ id, title, readyDesign, gallery }) => ({ id, title, readyDesign, gallery })),
      ...(selected.design ? { design: selected.design } : {}),
      designSkills: selected.designSkills,
      guidelines: selected.guidelines,
      mode: selected.mode || 'Chat',
      status: selected.status,
      response: responseStatus(selected),
      suggestion: inlineSuggestion(selected),
      draft: { text: selected.draft.text, attachments: files(selected.draft.attachments) },
      messages: messages(selected.messages),
      queue: messages(selected.queue),
    };
  }
})();

window.bindFloatingChat = ({ request, post, discuss }) => {
  const settings = document.querySelector('.factory-preferences');
  if (!settings || window !== window.top) return;
  const key = 'floating-project-chat';
  const remember = (id) => window.timeyView.write(key, id);
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'small-button';
  button.textContent = 'Chat';
  button.title = 'Floating Factory chat';
  button.setAttribute('aria-label', button.title);
  button.setAttribute('aria-pressed', 'false');
  const status = document.createElement('small');
  status.setAttribute('role', 'status');
  status.hidden = true;
  settings.before(button, status);
  const host = document.createElement('div');
  host.dataset.factoryUi = '';
  document.body.append(host);
  let unmount;
  function disconnect() {
    unmount?.();
    unmount = undefined;
    button.setAttribute('aria-pressed', 'false');
    remember(null);
  }
  async function conversation() {
    const saved = window.timeyView.read(key) || discuss.composer.conversation().conversationId;
    const { selected, conversations } = await request('/api/project-discuss');
    if (conversations.some((item) => item.id === saved)) return saved;
    if (selected) return selected.id;
    const created = await post('project-discuss-action', { action: 'create', requestId: crypto.randomUUID() });
    return created.selected.id;
  }
  async function open() {
    button.disabled = true;
    status.hidden = true;
    try {
      const { mount } = await import(new URL('/floating-chat.js', location.origin).href);
      const initial = await conversation();
      unmount = mount(host, {
        initial,
        disconnect,
        remember,
        shortcut: window.FactoryHotkeys?.binding('dictateHot') ?? 'Alt+D',
        relay: (id, operation, payload) => window.timeyChatBridge(request, post, id, operation, payload),
      });
      remember(initial);
      button.setAttribute('aria-pressed', 'true');
    } catch (error) {
      status.textContent = 'Cannot open chat. Reload after restarting Factory. ' + error.message;
      status.hidden = false;
    } finally {
      button.disabled = false;
    }
  }
  button.onclick = () => (unmount ? disconnect() : open());
  if (window.timeyView.read(key)) void open();
};
