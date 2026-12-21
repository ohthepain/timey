// Runs in the opaque-origin preview. The parent never receives DOM or source code.
export function previewTools(saved) {
  const selector = 'h1,h2,p,button,input,article,li,output';
  let mode = 'browse';
  let selected;
  let drag;
  let started;
  const edits = { ...saved };
  const send = (type, data) => parent.postMessage({ type, ...data }, '*');
  function pathOf(element) {
    const parts = [];
    while (element && element !== document.body && element.parentElement) {
      const index = [...element.parentElement.children].indexOf(element);
      parts.unshift(element.localName + ':nth-child(' + (index + 1) + ')');
      element = element.parentElement;
    }
    return 'body > ' + parts.join(' > ');
  }
  function apply(element, patch) {
    const style = element.style;
    for (const key of ['width', 'height', 'padding', 'margin']) {
      if (Number.isFinite(patch[key])) style[key] = patch[key] + 'px';
    }
    if ([patch.x, patch.y].every(Number.isFinite)) {
      style.translate = patch.x + 'px ' + patch.y + 'px';
    }
    applyText(element, patch.text);
  }
  function applyText(element, text) {
    if (typeof text === 'string' && !element.childElementCount && element.textContent !== text)
      element.textContent = text;
  }
  function render() {
    for (const element of document.querySelectorAll(selector)) {
      const patch = edits[pathOf(element)];
      if (patch) apply(element, patch);
    }
  }
  if (Object.keys(saved).length) {
    render();
    new MutationObserver(render).observe(document.body, { childList: true, subtree: true });
  }
  function label(element) {
    return (element.innerText || element.getAttribute('aria-label') || element.localName).slice(0, 200);
  }
  function select(element) {
    if (selected) selected.style.outline = '';
    selected = element;
    element.style.outline = '2px solid #6050cc';
    const style = getComputedStyle(element);
    const path = pathOf(element);
    send('edit-selection', {
      path,
      fields: {
        x: 0,
        y: 0,
        width: parseFloat(style.width),
        height: parseFloat(style.height),
        padding: parseFloat(style.paddingTop),
        margin: parseFloat(style.marginTop),
        text: element.childElementCount || element.matches('input') ? undefined : element.textContent,
        ...edits[path],
      },
    });
  }
  function patchSelection(patch) {
    if (!selected) return;
    const path = pathOf(selected);
    const value = { ...edits[path], ...patch };
    edits[path] = value;
    apply(selected, value);
    send('preview-edits', { edits });
  }
  function point(target) {
    const element = target.closest(selector) || target;
    send('preview-point', { label: label(element), path: pathOf(element) });
  }
  function snapshot(action) {
    if (mode !== 'record') return;
    const items = [...document.querySelectorAll('h1,h2,p,button,input,li,output')]
      .filter((el) => el.getClientRects().length)
      .slice(0, 80)
      .map((el) => {
        const { x, y, width, height } = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return {
          x,
          y,
          width,
          height,
          text: el.matches('input') ? el.value : el.innerText.slice(0, 200),
          background: style.backgroundColor,
          color: style.color,
        };
      });
    send('preview-step', {
      step: { action, items, at: Math.round(performance.now() - started), width: innerWidth, height: innerHeight },
    });
  }
  const observer = new MutationObserver(() => snapshot('Screen changed'));
  function switchMode(next) {
    observer.disconnect();
    if (selected) selected.style.outline = '';
    selected = drag = null;
    mode = next;
    if (mode === 'record') {
      started = performance.now();
      snapshot('Start');
      observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
    }
  }
  window.addEventListener('message', (event) => {
    if (event.source !== parent) return;
    if (event.data.type === 'preview-mode') switchMode(event.data.mode);
    if (event.data.type === 'preview-patch') patchSelection(event.data.patch);
  });
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (mode === 'point' && event.button === 0) {
        event.preventDefault();
        point(event.target);
      }
    },
    true
  );
  document.addEventListener(
    'pointerdown',
    (event) => {
      const element = event.target.closest(selector);
      if (mode !== 'edit' || !element) return;
      select(element);
      const current = { x: 0, y: 0, ...edits[pathOf(element)] };
      drag = { x: event.clientX - current.x, y: event.clientY - current.y };
      element.setPointerCapture(event.pointerId);
      event.preventDefault();
    },
    true
  );
  document.addEventListener('pointermove', (event) => {
    if (!drag) return;
    patchSelection({ x: event.clientX - drag.x, y: event.clientY - drag.y });
    select(selected);
  });
  document.addEventListener('pointerup', () => (drag = null));
  document.addEventListener('pointercancel', () => (drag = null));
  document.addEventListener('input', (event) => snapshot('Input ' + event.target.localName));
  document.addEventListener(
    'click',
    (event) => {
      if (mode === 'browse') return;
      if (mode === 'record') return snapshot('Click ' + label(event.target));
      event.preventDefault();
      event.stopImmediatePropagation();
    },
    true
  );
}
