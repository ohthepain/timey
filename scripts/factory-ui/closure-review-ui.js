(() => {
  'use strict';

  const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeZone: 'UTC' });
  const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
  const actionFeedback = { review: 'Closure marked reviewed.', reopen: 'Issue reopened.' };

  function reportMarkup(behaviors, escape) {
    if (!behaviors.length) return '<p>No verified behaviors were recorded for this closure.</p>';
    return '<ul>' + behaviors.map((behavior) => `<li>${escape(behavior)}</li>`).join('') + '</ul>';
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

  function entryMarkup(entry, escape) {
    const { id, issueId, title, closedAt, reviewedAt, behaviors, canReopen } = entry;
    return `<article data-closure-entry="${escape(id)}"
      data-view-key="${escape(id)}" data-issue-id="${escape(issueId)}">
      <header data-closure-heading>
        <div>
          <h3>${escape(title)}</h3>
          <p class="muted">Closed <time datetime="${escape(closedAt)}">${timeFormat.format(new Date(closedAt))}</time></p>
        </div>
        <span data-closure-status data-reviewed="${Boolean(reviewedAt)}" tabindex="-1">${reviewedAt ? 'Reviewed' : 'Unreviewed'}</span>
      </header>
      <section data-closure-report aria-label="Verified behavior">
        <h4>Verified behavior</h4>
        ${reportMarkup(behaviors, escape)}
      </section>
      ${window.tutorialMarkup(entry, escape)}
      <div data-closure-actions>
        ${originalMarkup(entry)}
        ${reviewedAt ? '' : '<button type="button" class="small-button" data-closure-review>Mark reviewed</button>'}
      </div>
      ${reopenMarkup(canReopen)}
    </article>`;
  }

  function dayMarkup({ date, entries }, escape) {
    return `<section data-view-key="${escape(date)}" data-closure-day="${escape(date)}">
      <h2><time datetime="${escape(date)}">${dateFormat.format(new Date(date))}</time></h2>
      ${entries.map((entry) => entryMarkup(entry, escape)).join('')}
    </section>`;
  }

  function focusReviewStatus(entry, previousFocus) {
    if (previousFocus?.isConnected === false) entry.querySelector('[data-closure-status]')?.focus();
  }

  window.createClosureReviewUI = ({ request, post, navigateIssue, escape }) => {
    const list = document.getElementById('closure-review-days');
    const status = document.getElementById('closure-review-status');
    const error = document.getElementById('closure-review-error');
    let entries;
    let loading;
    let pending = false;

    async function load() {
      try {
        const { days } = await request('/api/closure-review');
        entries = new Map(days.flatMap((day) => day.entries.map((entry) => [entry.id, entry])));
        const markup = days.map((day) => dayMarkup(day, escape)).join('');
        window.timeyView.render(list, markup || '<p class="muted">No closures to review yet.</p>', 'closure-review');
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

    async function update(button, action, comment) {
      if (pending) return;
      const entry = button.closest('[data-closure-entry]');
      pending = true;
      button.disabled = true;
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
      } finally {
        button.disabled = false;
        pending = false;
      }
    }

    function openOriginal(event, link) {
      if (
        [event.defaultPrevented, event.button, event.metaKey, event.ctrlKey, event.shiftKey, event.altKey].some(Boolean)
      )
        return;
      event.preventDefault();
      navigateIssue(link.closest('[data-closure-entry]').dataset.issueId);
    }

    list.addEventListener('click', (event) => {
      const start = event.target.closest('[data-start]');
      if (start)
        return window.openDesignTutorial({
          button: start,
          entry: entries.get(start.closest('[data-closure-entry]').dataset.closureEntry),
          post,
          refresh,
          escape,
        });
      const button = event.target.closest('[data-closure-review]');
      if (button) return void update(button, 'review');
      const link = event.target.closest('[data-closure-original]');
      if (link) openOriginal(event, link);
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
