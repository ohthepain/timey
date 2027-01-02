(() => {
  'use strict';
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => entities[c]);
  const capitalize = (value) => String(value ?? '').replace(/^./, (character) => character.toUpperCase());
  const byId = (id) => document.getElementById(id);
  const running = (status) => ['running', 'starting', 'stopping', 'dispatching'].includes(status);
  const noteDeleteIcon =
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 4h12M6 4V2h4v2M4 4l.75 10h6.5L12 4M6.5 7v4m3-4v4"/></svg>';
  function safeLink(value) {
    try {
      const url = new URL(value, location.href);
      return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
    } catch {
      return '';
    }
  }
  function inline(value) {
    return escape(value)
      .replace(/\[([^\]]+)\]\(([^\s)]+)\)/g, (_, label, href) => {
        const url = safeLink(href.replaceAll('&amp;', '&'));
        return url ? `<a href="${escape(url)}" target="_blank" rel="noopener noreferrer">${label}</a>` : label;
      })
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  }
  function markdown(value) {
    if (window.markdownit) {
      const renderer = window.markdownit({ html: false, linkify: true, breaks: true });
      renderer.renderer.rules.fence = (tokens, index) =>
        `<div class="discuss-code"><button type="button" class="small-button" data-discuss-copy-code>Copy code</button><pre><code>${escape(tokens[index].content)}</code></pre></div>`;
      return renderer.render(String(value || ''));
    }
    return String(value || '')
      .split(/(```[\s\S]*?```)/g)
      .map((part) => {
        if (part.startsWith('```')) {
          const code = part.replace(/^```[^\n]*\n?/, '').replace(/```$/, '');
          return `<div class="discuss-code"><button type="button" class="small-button" data-discuss-copy-code>Copy code</button><pre><code>${escape(code)}</code></pre></div>`;
        }
        return part
          .split(/\n\s*\n/)
          .filter(Boolean)
          .map((paragraph) => {
            if (/^#{1,6} /.test(paragraph)) return `<h3>${inline(paragraph.replace(/^#+ /, ''))}</h3>`;
            if (/^[-*] /.test(paragraph))
              return `<ul>${paragraph
                .split('\n')
                .map((line) => `<li>${inline(line.replace(/^[-*] /, ''))}</li>`)
                .join('')}</ul>`;
            return `<p>${inline(paragraph).replaceAll('\n', '<br>')}</p>`;
          })
          .join('');
      })
      .join('');
  }
  window.timeyChatMarkdown = markdown;
  const localDrafts = new Map();

  function conversationFromUrl() {
    return new URL(location.href).searchParams.get('conversation');
  }

  function initialSelection(id, fixed) {
    return id || (fixed ? null : conversationFromUrl());
  }

  window.createInlinePrompt = (draft, latest, menuOpen = () => false) => {
    const node = draft.parentElement.querySelector('.discuss-suggestion');
    function suggestion() {
      if ([draft.value, draft.disabled].some(Boolean)) return '';
      const message = latest();
      if (message?.role === 'assistant') return message.suggestion;
      return '';
    }
    function render() {
      const prompt = suggestion();
      node.hidden = !prompt;
      if (node.textContent !== prompt) node.textContent = prompt;
    }
    function visiblePrompt() {
      if (node.hidden || !node.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return '';
      return node.textContent === suggestion() ? node.textContent : '';
    }
    function accept(event) {
      const prompt = visiblePrompt();
      if (!prompt) return;
      event.preventDefault();
      draft.value = prompt;
      draft.dispatchEvent(new Event('input', { bubbles: true }));
    }
    function send(event) {
      if (!text().trim()) return;
      event.preventDefault();
      if (!event.repeat) draft.form.requestSubmit();
    }
    function text() {
      return draft.value || visiblePrompt();
    }
    draft.addEventListener('input', render);
    draft.addEventListener('keydown', (event) => {
      if (event.defaultPrevented || event.isComposing || event.shiftKey || menuOpen()) return;
      if (event.key === 'Tab') accept(event);
      if (event.key === 'Enter') send(event);
    });
    return { render, text };
  };

  window.createProjectDiscussUI = (options) => {
    const { request, post, rootId, idPrefix, fixedConversation, draftKey, exactConversation, workspaceChat, dock } = {
      rootId: 'project-discuss',
      idPrefix: '',
      fixedConversation: false,
      draftKey: () => '',
      ...options,
    };
    const root = document.getElementById(rootId);
    root.innerHTML = document
      .getElementById('shared-discuss-template')
      .innerHTML.replaceAll('id="discuss-', 'id="' + idPrefix + 'discuss-');
    const elements = new Map([...root.querySelectorAll('[id]')].map((node) => [node.id, node]));
    const byId = (id) => elements.get(idPrefix + id);
    root.querySelector('.discuss-conversations').hidden = fixedConversation;
    const projectChat = rootId === 'project-discuss';
    const mode = byId('discuss-mode');
    mode.hidden = !projectChat;
    mode.closest('label').hidden = !projectChat;
    mode.addEventListener('change', () => void action('mode', { mode: mode.value }));
    const draft = byId('discuss-draft');
    const form = byId('discuss-form');
    const connectionLabel = document.createElement('small');
    form.prepend(connectionLabel);
    const log = byId('discuss-messages');
    const reopen = byId('discuss-reopen');
    const initialConversation = exactConversation || options.initialConversation;
    const updateContext = window.createChatContext({
      anchor: byId('discuss-mic').parentElement,
      load: (conversation, details) => request('/api/chat-context?' + new URLSearchParams({ conversation, details })),
    });

    function configureWorkspaceForm() {
      if (options.readOnly) {
        form.hidden = true;
        form.before(byId('discuss-error'));
        return;
      }
      if (workspaceChat) form.prepend(byId('discuss-error'), byId('discuss-status'), byId('discuss-voice-status'));
      if (!dock) return;
      reopen.addEventListener('click', () => {
        dock.changed(composer);
        draft.focus();
      });
      form.hidden = true;
    }

    const view = window.timeyView;
    const chatScroll = followChatScroll(log, view);
    let openingScroll = false;
    for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown'])
      log.addEventListener(
        event,
        () => {
          openingScroll = false;
        },
        { passive: true }
      );
    let draftSave = Promise.resolve();
    let settingsSave = Promise.resolve();
    let actionSave = Promise.resolve();
    let desiredSettings = null;
    let pendingActions = 0;
    let pendingResponses = 0;
    let submission = null;
    let creating = false;
    let draftRevision = 0;
    let visible = false,
      data = null,
      selectedId = initialSelection(initialConversation, fixedConversation),
      loading = null,
      pending = false,
      editId = null,
      attachments = [],
      timer;
    let available = !initialConversation;
    const session = () => data?.selected;
    const actionsLocked = () => options.readOnly || session()?.flowLocked;
    const canAct = () => available && !actionsLocked();
    const composerBusy = () => Boolean(pending || creating || submission);
    const noteTitle = () => (session()?.noteContext ? session().title : '');

    const canDeleteAndAdvance = () => Boolean(session()?.canDeleteAndAdvance);
    let setup = null;
    async function discoverSkills() {
      const query = new URLSearchParams({ model: byId('discuss-model').value });
      if (canDeleteAndAdvance()) query.set('conversation', selectedId);
      const value = await request('/api/project-discuss-skills?' + query);
      setup = value.setup;
      clarificationSelect.discovered(value.skills || value);
      return value.skills || value;
    }
    const clarificationSelect = window.createSkillSelect(byId('discuss-clarification'), {
      onChange: () => void saveSettings(),
      onSetup: setupSkills,
      onAdd: () => void action('open-skill-extension'),
    });
    const skillComposer = window.createSkillComposer(form, draft, discoverSkills);
    const settings = () => ({
      model: byId('discuss-model').value,
      effort: byId('discuss-effort').value,
      clarificationSkill: byId('discuss-clarification').value,
      skills: skillComposer.skills(),
    });
    function error(message) {
      view.text(byId('discuss-error'), message || '');
      byId('discuss-error').hidden = !message;
    }
    function localKey(id) {
      return 'timey-discuss-draft:' + location.host + ':' + draftKey() + ':' + id;
    }
    function readLocal(id) {
      if (localDrafts.has(localKey(id))) return localDrafts.get(localKey(id));
      try {
        return JSON.parse(localStorage.getItem(localKey(id)));
      } catch {
        return null;
      }
    }
    let draftDirty = false;
    function remember() {
      if (!selectedId || form.hidden) return;
      const value = { text: draft.value, attachments, skills: skillComposer.skills(), dirty: draftDirty };
      localDrafts.set(localKey(selectedId), value);
      try {
        localStorage.setItem(localKey(selectedId), JSON.stringify(value));
      } catch {
        /* A full browser store must not lose the in-memory draft. */
      }
    }
    function canSaveForm() {
      return available && !editId && !creating && !form.hidden;
    }
    function hasDraft(id, basis) {
      return !form.hidden && id === selectedId && basis === JSON.stringify({ text: draft.value, attachments });
    }
    function shouldSaveDraft() {
      return canSaveForm() && (!projectChat || draftDirty);
    }
    async function saveDraft() {
      const id = selectedId;
      if (!id || !shouldSaveDraft()) return;
      const snapshot = { text: draft.value, attachments: [...attachments] };
      const skills = skillComposer.skills();
      const basis = JSON.stringify(snapshot);
      remember();
      try {
        const previous = draftSave;
        draftSave = (async () => {
          await previous.catch(() => {});
          return post('project-discuss-action', {
            action: 'draft',
            conversationId: id,
            draft: { ...snapshot, skills },
          });
        })();
        const result = await draftSave;
        if (hasDraft(id, basis)) {
          draftDirty = false;
          attachments = result.selected?.draft?.attachments || attachments;
          remember();
          renderAttachments();
        }
      } catch (failure) {
        if (id === selectedId) error('Draft is kept in this browser. ' + failure.message);
      }
    }
    function changedDraft() {
      renderRecommendations();
      draftDirty = true;
      draftRevision++;
      remember();
      inlinePrompt.render();
      clearTimeout(timer);
      timer = setTimeout(() => void saveDraft(), 450);
    }
    function selectConversation(id) {
      if (id !== selectedId) {
        openingScroll = true;
        if (selectedId) view.write('discuss-note-navigation:' + selectedId, null);
      }
      selectedId = id;
    }
    function acceptConversation(id) {
      if (exactConversation && id !== exactConversation) throw Error('This pinned conversation is unavailable.');
      available = true;
    }

    function apply(value, restore = false) {
      acceptConversation(value.selected?.id);
      const oldId = selectedId;
      const hadNoteSkill = canDeleteAndAdvance();
      data = value;
      selectConversation(value.selected?.id || selectedId);
      if (oldId !== selectedId || hadNoteSkill !== canDeleteAndAdvance()) skillComposer.refresh();
      if (desiredSettings && value.selected?.id === selectedId)
        desiredSettings = { ...value.selected.settings, ...desiredSettings };
      if (restore || oldId !== selectedId) {
        if (oldId !== selectedId) desiredSettings = null;
        restoreConversationDraft(value.selected);
        editId = null;
      }
      reconcileQueuedEdit();
      renderSession();
      notifySession(value.selected);
    }
    function reconcileQueuedEdit() {
      if (!editId || session()?.queue?.some(({ id }) => id === editId)) return;
      editId = null;
      remember();
    }
    function notifySession(current) {
      options.onSession?.(current, log);
    }
    function pendingLocalDraft() {
      const local = readLocal(selectedId);
      draftDirty = Boolean(local && local.dirty !== false);
      return !projectChat || draftDirty ? local : null;
    }
    function restoreConversationDraft(current) {
      const {
        text,
        attachments: files,
        skills,
      } = {
        text: '',
        attachments: [],
        skills: current?.settings?.skills ?? [],
        ...current?.draft,
        ...pendingLocalDraft(),
      };
      draft.value = text;
      attachments = [...files];
      skillComposer.restore(skills);
    }
    function renderSession() {
      render();
      renderContext(session());
      openHistory();
      options.titleChanged?.(noteTitle());
      options.conversationChanged?.(session());
      notifyComposer();
    }
    const inputTarget = new URL(location.href).searchParams.get('input');
    function openHistory() {
      if (!openingScroll || !visible || !session()) return;
      openingScroll = false;
      focusInput();
    }
    function focusInput() {
      const key = CSS.escape(inputTarget);
      const target =
        inputTarget &&
        (byId('discuss-approvals').querySelector(`[data-view-key="${key}"]`) ||
          log.querySelector(`[data-discuss-message="${key}"]`));
      if (!target) return chatScroll.open();
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'center' });
    }
    function openNoteDiscussion(id) {
      const url = new URL(location.href);
      url.searchParams.set('conversation', id);
      location.assign(url);
    }
    function applyRefresh(result, restore) {
      const next = result.selected?.noteNavigation;
      if (next && next.messageId === view.read('discuss-note-navigation:' + selectedId)) {
        view.write('discuss-note-navigation:' + selectedId, null);
        openNoteDiscussion(next.id);
      } else apply(result, restore);
    }
    function canRefresh(restore) {
      return visible && !pending && (restore || !loading);
    }
    function isCurrentRead(token, requested) {
      return visible && token === loading && requested === selectedId;
    }
    function canReceiveDraft(token) {
      return projectChat && ![draftDirty, editId, submission].some(Boolean) && token.revision === draftRevision;
    }
    function changedServerDraft(next, previous) {
      return JSON.stringify(next?.draft) !== JSON.stringify(previous?.draft);
    }
    function receiveRemoteDraft(token, result, restore) {
      if (canReceiveDraft(token) && !restore && changedServerDraft(result.selected, session())) {
        restoreConversationDraft(result.selected);
      }
    }
    async function readConversation(token, requested, restore) {
      const query = requested ? '?conversation=' + encodeURIComponent(requested) : '';
      const result = await request('/api/project-discuss' + query);
      if (!isCurrentRead(token, requested)) return;
      receiveRemoteDraft(token, result, restore);
      applyRefresh(result, restore || !available);
      error('');
    }
    async function refresh(restore = false) {
      if (!canRefresh(restore)) return;
      const token = (loading = { revision: draftRevision });
      const requested = selectedId;
      try {
        await readConversation(token, requested, restore);
      } catch (failure) {
        if (isCurrentRead(token, requested)) readFailed(failure);
      } finally {
        if (loading === token) loading = null;
      }
    }
    function readFailed(failure) {
      if (exactConversation) available = false;
      error(failure.message);
      updateControls();
      notifyComposer();
    }
    async function saveSettings() {
      desiredSettings = settings();
      const snapshot = { ...desiredSettings, skills: [...desiredSettings.skills] };
      const id = selectedId;
      if (!id || !canSaveForm()) return;
      const previous = settingsSave;
      settingsSave = (async () => {
        await previous.catch(() => {});
        const result = await post('project-discuss-action', {
          action: 'settings',
          conversationId: id,
          settings: snapshot,
        });
        if (id !== selectedId) return;
        apply(result);
      })();
      try {
        await settingsSave;
      } catch (failure) {
        error(failure.message);
      }
    }
    function rememberNoteNavigation(name, { messageId, clientId = messageId }) {
      if (!session()?.noteContext || !['send', 'retry', 'edit-queued'].includes(name)) return;
      view.write('discuss-note-navigation:' + selectedId, clientId);
    }
    function action(name, fields = {}) {
      if (!canAct()) return Promise.resolve(null);
      rememberNoteNavigation(name, fields);
      if (name !== 'create') loading = null;
      return enqueueAction(name, fields);
    }
    async function enqueueAction(name, fields) {
      const requested = selectedId;
      const previous = actionSave;
      pendingActions++;
      const responseAction = ['send', 'retry', 'steer', 'resume', 'answer'].includes(name);
      if (responseAction) pendingResponses++;
      pending = true;
      updateControls();
      error('');
      actionSave = (async () => {
        await previous.catch(() => {});
        const result = await post('project-discuss-action', { action: name, conversationId: requested, ...fields });
        if (name === 'create' || selectedId === requested) apply(result);
        return result;
      })();
      try {
        return await actionSave;
      } catch (failure) {
        error(failure.message);
        return null;
      } finally {
        pendingActions--;
        if (responseAction) pendingResponses--;
        pending = pendingActions > 0;
        updateControls();
      }
    }
    function choices(id, entries, selected) {
      const node = byId(id);
      if (selected && !entries.some((entry) => entry.value === selected))
        entries = [...entries, { value: selected, label: selected + ' · unavailable', disabled: true }];
      const html = entries
        .map(
          ({ value, label, disabled }) =>
            `<option value="${escape(value)}"${disabled ? ' disabled' : ''}>${escape(label)}</option>`
        )
        .join('');
      if (node.innerHTML !== html) node.innerHTML = html;
      if (entries.some((entry) => entry.value === selected)) node.value = selected;
    }
    function attachmentImage(file, url) {
      if (file.url) return /^image\//.test(file.mime) ? url : '';
      if (!/^image\/(png|jpeg|gif|webp)$/.test(file.mime)) return '';
      return 'data:' + file.mime + ';base64,' + file.data;
    }
    function attachmentHtml(file, remove = false) {
      const url = safeLink(file.url || '');
      const imageUrl = attachmentImage(file, url);
      const image = imageUrl ? `<img src="${escape(imageUrl)}" alt="${escape(file.name)}">` : '';
      return `<span class="discuss-attachment">${image}${file.url ? `<a href="${escape(url)}" target="_blank" rel="noopener noreferrer">${escape(file.name)}</a>` : escape(file.name)}${remove ? `<button type="button" data-discuss-remove-file="${escape(file.id || file.name)}" aria-label="Remove ${escape(file.name)}">×</button>` : ''}</span>`;
    }
    function eventsHtml(events) {
      if (!events?.length) return '';
      return `<details class="discuss-tool-activity"><summary>Tool activity (${events.length})</summary>${events.map((event) => `<pre>${escape(event.text || event.message || event.summary || JSON.stringify(event))}</pre>`).join('')}</details>`;
    }
    function messageMetadata(message) {
      const model = message.settings?.model;
      return (message.status || '') + (model ? ' · ' + model + ' · ' + capitalize(message.settings.effort) : '');
    }
    function messageText(message) {
      return message.text || message.body || '';
    }
    function retryButton(message) {
      const disabled = isChatBusy() ? ' disabled' : '';
      return `<button class="small-button" type="button" data-discuss-retry="${escape(message.replyTo || message.id)}"${disabled}>Retry</button>`;
    }
    function isChatBusy() {
      return running(session()?.status) || composerBusy();
    }
    function responseUnblocked() {
      const { approvals = [], threadLock } = session() || {};
      return !threadLock && approvals.length === 0;
    }
    function messageEditAction(message, user) {
      if (user)
        return `<button class="discuss-icon-button" type="button" data-discuss-draft-edit data-discuss-edit="${escape(message.id)}" aria-label="Edit message" title="Edit message"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3 11-.7 3 3-.7L13 5.6 10.4 3z"/><path d="m9.7 3.7 2.6 2.6"/></svg></button>`;
      return message.localNoteId ? '' : retryButton(message);
    }
    function messageAttachments(message) {
      return `<div class="discuss-attachments">${(message.attachments || []).map((file) => attachmentHtml(file)).join('')}</div>`;
    }
    function messageHtml(message, renderMessage) {
      const live = messageIsLive(message);
      const activity = window.timeyChatProgress.milestones(message.progress, message.id) + replyErrorMarkup(message);
      if (live && !messageText(message)) return activity;
      return activity + replyMarkup(message, live, renderMessage);
    }
    function messageIsLive(message) {
      return message.status === 'running' && running(session()?.status);
    }
    function replyErrorMarkup(message) {
      return message.status === 'failed' && message.error
        ? `<p data-chat-milestone class="chat-milestone" role="alert">${escape(message.error)}</p>`
        : '';
    }
    function replyMarkup(message, live, renderMessage) {
      const user = ['user', 'human'].includes(message.role);
      const commands = live ? '' : window.timeyChatProgress.commands(message.progress?.commands, message.id + '-reply');
      return renderMessage({
        id: message.id,
        at: message.createdAt,
        user,
        ...message.identity,
        speakerHref: message.speakerHref,
        meta: messageMetadata(message),
        content: markdown(messageText(message)),
        aiSource: messageText(message),
        aiKey: 'discuss-' + selectedId + '-' + message.id,
        copySource: message.text || '',
        tail: messageAttachments(message) + commands + eventsHtml(message.events),
        actions: messageEditAction(message, user),
      });
    }
    function liveResponseMarkup() {
      return window.timeyChatProgress.live(replyProgress(session()?.messages), responseUnblocked());
    }
    function showLiveResponse(active) {
      return active || (pendingResponses > 0 && !submission);
    }
    function showSendingResponse(active) {
      return submission && submission.kind !== 'edit-queued' && !active && responseUnblocked();
    }
    function sendingResponseMarkup() {
      return `<div data-discuss-sending-response data-view-key="discuss-sending-response">${window.timeyActivity.markup(true)}</div>`;
    }
    function responseMarkup(active) {
      if (showLiveResponse(active)) return liveResponseMarkup();
      return showSendingResponse(active) ? sendingResponseMarkup() : '';
    }
    function replyProgress(messages = []) {
      return messages.findLast((message) => message.status === 'running')?.progress;
    }
    function conversationTab(entry) {
      const selected = entry.id === selectedId;
      const title = entry.title || 'New conversation';
      return `<div class="discuss-conversation-tab" role="tab" tabindex="${selected ? '0' : '-1'}" aria-selected="${selected}" aria-controls="discuss-messages" data-discuss-conversation="${escape(entry.id)}" title="${escape(title)}"><span>${escape(title)}</span><button type="button" class="discuss-tab-close" data-discuss-close="${escape(entry.id)}" aria-label="Close ${escape(title)}" title="Close chat">×</button></div>`;
    }
    function renderConversationTabs() {
      view.render(
        byId('discuss-conversation-tabs'),
        (data?.conversations || []).map(conversationTab).join(''),
        'discuss-tabs'
      );
    }
    function emptyConversation() {
      return fixedConversation
        ? ''
        : '<div class="discuss-empty"><h2>What would you like to work on?</h2><p>Ask about the codebase, choose a skill with /, or request a project action.</p></div>';
    }
    function renderContext(current) {
      const { contextWarning = '', id, contextRevision, contextUsage } = current ?? {};
      const warning = byId('discuss-context-warning');
      view.text(warning, contextWarning);
      warning.hidden = !contextWarning;
      updateContext(id, contextRevision, contextUsage);
    }
    function render() {
      const current = session();
      const scope = 'discuss:' + selectedId;
      view.track(draft, scope + ':draft');
      if (!fixedConversation) renderConversationTabs();
      if (data) renderSettings();
      renderHistory(current, scope);
      renderAttachments();
      renderRecommendations();
      updateControls();
    }
    function selectedSettings() {
      if (editId) return settings();
      return desiredSettings || session()?.settings;
    }
    function renderSettings() {
      const { models, efforts, defaults, clarificationSkills } = data;
      const values = { ...defaults, ...selectedSettings() };
      choices('discuss-model', models.map(modelChoice), values.model);
      choices('discuss-effort', efforts.map(effortChoice), values.effort);
      clarificationSelect.update(clarificationSkills, values.clarificationSkill || 'none');
      renderEffortVisibility(models);
    }
    function modelChoice({ id, name }) {
      return { value: id, label: name || id };
    }
    function effortChoice(entry) {
      if (typeof entry === 'string') return { value: entry, label: capitalize(entry) };
      return { value: entry.id, label: capitalize(entry.name) };
    }
    function renderEffortVisibility(models) {
      byId('discuss-effort').closest('label').hidden =
        models.find(({ id }) => id === byId('discuss-model').value)?.supportsEffort === false;
    }
    function renderHistory(current, scope) {
      const { messages = [], queue = [], approvals = [], status } = current || {};
      const renderMessage = window.createChatMessageRenderer();
      const html = messages.map((message) => messageHtml(message, renderMessage)).join('') || emptyConversation();
      view.render(log, html + responseMarkup(running(status)), scope);
      renderQueue(queue, status);
      renderApprovals(approvals);
    }
    function renderQueue(queue, status) {
      const html = queue
        .filter((entry) => !['completed', 'removed', 'failed', 'interrupted'].includes(entry.status))
        .map((entry) => queuedEntry(entry, running(status)))
        .join('');
      view.render(byId('discuss-queue'), html, 'discuss-queue:' + selectedId);
    }
    function connectionName(entry) {
      return window.factoryConnectionLabel?.(entry.executionConnection) || '';
    }
    function queuedEntry(entry, active) {
      const { model = '', effort = '' } = entry.settings || {};
      return `<div class="discuss-queued"><span>${escape(entry.text)}</span><small>${escape(model)} · ${escape(effort)} ${escape(connectionName(entry))}</small><button type="button" class="small-button" data-discuss-draft-edit data-discuss-queue-edit="${escape(entry.id)}">Edit queued</button><button type="button" class="small-button" data-discuss-queue-remove="${escape(entry.id)}">Remove</button><button type="button" class="small-button" data-discuss-steer="${escape(entry.id)}"${active ? '' : ' disabled'}>Steer</button></div>`;
    }
    function renderAttachments() {
      view.render(
        byId('discuss-draft-attachments'),
        attachments.map((file) => attachmentHtml(file, true)).join(''),
        'discuss-attachments:' + selectedId
      );
    }
    function promptButton(entry) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'small-button';
      button.dataset.promptId = entry.id;
      button.dataset.viewKey = JSON.stringify([entry.id, entry.targetId, entry.prompt]);
      if (entry.steps?.includes('delete')) button.innerHTML = noteDeleteIcon;
      button.append(entry.label);
      const conversationId = selectedId;
      button.onclick = () => {
        if (conversationId !== selectedId) return;
        if (entry.id.startsWith('design/')) invokeDesign(entry.id.slice(7));
        else void sendRecommendation(entry);
      };
      return button;
    }
    function designChoices() {
      return session()?.designSkills ?? [];
    }
    function designButtons() {
      const current = session();
      if ([!projectChat, draft.value, editId, current?.noteContext, current?.messages.length].some(Boolean)) return [];
      return designChoices()
        .filter((skill) => ['page', 'always'].includes(skill.context))
        .map((skill) => ({ id: 'design/' + skill.name, label: skill.label }));
    }
    function invokeDesign(name) {
      const skill = designChoices().find((entry) => entry.name === name);
      if ([!skill, draft.value, composerBusy()].some(Boolean)) return;
      const prefix = '/' + name + ' ';
      draft.value = skill.input === 'none' ? prefix + skill.request.replaceAll('{target}', 'this project') : prefix;
      changedDraft();
      if (skill.input === 'none') void submit();
      else {
        draft.focus();
        draft.setSelectionRange(draft.value.length, draft.value.length);
      }
    }
    function promptButtons(prompts) {
      const buttons = (prompts.length ? prompts : designButtons()).map(promptButton);
      if (prompts.length > 2 && prompts.at(-1).id === 'context-catch-up') {
        const pair = document.createElement('span');
        pair.dataset.discussCatchUpPair = '';
        pair.append(...buttons.splice(-2));
        buttons.push(pair);
      }
      return buttons;
    }
    function captureDraft(note) {
      if (!note) return { description: draft.value };
      const { id, text } = note;
      return { requestId: id, description: text, note: { id, text } };
    }

    function canCaptureDraft(note) {
      return note ? !note.issueId : draft.value.trim();
    }

    function drainButtons(note) {
      if (!canCaptureDraft(note)) return [];
      const button = promptButton(
        note ? { id: 'capture-note', label: 'Create issue' } : { id: 'capture-draft', label: 'Save draft as issue' }
      );
      button.onclick = () => window.openFlowCapture(null, captureDraft(note));
      return [button];
    }

    document.addEventListener('factory-actions-paused', () => {
      if (visible && projectChat) renderRecommendations();
    });

    function recommendationButtons({ noteContext, recommendations = [] } = {}) {
      if (projectChat && document.body.hasAttribute('data-restart-pending')) return drainButtons(noteContext);
      return promptButtons(recommendations);
    }

    function renderRecommendations() {
      const buttons = recommendationButtons(session() ?? undefined);
      const content = document.createDocumentFragment();
      content.append(...buttons);
      view.render(byId('discuss-recommendations'), content, 'discuss-recommendations:' + selectedId);
    }

    function sendRecommendation({ id, prompt }) {
      const conversationId = selectedId;
      return duringSubmission({ kind: 'recommendation', id }, async () => {
        await Promise.allSettled([draftSave, settingsSave]);
        if (selectedId !== conversationId) return;
        const clientId = crypto.randomUUID();
        const selected = settings();
        if (id === 'context-catch-up') {
          selected.skills = ['catch-up'];
          selected.clarificationSkill = 'none';
        }
        await action('send', { clientId, text: prompt, recommendationId: id, settings: selected });
        if (id === 'create')
          setTimeout(() => {
            if (selectedId === conversationId && !session()?.noteContext?.issueId) void refresh();
          }, 400);
        void saveDraft();
      });
    }
    function latestReply() {
      const current = session();
      if (!current) return;
      const { id, status, queue = [] } = current;
      if (![visible, canAct(), responseUnblocked(), id === selectedId, status === 'idle', !queue.length].every(Boolean))
        return;
      return current.messages.at(-1);
    }
    function suggestedReply() {
      if ([editId, attachments.length, composerBusy()].some(Boolean)) return;
      const reply = latestReply();
      if (reply?.status === 'completed') return reply;
    }
    const inlinePrompt = window.createInlinePrompt(draft, suggestedReply, () => skillComposer.isOpen());
    function syncResponseLine(selector, show, markup) {
      const line = log.querySelector(':scope > ' + selector);
      if (!show) line?.remove();
      else if (!line) log.insertAdjacentHTML('beforeend', markup());
    }
    function updateRecommendationButtons(busy) {
      for (const button of form.querySelectorAll('[data-prompt-id]')) {
        button.disabled = busy || !canAct();
        button.toggleAttribute('data-prompt-sending', submission?.id === button.dataset.promptId);
      }
    }
    function labelConnection(current, active) {
      const label = connectionName(current);
      connectionLabel.textContent = label ? (active ? 'Running on ' : 'Continue on ') + label : '';
      connectionLabel.hidden = !label;
    }
    function updateMode(current) {
      mode.value = current.mode || 'Chat';
      mode.disabled = !current.id || !canAct();
    }
    function updateControls() {
      const current = session() || {};
      updateMode(current);
      const active = running(current.status);
      root.toggleAttribute('data-discuss-actions-locked', Boolean(actionsLocked()));
      syncResponseLine('.chat-live', showLiveResponse(active), liveResponseMarkup);
      syncResponseLine('[data-discuss-sending-response]', showSendingResponse(active), sendingResponseMarkup);
      const editingDisabled = !available || creating;
      const busy = composerBusy();
      updateRecommendationButtons(busy);
      draft.disabled = editingDisabled;
      inlinePrompt.render();
      byId('discuss-files').disabled = editingDisabled;
      for (const id of ['discuss-model', 'discuss-effort', 'discuss-clarification']) byId(id).disabled = creating;
      byId('discuss-new').disabled = busy;
      for (const tab of byId('discuss-conversation-tabs').querySelectorAll('button')) tab.disabled = busy;
      byId('discuss-resume').hidden = !['paused', 'interrupted', 'stopped'].includes(current.status);
      const send = byId('discuss-send');
      labelConnection(current, active);
      send.disabled = !canAct() || busy;
      byId('discuss-resume').disabled = send.disabled;
      send.dataset.discussAction = active ? 'stop' : 'send';
      send.title = active ? 'Stop response' : 'Send message';
      send.setAttribute('aria-label', send.title);
      send.innerHTML = active
        ? '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="5" y="5" width="10" height="10" rx="2"/></svg>'
        : '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 16V4M5 9l5-5 5 5"/></svg>';
      byId('discuss-cancel-edit').hidden = !editId;
      byId('discuss-editing').hidden = !editId;
      byId('discuss-editing').textContent = editId ? 'Editing a queued message.' : '';
      updateStatus(active, current.threadLock);
    }
    function updateStatus(active, threadLock) {
      const status = byId('discuss-status');
      status.classList.toggle('visually-hidden', !threadLock);
      status.textContent = threadLock || (active ? 'Response running' : '');
    }
    const issueApprovals = new Map([
      ['factory/issueDeletion', deletionApproval],
      ['factory/issueClosure', closureApproval],
    ]);
    function renderApprovals(approvals) {
      const holder = byId('discuss-approvals');
      const key = JSON.stringify([selectedId, approvals]);
      if (holder.dataset.basis === key) return;
      holder.dataset.basis = key;
      view.render(
        holder,
        approvals
          .map((approval) => {
            const { params = approval, requestId: id = approval.id } = approval;
            const { questions = [] } = params;
            const issueApproval = issueApprovals.get(approval.method);
            if (issueApproval) return issueApproval(id, params);
            if (questions.length)
              return `<form class="discuss-approval" data-view-key="${escape(id)}" data-discuss-answer="${escape(id)}"><h3>Your input is needed</h3>${questions.map((question) => `<label>${escape(question.question || question.header)}<input data-discuss-question="${escape(question.id)}" required></label>`).join('')}<button class="primary-button" type="submit">Answer</button></form>`;
            const options = approval.options || [
              { id: 'allow', label: 'Allow once' },
              { id: 'decline', label: 'Decline' },
            ];
            return `<section class="discuss-approval" data-view-key="${escape(id)}"><h3>Permission requested</h3><pre>${escape(params.reason || params.command || JSON.stringify(params))}</pre>${options.map((option) => `<button type="button" class="small-button" data-discuss-approval="${escape(id)}" data-decision="${escape(option.id)}">${escape(option.label)}</button>`).join('')}</section>`;
          })
          .join(''),
        'discuss-approvals:' + selectedId
      );
    }
    function deletionApproval(id, { title, issueNumber }) {
      const number = issueNumber ? '#' + escape(issueNumber) + ' ' : '';
      return `<section class="discuss-approval" data-view-key="${escape(id)}"><h3>Delete proposal</h3><p>${number}${escape(title)}</p><button type="button" class="small-button" data-discuss-approval="${escape(id)}" data-decision="cancel">Cancel</button><button type="button" class="small-button" data-discuss-approval="${escape(id)}" data-decision="confirm" data-proposal-title="${escape(title)}" data-proposal-number="${escape(issueNumber)}">Delete permanently</button></section>`;
    }
    function closureApproval(id, { issueId, issueNumber, title, resolution, reason, outstanding }) {
      const number = issueNumber ? '#' + escape(issueNumber) + ' ' : '';
      const label = outstanding.length ? 'Close with outstanding child proof' : 'Close issue';
      return `<section class="discuss-approval" data-view-key="${escape(id)}">
        <h3>Confirm issue closure</h3>
        <p>${number}${escape(title)} · <code>${escape(issueId)}</code></p>
        <p>Reason · ${escape(resolution)}</p>
        ${reason ? `<pre>${escape(reason)}</pre>` : ''}
        ${closureApprovalProof(outstanding)}
        <button type="button" class="small-button" data-discuss-approval="${escape(id)}" data-decision="cancel">Cancel</button>
        <button type="button" class="small-button" data-discuss-approval="${escape(id)}" data-decision="confirm">${label}</button>
      </section>`;
    }
    function closureApprovalProof(outstanding) {
      if (!outstanding.length) return '<p>All required child proof is present.</p>';
      const children = outstanding.map(({ id, title, requirements }) => {
        const checks = requirements
          .map(({ check, reason }) => `<li>${escape(check)}${reason ? ` · ${escape(reason)}` : ''}</li>`)
          .join('');
        return `<li>${escape(title || id)}<ul>${checks}</ul></li>`;
      });
      return `<p>Outstanding child proof</p><ul>${children.join('')}</ul>`;
    }
    function answerApproval({ discussApproval: requestId, decision, proposalTitle, proposalNumber }) {
      if (proposalTitle && !window.confirmProposalDeletion(proposalTitle, proposalNumber)) decision = 'cancel';
      return action('answer', { requestId, response: { decision } });
    }
    async function create() {
      if (creating) return null;
      flush();
      creating = true;
      updateControls();
      const value = await action('create', {
        requestId: crypto.randomUUID(),
        ...(desiredSettings ? { settings: desiredSettings } : {}),
      });
      if (value) {
        selectedId = value.selected.id;
        draft.value = '';
        attachments = [];
        skillComposer.reset();
        remember();
        updateUrl();
        render();
        dock?.changed(composer);
      }
      creating = false;
      updateControls();
      if (value) draft.focus();
      return value;
    }
    function updateUrl() {
      if (fixedConversation || !visible) return;
      const url = new URL(location.href);
      if (selectedId) url.searchParams.set('conversation', selectedId);
      else url.searchParams.delete('conversation');
      history.replaceState(history.state, '', url);
    }
    async function duringSubmission(entry, work) {
      if (!canAct() || composerBusy()) return;
      submission = entry;
      updateControls();
      try {
        return await work();
      } finally {
        submission = null;
        updateControls();
      }
    }
    function submit(event) {
      event?.preventDefault();
      const text = inlinePrompt.text();
      if (![text.trim(), attachments.length].some(Boolean)) return;
      const conversationId = selectedId;
      const submitted = {
        text,
        draft: draft.value,
        suggestionId: [draft.value, !text].some(Boolean) ? null : latestReply().id,
        attachments: [...attachments],
        editId,
        revision: draftRevision,
        settings: settings(),
      };
      return duringSubmission({ kind: editId ? 'edit-queued' : 'send' }, () => submitDraft(conversationId, submitted));
    }
    async function submitDraft(conversationId, submitted) {
      clearTimeout(timer);
      await Promise.allSettled([draftSave, settingsSave]);
      if (!(await ensureConversation(conversationId, submitted))) return;

      const sentId = selectedId;
      const result = await sendDraft(submitted);
      if (result && sentId === selectedId) finishSubmission(submitted);
    }
    async function ensureConversation(conversationId, submitted) {
      if (selectedId !== conversationId) return false;
      if (submitted.suggestionId) return validReply(submitted.suggestionId);
      if (selectedId) return true;
      return createForDraft(submitted);
    }
    function validReply(id) {
      return latestReply()?.id === id;
    }
    async function createForDraft(submitted) {
      if (!(await create())) return false;
      draft.value = submitted.text;
      attachments = submitted.attachments;
      skillComposer.restore(submitted.settings.skills);
      return true;
    }
    function sendDraft({ text, attachments, editId, settings, suggestionId }) {
      const clientId = editId || crypto.randomUUID();
      const fields = { text, settings, attachments };
      return editId
        ? action('edit-queued', { ...fields, messageId: editId })
        : action('send', { ...fields, clientId, suggestionId });
    }
    function finishSubmission(submitted) {
      if (draftRevision === submitted.revision && draft.value === submitted.draft) {
        draft.value = '';
        skillComposer.reset();
        attachments = [];
        editId = null;
      }
      remember();
      renderAttachments();
      renderRecommendations();
      updateControls();
      void saveDraft();
    }
    form.addEventListener('submit', (event) => void submit(event));
    draft.addEventListener('input', changedDraft);
    draft.addEventListener('blur', () => void saveDraft());
    byId('discuss-new').addEventListener('click', () => void create());
    byId('discuss-conversation-tabs').addEventListener('click', async (event) => {
      const close = event.target.closest('[data-discuss-close]');
      if (close) {
        event.stopPropagation();
        const id = close.dataset.discussClose;
        const wasSelected = id === selectedId;
        remember();
        const result = await action('close', { conversationId: id, returnTo: selectedId });
        if (result) {
          selectConversation(result.selected?.id || null);
          if (wasSelected) desiredSettings = null;
          editId = null;
          updateUrl();
          apply(result, true);
        }
        return;
      }
      const tab = event.target.closest('[data-discuss-conversation]');
      if (!tab || tab.dataset.discussConversation === selectedId || composerBusy()) return;
      await openConversation(tab.dataset.discussConversation);
    });
    const tabMovement = { ArrowLeft: -1, ArrowRight: 1 };
    byId('discuss-conversation-tabs').addEventListener('keydown', (event) => {
      const tab = event.target;
      if (!tab.matches('[role="tab"]')) return;
      if (['Enter', ' '].includes(event.key)) {
        event.preventDefault();
        tab.click();
      } else if (Object.hasOwn(tabMovement, event.key)) {
        event.preventDefault();
        moveTabFocus(tab, tabMovement[event.key]);
      }
    });
    function moveTabFocus(tab, step) {
      const tabs = [...tab.parentElement.querySelectorAll('[role="tab"]')];
      tabs[(tabs.indexOf(tab) + step + tabs.length) % tabs.length].focus();
    }

    for (const id of ['discuss-model', 'discuss-effort'])
      byId(id).addEventListener('change', () => void saveSettings());
    async function setupSkills() {
      try {
        await discoverSkills();
        if (!setup?.needed || (!selectedId && !(await create()))) return;
        await action('send', {
          clientId: crypto.randomUUID(),
          text:
            setup.prompt +
            '\nAdditional skill sources from the chat grilling Markdown: ' +
            JSON.stringify(
              (data?.clarificationSkills || [])
                .filter((entry) => entry.source)
                .map(({ name, source }) => ({ name, source }))
            ),
          settings: { ...settings(), clarificationSkill: 'none', skills: [] },
          attachments: [],
        });
      } catch (failure) {
        error(failure.message);
      }
    }
    byId('discuss-refresh-skills').addEventListener('click', () => {
      void discoverSkills().catch((failure) => error(failure.message));
      skillComposer.refresh();
      byId('discuss-status').textContent = 'Skill discovery will refresh when you type /.';
    });
    byId('discuss-send').addEventListener('click', (event) => {
      if (!running(session()?.status)) return;
      event.preventDefault();
      void action('stop');
    });
    byId('discuss-resume').addEventListener('click', () => void action('resume'));
    byId('discuss-cancel-edit').addEventListener('click', () => {
      editId = null;
      draft.value = '';
      attachments = [];
      remember();
      render();
    });
    function editFromTranscript(message, queued = false) {
      if (!message) return;
      if (!dock) return editMessage(message, queued);
      dock.edit(composer, message, queued);
    }

    function editMessage(message, queued) {
      fillFromMessage(message);
      editId = queued ? message.id : null;
      if (queued) restoreQueuedSettings(message.settings);
      else changedDraft();
      renderAttachments();
      draft.focus();
    }

    function fillFromMessage({ text = '', attachments: files = [], settings: values = {} }) {
      draft.value = text;
      attachments = [...files];
      skillComposer.restore(values.skills || []);
    }

    function restoreQueuedSettings({ model, effort, clarificationSkill } = {}) {
      if (model) byId('discuss-model').value = model;
      if (effort) byId('discuss-effort').value = effort;
      if (clarificationSkill) byId('discuss-clarification').value = clarificationSkill;
      updateControls();
    }

    root.addEventListener('click', async (event) => {
      const button = event.target.closest('button');
      if (!button) return;
      const messages = session()?.messages || [];
      if (button.hasAttribute('data-discuss-copy-code')) {
        await navigator.clipboard.writeText(button.parentElement.querySelector('code').textContent);
        button.textContent = 'Copied';
      }
      if (button.dataset.discussEdit)
        editFromTranscript(messages.find((entry) => entry.id === button.dataset.discussEdit));
      if (button.dataset.discussRetry) {
        const native = /^(anthropic|google):/.test(session()?.threadId || '');
        if (
          native &&
          !confirm(
            'Inspect completed file changes and command results before retrying. Confirm that you reviewed the partial work and the original agent has stopped. The original session will be continued.'
          )
        )
          return;
        void action('retry', {
          messageId: button.dataset.discussRetry,
          clientId: crypto.randomUUID(),
          confirmedAgentRecovery: native,
        });
      }
      if (button.dataset.discussQueueRemove)
        void action('remove-queued', { messageId: button.dataset.discussQueueRemove });
      if (button.dataset.discussSteer) void action('steer', { messageId: button.dataset.discussSteer });
      if (button.dataset.discussQueueEdit)
        editFromTranscript(
          session()?.queue.find((entry) => entry.id === button.dataset.discussQueueEdit),
          true
        );
      if (button.dataset.discussApproval) void answerApproval(button.dataset);
    });
    form.addEventListener('click', (event) => {
      const id = event.target.closest('[data-discuss-remove-file]')?.dataset.discussRemoveFile;
      if (!id) return;
      attachments = attachments.filter((file) => (file.id || file.name) !== id);
      renderAttachments();
      changedDraft();
    });
    root.addEventListener('submit', (event) => {
      const answer = event.target.closest('[data-discuss-answer]');
      if (!answer) return;
      event.preventDefault();
      const answers = Object.fromEntries(
        [...answer.querySelectorAll('[data-discuss-question]')].map((field) => [
          field.dataset.discussQuestion,
          field.value,
        ])
      );
      void action('answer', { requestId: answer.dataset.discussAnswer, response: { answers } });
    });
    async function readAttachment(file) {
      if (file.size > 10 * 1024 * 1024) throw Error('Choose files smaller than 10 MB.');
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = () => reject(Error('The selected file could not be read.'));
        reader.readAsDataURL(file);
      });
      return { name: file.name, mime: file.type || 'application/octet-stream', data };
    }

    byId('discuss-files').addEventListener('change', async (event) => {
      const conversationId = selectedId;
      try {
        const files = await Promise.all([...event.target.files].map(readAttachment));
        event.target.value = '';
        if (selectedId !== conversationId) return;
        attachments.push(...files);
        renderAttachments();
        changedDraft();
      } catch (failure) {
        error(failure.message);
      }
    });
    const dictation = window.createChatDictation({
      button: byId('discuss-mic'),
      tooltip: byId('discuss-mic-tooltip'),
      draft,
      status: byId('discuss-voice-status'),
      getConversationId: () => selectedId,
      changed: changedDraft,
      projectChat,
      submit: () => form.requestSubmit(),
    });
    const polling = setInterval(() => {
      if (visible && !document.hidden) void refresh();
    }, 1500);
    async function showChat() {
      root.hidden = false;
      openingScroll = true;
      if (!fixedConversation) {
        const id = conversationFromUrl();
        if (id !== selectedId) {
          selectConversation(id);
          available = false;
          updateControls();
        }
      }
      await refresh(true);
      if (options.readOnly) return;
      void discoverSkills().catch((failure) => {
        if (available) error(failure.message);
      });
    }

    function flush() {
      clearTimeout(timer);
      if (!form.hidden && available) void saveDraft();
      return Promise.allSettled([draftSave, settingsSave]);
    }

    async function openConversation(id, messageId) {
      flush();
      selectConversation(id);
      available = false;
      updateControls();
      desiredSettings = null;
      editId = null;
      updateUrl();
      dock?.changed(composer);
      await refresh(true);
      if (messageId !== undefined && session()?.id === id) focusSearchMatch(messageId);
    }
    function focusSearchMatch(messageId) {
      if (!visible) return;
      byId('discuss-conversation-tabs').querySelector('[aria-selected="true"]')?.focus();
      const match = log.querySelector(`[data-discuss-message="${CSS.escape(messageId)}"]`);
      if (match) chatScroll.reveal(match);
    }

    function setVisible(value) {
      const was = visible;
      visible = value;
      root.hidden = !value;
      if (value === was) return;
      if (!value) {
        openingScroll = false;
        flush();
      }
      updateControls();
      dock?.update(composer, value);
      if (value) return showChat();
    }

    function notifyComposer() {
      dock?.render();
      options.composerChanged?.();
    }

    function destroy() {
      visible = false;
      chatScroll.destroy();
      clearInterval(polling);
      clearTimeout(timer);
      dictation.stop();
      if (workspaceChat) form.remove();
    }

    function composerConversation() {
      const current = session();
      if (!available || !current || current.id !== selectedId) return workspaceChat;
      return { ...workspaceChat, conversationId: current.id, title: current.title };
    }

    const composer = {
      conversation: composerConversation,
      flush,
      editMessage,
      allowEdits(value) {
        root.toggleAttribute('data-discuss-edits-disabled', !value);
      },
      start() {
        visible = true;
        updateControls();
        void refresh(true);
      },
      show(region, controls) {
        form.hidden = false;
        region.append(form);
        byId('discuss-send').before(controls);
        if (session()) {
          restoreConversationDraft(session());
          renderAttachments();
          inlinePrompt.render();
        }
      },
      hide() {
        form.hidden = true;
        dictation.stop();
      },
      reopen(value) {
        reopen.hidden = !value;
      },
      focusReopen() {
        reopen.focus();
      },
      destroy,
    };

    configureWorkspaceForm();

    return {
      setVisible,
      openConversation,
      composer,
      refresh,
      sendPrompt(prompt) {
        return sendRecommendation({ prompt });
      },
      noteTitle,
      draft() {
        return draft.value;
      },
      setDraft(text) {
        draft.value = text || '';
        changedDraft();
      },
      destroy,
    };
  };

  function followChatScroll(log, view) {
    log.setAttribute('data-view-manual-scroll', '');
    let following = false;
    let lastTop = 0;
    const bottom = () => Math.max(0, log.scrollHeight - log.clientHeight);
    const atBottom = () => bottom() - log.scrollTop < 1;
    const canFollow = () => following && !view.dragging(log) && !view.captureSelection(log);

    function followLatest() {
      if (!canFollow()) return;
      const target = bottom();
      if (log.scrollTop !== target) log.scrollTop = target;
      lastTop = log.scrollTop;
    }

    function scrolled() {
      const top = log.scrollTop;
      if (top === lastTop) return;
      following = (following || top > lastTop) && atBottom();
      lastTop = top;
    }

    function releaseForWheelUp(target) {
      if (log.scrollTop === 0 || target.closest('pre')?.scrollTop > 0) return;
      following = false;
    }

    function nestedCanScrollDown(target) {
      const nested = target.closest('pre');
      return nested && nested.scrollTop + nested.clientHeight < nested.scrollHeight;
    }

    function resumeForWheelDown(target, delta) {
      if (delta > 0 && atBottom() && !nestedCanScrollDown(target)) following = true;
    }

    function wheel(event) {
      if (event.ctrlKey || event.shiftKey) return;
      if (event.deltaY < 0) releaseForWheelUp(event.target);
      else resumeForWheelDown(event.target, event.deltaY);
    }

    const size = window.ResizeObserver && new ResizeObserver(followLatest);
    function observeSizes() {
      size.disconnect();
      size.observe(log);
      for (const child of log.children) size.observe(child, { box: 'border-box' });
    }
    const children = new MutationObserver(observeSizes);
    if (size) {
      observeSizes();
      children.observe(log, { childList: true });
    }
    log.addEventListener('scroll', scrolled, { passive: true });
    log.addEventListener('wheel', wheel, { passive: true });
    return {
      reveal(message) {
        following = false;
        message.scrollIntoView({ block: 'center' });
      },
      open() {
        following = true;
        followLatest();
      },
      destroy() {
        children.disconnect();
        size?.disconnect();
        log.removeEventListener('scroll', scrolled);
        log.removeEventListener('wheel', wheel);
      },
    };
  }
})();
