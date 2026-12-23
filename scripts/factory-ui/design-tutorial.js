(() => {
  'use strict';
  const completionKey = (id, behavior) => 'walkthrough:' + id + ':' + behavior;

  window.tutorialMarkup = ({ id, tutorials = [], designComments = [] }, escape) =>
    tutorials
      .map((behavior) => {
        const complete = sessionStorage.getItem(completionKey(id, behavior.id));
        return `<section data-tutorial="${escape(behavior.id)}">
      <label><input type="checkbox" data-project-data> Use project data</label>
      <p class="muted">Project mode saves comments on this closure. Otherwise, practice with disposable data.</p>
      <div><strong>${escape(behavior.title)}</strong><button class="small-button" data-start="show">Show me</button></div>
      <div>${escape(behavior.question)}<button class="small-button" data-start="verify">Verify this</button></div>
      <p data-guide-status>${complete ? 'Walkthrough complete · ' : ''}Human verdict · ${escape(behavior.verdict ?? 'Pending')}</p>
      ${designComments.map(({ text }) => `<p>Title comment · ${escape(text)}</p>`).join('')}
    </section>`;
      })
      .join('');

  function practiceBlock() {
    const bars = Array.from(
      { length: 44 },
      (_, i) => `<i style="height:${20 + Math.round(Math.abs(Math.cos(i * 0.72)) * 80)}%"></i>`
    ).join('');
    return `<strong>Sixteenth notes · 90 BPM</strong><div aria-hidden="true" data-practice-bars>${bars}</div>4 bars · 4/4`;
  }

  function workspace(project, title, escape) {
    return `<div data-guide-panel>
      <div data-design-header>${project ? 'Closure title' : 'Timey · Practice page'} <button data-design-mode class="small-button">Design mode</button></div>
      <div data-design-target role="button" tabindex="0" aria-disabled="true" aria-pressed="false">
        ${project ? '<strong>' + escape(title) + '</strong>' : practiceBlock()}
      </div>
      <div data-editor hidden>
        <label class="field">Design comment<textarea data-design-comment rows="2" maxlength="4000"></textarea></label>
        <button data-design-save class="small-button" disabled>Save comment</button>
        ${project ? '' : '<label><input type="checkbox" data-simulate> Simulate save failure</label>'}
      </div>
      <span data-guide-arrow aria-hidden="true"></span>
    </div>`;
  }

  function designActions(dialog, target, persist) {
    const find = (selector) => dialog.querySelector(selector);
    const tile = find('[data-design-target]');
    const comment = find('textarea');
    const save = find('[data-design-save]');
    tile.onkeydown = (event) => {
      if (!['Enter', ' '].includes(event.key)) return;
      event.preventDefault();
      tile.click();
    };
    comment.oninput = () => {
      save.disabled = !comment.value.trim();
    };
    function draftOutcome() {
      return comment.value.trim() && 'draft';
    }
    function draft() {
      if (find('[data-simulate]')?.checked) throw Error('Save failed. Clear the simulation and retry.');
      const text = comment.value.trim();
      if (tile.getAttribute('aria-pressed') !== 'true') return;
      return text;
    }
    async function saveComment() {
      const text = draft();
      if (!text) return;
      comment.readOnly = true;
      try {
        const saved = await persist({ target, text });
        if (saved.target !== target || saved.text !== text) throw Error('Could not confirm this comment. Retry.');
        const note = document.createElement('p');
        note.dataset.designSaved = '';
        note.textContent = '↳ ' + saved.text;
        tile.append(note);
        find('[data-editor]').hidden = true;
        tile.scrollIntoView({ block: 'nearest' });
        return 'saved';
      } finally {
        comment.readOnly = false;
      }
    }
    return ({ target: control }) => {
      if (control.closest('[data-design-mode]')) {
        control.disabled = true;
        control.textContent = '✓ Design mode on';
        tile.setAttribute('aria-disabled', 'false');
        return 'design';
      }
      if (control.closest('[data-design-target]')) {
        tile.setAttribute('aria-pressed', 'true');
        find('[data-editor]').hidden = false;
        return 'selected';
      }
      return control === save ? saveComment() : draftOutcome();
    };
  }

  function showResult(dialog, verify, behavior, update, escape) {
    const result = dialog.querySelector('[data-result]');
    if (!verify) {
      result.innerHTML = '<button class="small-button">Return to review</button>';
      result.firstChild.onclick = () => dialog.close();
    } else {
      result.innerHTML =
        `<p>${escape(behavior.question)}</p>` +
        ['Clear', 'Unclear', 'Defer'].map((answer) => `<button class="small-button">${answer}</button>`).join('');
      result.onclick = async ({ target }) => {
        if (!target.matches('button')) return;
        result.inert = true;
        try {
          await update({ verdict: target.textContent === 'Defer' ? 'Deferred' : target.textContent });
          dialog.close();
        } catch (failure) {
          dialog.querySelector('[role=alert]').textContent = failure.message;
          result.inert = false;
        }
      };
    }
    result.querySelector('button').focus();
  }

  function useProjectData(section, review) {
    return !review && section.querySelector('input').checked;
  }

  window.openDesignTutorial = ({ button, entry, post, refresh, escape, review }) => {
    const section = button.closest('[data-tutorial]');
    const behavior = entry.tutorials.find((item) => item.id === section.dataset.tutorial);
    const project = useProjectData(section, review);
    const dialog = document.createElement('dialog');
    dialog.className = 'design-tutorial';
    dialog.dataset.outcome = 'initial';
    dialog.setAttribute('aria-label', behavior.title);
    dialog.innerHTML = `<header>${button.textContent} · ${project ? 'Project' : 'Disposable'} data<button class="small-button">Exit tutorial</button></header>
      <h2>${escape(behavior.title)}</h2>
      <section aria-live="polite"><strong data-guide-instruction></strong><progress aria-label="Tutorial progress"></progress>
      <div data-result></div></section><p role="alert"></p>
      ${workspace(project, entry.title, escape)}`;
    document.body.append(dialog);
    dialog.querySelector('header button').onclick = () => dialog.close();
    dialog.addEventListener('close', refresh, { once: true });
    const update = (change) =>
      post('closure-review', { action: 'tutorial', id: entry.id, tutorial: { behavior: behavior.id, ...change } });
    const disposable = new Map();
    function practice({ target, text }) {
      disposable.set(target, { target, text });
      return disposable.get(target);
    }
    window.startTutorial({
      dialog,
      steps: behavior.steps,
      perform: designActions(dialog, project ? entry.id : 'practice', project ? update : practice),
      complete() {
        sessionStorage.setItem(completionKey(entry.id, behavior.id), 'complete');
        if (review) return review(dialog);
        showResult(dialog, button.dataset.start === 'verify', behavior, update, escape);
      },
    });
  };
})();
