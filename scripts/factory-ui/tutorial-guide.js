(() => {
  'use strict';
  const clamp = (n, max) => Math.max(0, Math.min(n, max));

  function movable(panel) {
    const handle = panel.querySelector('button');
    function move(x, y) {
      panel.style.left = clamp(x, innerWidth - panel.offsetWidth) + 'px';
      panel.style.top = clamp(y, innerHeight - panel.offsetHeight) + 'px';
    }
    handle.onpointerdown = (event) => {
      handle.setPointerCapture(event.pointerId);
      const x = event.clientX - panel.offsetLeft;
      const y = event.clientY - panel.offsetTop;
      handle.onpointermove = (e) => move(e.clientX - x, e.clientY - y);
    };
    handle.onlostpointercapture = () => (handle.onpointermove = null);
    handle.onkeydown = (event) => {
      const delta = { ArrowLeft: [-24, 0], ArrowRight: [24, 0], ArrowUp: [0, -24], ArrowDown: [0, 24] }[event.key];
      if (!delta) return;
      event.preventDefault();
      move(panel.offsetLeft + delta[0], panel.offsetTop + delta[1]);
    };
    return move;
  }

  function avoidTarget(x, y, panel, move) {
    const p = panel.getBoundingClientRect();
    if (Math.min(x - p.left, p.right - x, y - p.top, p.bottom - y) > 0)
      move(x > innerWidth / 2 ? 8 : innerWidth - p.width - 8, y > innerHeight / 2 ? 8 : innerHeight - p.height - 8);
  }

  function point(arrow, target, panel, move) {
    const box = target.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    avoidTarget(x, y, panel, move);
    const right = box.left < 38;
    arrow.hidden = Math.min(y, innerHeight - y, x, innerWidth - x) < 0;
    arrow.style.left = (right ? box.right + 4 : box.left - 34) + 'px';
    arrow.style.top = y - 16 + 'px';
    const glyph = right ? '←' : '→';
    if (arrow.textContent !== glyph) arrow.textContent = glyph;
  }

  function createPanel() {
    const panel = document.createElement('aside');
    panel.dataset.liveGuide = '';
    panel.setAttribute('aria-label', 'Live tutorial');
    panel.setAttribute('popover', 'manual');
    panel.style.cssText =
      'position:fixed;inset:16px 16px auto auto;margin:0;box-sizing:border-box;width:min(320px,96vw);max-height:90dvh;overflow:auto;padding:14px;border:1px solid #489887;border-radius:14px;background:light-dark(white,#192623);color:light-dark(#162623,white);box-shadow:0 5px 24px #0003;font:14px/1.45 system-ui;overflow-wrap:anywhere';
    panel.innerHTML = `<style>
      [data-live-guide] button{font:inherit;cursor:pointer;border:1px solid #879994;border-radius:7px;background:transparent;color:inherit;padding:4px 9px;margin:3px}
      [data-live-guide] button:disabled{opacity:.5;cursor:default}
      [data-guide-target]{outline:3px solid #199d80!important;outline-offset:3px;scroll-margin:40px}
    </style>
    <button style="cursor:move;touch-action:none" aria-label="Move tutorial" title="Drag or use arrow keys">⠿ Move</button>
    <button data-exit style="float:right">Exit tutorial</button>
    <div aria-live="polite"><small></small><br><strong data-guide-instruction></strong>
    <div data-guide-status-text></div></div>
    <div data-result></div><div role="alert"></div>
    <button data-back>Back</button><button data-next>Next</button><button data-skip>Skip step</button>`;
    const arrow = document.createElement('span');
    arrow.dataset.guideArrow = '';
    arrow.setAttribute('aria-hidden', 'true');
    arrow.style.cssText =
      'position:fixed;pointer-events:none;font:bold 30px/32px system-ui;color:#129576;text-shadow:0 0 3px white';
    panel.append(arrow);
    document.body.append(panel);
    panel.showPopover();
    return { panel, arrow, move: movable(panel) };
  }

  function matchesKey(step, event) {
    return event.type !== 'keydown' || [undefined, event.key].includes(step.key);
  }

  function requested(step, event) {
    if (!event.isTrusted && event.type !== 'design-saved') return false;
    if (step.away()) return false;
    return matchesKey(step, event);
  }

  function hasInput(event, target) {
    if (event.type !== 'input') return true;
    return Boolean(String(target.value ?? target.textContent).trim());
  }

  function observe(step, advance, signal) {
    document.addEventListener(
      step.event,
      (event) => {
        if (!requested(step, event)) return;
        const target = step.resolve();
        if (!event.composedPath().includes(target)) return;
        if (!hasInput(event, target)) return;
        advance('performed');
      },
      { capture: true, signal }
    );
  }

  function stepMessage(step, away, target) {
    if (away) return 'Return to ' + step.page + ' to continue.';
    if (target) return step.expected ?? '';
    return '“' + step.name + '” is unavailable. The site may have changed.';
  }

  function activeTarget(step, away) {
    if (away) return null;
    const node = step.resolve();
    return node?.checkVisibility() && !node.matches(':disabled,[aria-disabled=true]') ? node : null;
  }

  function track(ui, step, signal) {
    const { panel, arrow, move } = ui;
    const skip = panel.querySelector('[data-skip]');
    const status = panel.querySelector('[data-guide-status-text]');
    let current;
    function highlight(target) {
      if (current !== target) {
        current?.removeAttribute('data-guide-target');
        current = target;
        target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      target?.toggleAttribute('data-guide-target', true);
    }
    function update() {
      if (signal.aborted) return;
      const away = step.away();
      const target = activeTarget(step, away);
      highlight(target);
      skip.toggleAttribute('hidden', [away, target].some(Boolean));
      const message = stepMessage(step, away, target);
      if (status.textContent !== message) status.textContent = message;
      if (target) point(arrow, target, panel, move);
      else arrow.hidden = true;
      requestAnimationFrame(update);
    }
    signal.addEventListener('abort', () => {
      current?.removeAttribute('data-guide-target');
      arrow.hidden = true;
    });
    update();
  }

  function controlName(node) {
    return (
      [
        node.getAttribute('aria-label'),
        node.title,
        node.labels?.[0]?.innerText,
        node.innerText,
        node.placeholder,
        node.id,
      ]
        .find(Boolean)
        ?.trim() ?? ''
    );
  }

  function findLive(root, { id, name, tag }) {
    if (![root, name].every(Boolean)) return null;
    const nodes = id
      ? root.querySelectorAll('#' + CSS.escape(id))
      : root.querySelectorAll(
          tag ? CSS.escape(tag) : 'button,a,input,textarea,summary,select,[role=button],[role=tab]'
        );
    return uniqueControl(nodes, name, tag);
  }
  function uniqueControl(nodes, name, tag) {
    const matches = Array.from(nodes).filter(
      (node) =>
        !node.closest('[data-live-guide]') &&
        node.checkVisibility() &&
        [undefined, node.localName].includes(tag) &&
        controlName(node) === name
    );
    return matches.length === 1 ? matches[0] : null;
  }

  window.liveControl = findLive;
  window.startLiveGuide = ({ steps, complete, remote, session, resume = { index: 0 } }) => {
    window.closeLiveGuide?.();
    const ui = createPanel();
    const { panel } = ui;
    const result = panel.querySelector('[data-result]');
    const instruction = panel.querySelector('strong');
    const outcomes = new Map(resume.outcomes);
    let index = clamp(resume.index, steps.length);
    function remember() {
      const state = { ...session, index, outcomes: [...outcomes] };
      sessionStorage.setItem('live-review-guide', JSON.stringify(state));
    }
    if (session) window.addEventListener('pagehide', remember);
    let controller;
    function close() {
      controller?.abort();
      window.removeEventListener('pagehide', remember);
      panel.remove();
      if (window.closeLiveGuide === close) window.closeLiveGuide = null;
    }
    window.closeLiveGuide = close;
    function navigate(action) {
      if (remote) return remote.send(action);
      if (action === 'exit') return close();
      if (['performed', 'skip'].includes(action)) outcomes.set(index, action);
      index += { back: -1, next: 1, performed: 1, skip: 1 }[action];
      render();
    }
    for (const action of ['exit', 'back', 'next', 'skip'])
      panel.querySelector('[data-' + action + ']').onclick = () => navigate(action);

    function controls(step) {
      const position = remote ?? { index, total: steps.length };
      panel.querySelector('[data-back]').disabled = position.index === 0;
      panel.querySelector('[data-next]').hidden = !step;
      panel.querySelector('[data-skip]').hidden = true;
      panel.querySelector('small').textContent = step
        ? 'Step ' + (position.index + 1) + ' of ' + position.total + ' · Live changes are saved'
        : '';
    }

    function render() {
      controller?.abort();
      controller = new AbortController();
      const step = steps[index];
      result.replaceChildren();
      panel.querySelector('[role=alert]').textContent = '';
      panel.querySelector('[data-guide-status-text]').textContent = '';
      controls(step);
      if (!step) return finish();
      instruction.textContent = step.instruction;
      if (step.connect) return step.connect(panel, navigate, controller.signal, index, steps.length);
      observe(step, navigate, controller.signal);
      track(ui, step, controller.signal);
    }
    function finish() {
      const done = steps.every((_, i) => outcomes.get(i) === 'performed');
      instruction.textContent = done
        ? 'Walkthrough complete'
        : 'End of tutorial. Some steps were skipped or not performed.';
      if (done) complete(panel, close);
    }
    render();
  };
})();

export const showTimeyStep = ({ step, index, total }, send) => {
  const { instruction, expected, live } = step;
  const page = live.page;
  window.startLiveGuide({
    remote: { index, total, send },
    steps: [
      {
        ...live,
        instruction,
        expected,
        resolve: () => window.liveControl(document, live),
        away: () => page.startsWith('/') && page !== location.pathname,
      },
    ],
  });
};
