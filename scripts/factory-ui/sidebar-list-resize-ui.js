(() => {
  const sidebar = document.querySelector('.sidebar-content');
  if (!sidebar) return;

  const min = 52;
  const max = 520;
  const storageKey = (id) => 'factory.sidebar-list-height:' + id;
  const properties = new Map();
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

  function propertyFor(id) {
    const existing = properties.get(id);
    if (existing) return existing;
    const property = '--sidebar-list-height-' + properties.size;
    properties.set(id, property);
    const saved = preferredHeight(id);
    if (saved) sidebar.style.setProperty(property, Math.max(min, Math.min(max, saved)) + 'px');
    return property;
  }

  function listStyle(id, fallback = 260) {
    return '--sidebar-list-height:var(' + propertyFor(id) + ',' + fallback + 'px)';
  }

  function showHeight(grip, list) {
    grip.setAttribute('aria-valuenow', String(list.clientHeight));
  }

  function resize(grip, list, height) {
    const next = Math.max(min, Math.min(max, Math.round(height)));
    sidebar.style.setProperty(propertyFor(list.id), next + 'px');
    showHeight(grip, list);
  }

  function target(event) {
    const grip = event.target.closest('[data-sidebar-list-grip]');
    if (!grip) return null;
    const list = document.getElementById(grip.getAttribute('aria-controls'));
    return list && { grip, list };
  }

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

  for (const [id, fallback] of [
    ['sidebar-chat-list', 130],
    ['local-note-list', 260],
  ]) {
    document.getElementById(id)?.setAttribute('style', listStyle(id, fallback));
  }
  window.sidebarListResize = { listStyle };
})();
