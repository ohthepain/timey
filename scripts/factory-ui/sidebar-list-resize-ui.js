(() => {
  const sidebar = document.querySelector('.sidebar-content');
  if (!sidebar) return;

  const min = 52;
  const max = 520;
  const storageKey = (id) => 'factory.sidebar-list-height:' + id;
  const modeKey = (id) => 'factory.sidebar-list-scroll:' + id;
  const lists = new Map();
  let drag;

  function readHeight(id) {
    try {
      return Number(localStorage.getItem(storageKey(id))) || null;
    } catch {
      return null;
    }
  }

  function saveHeight(id, height) {
    try {
      localStorage.setItem(storageKey(id), String(height));
    } catch {}
  }

  function preferredHeight(id) {
    const saved = readHeight(id);
    if (saved || id !== 'sidebar-chat-list') return saved;
    const previous = window.timeyView.read('sidebar-chat-list-height');
    if (previous) saveHeight(id, previous);
    return previous;
  }

  function settingsFor(id) {
    const existing = lists.get(id);
    if (existing) return existing;
    const property = '--sidebar-list-height-' + lists.size;
    const saved = preferredHeight(id);
    if (saved) sidebar.style.setProperty(property, Math.max(min, Math.min(max, saved)) + 'px');
    const settings = { property, limit: 5, scrollWithin: false };
    try {
      settings.scrollWithin = localStorage.getItem(modeKey(id)) === 'true';
    } catch {}
    lists.set(id, settings);
    return settings;
  }

  function listStyle(id, fallback = 260) {
    return '--sidebar-list-height:var(' + settingsFor(id).property + ',' + fallback + 'px)';
  }

  function controlledList(button, root = document) {
    return root.getElementById(button.getAttribute('aria-controls'));
  }

  function updateList(list) {
    const { scrollWithin, limit } = settingsFor(list.id);
    const items = [...list.children].filter((item) => !item.classList.contains('sidebar-empty'));
    list.toggleAttribute('data-sidebar-list-scroll', scrollWithin);
    const visibleCount = scrollWithin ? items.length : limit;
    for (const [index, item] of items.entries()) item.hidden = index >= visibleCount;
    const more = list.parentElement.querySelector(':scope > [data-sidebar-list-more]');
    const grip = list.parentElement.querySelector(':scope > [data-sidebar-list-grip]');
    more.hidden = items.length <= visibleCount;
    grip.hidden = !scrollWithin || items.length === 0;
  }

  function prepare(root) {
    for (const button of root.querySelectorAll('[data-sidebar-list-toggle]')) {
      const list = controlledList(button, root);
      button.setAttribute('aria-pressed', String(settingsFor(list.id).scrollWithin));
      updateList(list);
    }
  }

  function showHeight(grip, list) {
    grip.setAttribute('aria-valuenow', String(list.clientHeight));
  }

  function resize(grip, list, height) {
    const next = Math.max(min, Math.min(max, Math.round(height)));
    sidebar.style.setProperty(settingsFor(list.id).property, next + 'px');
    showHeight(grip, list);
  }

  function target(event) {
    const grip = event.target.closest('[data-sidebar-list-grip]');
    if (!grip) return null;
    const list = controlledList(grip);
    return list && { grip, list };
  }

  sidebar.addEventListener('click', (event) => {
    const button = event.target.closest('[data-sidebar-list-toggle], [data-sidebar-list-more]');
    if (!button) return;
    event.preventDefault();
    const list = controlledList(button);
    const settings = settingsFor(list.id);
    if (button.hasAttribute('data-sidebar-list-toggle')) {
      settings.scrollWithin = !settings.scrollWithin;
      try {
        localStorage.setItem(modeKey(list.id), String(settings.scrollWithin));
      } catch {}
      button.setAttribute('aria-pressed', String(settings.scrollWithin));
    } else {
      settings.limit = Math.min(settings.limit * 2, list.children.length);
    }
    updateList(list);
  });

  sidebar.addEventListener('focusin', (event) => {
    const subject = target(event);
    if (subject) showHeight(subject.grip, subject.list);
  });
  sidebar.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !event.isPrimary) return;
    const subject = target(event);
    if (!subject) return;
    event.preventDefault();
    subject.grip.focus({ preventScroll: true });
    subject.grip.setPointerCapture(event.pointerId);
    drag = { ...subject, y: event.clientY, height: subject.list.clientHeight };
  });
  sidebar.addEventListener('pointermove', (event) => {
    if (!drag?.grip.hasPointerCapture(event.pointerId)) return;
    resize(drag.grip, drag.list, drag.height + event.clientY - drag.y);
  });
  sidebar.addEventListener('lostpointercapture', (event) => {
    if (drag?.grip !== event.target) return;
    if (drag.height !== drag.list.clientHeight) saveHeight(drag.list.id, drag.list.clientHeight);
    drag = null;
  });
  sidebar.addEventListener('keydown', (event) => {
    const subject = target(event);
    if (!subject) return;
    const { grip, list } = subject;
    const current = list.clientHeight;
    const sizes = { ArrowUp: current - 26, ArrowDown: current + 26, Home: min, End: max };
    if (!Object.hasOwn(sizes, event.key)) return;
    event.preventDefault();
    resize(grip, list, sizes[event.key]);
    saveHeight(list.id, list.clientHeight);
  });

  document.getElementById('sidebar-chat-list').style.cssText = listStyle('sidebar-chat-list', 130);
  document.getElementById('local-note-list').style.cssText = listStyle('local-note-list');
  prepare(document);
  window.sidebarListResize = { listStyle, prepare, updateList };
})();
