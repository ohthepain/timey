(() => {
  'use strict';

  const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeZone: 'UTC' });
  const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
  const actionFeedback = { review: 'Closure marked reviewed.', reopen: 'Issue reopened.' };

  function reportMarkup(behaviors, escape) {
    if (!behaviors.length) return '<p>No verified behaviors were recorded for this closure.</p>';
    return '<ul>' + behaviors.map((behavior) => `<li>${escape(behavior)}</li>`).join('') + '</ul>';
  }

  function evidenceMarkup({ behaviors, guide = { observations: behaviors }, details, reviewKind }, escape) {
    const evidence = guide.observations;
    const summary = reviewKind === 'summary' && details ? '<p>' + escape(details) + '</p>' : '';
    const more =
      evidence.length > 2
        ? `<details><summary>More evidence (${evidence.length - 2})</summary>${reportMarkup(evidence.slice(2), escape)}</details>`
        : '';
    return summary + reportMarkup(evidence.slice(0, 2), escape) + more;
  }

  function reopenMarkup(canReopen) {
    if (!canReopen) return '';
    return `<details data-closure-disclosure>
      <summary>Reopen</summary>
      <form data-closure-reopen>
        <label class="field">Comment <textarea name="comment" rows="3" maxlength="4000"></textarea></label>
        <button type="submit" class="small-button">Reopen issue</button>
      </form>
    </details>`;
  }

  function originalMarkup({ issueId, issueExists }) {
    if (!issueExists) return '<span class="muted">Original issue deleted</span>';
    return `<a href="/?issue=${encodeURIComponent(issueId)}" data-closure-original>Open original issue</a>`;
  }

  function missingMessage(investigation) {
    return investigation
      ? 'The investigation report is unavailable.'
      : 'Required tutorial missing. Repair the recording to review this change.';
  }

  function reviewAction({ reviewKind, reportUrl, tutorials, investigation }, escape) {
    if (reviewKind === 'report') return `<a href="${escape(reportUrl)}">Open investigation report</a>`;
    if (reviewKind === 'missing') return '<span>' + missingMessage(investigation) + '</span>';
    if (reviewKind !== 'tutorial') return '';
    return tutorialButton(tutorials);
  }

  function tutorialButton(tutorials) {
    return `<button type="button" class="small-button" data-review-guide>${tutorials?.length ? 'Review' : 'Show me'}</button>`;
  }

  function reviewStatus(reviewedAt) {
    return `<span data-closure-status data-reviewed="${Boolean(reviewedAt)}" tabindex="-1">${reviewedAt ? 'Reviewed' : 'Unreviewed'}</span>`;
  }

  function numberedTitle(number, title) {
    return number ? '#' + number + ' ' + title : title;
  }

  function titleMarkup({ tutorials }, heading) {
    if (!tutorials?.some(({ id }) => id === 'design-comment')) return heading;
    return `<button class="small-button" data-design-target disabled>${heading}</button>`;
  }

  function entryMarkup(entry, escape) {
    const { id, issueId, issueNumber, title, closedAt, reviewedAt, canReopen } = entry;
    const heading = numberedTitle(issueNumber, title);
    if (entry.group)
      return `<article data-closure-entry="${escape(id)}" data-view-key="${escape(id)}" data-issue-id="${escape(issueId)}">
      <header data-closure-heading><h3>${escape(heading)}</h3>${originalMarkup(entry)}</header>
    </article>`;
    return `<article data-closure-entry="${escape(id)}"
      ${entry.masterReviewId ? `data-closure-parent="${escape(entry.masterReviewId)}"` : ''}
      data-view-key="${escape(id)}" data-issue-id="${escape(issueId)}">
      <header data-closure-heading>
        <div>
          <h3>${titleMarkup(entry, escape(heading))}</h3>
          <p class="muted">Closed <time datetime="${escape(closedAt)}">${timeFormat.format(new Date(closedAt))}</time></p>
        </div>
        ${reviewStatus(reviewedAt)}
      </header>
      <section data-closure-report aria-label="Verified behavior">
        <h4>Verified behavior</h4>
        ${evidenceMarkup(entry, escape)}
      </section>
      ${window.tutorialMarkup(entry, escape)}
      <div data-closure-actions>
        ${reviewAction(entry, escape)}
        ${originalMarkup(entry)}
        ${reviewedAt ? '' : '<button type="button" class="small-button" data-closure-review>Mark reviewed</button>'}
      </div>
      ${reopenMarkup(canReopen)}
    </article>`;
  }

  function dayMarkup(date, entries, partial, escape) {
    const outstanding = entries.filter((entry) => !entry.group && !entry.reviewedAt).length;
    return `<section data-view-key="${escape(date)}" data-closure-day="${escape(date)}">
      <h2><time datetime="${escape(date)}">${dateFormat.format(new Date(date))}</time>${partial ? ' · Today so far (partial)' : ''}</h2>
      <span data-closure-count>${outstanding} outstanding</span>
      ${entries.map((entry) => entryMarkup(entry, escape)).join('') || '<p class="muted">No closures for this day.</p>'}
    </section>`;
  }

  function focusReviewStatus(entry, previousFocus) {
    if (previousFocus?.isConnected === false) entry.querySelector('[data-closure-status]')?.focus();
  }

  window.createClosureReviewUI = ({ request, post, navigateIssue, escape }) => {
    const list = document.getElementById('closure-review-days');
    const status = document.getElementById('closure-review-status');
    const error = document.getElementById('closure-review-error');
    const calendar = document.getElementById('closure-review-date');
    const today = document.getElementById('closure-review-today');
    const utcDay = (time) => new Date(time).toISOString().slice(0, 10);
    let selected;
    let entries;
    let loading;
    let pending = false;

    function renderDay(days) {
      const now = Date.now();
      calendar.max = utcDay(now);
      calendar.value = selected ?? utcDay(now - 86_400_000);
      const date = calendar.value;
      const entries = days.find((day) => day.date === date)?.entries ?? [];
      window.timeyView.render(list, dayMarkup(date, entries, date === calendar.max, escape), 'closure-review');
      window.bindDesignComments(list, post, refresh);
    }

    async function load() {
      try {
        const { days } = await request('/api/closure-review');
        entries = new Map(days.flatMap((day) => day.entries.map((entry) => [entry.id, entry])));
        renderDay(days);
        if (status.textContent === 'Loading closures…') status.textContent = '';
        error.textContent = '';
      } catch (failure) {
        status.textContent = '';
        error.textContent = failure.message;
      }
    }

    function refresh() {
      if (pending) return;
      loading ||= load().finally(() => {
        loading = null;
      });
      return loading;
    }

    function selectDate(date) {
      selected = date;
      calendar.value = date ?? '';
      list.replaceChildren();
      status.textContent = 'Loading closures…';
      void refresh();
    }

    calendar.addEventListener('change', () => selectDate(calendar.validity.valid ? calendar.value : undefined));
    today.addEventListener('click', () => selectDate(utcDay(Date.now())));

    async function update(button, action, comment) {
      if (pending) throw Error('Another decision is being saved.');
      const entry = button.closest('[data-closure-entry]');
      pending = true;
      calendar.disabled = today.disabled = button.disabled = true;
      error.textContent = '';
      try {
        await loading;
        await post('closure-review', { id: entry.dataset.closureEntry, action, comment });
        const previousFocus = document.activeElement;
        status.textContent = actionFeedback[action];
        await load();
        focusReviewStatus(entry, previousFocus);
      } catch (failure) {
        status.textContent = '';
        error.textContent = failure.message;
        if (button.hasAttribute('data-review-guide')) throw failure;
      } finally {
        calendar.disabled = today.disabled = button.disabled = false;
        pending = false;
      }
    }

    function openOriginal(event, link) {
      if (!link) return;
      if (
        [event.defaultPrevented, event.button, event.metaKey, event.ctrlKey, event.shiftKey, event.altKey].some(Boolean)
      )
        return;
      event.preventDefault();
      navigateIssue(link.closest('[data-closure-entry]').dataset.issueId);
    }

    async function review(button, resume) {
      const entry = entries.get(button.closest('[data-closure-entry]').dataset.closureEntry);
      button.disabled = true;
      try {
        const screens = await request('/api/closure-review?screens=' + encodeURIComponent(entry.id));
        if (button.isConnected)
          window.openReviewGuide({
            button,
            entry,
            screens,
            resume,
            post,
            refresh,
            escape,
            update: (action, comment) => update(button, action, comment),
          });
      } catch (failure) {
        error.textContent = failure.message;
      } finally {
        button.disabled = false;
      }
    }

    function startGuide(button, resume) {
      if (button.hasAttribute('data-review-guide')) return review(button, resume);
      window.openDesignTutorial({
        button,
        resume,
        entry: entries.get(button.closest('[data-closure-entry]').dataset.closureEntry),
        post,
        refresh,
        escape,
      });
    }

    async function restoreGuide() {
      const saved = sessionStorage.getItem('live-review-guide');
      if (!saved) return;
      sessionStorage.removeItem('live-review-guide');
      const resume = JSON.parse(saved);
      selected = resume.day;
      window.restoreDesignDraft(resume);
      await refresh();
      const selector =
        resume.mode === 'review' ? '[data-review-guide]' : '[data-start="' + CSS.escape(resume.mode) + '"]';
      const button = list.querySelector('[data-closure-entry="' + CSS.escape(resume.id) + '"] ' + selector);
      if (button) await startGuide(button, resume);
    }
    window.addEventListener('pageshow', restoreGuide, { once: true });

    list.addEventListener('click', (event) => {
      const guide = event.target.closest('[data-review-guide],[data-start]');
      if (guide) return void startGuide(guide);
      const button = event.target.closest('[data-closure-review]');
      if (button) return void update(button, 'review');
      openOriginal(event, event.target.closest('[data-closure-original]'));
    });

    list.addEventListener('submit', (event) => {
      const form = event.target;
      if (!form.matches('[data-closure-reopen]')) return;
      event.preventDefault();
      void update(form.querySelector('button'), 'reopen', form.elements.comment.value);
    });

    return { refresh };
  };
})();
