import { applyMarkdownEdit } from './markdown-draft-edit.mjs';

const templates = {
  flow: '---\nname: New Flow\nissueTypes: [feature]\nblocks:\n  - id: request\n    block: request\n---\n',
  skill: '---\nname: my-skill\ndescription: Describe when to use this skill.\n---\n\n# Instructions\n',
  prompt: '# Goal\n\n# Inputs\n\n# Requirements\n\n# Expected output\n',
  markdown: '# Title\n',
};

const fileKinds = [
  ['skill', /(?:^|\/)SKILL\.md$/i],
  ['flow', /^(?:user\/flow|system-flow)\/definitions\/[^/]+\.md$/i],
  ['prompt', /(?:^|\/)(?:prompts?|flow|chat|system-flow)(?:\/|\.md$)/i],
];

function fileKind({ root, path }) {
  return fileKinds.find(([, pattern]) => pattern.test(root + '/' + path))?.[0] ?? 'markdown';
}

function blockDetails({ block, skill, suggested, after }) {
  const choice = skill === null ? 'No skill' : skill;
  return [block, choice, suggested && 'Suggested', after.length && 'After ' + after.join(', ')]
    .filter(Boolean)
    .join(' · ');
}

function previewBlock(block) {
  const card = document.createElement('li');
  const heading = document.createElement('strong');
  heading.textContent = block.id;
  const details = document.createElement('span');
  details.textContent = blockDetails(block);
  card.append(heading, details);
  return card;
}

function previewLane(nodes, lane) {
  const column = document.createElement('ol');
  column.setAttribute('aria-label', 'Lane ' + (lane + 1));
  column.append(...nodes.map(previewBlock));
  return column;
}

function renderFlow(target, { name, blocks }) {
  const title = document.createElement('h2');
  title.textContent = name;
  const graph = document.createElement('div');
  graph.dataset.markdownFlowGraph = '';
  for (const [lane, nodes] of Object.entries(Object.groupBy(blocks, (block) => block.lane)))
    graph.append(previewLane(nodes, Number(lane)));
  target.replaceChildren(title, graph);
}

function dirty(session) {
  return session.created || session.text !== session.saved;
}

function draftHistory() {
  return { sent: new Set(), handled: new Set(), conflicts: new Map() };
}

function newSession(location, file, { created = false, kind = 'none' }, previous) {
  return {
    ...draftHistory(),
    ...previous,
    location,
    name: file.name ?? location.path.split('/').at(-1),
    text: file.text,
    saved: file.text,
    writable: file.writable,
    revision: file.revision,
    created,
    kind: kind === 'none' ? fileKind(location) : kind,
    template: kind,
  };
}

function skillPath(location) {
  return location.root === 'user' && /^skills\/[\w-]+\/SKILL\.md$/.test(location.path);
}

function missingSkillFields(text) {
  const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] ?? '';
  return !['name', 'description'].every((field) => new RegExp('^' + field + ': *\\S', 'm').test(frontmatter));
}

function addConflict(log, id, proposed) {
  if (log.querySelector('[data-markdown-conflict="' + CSS.escape(id) + '"]')) return;
  const conflict = document.createElement('details');
  conflict.dataset.markdownConflict = id;
  const summary = document.createElement('summary');
  summary.textContent = 'Draft changed during the reply. View proposed text';
  const text = document.createElement('pre');
  text.textContent = proposed;
  conflict.append(summary, text);
  log.append(conflict);
}

function pendingEdit(session, reply) {
  return (
    reply.status === 'completed' &&
    session.sent.has(reply.replyTo) &&
    !session.handled.has(reply.id) &&
    typeof reply.markdownEdit === 'string'
  );
}

function mountMarkdownChat({ host, session, request, post, draft, onSession }) {
  const scope = session.location;
  const ui = window.createProjectDiscussUI({
    rootId: host.id,
    idPrefix: 'markdown-chat-',
    fixedConversation: true,
    draftKey: () => session.key,
    request: (url) =>
      url.split('?')[0] === '/api/project-discuss'
        ? request('/api/markdown-discuss?' + new URLSearchParams(scope))
        : request(url),
    post: (_route, input) => {
      const sending = ['send', 'edit-queued'].includes(input.action);
      if (sending) session.sent.add(input.clientId || input.messageId);
      return post('markdown-discuss-action', {
        ...input,
        ...scope,
        ...(sending && { markdownDraft: draft() }),
      });
    },
    onSession,
  });
  const composer = host.querySelector('textarea');
  composer.setAttribute('aria-label', 'Message about ' + session.name);
  return ui;
}

