(() => {
  'use strict';
  const root = document.getElementById('local-notes');
  if (!root || document.documentElement.dataset.projectIssueRequestEmbed === 'true') return;
  const disclosure = document.getElementById('local-notes-toggle');
  const body = document.getElementById('local-notes-body');
  function setCollapsed(collapsed) {
    body.hidden = collapsed;
    disclosure.setAttribute('aria-expanded', String(!collapsed));
    disclosure.setAttribute('aria-label', (collapsed ? 'Expand ' : 'Collapse ') + 'Local notes');
  }
  setCollapsed(window.timeyView.read('local-notes-collapsed', false));
  disclosure.addEventListener('click', () => {
    setCollapsed(!body.hidden);
    window.timeyView.write('local-notes-collapsed', body.hidden);
  });
  const escape = (value) =>
    String(value).replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
    );
  const list = document.getElementById('local-note-list');
  const editor = document.getElementById('local-note-form');
  const field = document.getElementById('local-note-text');
  const cancel = document.getElementById('local-note-edit-cancel');
  const save = editor.querySelector('[type="submit"]');
  const recovery = document.getElementById('local-note-recovery');
  const saveCopy = recovery.querySelector('button');
  const saveModifier = noteSaveModifier();
  save.setAttribute('aria-keyshortcuts', saveModifier.label + '+Enter');
  cancel.setAttribute('aria-keyshortcuts', 'Escape');
  const floatButton = document.getElementById('local-note-float');
  const dockButton = document.getElementById('local-note-dock');
  const floating = document.getElementById('floating-local-note');
  const moveHandle = document.getElementById('floating-local-note-title');
  const resizeHandle = document.getElementById('floating-local-note-resize');
  const quick = document.getElementById('local-note-quick');
  const status = document.getElementById('local-note-status');
  const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });
  const windowMargin = 8;
  const dragType = 'application/x-timey-local-note';
  const reorderOffsets = { ArrowUp: -1, ArrowDown: 1 };
  let current = { notes: [], basis: '', folder: '', issueNumbers: {} };
  let busy = false;
  let drag;
  let dropTarget;
  const draftKey = 'timey-local-note-editor-draft:' + location.host;
  const legacyDraftKey = 'timey-local-note-draft:' + location.host;
  let draft = restoreDraft();
  renderEditor();
  placeEditor();

  function noteSaveModifier() {
    const mac = /^Mac/i.test(navigator.userAgentData?.platform || navigator.platform);
    return mac ? { label: 'Meta', key: 'metaKey' } : { label: 'Control', key: 'ctrlKey' };
  }

  function newDraft(text = '', originIssueId) {
    return { action: 'create', folder: current.folder, id: crypto.randomUUID(), text, initialText: '', originIssueId };
  }
  function restoreLegacyDraft() {
    const text = sessionStorage.getItem(legacyDraftKey);
    return text ? newDraft(text) : null;
  }
  function restoreDraft() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(draftKey));
      return typeof saved?.text === 'string' ? { folder: '', ...saved } : restoreLegacyDraft();
    } catch {
      return null;
    }
  }
  function persistDraft() {
    try {
      if (draft) sessionStorage.setItem(draftKey, JSON.stringify(draft));
      else sessionStorage.removeItem(draftKey);
      sessionStorage.removeItem(legacyDraftKey);
    } catch {}
  }
  function renderEditor() {
    field.value = draft ? draft.text : '';
    editor.hidden = !draft;
    showRecovery();
  }

  function placeEditor() {
    const bounds = draft?.floating;
    floating.hidden = !bounds;
    floatButton.hidden = Boolean(bounds);
    dockButton.hidden = !bounds;
    if (bounds) {
      floating.append(editor, status, resizeHandle);
      setWindowBounds(bounds);
    } else {
      body.insertBefore(editor, list);
      body.append(status);
    }
  }
  function setWindowBounds({ x, y, width, height }) {
    const maxWidth = Math.max(0, window.innerWidth - 2 * windowMargin);
    const maxHeight = Math.max(0, window.innerHeight - 2 * windowMargin);
    const fittedWidth = Math.min(maxWidth, Math.max(88, width));
    const fittedHeight = Math.min(maxHeight, Math.max(96, height));
    const left = Math.max(windowMargin, Math.min(x, window.innerWidth - windowMargin - fittedWidth));
    const top = Math.max(windowMargin, Math.min(y, window.innerHeight - windowMargin - fittedHeight));
    Object.assign(floating.style, {
      left: left + 'px',
      top: top + 'px',
      width: fittedWidth + 'px',
      height: fittedHeight + 'px',
    });
    draft.floating = { x: left, y: top, width: fittedWidth, height: fittedHeight };
    persistDraft();
  }
  function adjustWindow(handle, bounds, x, y) {
    if (handle === resizeHandle) {
      const width = Math.min(bounds.width + x, window.innerWidth - bounds.x - windowMargin);
      const height = Math.min(bounds.height + y, window.innerHeight - bounds.y - windowMargin);
      setWindowBounds({ ...bounds, width, height });
    } else setWindowBounds({ ...bounds, x: bounds.x + x, y: bounds.y + y });
  }
  function handleWindowMotion(handle) {
    let start;
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !event.isPrimary) return;
      handle.setPointerCapture(event.pointerId);
      start = { x: event.clientX, y: event.clientY, bounds: draft.floating };
    });
    handle.addEventListener('pointermove', (event) => {
      if (!start || !handle.hasPointerCapture(event.pointerId)) return;
      adjustWindow(handle, start.bounds, event.clientX - start.x, event.clientY - start.y);
    });
    handle.addEventListener('lostpointercapture', () => (start = null));
    handle.addEventListener('keydown', (event) => {
      const step = event.shiftKey ? 1 : 12;
      const delta = {
        ArrowLeft: [-step, 0],
        ArrowRight: [step, 0],
        ArrowUp: [0, -step],
        ArrowDown: [0, step],
      }[event.key];
      if (!delta) return;
      event.preventDefault();
      adjustWindow(handle, draft.floating, ...delta);
    });
  }

  async function request(path, input, signal) {
    const response = await fetch(
      '/api/' + path,
      input
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Factory-Action': 'manual' },
            body: JSON.stringify(input),
            signal,
          }
        : { cache: 'no-store', signal }
    );
    const result = await response.json();
    if (!response.ok) throw Error(result.error || 'Could not save local notes.');
    return result;
  }
  function issueControl(note) {
    if (!note.issueId) return '';
    const icon = '<img src="/assets/chat-icons/chat_issue.png" alt="" width="24" height="24" draggable="false" />';
    const number = current.issueNumbers[note.issueId];
    const label = number == null ? 'Open issue' : `Open issue #${number}`;
    return `<a class="icon-button chat-icon-button local-note-linked-issue" data-note-linked-issue href="/?issue=${encodeURIComponent(note.issueId)}" aria-label="${escape(label)}" title="${escape(label)}">${icon}${number == null ? '' : `<span>#${escape(number)}</span>`}</a>`;
  }
  function showRecovery() {
    recovery.hidden = true;
    if (!draft || !current.basis) return;
    const message = recoveryMessage();
    recovery.hidden = !message;
    recovery.querySelector('span').textContent = message;
  }
  function folderLabel() {
    return current.folder || 'the default folder';
  }
  function recoveryMessage() {
    if (draft.folder !== current.folder) return 'Check the destination before saving a copy in ' + folderLabel() + '.';
    if (draft.basis && draft.basis !== current.basis)
      return 'Notes changed. Keep your draft as a separate note or cancel to use the saved version.';
    return '';
  }
  function render(value) {
    if (value.error) {
      current = { ...current, folder: value.folder, basis: '', error: value.error };
      status.textContent = value.error;
      list.inert = true;
      showRecovery();
      return;
    }
    if (current.error) {
      list.inert = false;
      status.textContent = '';
    }
    renderList(value);
  }
  function renderList(value) {
    if (current.basis === value.basis && JSON.stringify(current.issueNumbers) === JSON.stringify(value.issueNumbers))
      return;
    current = value;
    showRecovery();
    window.dispatchEvent(new Event('factory-notes-updated'));
    list.innerHTML = current.notes
      .map(
        (note) => `<li class="local-note" data-note-id="${note.id}"${note.done ? ' data-note-done' : ''}>
      ${current.conflicts?.includes(note.id) ? '<strong>Sync conflict · review both versions</strong>' : ''}
      <div class="local-note-row">
      <input type="checkbox" data-note-complete="${note.id}" aria-label="Complete note: ${escape(note.text)}"${note.done ? ' checked' : ''}>
      <button type="button" class="local-note-title" data-note-action="edit" data-note-edit="${note.id}">${escape([...sentences.segment(note.text)][0].segment.trim())}</button>
      <div data-note-controls>
      <button type="button" class="icon-button chat-icon-button" data-note-action="discuss" aria-label="Discuss note" title="Discuss note"><img src="/assets/chat-icons/icon_chat_notepad.png" alt="" width="24" height="24" draggable="false" /></button>
      ${issueControl(note)}
      <button type="button" class="icon-button" data-note-action="delete" aria-label="Delete note" title="Delete note"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 4h12M6 4V2h4v2M4 4l.75 10h6.5L12 4M6.5 7v4m3-4v4"/></svg></button>
      <button type="button" class="icon-button" draggable="true" data-note-drag="${note.id}" aria-label="Reorder note" aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown" title="Drag to reorder or press Alt+Up or Alt+Down"></button></div></div></li>`
      )
      .join('');
    window.sidebarListResize.updateList(list);
  }
  function canRefresh() {
    return !busy && !drag && !document.hidden;
  }
  async function refresh() {
    if (!canRefresh()) return;
    const before = current;
    const active = () => canRefresh() && current === before;
    await request('local-notes', null, AbortSignal.timeout(10_000))
      .then((value) => {
        if (active()) render(value);
      })
      .catch((error) => {
        if (active()) render({ folder: current.folder, error: error.message });
      });
  }
  async function change(input, signal) {
    if (busy) throw Error('Wait for the note to finish saving.');
    if (!current.basis) throw Error('Wait for local notes to load, then try again.');
    busy = true;
    root.setAttribute('aria-busy', 'true');
    status.textContent = signal ? 'Saving note…' : '';
    try {
      const result = await request(
        'local-notes-action',
        {
          basis: current.basis,
          ...input,
        },
        signal
      );
      render(result);
      return result;
    } finally {
      busy = false;
      root.removeAttribute('aria-busy');
    }
  }
  function expandNotes() {
    if (body.hidden) {
      setCollapsed(false);
      window.timeyView.write('local-notes-collapsed', false);
    }
  }
  function startingText() {
    if (draft.action === 'create') return '';
    return draft.initialText ?? current.notes.find((note) => note.id === draft.id)?.text;
  }
  function canDiscardDraft() {
    return !draft || draft.text === startingText() || window.confirm('Discard unsaved changes to this note?');
  }
  function openEditor(nextDraft) {
    if (draft !== nextDraft) {
      if (!canDiscardDraft()) return;
      draft = nextDraft;
      persistDraft();
      renderEditor();
      placeEditor();
    }
    if (!draft.floating) expandNotes();
    status.textContent = '';
    field.focus();
  }
  function currentIssueId() {
    const params = new URLSearchParams(location.search);
    if (params.get('projectTab') === 'investigate') return undefined;
    return window.issueLinks.id(params.get('issue')) || undefined;
  }
  function saving() {
    return busy || field.readOnly;
  }
  function openNewNote() {
    if (saving()) return;
    openEditor(draft?.action === 'create' ? draft : newDraft('', currentIssueId()));
  }
  function openSavedNote(note) {
    const saved = {
      action: 'edit',
      folder: current.folder,
      id: note.id,
      basis: current.basis,
      text: note.text,
      initialText: note.text,
    };
    openEditor(draft?.id === note.id ? draft : saved);
  }
  function closeEditor() {
    const restoreFocus = editor.contains(document.activeElement);
    const noteButton = body.hidden ? quick : list.querySelector(`[data-note-edit="${CSS.escape(draft.id)}"]`);
    draft = null;
    persistDraft();
    renderEditor();
    placeEditor();
    if (restoreFocus) (noteButton || quick).focus();
  }
  function openDiscuss(result) {
    const url = new URL('/', location.href);
    url.searchParams.set('projectTab', 'discuss');
    url.searchParams.set('conversation', result.conversationId);
    location.assign(url);
  }
  function saveFailure(error, deadline) {
    return deadline.aborted
      ? 'Factory did not confirm the save. Your draft is still here. Try saving again.'
      : error.message;
  }
  async function submitDraft(deadline) {
    if (!current.basis) await refresh();
    const { action, id, text, basis, originIssueId } = draft;
    if (draft.folder !== current.folder) throw Error('Local notes folder changed. Your draft is still here.');
    await change({ action, id, text, basis: basis ?? current.basis, originIssueId }, deadline);
  }
  saveCopy.addEventListener('click', () => {
    if (saving() || !field.value.trim()) return;
    draft = { ...newDraft(draft.text, draft.originIssueId), floating: draft.floating };
    persistDraft();
    showRecovery();
    editor.requestSubmit();
  });
  editor.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (saving() || !field.value.trim()) return;
    field.readOnly = true;
    save.disabled = cancel.disabled = floatButton.disabled = dockButton.disabled = true;
    const deadline = AbortSignal.timeout(10_000);
    try {
      await submitDraft(deadline);
      closeEditor();
      status.textContent = 'Note saved.';
    } catch (error) {
      await refresh();
      status.textContent = saveFailure(error, deadline);
    } finally {
      field.readOnly = false;
      save.disabled = cancel.disabled = floatButton.disabled = dockButton.disabled = false;
    }
  });
  field.addEventListener('input', () => {
    if (!draft) return;
    draft.text = field.value;
    persistDraft();
  });
  function isSaveShortcut(event) {
    return event.key === 'Enter' && event[saveModifier.key];
  }
  editor.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancel.click();
    } else if (isSaveShortcut(event)) {
      event.preventDefault();
      editor.requestSubmit();
    }
  });
  cancel.addEventListener('click', () => {
    closeEditor();
    status.textContent = '';
  });
  floatButton.addEventListener('click', () => {
    field.style.removeProperty('height');
    const { width, height, top } = editor.getBoundingClientRect();
    const { right } = root.getBoundingClientRect();
    draft.floating = { x: right + windowMargin, y: top, width, height: height * 2 };
    placeEditor();
    field.focus();
  });
  dockButton.addEventListener('click', () => {
    delete draft.floating;
    persistDraft();
    placeEditor();
    expandNotes();
    field.focus();
  });
  handleWindowMotion(moveHandle);
  handleWindowMotion(resizeHandle);
  window.addEventListener('resize', () => {
    if (draft?.floating) setWindowBounds(draft.floating);
  });
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    draft = restoreDraft();
    renderEditor();
    placeEditor();
    void refresh();
  });
  quick.addEventListener('click', openNewNote);
  document.addEventListener('keydown', (event) => {
    if (window.FactoryHotkeys.matches(event, 'newNote') && !document.querySelector('dialog[open]')) {
      event.preventDefault();
      openNewNote();
    }
  });
  async function moveNote(id, targetId, basis = current.basis) {
    try {
      await change({ action: 'move', id, targetId, basis });
      const position = current.notes.findIndex((note) => note.id === id) + 1;
      status.textContent = `Note moved to position ${position} of ${current.notes.length}.`;
    } catch (error) {
      status.textContent = error.message;
    }
  }
  function restoreReorderFocus(id) {
    if (document.activeElement === document.body) list.querySelector(`[data-note-drag="${id}"]`)?.focus();
  }
  async function moveWithKeyboard(id, offset) {
    const index = current.notes.findIndex((note) => note.id === id);
    const target = current.notes[index + offset];
    if (busy || drag || !target) return;
    await moveNote(id, target.id);
    restoreReorderFocus(id);
  }
  list.addEventListener('keydown', (event) => {
    const id = event.target.dataset.noteDrag;
    const offset = reorderOffsets[event.key];
    if (!id || !event.altKey || !offset) return;
    event.preventDefault();
    void moveWithKeyboard(id, offset);
  });
  function highlightDropTarget(row) {
    if (dropTarget === row) return;
    dropTarget?.removeAttribute('data-note-drop-target');
    dropTarget = row;
    dropTarget?.setAttribute('data-note-drop-target', '');
  }
  function endDrag() {
    drag = null;
    highlightDropTarget(null);
  }
  function dragDestination(event) {
    const row = event.target.closest('[data-note-id]');
    return row?.dataset.noteId !== drag.id ? row : null;
  }
  list.addEventListener('dragstart', (event) => {
    const id = event.target.dataset.noteDrag;
    if (!id) return;
    if (busy) {
      event.preventDefault();
      return;
    }
    drag = { id, basis: current.basis };
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(dragType, id);
  });
  list.addEventListener('dragover', (event) => {
    if (!drag) return;
    const target = dragDestination(event);
    highlightDropTarget(target);
    if (!target) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  });
  list.addEventListener('dragleave', (event) => {
    if (!dropTarget?.contains(event.relatedTarget)) highlightDropTarget(null);
  });
  list.addEventListener('drop', (event) => {
    if (!drag) return;
    const { id, basis } = drag;
    const target = dragDestination(event);
    endDrag();
    if (!target || event.dataTransfer.getData(dragType) !== id) return;
    event.preventDefault();
    void moveNote(id, target.dataset.noteId, basis);
  });
  list.addEventListener('dragend', endDrag);
  list.addEventListener('change', async (event) => {
    const id = event.target.dataset.noteComplete;
    if (!id) return;
    try {
      await change({ action: 'complete', id, done: event.target.checked });
    } catch (error) {
      event.target.checked = !event.target.checked;
      status.textContent = error.message;
    }
  });
  function isEditing(note) {
    return draft?.id === note.id;
  }
  function hasChanges(note) {
    return isEditing(note) && draft.text !== startingText();
  }
  const noteActions = {
    edit: openSavedNote,
    discuss: async (note) => openDiscuss(await change({ action: 'discuss', id: note.id })),
    delete: async (note) => {
      const editing = isEditing(note);
      if (hasChanges(note)) throw Error('Save or cancel your draft before deleting this note.');
      await change({ action: 'delete', id: note.id });
      if (editing) closeEditor();
    },
  };
  list.addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-note-action]');
    if (!button || saving()) return;
    const { noteId } = button.closest('[data-note-id]').dataset;
    const note = current.notes.find((entry) => entry.id === noteId);
    try {
      await noteActions[button.dataset.noteAction](note);
    } catch (error) {
      status.textContent = error.message;
    }
  });
  window.localNotesUI = {
    refresh,
    get notes() {
      return current.notes;
    },
    edit(id) {
      const note = current.notes.find((entry) => entry.id === id);
      if (note && !busy) openSavedNote(note);
    },
  };
  async function watchNotes() {
    await window.factoryIssueStartup?.ready;
    void refresh();
    setInterval(() => void refresh(), 3000);
  }
  void watchNotes();
})();
