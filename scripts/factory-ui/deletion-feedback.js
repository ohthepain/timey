(() => {
  function showFeedback(message) {
    let feedback = document.querySelector('.deletion-feedback');
    if (!feedback) {
      feedback = document.createElement('section');
      feedback.className = 'deletion-feedback';
      feedback.popover = 'manual';
      const dismiss = document.createElement('button');
      dismiss.textContent = 'Dismiss';
      dismiss.onclick = () => feedback.remove();
      feedback.append(dismiss);
      document.body.append(feedback);
    }
    const alert = document.createElement('p');
    alert.setAttribute('role', 'alert');
    alert.textContent = message;
    feedback.prepend(alert);
    feedback.showPopover();
    return alert;
  }

  function clearWarning(warning) {
    if (!warning) return;
    const feedback = warning.parentElement;
    warning.remove();
    if (!feedback.querySelector('[role="alert"]')) feedback.remove();
  }

  function reportWait(previous, waiting) {
    if (!waiting) return clearWarning(previous);
    const message = 'Permanent Delete is waiting. ' + waiting;
    if (previous?.textContent === message) return previous;
    clearWarning(previous);
    return showFeedback(message);
  }

  async function waitForResult(actionId, request) {
    let warning;
    try {
      for (;;) {
        const job = await request('background-job?id=' + encodeURIComponent(actionId));
        if (!job) return [];
        if (job.results) return job.results;
        warning = reportWait(warning, job.waiting);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    } finally {
      clearWarning(warning);
    }
  }

  window.followDeletion = async (actionId, labels, request, refresh) => {
    try {
      const results = await waitForResult(actionId, request);
      const failures = results.filter((row) => row.reason);
      if (!failures.length) return;
      const reasons = failures.map(({ id, reason }) => (labels.get(id) || id) + '. ' + reason);
      showFeedback('Permanent Delete did not remove these issues. ' + reasons.join(' '));
      void refresh();
    } catch (error) {
      showFeedback('Permanent Delete status unavailable. ' + error.message + ' Check the issue before retrying.');
    }
  };
})();