function markWorkspaceBackground(root) {
  for (const sibling of root.parentElement.children) {
    if (sibling !== root) sibling.dataset.markdownBackground = '';
  }
}

function clickChatPrompt(button) {
  const form = document.getElementById('markdown-chat-discuss-form');
  const composer = document.getElementById('markdown-chat-discuss-draft');
  const empty = !composer.value.trim();
  if (empty) composer.value = button.dataset.markdownPrompt;
  else composer.setRangeText(button.dataset.markdownPrompt, composer.selectionStart, composer.selectionEnd, 'end');
  composer.dispatchEvent(new Event('input'));
  composer.focus();
  if (empty) form.requestSubmit();
}

function bindHeightResize(handle, target) {
  const minimum = Number(handle.getAttribute('aria-valuemin'));
  const maximum = Number(handle.getAttribute('aria-valuemax'));
  let preferredHeight;
  let drag;

  const height = () => Math.round(target().getBoundingClientRect().height);
  const announceHeight = () => handle.setAttribute('aria-valuenow', String(height()));
  function applyHeight() {
    Object.assign(target().style, { height: preferredHeight + 'px', flexGrow: '0' });
    announceHeight();
  }
  function resize(value) {
    preferredHeight = Math.max(minimum, Math.min(maximum, Math.round(value)));
    applyHeight();
  }

  handle.addEventListener('focus', announceHeight);
  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    handle.focus({ preventScroll: true });
    handle.setPointerCapture(event.pointerId);
    drag = { start: event.clientY, height: height() };
  });
  handle.addEventListener('pointermove', (event) => {
    if (handle.hasPointerCapture(event.pointerId)) resize(drag.height + event.clientY - drag.start);
  });
  handle.addEventListener('keydown', (event) => {
    const current = height();
    const sizes = { ArrowUp: current - 20, ArrowDown: current + 20, Home: minimum, End: maximum };
    if (!Object.hasOwn(sizes, event.key)) return;
    event.preventDefault();
    resize(sizes[event.key]);
  });
  return () => {
    if (preferredHeight !== undefined) applyHeight();
  };
}

