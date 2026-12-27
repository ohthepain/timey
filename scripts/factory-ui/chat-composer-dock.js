(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const sources = {
    project: { label: 'Project Discuss' },
    issue: { parameter: 'issue', label: 'Issue Discuss' },
    folder: { parameter: 'folder', label: 'Folder Discuss' },
    night: { parameter: 'run', label: 'Night Run' },
  };

  function conversationLabel(entry) {
    if (!entry) return '';
    const context = entry.context || sources[entry.kind].label;
    return entry.title ? context + ' · ' + entry.title : context;
  }

  window.workspaceDiscussion = ({ kind, ownerId }, request, post) => {
    const source = sources[kind];
    if (!source.parameter) return { request, post };
    return {
      fixedConversation: true,
      draftKey: () => ownerId,
      request(path) {
        const url = new URL(path, location.origin);
        if (url.pathname !== '/api/project-discuss') return request(path);
        url.searchParams.set(source.parameter, ownerId);
        return request('/api/' + kind + '-discuss' + url.search);
      },
      post: (_path, input) => post(kind + '-discuss-action', { ...input, [source.parameter + 'Id']: ownerId }),
    };
  };

  function responsiveControls(controls) {
    const more = $('chat-composer-more');
    const options = $('chat-composer-options');
    const slots = new Map();
    let width;

    function restore() {
      options.hidePopover();
      more.hidden = true;
      for (const [item, slot] of slots) slot.replaceWith(item);
      slots.clear();
      width = undefined;
    }

    function fit(row) {
      if (slots.size && width === row.clientWidth) return;
      restore();
      width = row.clientWidth;
      if (row.scrollWidth > width) showOverflow(row);
    }

    function showOverflow(row) {
      const secondary = row.querySelectorAll(
        'label:not(.discuss-icon-control), .small-button:not(#chat-composer-pin, #chat-composer-more), [data-context-breakdown]'
      );
      for (const item of secondary) {
        const slot = document.createComment('');
        slots.set(item, slot);
        item.replaceWith(slot);
        options.append(item);
      }
      more.hidden = false;
    }

    const observer = new ResizeObserver(() => fit(controls.closest('.discuss-composer-actions')));
    return {
      reset() {
        observer.disconnect();
        restore();
      },
      watch() {
        const row = controls.closest('.discuss-composer-actions');
        observer.observe(row);
        for (const group of row.children) observer.observe(group);
      },
    };
  }

  window.createChatComposerDock = ({ request, post, openConversation }) => {
    const dock = $('chat-composer-dock');
    const workspace = dock.parentElement;
    const back = $('chat-composer-back');
    const pin = $('chat-composer-pin');
    const switchPin = $('chat-composer-switch');
    const controls = $('chat-composer-controls');
    const target = $('chat-composer-target');
    const layout = responsiveControls(controls);
    const storageKey = 'pinned-chat-composer';
    let retained = window.timeyView.read(storageKey);
    let pinned;
    let active;
    let collapsed;
    let displayed;
    let pinning = false;

    function canEdit(composer) {
      const currentPin = pinned?.conversation().conversationId;
      return !retained || Boolean(currentPin && composer.conversation().conversationId === currentPin);
    }

    function display(composer) {
      if (displayed !== composer) {
        layout.reset();
        displayed?.hide();
        displayed = composer;
        composer?.show(dock, controls);
        if (composer) layout.watch();
      }
      dock.hidden = !composer;
      dock.parentElement.toggleAttribute('data-composer-docked', !dock.hidden);
    }

    function updatePinControls(entry) {
      const available = Boolean(entry?.conversationId);
      pin.disabled = pinning || !(retained || available);
      pin.setAttribute('aria-pressed', String(Boolean(retained)));
      back.disabled = !available;
    }

    function updateTarget(entry) {
      target.hidden = !retained;
      target.textContent = conversationLabel(entry?.conversationId ? entry : retained);
    }

    function updateSwitch() {
      const candidateId = visibleComposer()?.conversation().conversationId;
      switchPin.hidden = !retained || !candidateId || candidateId === retained.conversationId;
      switchPin.disabled = pinning;
    }

    function visibleComposer() {
      return dock.parentElement === workspace && active !== collapsed ? active : null;
    }

    function render() {
      const composer = pinned || visibleComposer();
      const entry = composer?.conversation();
      display(composer);
      updatePinControls(entry);
      updateTarget(entry);
      updateSwitch();
      updateTranscript();
    }

    function updateTranscript() {
      if (!active) return;
      active.reopen(collapsed === active && !retained);
      active.allowEdits(canEdit(active));
    }

    function release() {
      const old = pinned;
      pinned = undefined;
      if (old) {
        void old.flush();
        old.destroy();
      }
      $('pinned-chat-transcript').replaceChildren();
    }

    function restore() {
      if (!retained || !Object.hasOwn(sources, retained.kind) || typeof retained.conversationId !== 'string') {
        retained = null;
        return;
      }
      const { conversationId, ...workspaceChat } = retained;
      pinned = window.createProjectDiscussUI({
        ...window.workspaceDiscussion(workspaceChat, request, post),
        rootId: 'pinned-chat-transcript',
        idPrefix: 'pinned-',
        fixedConversation: true,
        exactConversation: conversationId,
        workspaceChat,
        composerChanged: render,
      }).composer;
      pinned.start();
      render();
    }

    function setPin(entry) {
      release();
      retained = entry;
      window.timeyView.write(storageKey, entry);
      if (entry) restore();
      render();
    }

    async function pinActive() {
      const entry = active?.conversation();
      if (!entry?.conversationId || pinning) return;
      pinning = true;
      render();
      await active.flush();
      pinning = false;
      setPin(entry);
      pin.focus();
    }

    pin.addEventListener('click', () => {
      if (!retained) return pinActive();
      collapsed = active;
      setPin(null);
      if (active) active.focusReopen();
      else $('project-tab-discuss').focus();
    });
    switchPin.addEventListener('click', pinActive);
    back.addEventListener('click', () => {
      const conversation = displayed?.conversation();
      if (conversation?.conversationId) openConversation(conversation);
    });

    return {
      restore,
      moveTo(region) {
        dock.parentElement.removeAttribute('data-composer-docked');
        (region || workspace).append(dock);
        render();
      },
      update(composer, visible) {
        if (visible) {
          if (active !== composer) collapsed = null;
          active = composer;
        } else if (active === composer) active = null;
        render();
      },
      edit(composer, message, queued) {
        if (!canEdit(composer)) return;
        collapsed = null;
        render();
        displayed?.editMessage(message, queued);
      },
      changed(composer) {
        if (active !== composer) return;
        collapsed = null;
        render();
      },
      render,
    };
  };
})();
