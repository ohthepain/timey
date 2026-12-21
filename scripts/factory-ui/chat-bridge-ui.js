(() => {
  const files = (attachments = []) => attachments.map(({ id, name, mime }) => ({ id, name, mime }));
  const messages = (entries) =>
    entries.map(({ id, role, text, body, status, attachments }) => ({
      id,
      role,
      text: text || body || '',
      status,
      attachments: files(attachments),
    }));

  function verifySelection(selected, expected, created) {
    if (!selected || (!created && selected.id !== expected)) throw Error('The connected conversation is unavailable.');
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
      draft: () => action({ action: 'draft', draft: { text: payload.text, attachments: payload.attachments } }),
      mode: () => action({ action: 'mode', mode: payload.mode }),
      send: () => {
        if (typeof payload.clientId !== 'string' || !payload.clientId) throw Error('Missing submission ID.');
        return action({
          action: 'send',
          clientId: payload.clientId,
          text: payload.text,
          attachments: payload.attachments,
        });
      },
    };
    if (!Object.hasOwn(operations, operation)) throw Error('Unknown connected chat operation.');
    const { selected, conversations } = await operations[operation]();
    verifySelection(selected, operation === 'select' ? payload.id : conversationId, operation === 'create');
    return chatView(selected, conversations);
  };

  function chatView(selected, conversations) {
    return {
      id: selected.id,
      title: selected.title,
      conversations: conversations.map(({ id, title }) => ({ id, title })),
      mode: selected.mode || 'Chat',
      status: selected.status,
      draft: { text: selected.draft.text, attachments: files(selected.draft.attachments) },
      messages: messages(selected.messages),
      queue: messages(selected.queue),
    };
  }
})();
