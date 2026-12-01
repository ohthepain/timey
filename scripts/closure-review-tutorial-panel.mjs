export function showClosureReviewTutorial(steps, css) {
  if (window !== window.top) return;
  window.addEventListener('DOMContentLoaded', () => mount(steps, css), { once: true });

  function mount(steps, css) {
    const saved = sessionStorage.getItem('closure-review-tutorial');
    const state = saved ? JSON.parse(saved) : { index: -1, outcomes: {}, open: true };
    const style = document.createElement('style');
    style.textContent = css;
    document.head.append(style);
    const panel = document.createElement('aside');
    panel.id = 'closure-tutorial';
    panel.setAttribute('aria-label', 'Closure review guide');
    panel.setAttribute('popover', 'manual');
    panel.innerHTML = `
      <button type="button" class="tutorial-close" data-tutorial-action="close" aria-label="Close guide">×</button>
      <p class="tutorial-progress" aria-live="polite"></p>
      <h2 tabindex="-1"></h2>
      <p class="tutorial-instruction"></p>
      <p class="tutorial-expected"></p>
      <p class="tutorial-recovery" role="status"></p>
      <ul class="tutorial-results"></ul>
      <textarea class="tutorial-copy" aria-label="Tutorial report" readonly hidden></textarea>
      <div class="tutorial-actions"></div>`;
    const open = document.createElement('button');
    open.type = 'button';
    open.id = 'open-closure-tutorial';
    open.textContent = 'Reopen guide';
    const mark = document.createElement('div');
    mark.className = 'tutorial-target';
    mark.hidden = true;
    const arrow = document.createElement('div');
    arrow.className = 'tutorial-arrow';
    arrow.hidden = true;
    const [progress, title, instruction, expected, recovery, results, copy, actions] = [
      '.tutorial-progress',
      'h2',
      '.tutorial-instruction',
      '.tutorial-expected',
      '.tutorial-recovery',
      '.tutorial-results',
      '.tutorial-copy',
      '.tutorial-actions',
    ].map((selector) => panel.querySelector(selector));
    const close = panel.querySelector('.tutorial-close');
    panel.append(mark, arrow);
    document.body.append(panel, open);
    const step = () => steps[state.index];
    const frame = () => document.querySelector('#project-issues iframe');
    function root() {
      if (!step()?.frame) return document;
      const child = frame();
      return visible(child) ? child.contentDocument : null;
    }
    let observers;
    let listeners;
    let frameObservers;
    let frameListeners;
    let frameId = 0;
    let armed = false;
    let placed = false;

    function visible(node) {
      return Boolean(node?.checkVisibility({ visibilityProperty: true }) && node.getClientRects().length);
    }

    function target() {
      const current = step();
      const scope = root();
      if (!current || !scope) return null;
      const field = scope.querySelector(current.target);
      return visible(field) ? field : null;
    }

    function bounds(node) {
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      if (!step()?.frame) return rect;
      const parent = frame().getBoundingClientRect();
      return new DOMRect(rect.left + parent.left, rect.top + parent.top, rect.width, rect.height);
    }

    function attachPanel() {
      const parent = document.querySelector('dialog[open]:modal') || document.body;
      if (panel.parentElement !== parent) {
        panel.hidePopover();
        parent.append(panel);
      }
      if (!panel.matches(':popover-open')) panel.showPopover();
    }

    function dock(rect) {
      if (innerWidth < 720) return 'auto 12px 12px';
      const [top, bottom] = rect.top > innerHeight / 2 ? ['18px', 'auto'] : ['auto', '18px'];
      const [right, left] = rect.left > innerWidth * 0.45 ? ['auto', '18px'] : ['18px', 'auto'];
      return [top, right, bottom, left].join(' ');
    }

    function position(rect) {
      if (!rect || placed) return;
      panel.style.inset = dock(rect);
      placed = true;
    }

    function onScreen(rect) {
      return rect && rect.right > 0 && rect.bottom > 0 && rect.top < innerHeight;
    }

    function pointAt(rect) {
      const inViewport = onScreen(rect);
      mark.hidden = arrow.hidden = !inViewport;
      if (!inViewport) return;
      Object.assign(mark.style, {
        left: rect.left + 'px',
        top: rect.top + 'px',
        width: rect.width + 'px',
        height: rect.height + 'px',
      });
      const dock = panel.getBoundingClientRect();
      const y = rect.top + rect.height / 2;
      const x = rect.left + rect.width / 2;
      const startX = Math.max(dock.left, Math.min(dock.right, x));
      const startY = Math.max(dock.top, Math.min(dock.bottom, y));
      const endX = Math.max(rect.left, Math.min(rect.right, startX));
      const endY = Math.max(rect.top, Math.min(rect.bottom, startY));
      const dx = endX - startX;
      const dy = endY - startY;
      Object.assign(arrow.style, {
        left: startX + 'px',
        top: startY + 'px',
        width: Math.hypot(dx, dy) + 'px',
        transform: `rotate(${Math.atan2(dy, dx)}rad)`,
      });
      arrow.hidden = Math.hypot(dx, dy) < 14 || !step()?.event;
    }

    function ready() {
      const scope = root();
      return Boolean(scope && step()?.ready(scope));
    }

    function changeText(field, value) {
      if (field.textContent !== value) field.textContent = value;
    }

    function sync() {
      frameId = 0;
      if (!state.open) return;
      if (armed && ready()) return advance('Observed');
      attachPanel();
      const node = target();
      const rect = bounds(node);
      position(rect);
      pointAt(rect);
      changeText(recovery, hint(node));
    }

    function hint(node) {
      const current = step();
      if (!current) return '';
      const outcome = state.outcomes[current.id];
      if (outcome) return 'Recorded as ' + outcome.toLowerCase() + '. Back and Next keep your result.';
      if (!node) return 'This control is unavailable here. Return to the preceding step or use Next.';
      return '';
    }

    function schedule() {
      if (!frameId && state.open) frameId = requestAnimationFrame(sync);
    }

    function observeAction(event) {
      const current = step();
      if (!event.composedPath().includes(target())) return;
      if (current.event !== event.type && !valueAccepted(current, event)) return;
      armed = true;
      schedule();
    }

    function finishValueKey(event) {
      return event.type === 'keydown' && event.key === 'Enter' && !event.shiftKey;
    }

    function validValue(current, event) {
      return current.event === 'value' && !event.isComposing && ready();
    }

    function valueAccepted(current, event) {
      if (!validValue(current, event)) return false;
      if (event.type === 'focusout') return true;
      if (!finishValueKey(event)) return false;
      event.preventDefault();
      return true;
    }

    function observe(scope, abort) {
      const observer = new MutationObserver((records) => {
        if (records.some(({ target }) => !panel.contains(target))) schedule();
      });
      observer.observe(scope, { subtree: true, childList: true, attributes: true, characterData: true });
      const capture = { capture: true, signal: abort.signal };
      for (const event of ['click', 'change', 'keydown', 'focusout']) {
        scope.addEventListener(event, observeAction, capture);
      }
      scope.addEventListener('scroll', schedule, capture);
      return observer;
    }

    function observeFrame() {
      frameListeners?.abort();
      frameObservers?.disconnect();
      const doc = frame()?.contentDocument;
      if (!doc) return;
      frameListeners = new AbortController();
      frameObservers = observe(doc, frameListeners);
      schedule();
    }

    function mountListeners() {
      listeners = new AbortController();
      observers = observe(document, listeners);
      addEventListener(
        'resize',
        () => {
          placed = false;
          schedule();
        },
        { signal: listeners.signal }
      );
      document.addEventListener(
        'load',
        (event) => {
          if (event.target === frame()) observeFrame();
        },
        { capture: true, signal: listeners.signal }
      );
      observeFrame();
    }

    function unmountListeners() {
      listeners?.abort();
      observers?.disconnect();
      frameListeners?.abort();
      frameObservers?.disconnect();
      cancelAnimationFrame(frameId);
      frameId = 0;
    }

    function button(action, label) {
      const control = document.createElement('button');
      control.type = 'button';
      control.dataset.tutorialAction = action;
      control.textContent = label;
      return control;
    }

    const outline = [
      'Open Review and check the launch boundary.',
      'Close, review, reopen and close the same filed issue again.',
      'Compare reports, status and date order.',
      'Close a Boss batch and confirm its exclusion.',
      'Delete the disposable issue and read its retained reports.',
    ];
    const controls = {
      summary: [
        ['go', 'Go'],
        ['close', 'Cancel'],
      ],
      journey: [
        ['back', 'Back'],
        ['next', 'Next'],
        ['skip', 'Skip'],
        ['confirm', 'I confirm'],
        ['fail', 'Not working'],
        ['restart', 'Restart'],
      ],
      complete: [
        ['back', 'Back'],
        ['copy', 'Copy report'],
        ['restart', 'Restart'],
      ],
    };

    function entries(mode) {
      if (mode === 'summary') return outline;
      if (mode === 'journey') return [];
      return steps.map((item) => `${item.expected} ${state.outcomes[item.id] || 'Unverified'}.`);
    }

    const views = {
      summary: {
        id: 'summary',
        title: 'Tutorial: Daily closure review',
        instruction: 'Steps:',
        expected: 'Notes: This is a disposable local Factory project with sample verification evidence.',
        progress: '',
        mode: 'summary',
      },
      complete: {
        id: 'complete',
        title: 'Tutorial results',
        instruction: '',
        expected: '',
        progress: '',
        mode: 'complete',
      },
    };

    function view() {
      const current = step();
      if (current)
        return {
          ...current,
          title: 'Daily closure review',
          progress: `Step ${state.index + 1} of ${steps.length}`,
          mode: 'journey',
        };
      return state.index === -1 ? views.summary : views.complete;
    }

    function renderView({ id, title: heading, instruction: prompt, expected: outcome, progress: count, mode }) {
      panel.dataset.step = id;
      title.textContent = heading;
      instruction.textContent = prompt;
      expected.textContent = outcome;
      progress.textContent = count;
      recovery.textContent = '';
      results.replaceChildren(
        ...entries(mode).map((text) => {
          const item = document.createElement('li');
          item.textContent = text;
          return item;
        })
      );
      copy.hidden = true;
      actions.replaceChildren(...controls[mode].map(([key, text]) => button(key, text)));
      if (state.index === 0) actions.querySelector('[data-tutorial-action="back"]').disabled = true;
    }

    function render() {
      sessionStorage.setItem('closure-review-tutorial', JSON.stringify(state));
      open.hidden = state.open;
      if (!state.open) {
        panel.hidePopover();
        return;
      }
      renderView(view());
      attachPanel();
      schedule();
    }

    function navigate(index) {
      armed = false;
      placed = false;
      panel.style.inset = '';
      state.index = Math.min(steps.length, Math.max(-1, index));
      render();
      const field = target();
      if (field) field.scrollIntoView({ block: 'center', inline: 'nearest' });
      title.focus({ preventScroll: true });
    }

    function advance(outcome) {
      if (outcome && step()) state.outcomes[step().id] = outcome;
      navigate(state.index + 1);
    }

    function closeGuide() {
      state.open = false;
      armed = false;
      unmountListeners();
      render();
      open.focus();
    }

    async function copyReport() {
      copy.value = [
        'Can I review every new filed-issue closure in Factory?',
        'Real local Factory app with disposable issues and seeded sample evidence.',
        ...steps.map((item) => [item.instruction, item.expected, state.outcomes[item.id] || 'Unverified'].join(' ')),
        'This walkthrough records guide observations and your answers.',
      ].join('\n');
      try {
        await navigator.clipboard.writeText(copy.value);
        recovery.textContent = 'Report copied.';
      } catch {
        copy.hidden = false;
        copy.select();
      }
    }

    const handlers = {
      go: () => navigate(0),
      close: closeGuide,
      back: () => navigate(state.index - 1),
      next: () => advance(),
      skip: () => advance('Skipped'),
      fail: () => advance('Failed'),
      confirm: () => advance(!step()?.event && ready() ? 'Observed' : 'User-confirmed'),
      copy: () => void copyReport(),
      restart: async () => {
        actions.querySelector('[data-tutorial-action="restart"]').disabled = true;
        try {
          location.href = await window.restartClosureReviewFixture();
        } catch (error) {
          actions.querySelector('[data-tutorial-action="restart"]').disabled = false;
          recovery.textContent = error.message;
        }
      },
    };
    close.onclick = closeGuide;
    actions.onclick = (event) => handlers[event.target.dataset.tutorialAction]?.();
    open.onclick = () => {
      state.open = true;
      mountListeners();
      render();
      title.focus({ preventScroll: true });
    };
    if (state.open) mountListeners();
    render();
  }
}
