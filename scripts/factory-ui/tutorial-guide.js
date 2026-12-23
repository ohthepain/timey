(() => {
  'use strict';

  function point(arrow, target, panel) {
    const bounds = panel.getBoundingClientRect();
    const box = target.getBoundingClientRect();
    const x = box.left - bounds.left;
    const y = box.top - bounds.top;
    const right = bounds.width - x - box.width;
    const bottom = bounds.height - y - box.height;
    const middle = x + box.width / 2;
    const center = y + box.height / 2;
    const choices = [
      ['left', x, x - 24, center, '→'],
      ['right', right, x + box.width + 24, center, '←'],
      ['top', y, middle, y - 24, '↓'],
      ['bottom', bottom, middle, y + box.height + 24, '↑'],
    ];
    const [side, , left, top, glyph] = choices.sort((a, b) => b[1] - a[1])[0];
    arrow.dataset.side = side;
    arrow.textContent = glyph;
    arrow.style.left = left + 'px';
    arrow.style.top = top + panel.scrollTop + 'px';
  }

  function matches(step, event) {
    return step?.event === event.type && event.target.closest(step.target);
  }

  window.startTutorial = ({ dialog, steps, perform, complete }) => {
    const panel = dialog.querySelector('[data-guide-panel]');
    const arrow = dialog.querySelector('[data-guide-arrow]');
    const progress = dialog.querySelector('progress');
    const instruction = dialog.querySelector('[data-guide-instruction]');
    const error = dialog.querySelector('[role=alert]');
    const controller = new AbortController();
    const { signal } = controller;
    let current;
    let busy = false;
    const position = () => {
      if (current) point(arrow, current, panel);
    };
    const size = new ResizeObserver(position);
    size.observe(panel);
    panel.addEventListener('load', position, { capture: true, signal });
    panel.addEventListener('scroll', position, { signal });
    dialog.addEventListener(
      'close',
      () => {
        controller.abort();
        size.disconnect();
        dialog.remove();
      },
      { once: true }
    );
    progress.max = steps.length;
    dialog.showModal();

    function show(index) {
      current?.removeAttribute('data-guide-target');
      progress.value = index;
      const step = steps[index];
      if (!step) {
        current = null;
        arrow.remove();
        instruction.textContent = 'Walkthrough complete';
        complete();
        return;
      }
      step.show?.();
      instruction.textContent = `Step ${index + 1} of ${steps.length} · ${step.instruction}`;
      current = dialog.querySelector(step.target);
      current.setAttribute('data-guide-target', '');
      current.scrollIntoView({ block: 'center', behavior: 'instant' });
      position();
      focusStep(current, step.event);
    }

    function focusStep(target, event) {
      if (event !== 'click' || !dialog.querySelector('textarea:focus')) target.focus({ preventScroll: true });
    }

    async function observe(event) {
      const step = steps[progress.value];
      if (busy || !matches(step, event)) return;
      busy = true;
      error.textContent = '';
      try {
        const outcome = await perform(event);
        advance(step, outcome);
      } catch (failure) {
        error.textContent = failure.message;
        current.scrollIntoView({ block: 'nearest' });
      } finally {
        busy = false;
      }
    }
    function advance(step, outcome) {
      if (!dialog.open || outcome !== step.outcome) return;
      dialog.dataset.outcome = outcome;
      show(progress.value + 1);
    }
    for (const event of new Set(steps.map((step) => step.event))) panel.addEventListener(event, observe, { signal });
    show(0);
  };
})();