export function createMarkdownEditor({ request, post, onError }) {
  const root = document.getElementById('markdown-editor');
  const app = document.getElementById('app');
  markWorkspaceBackground(root);
  const field = document.getElementById('markdown-source');
  const template = document.getElementById('markdown-template');
  const insert = document.getElementById('markdown-insert-template');
  const title = document.getElementById('markdown-title');
  const fileMenu = document.getElementById('markdown-file-menu');
  const fileActions = new Map(
    [...fileMenu.querySelectorAll('[data-markdown-file-action]')].map((button) => [
      button.dataset.markdownFileAction,
      button,
    ])
  );
  const save = document.getElementById('markdown-save');
  const status = document.getElementById('markdown-status');
  const preview = document.getElementById('markdown-preview');
  const flowPreview = document.getElementById('markdown-flow-preview');
  const previewToggle = document.getElementById('markdown-preview-toggle');
  const graphButton = document.getElementById('markdown-preview-flow');
  const chatGraphButton = document.getElementById('markdown-chat-preview-flow');
  const chatToggle = document.getElementById('markdown-chat-toggle');
  const chatPanel = document.getElementById('markdown-chat-panel');
  const chatPrompts = document.getElementById('markdown-chat-prompts');
  const chatResizer = document.getElementById('markdown-chat-resizer');
  const sourceResizer = document.getElementById('markdown-source-resizer');
  const promptButtons = [...chatPrompts.querySelectorAll('[data-markdown-prompt]')];
  const chatDraft = () => document.getElementById('markdown-chat-discuss-draft');
  const restoreChatHeight = bindHeightResize(chatResizer, chatDraft);
  bindHeightResize(sourceResizer, () => field);
  const copy = document.getElementById('markdown-copy');
  const install = document.getElementById('markdown-install');
  const drafts = new Map();
  let current;
  let chat;
  let chatSequence = 0;
  let sequence = 0;
  let timer;

  const keyFor = (location) => JSON.stringify([location.root, location.path, location.issue, location.artifact]);
  const kind = () => (template.value === 'none' ? current.kind : template.value);
  const action = (input) => post('sidebar-files-action', input);
  const labelStatus = (message) => {
    status.textContent = message;
  };
  const chatInput = () => ({
    text: current.text,
    kind: kind(),
    start: field.selectionStart,
    end: field.selectionEnd,
    writable: current.writable,
  });

  function hideChat() {
    chatSequence++;
    chat?.setVisible(false);
    chat?.destroy();
    chat = null;
    const host = document.getElementById('markdown-chat');
    chatPrompts.hidden = chatResizer.hidden = true;
    chatPanel.append(chatPrompts, chatResizer);
    host.replaceWith(host.cloneNode(false));
    chatPanel.hidden = true;
    setPromptButtonsDisabled(true);
    chatToggle.setAttribute('aria-expanded', 'false');
  }

  function close(saveFlow = false) {
    sequence++;
    clearTimeout(timer);
    if (!current) return;
    hideChat();
    const session = current;
    current = null;
    root.hidden = true;
    delete app.dataset.markdownOpen;
    if (session.finish) {
      delete root.parentElement.dataset.flowDiscuss;
      session.placeholder.replaceWith(root);
      session.finish(session.text, saveFlow === true);
    }
  }

  function display(session) {
    close();
    current = session;
    title.textContent = session.name;
    title.title = session.location.path;
    fileMenu.open = false;
    updateFileActions();
    template.value = session.template;
    field.value = session.text;
    field.readOnly = !session.writable;
    save.hidden = !session.writable;
    save.disabled = false;
    copy.hidden = !session.location.root?.startsWith('system-');
    install.hidden = session.created || !skillPath(session.location);
    root.hidden = false;
    app.dataset.markdownOpen = '';
    setView('source');
    renderControls();
    field.focus();
  }

  function renderControls() {
    insert.disabled = !current.writable || template.value === 'none';
    graphButton.hidden = chatGraphButton.hidden = kind() !== 'flow';
    labelStatus(draftStatus(current));
    validate();
  }

  function draftStatus(session) {
    if (dirty(session)) return 'Unsaved draft';
    return session.writable ? '' : 'Read-only';
  }

  function loadDraft(location, file, options = {}) {
    const key = keyFor(location);
    const previous = drafts.get(key);
    const session = previous && dirty(previous) ? previous : newSession(location, file, options, previous);
    session.key = key;
    drafts.set(key, session);
    display(session);
  }

  const readFile = (location) => request('/api/sidebar-file?' + new URLSearchParams(location));

  async function open(location, read = readFile) {
    const token = ++sequence;
    try {
      const result = await read(location);
      if (token === sequence) loadDraft(location, result);
    } catch (error) {
      if (token === sequence) onError(error.message);
    }
  }

  function discussFlow(path, text, finish) {
    const location = { root: 'user', path };
    const session = newSession(location, { text, writable: true }, {});
    display(session);
    session.key = keyFor(location);
    session.finish = finish;
    session.placeholder = document.createComment('Markdown editor');
    root.before(session.placeholder);
    document.getElementById('project-settings-view').append(root);
    root.parentElement.dataset.flowDiscuss = '';
    field.focus();
    void toggleChat();
  }

  function create(location, text, kind) {
    loadDraft(location, { text, writable: true }, { created: true, kind });
  }

  function renderMarkdown() {
    if (!preview.hidden) preview.innerHTML = window.markdownit({ html: false, linkify: true }).render(current.text);
  }

  function updateText(text) {
    current.text = text;
    field.value = text;
    if (!flowPreview.hidden) setView('source');
    renderControls();
    renderMarkdown();
  }

  const validation = document.getElementById('markdown-validation');

  async function validateFlow(session, text) {
    try {
      await action({ action: 'preview-flow', text });
    } catch (error) {
      if (sameFlow(session, text)) validation.textContent = error.message;
    }
  }

  function sameFlow(session, text) {
    return session === current && text === session.text && kind() === 'flow';
  }

  function validate() {
    clearTimeout(timer);
    const session = current;
    const { text } = session;
    validation.textContent = '';
    if (kind() === 'skill' && missingSkillFields(text))
      validation.textContent = 'A skill needs a name and a description in its YAML frontmatter.';
    if (kind() === 'flow') timer = setTimeout(() => void validateFlow(session, text), 350);
  }

  async function showFlow() {
    const session = current;
    const text = session.text;
    graphButton.disabled = chatGraphButton.disabled = true;
    try {
      const graph = await action({ action: 'preview-flow', text });
      if (!sameFlow(session, text)) return;
      renderFlow(flowPreview, graph);
      setView('flow');
    } catch (error) {
      reportError(session, error);
    } finally {
      graphButton.disabled = chatGraphButton.disabled = false;
    }
  }

  function applyReply(session, reply, basis) {
    if (!basis) return;
    session.handled.add(reply.id);
    const merged = applyMarkdownEdit(session.text, basis, reply.markdownEdit);
    if (merged === null) session.conflicts.set(reply.id, reply.markdownEdit);
    else {
      updateText(merged);
      labelStatus('Chat edited the draft');
    }
  }

  function receiveEdits(session, conversation, log) {
    if (current !== session || !conversation) return;
    const pending = conversation.messages.filter((entry) => pendingEdit(session, entry));
    pending.forEach((reply) => {
      const basis = conversation.messages.find(({ id }) => id === reply.replyTo)?.markdownDraft;
      applyReply(session, reply, basis);
    });
    session.conflicts.forEach((proposed, id) => addConflict(log, id, proposed));
  }

  function setPromptButtonsDisabled(disabled) {
    for (const button of promptButtons) button.disabled = disabled;
  }

  function placeComposerControls() {
    const draft = chatDraft();
    const form = draft.form;
    draft.dataset.markdownResizable = '';
    draft.closest('.discuss-draft-wrap').before(chatPrompts);
    form.append(chatResizer);
    chatPrompts.hidden = chatResizer.hidden = false;
    restoreChatHeight();
  }

  async function showChat(session, token) {
    await post('markdown-discuss-action', { ...session.location, action: 'create' });
    if (token !== chatSequence) return;
    chat = mountMarkdownChat({
      host: document.getElementById('markdown-chat'),
      session,
      request,
      post,
      draft: chatInput,
      onSession: (conversation, log) => receiveEdits(session, conversation, log),
    });
    placeComposerControls();
    await chat.setVisible(true);
    if (token === chatSequence) setPromptButtonsDisabled(false);
  }

  function showChatError(token, message) {
    if (token === chatSequence) document.getElementById('markdown-chat-error').textContent = message;
  }

  function toggleChat() {
    if (!chatPanel.hidden) return hideChat();
    chatPanel.hidden = false;
    chatToggle.setAttribute('aria-expanded', 'true');
    const token = ++chatSequence;
    showChatError(token, '');
    return showChat(current, token).catch((error) => showChatError(token, error.message));
  }

  function reportError(session, error) {
    if (current === session) labelStatus(error.message);
  }

  function savedDraft(session, text, file) {
    Object.assign(session, { saved: text, revision: file.revision, created: false });
    window.dispatchEvent(new CustomEvent('factory-markdown-saved', { detail: session.location }));
    if (current !== session) return;
    renderControls();
    if (session.text === text) labelStatus('Saved');
    updateFileActions();
    install.hidden = !skillPath(session.location);
  }

  async function saveDraft() {
    const session = current;
    if (session.finish) return close(true);
    const { text, revision, created } = session;
    save.disabled = true;
    try {
      const file = await action({ ...session.location, action: 'save', create: created, text, revision });
      savedDraft(session, text, file);
    } catch (error) {
      reportError(session, error);
    } finally {
      if (current === session) save.disabled = false;
    }
  }

  function hiddenFlowFile(sidebar) {
    if (!sidebar) return false;
    return sidebar.root === 'system-flow' || (sidebar.root === 'user' && sidebar.path.startsWith('flow/'));
  }

  function updateFileActions() {
    const location = current.fileLocation;
    fileActions.get('copy').disabled = !location;
    const unavailable = !location || current.created;
    fileActions.get('finder').disabled = unavailable;
    const hidden = hiddenFlowFile(location?.sidebar);
    fileActions.get('project').disabled = unavailable || hidden;
  }

  async function loadFileLocation(session) {
    try {
      session.fileLocation = await request('/api/markdown-file-location?' + new URLSearchParams(session.location));
      if (current === session) updateFileActions();
    } catch (error) {
      reportError(session, error);
    }
  }

  async function copyFilePath(session) {
    await navigator.clipboard.writeText(session.fileLocation.absolutePath);
    if (current === session) labelStatus('Path copied');
  }

  function revealInProject(session) {
    const { sidebar, issueId } = session.fileLocation;
    if (sidebar) {
      window.dispatchEvent(new CustomEvent('factory-reveal-markdown', { detail: sidebar }));
      return;
    }
    if (issueId) close();
  }

  const fileOperations = {
    copy: copyFilePath,
    finder: (session) => action({ ...session.location, action: 'reveal-markdown' }),
    project: revealInProject,
  };

  async function runFileAction(name) {
    const session = current;
    fileMenu.open = false;
    try {
      await fileOperations[name](session);
    } catch (error) {
      reportError(session, error);
    }
  }

  fileMenu.addEventListener('toggle', () => {
    if (fileMenu.open && current) void loadFileLocation(current);
  });
  for (const [name, button] of fileActions) button.addEventListener('click', () => void runFileAction(name));

  function saveShortcut(event) {
    return event.key.toLowerCase() === 's' && (event.metaKey || event.ctrlKey);
  }

  field.addEventListener('input', () => {
    current.text = field.value;
    renderControls();
  });
  field.addEventListener('keydown', (event) => {
    if (!saveShortcut(event) || save.hidden) return;
    event.preventDefault();
    if (!save.disabled) void saveDraft();
  });
  template.addEventListener('change', () => {
    current.template = template.value;
    renderControls();
  });
  insert.addEventListener('click', () => {
    const value = templates[template.value];
    if (!value) return;
    field.setRangeText(value, field.selectionStart, field.selectionEnd, 'end');
    updateText(field.value);
    field.focus();
  });
  function setView(view) {
    const source = view === 'source';
    field.hidden = sourceResizer.hidden = !source;
    preview.hidden = view !== 'markdown';
    flowPreview.hidden = view !== 'flow';
    previewToggle.textContent = source ? 'Rendered Markdown' : 'Edit source';
    previewToggle.setAttribute('aria-pressed', String(!source));
  }
  previewToggle.addEventListener('click', () => {
    setView(field.hidden ? 'source' : 'markdown');
    renderMarkdown();
  });
  for (const button of [graphButton, chatGraphButton]) button.addEventListener('click', () => void showFlow());
  chatToggle.addEventListener('click', () => void toggleChat());
  document.getElementById('markdown-chat-close').addEventListener('click', () => {
    hideChat();
    chatToggle.focus();
  });
  save.addEventListener('click', () => void saveDraft());
  document.getElementById('markdown-close').addEventListener('click', close);
  copy.addEventListener('click', () => {
    const { location, text } = current;
    const prefix = location.root === 'system-flow' ? 'flow/' : 'skills/';
    const destination = window.prompt('Path inside user/', prefix + location.path.replace(/\.md$/i, '-copy.md'));
    if (destination?.trim()) create({ root: 'user', path: destination.trim() }, text, fileKind(location));
  });
  install.addEventListener('click', async () => {
    const session = current;
    try {
      await action({ action: 'install-skill', ...session.location });
      if (current === session) labelStatus('Project skill installed');
    } catch (error) {
      if (current === session) labelStatus(error.message);
    }
  });
  promptButtons.forEach((button) => button.addEventListener('click', () => clickChatPrompt(button)));

  return { open, create, close, discussFlow, flowTemplate: templates.flow };
}
