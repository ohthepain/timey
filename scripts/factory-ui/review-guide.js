(() => {
  'use strict';

  function decisionMarkup(entry) {
    return `<button class="small-button" data-later>Review later</button>
      ${entry.reviewedAt ? 'Reviewed' : '<button class="small-button" data-mark>Mark reviewed</button>'}
      ${entry.canReopen ? '<details><summary>Reopen with feedback</summary><form><label class="field">Feedback<textarea required maxlength="4000"></textarea></label><button class="small-button">Reopen issue</button></form></details>' : ''}`;
  }
  function decisions(dialog, entry, update, close) {
    const result = dialog.querySelector('[data-result]');
    result.innerHTML = decisionMarkup(entry);
    result.querySelector('[data-later]').onclick = () => close();
    async function save(action, comment) {
      result.inert = true;
      try {
        await update(action, comment);
        close();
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
  }

  function currentPage() {
    const params = new URLSearchParams(location.search);
    return params.get('projectTab') || (params.has('issue') ? 'issues' : 'home');
  }
  window.reviewAway = () => currentPage() !== 'review';

  function legacy(instruction, surface) {
    if (surface === 'Timey') {
      const name =
        instruction === 'Increase the tempo by one beat per minute.' ? 'Increase tempo' : actionName(instruction);
      return { name, page: '', event: 'click' };
    }
    return legacyFactory(instruction);
  }
  const oldControls = new Map([
    ['Expand Reopen on the example closure.', { name: 'Reopen', tag: 'summary', page: 'review', closure: true }],
    [
      'Mark the last unreviewed child in the numbered group as reviewed.',
      { name: 'Mark reviewed', page: 'review', child: true },
    ],
    ['Choose Back to Home.', { name: 'Back to Home', tag: 'a', page: 'reports' }],
    ['Choose View reports on Project Home.', { name: 'View reports', tag: 'a', page: 'home' }],
    ...['Tests', 'Metrics', 'Automate me'].map((title) => [
      'Choose Close to leave ' + title + '.',
      { name: 'Close', tag: 'button', page: title.split(' ')[0].toLowerCase() },
    ]),
  ]);
  function legacyFactory(instruction) {
    if (oldControls.has(instruction)) return { event: 'click', ...oldControls.get(instruction) };
    const name = actionName(instruction);
    const page = legacyPage(instruction);
    return { name, page, event: instruction.startsWith('Right-click') ? 'contextmenu' : 'click' };
  }

  function legacyPage(text) {
    if (/Project Home/.test(text)) return 'home';
    return /Today|review|closure/i.test(text) ? 'review' : 'issues';
  }
  function actionName(text) {
    return text
      .replace(/^(?:Select|Click|Choose|Open|Expand|Press|Right-click) (?:the )?/i, '')
      .split(/ (?:on|in|beside|to|above|after) /)[0]
      .replace(/[.]$/, '')
      .replace(/^[“"]|[”"]$/g, '');
  }

  function factoryStep(step, live, entry) {
    const page = live.closure ? 'review' : live.page;
    const day = entry.closedAt.slice(0, 10);
    function root() {
      if (live.child)
        return Array.from(
          document.querySelectorAll('[data-closure-parent="' + CSS.escape(entry.id) + '"]:has([data-closure-review])')
        ).at(-1);
      if (live.closure) return document.querySelector('[data-closure-entry="' + CSS.escape(entry.id) + '"]');
      return document;
    }
    return {
      ...live,
      page: page.charAt(0).toUpperCase() + page.slice(1),
      instruction: step.instruction,
      expected: step.expected,
      away: () =>
        (page && currentPage() !== page) ||
        (live.closure && document.querySelector('#closure-review-date').value !== day),
      resolve: () => window.liveControl(root(), live),
    };
  }

  function timeyConnection(post) {
    let tab, origin;
    return (step) => (panel, navigate, signal, index, total) => {
      const result = panel.querySelector('[data-result]');
      const error = panel.querySelector('[role=alert]');
      panel.querySelector('[data-skip]').hidden = false;
      const open = document.createElement('button');
      open.textContent = 'Open Timey';
      result.append(open);
      const send = (data) => tab.postMessage(data, origin);
      let connected;
      function probe() {
        if (!tab || tab.closed) return;
        send({ type: 'factory-probe' });
        send({ type: 'review-probe' });
      }
      open.onclick = async () => {
        if (tab && !tab.closed) return tab.focus();
        const app = window.open('about:blank', '_blank');
        if (!app) {
          error.textContent = 'Allow pop-ups to open Timey.';
          return;
        }
        await connect(app);
      };
      async function connect(app) {
        try {
          const { url } = await post('project-app', { action: 'connect' });
          if (signal.aborted) return app.close();
          origin = new URL(url).origin;
          tab = app;
          tab.location = url;
          error.textContent = '';
          connected = undefined;
        } catch (failure) {
          app.close();
          error.textContent = 'Check the configured Timey app and allow pop-ups. ' + failure.message;
        }
      }
      function isAction(data) {
        return (
          data?.type === 'review-action' &&
          data.index === index &&
          ['performed', 'skip', 'next', 'back', 'exit'].includes(data.action)
        );
      }
      function receive(event) {
        if (event.origin !== origin || event.source !== tab) return;
        if (event.data) handle(event.data);
      }
      function handle(data) {
        if (data.type === 'review-ready' && connected !== data.session) {
          connected = data.session;
          send({ type: 'review-step', step, index, total });
        }
        if (isAction(data)) navigate(data.action);
      }
      window.addEventListener('message', receive, { signal });
      const timer = setInterval(probe, 350);
      probe();
      signal.addEventListener('abort', () => {
        clearInterval(timer);
        if (tab && !tab.closed) send({ type: 'review-stop' });
      });
    };
  }

  window.openReviewGuide = ({ entry, screens, escape, update, button, refresh, post, resume }) => {
    const design = button
      .closest('[data-closure-entry]')
      .querySelector('[data-tutorial="design-comment"] [data-start="show"]');
    const complete = (panel, close) => decisions(panel, entry, update, close);
    if (!screens.length && design)
      return window.openDesignTutorial({ button: design, refresh, entry, escape, post, resume, review: complete });
    if (!screens.length) throw Error('The recording is unavailable. Repair the saved tutorial.');
    const connect = timeyConnection(post);
    const steps = screens.flatMap(({ surface, steps }) =>
      steps.map(({ instruction, expected, live = legacy(instruction, surface) }) => {
        const step = { instruction, expected, live };
        if (surface === 'Timey') return { instruction, connect: connect(step) };
        return factoryStep(step, live, entry);
      })
    );
    window.startLiveGuide({
      steps,
      complete,
      resume,
      session: { id: entry.id, day: entry.closedAt.slice(0, 10), mode: 'review' },
    });
  };
})();
