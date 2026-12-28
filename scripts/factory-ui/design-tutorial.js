(() => {
  'use strict';

  const completionKey = (id, behavior) => 'walkthrough:' + id + ':' + behavior;
  const drafts = new Map();
  const names = { design: 'Design mode', selected: 'Closure title', draft: 'Design comment', saved: 'Save comment' };
  const closure = (id) => document.querySelector(`[data-closure-entry="${CSS.escape(id)}"]`);

  window.tutorialMarkup = ({ id, tutorials = [], designComments = [] }, escape) =>
    tutorials
      .map((behavior) => {
        const complete = sessionStorage.getItem(completionKey(id, behavior.id));
        return `<section data-tutorial="${escape(behavior.id)}">
      <div><strong>${escape(behavior.title)}</strong><button class="small-button" data-start="show">Show me</button></div>
      <div>${escape(behavior.question)}<button class="small-button" data-start="verify">Verify this</button></div>
      <p data-guide-status>${complete ? 'Walkthrough complete · ' : ''}Human verdict · ${escape(behavior.verdict ?? 'Pending')}</p>
      <div><button class="small-button" data-design-mode>Design mode</button>
      <span class="muted">Select the closure title to save a project comment.</span></div>
      <section data-editor hidden>
        <label class="field">Design comment<textarea data-design-comment rows="2" maxlength="4000"></textarea></label>
        <button data-design-save class="small-button" disabled>Save comment</button>
        <p role="alert"></p>
      </section>
      ${designComments.map(({ text }) => `<p data-design-saved>Title comment · ${escape(text)}</p>`).join('')}
    </section>`;
      })
      .join('');

  function update(post, id, behavior, change) {
    return post('closure-review', { action: 'tutorial', id, tutorial: { behavior, ...change } });
  }

  function renderEditor(row, draft) {
    const editing = ['editing', 'saving'].includes(draft.phase);
    const saving = draft.phase === 'saving';
    const comment = row.querySelector('[data-design-comment]');
    row.querySelector('[data-design-mode]').setAttribute('aria-pressed', draft.phase !== 'idle');
    row.querySelector('[data-design-target]').disabled = draft.phase === 'idle';
    row.querySelector('[data-editor]').hidden = !editing;
    if (comment.value !== draft.text) comment.value = draft.text;
    comment.readOnly = saving;
    row.querySelector('[data-design-save]').disabled = saving || !draft.text.trim();
    row.querySelector('[data-editor] [role=alert]').textContent = draft.error;
  }

  function confirmComment(id, text, saved) {
    if (saved.target !== id || saved.text !== text) throw Error('Could not confirm this comment.');
    closure(id)
      ?.querySelector('[data-design-save]')
      .dispatchEvent(new Event('design-saved', { bubbles: true }));
  }
  async function saveComment(id, draft, post, refresh) {
    const text = draft.text.trim();
    if (draft.phase !== 'editing') return;
    draft.phase = 'saving';
    draft.error = '';
    renderEditor(closure(id), draft);
    try {
      const saved = await update(post, id, 'design-comment', { target: id, text });
      confirmComment(id, text, saved);
      draft.phase = 'idle';
      draft.text = '';
      void refresh();
    } catch (error) {
      draft.phase = 'editing';
      draft.error = error.message;
    }
    const row = closure(id);
    if (row) renderEditor(row, draft);
  }

  window.restoreDesignDraft = ({ draft, id }) => {
    if (!draft) return;
    if (draft.phase === 'saving') return;
    drafts.set(id, draft);
  };

  window.bindDesignComments = (list, post, refresh) => {
    for (const mode of list.querySelectorAll('[data-design-mode]')) {
      const row = mode.closest('[data-closure-entry]');
      const id = row.dataset.closureEntry;
      const draft = drafts.get(id) ?? { phase: 'idle', text: '', error: '' };
      drafts.set(id, draft);
      renderEditor(row, draft);
      mode.onclick = () => {
        if (draft.phase === 'idle') draft.phase = 'selecting';
        renderEditor(row, draft);
      };
      row.querySelector('[data-design-target]').onclick = () => {
        if (draft.phase === 'selecting') draft.phase = 'editing';
        renderEditor(row, draft);
      };
      row.querySelector('[data-design-comment]').oninput = (event) => {
        draft.text = event.target.value;
        renderEditor(row, draft);
      };
      row.querySelector('[data-design-save]').onclick = () => {
        if (draft.text.trim()) return saveComment(id, draft, post, refresh);
      };
    }
  };

  function verdict(panel, close, behavior, escape, save) {
    const result = panel.querySelector('[data-result]');
    result.innerHTML =
      `<p>${escape(behavior.question)}</p>` +
      ['Clear', 'Unclear', 'Defer'].map((answer) => `<button class="small-button">${answer}</button>`).join('');
    result.onclick = async ({ target }) => {
      if (!target.matches('button')) return;
      result.inert = true;
      try {
        await save(target.textContent === 'Defer' ? 'Deferred' : target.textContent);
        close();
      } catch (failure) {
        panel.querySelector('[role=alert]').textContent = failure.message;
        result.inert = false;
      }
    };
  }

  window.openDesignTutorial = ({ button, entry, post, refresh, escape, review, resume }) => {
    const section = button.closest('[data-tutorial]');
    const behavior = entry.tutorials.find((item) => item.id === section.dataset.tutorial);
    const day = section.closest('[data-closure-day]').dataset.closureDay;
    const steps = behavior.steps.map(({ target, event, outcome, instruction }) => ({
      resolve: () => closure(entry.id)?.querySelector(target),
      away: () => window.reviewAway() || document.getElementById('closure-review-date').value !== day,
      instruction: outcome === 'selected' ? 'Select the closure title.' : instruction,
      event: outcome === 'saved' ? 'design-saved' : event,
      page: 'Review',
      name: names[outcome],
    }));
    window.startLiveGuide({
      steps,
      resume,
      session: { id: entry.id, day, mode: review ? 'review' : button.dataset.start, draft: drafts.get(entry.id) },
      complete(panel, close) {
        sessionStorage.setItem(completionKey(entry.id, behavior.id), 'complete');
        if (review) return review(panel, close);
        if (button.dataset.start === 'verify')
          return verdict(panel, close, behavior, escape, async (verdict) => {
            await update(post, entry.id, behavior.id, { verdict });
            await refresh();
          });
        const result = panel.querySelector('[data-result]');
        result.innerHTML = '<button class="small-button">Return to review</button>';
        result.firstChild.onclick = close;
      },
    });
  };
})();
