(() => {
  'use strict';

  function exercise(panel, { surface, steps }, escape) {
    return steps.flatMap(({ before, after, x, y, width, height, instruction, expected }) => {
      const card = document.createElement('div');
      card.hidden = true;
      card.innerHTML = `<strong>${escape(surface)} · Recorded practice</strong>

        <div data-review-frame>
          <img alt="Example screen before the action" src="data:image/jpeg;base64,${before}">
          <button aria-label="${escape(instruction)}" style="left:${x * 100}%;top:${y * 100}%;width:${width * 100}%;height:${height * 100}%"></button>
        </div>
        <button class="small-button" hidden>Continue</button>`;
      panel.append(card);
      const [control, next] = card.querySelectorAll('button');
      const image = card.querySelector('img');
      return [
        {
          control,
          instruction: instruction + ' Expected · ' + expected,
          show() {
            card.hidden = false;
          },
          act() {
            image.alt = 'Recorded result';
            image.src = 'data:image/jpeg;base64,' + after;
            control.hidden = true;
            next.hidden = false;
          },
        },
        {
          control: next,
          instruction: 'Compare the recorded result. Expected · ' + expected,
          act() {
            card.hidden = true;
          },
        },
      ];
    });
  }

  function evidence(panel, entry, escape) {
    const block = document.createElement('div');
    const observations = entry.guide?.observations ?? entry.behaviors;
    block.innerHTML = `<p>No interactive recording is available for this closure.</p>
      <button class="small-button">Inspect saved result</button>
      <div hidden><h3>Recorded outcome</h3>${
        observations.map((result) => '<p>' + escape(result) + '</p>').join('') ||
        '<p>No verified outcome was saved. The change cannot be confirmed here.</p>'
      }</div>`;
    panel.append(block);
    return [
      {
        control: block.querySelector('button'),
        instruction: 'Check the saved outcome against the issue title and expected behavior.',
        act() {
          block.lastElementChild.hidden = false;
        },
      },
    ];
  }

  function decisionMarkup(entry) {
    return `<button class="small-button" data-later>Review later</button>
      ${entry.reviewedAt ? 'Reviewed' : '<button class="small-button" data-mark>Mark reviewed</button>'}
      ${entry.canReopen ? '<details><summary>Reopen with feedback</summary><form><label class="field">Feedback<textarea required maxlength="4000"></textarea></label><button class="small-button">Reopen issue</button></form></details>' : ''}`;
  }
  function decisions(dialog, entry, update) {
    const result = dialog.querySelector('[data-result]');
    result.innerHTML = decisionMarkup(entry);
    result.querySelector('[data-later]').onclick = () => dialog.close();
    async function save(action, comment) {
      result.inert = true;
      try {
        await update(action, comment);
        dialog.close();
      } catch (error) {
        dialog.querySelector('[role=alert]').textContent = error.message;
        result.inert = false;
      }
    }
    const mark = result.querySelector('[data-mark]');
    if (mark) mark.onclick = () => save('review');
    const form = result.querySelector('form');
    if (form)
      form.onsubmit = (event) => {
        event.preventDefault();
        const comment = form.querySelector('textarea').value.trim();
        if (comment) void save('reopen', comment);
        else dialog.querySelector('[role=alert]').textContent = 'Enter feedback to reopen.';
      };
    result.querySelector('button').focus();
  }

  window.openReviewGuide = ({ entry, screens, escape, update, button, refresh }) => {
    const design = button
      .closest('[data-closure-entry]')
      .querySelector('[data-tutorial="design-comment"] [data-start="show"]');
    if (!screens.length && design)
      return window.openDesignTutorial({
        button: design,
        refresh,
        entry,
        escape,
        review: (dialog) => decisions(dialog, entry, update),
      });
    openRecordedGuide(entry, screens, escape, update);
  };

  function openRecordedGuide(entry, screens, escape, update) {
    const dialog = document.createElement('dialog');
    dialog.className = 'design-tutorial';
    dialog.setAttribute('aria-label', 'Review ' + entry.title);
    dialog.innerHTML = `<header>Show me · Disposable data<button class="small-button">Exit tutorial</button></header>
      <h2>${escape(entry.title)}</h2>
      <section aria-live="polite"><strong data-guide-instruction></strong><progress aria-label="Tutorial progress"></progress><div data-result></div></section>
      <p role="alert"></p><div data-guide-panel><span data-guide-arrow aria-hidden="true"></span>
      ${entry.guide?.revision ? '<p>Revision · ' + escape(entry.guide.revision) + '</p>' : ''}</div>`;
    document.body.append(dialog);
    dialog.querySelector('header button').onclick = () => dialog.close();
    const panel = dialog.querySelector('[data-guide-panel]');
    const actions = screens.length
      ? screens.flatMap((screen) => exercise(panel, screen, escape))
      : evidence(panel, entry, escape);
    const steps = actions.map(({ control, instruction, show }, index) => {
      control.dataset.actionIndex = index;
      return { target: `[data-action-index="${index}"]`, event: 'click', instruction, show, outcome: 'observed' };
    });
    window.startTutorial({
      dialog,
      steps,
      perform(event) {
        actions[event.target.dataset.actionIndex].act();
        return 'observed';
      },
      complete() {
        const last = panel.lastElementChild;
        last.hidden = false;
        last.querySelectorAll('button').forEach((button) => (button.hidden = true));
        decisions(dialog, entry, update);
      },
    });
  }
})();
