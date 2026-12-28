export function preservationUI({ $, escape, postFlowAction, action, selectIssue, load, showError }) {
  const stacked = $('folder-stacked-master');
  const preserve = $('group-preserve');
  const discard = $('group-discard');
  const submit = $('folder-group-form').querySelector('[type=submit]');
  const panel = $('folder-preservation');

  function workMode() {
    if (!panel.hidden) return $('folder-group-form').elements.workMode.value;
  }

  function syncChoice() {
    preserve.disabled = stacked.checked || preserve.dataset.blocked === 'true';
    if (preserve.disabled) preserve.checked = false;
    submit.disabled = workMode() === '' || !$('folder-recovery').hidden;
  }

  stacked.addEventListener('change', syncChoice);
  panel.addEventListener('change', syncChoice);

  function eligibility({ title, state, commits, evidence, changes, blockers }) {
    const status = blockers.length
      ? '<strong class="inline-error">' + escape(blockers.join(' ')) + '</strong>'
      : 'Eligible';
    const edits = changes.length ? escape(changes.join(', ')) : 'No uncommitted changes';
    return (
      '<li><strong>' +
      escape(title) +
      '</strong> · ' +
      escape(state) +
      ' · ' +
      status +
      '<br>' +
      escape(commits.join(', ') || 'No implementation commits') +
      ' · Evidence files: ' +
      escape(evidence) +
      ' · ' +
      edits +
      '</li>'
    );
  }

  function preview(plan) {
    $('folder-recovery').dataset.child = '';
    $('folder-recovery').hidden = true;
    panel.hidden = !plan;
    if (plan) {
      $('group-eligibility').innerHTML =
        '<p>Work starts from ' +
        escape(plan.baseline) +
        '. Verify the combined changes and each issue afresh for one PR. Preservation requires a single run.</p><ul>' +
        plan.children.map(eligibility).join('') +
        '</ul>';
      preserve.dataset.blocked = String(plan.children.some((child) => child.blockers.length));
      preserve.checked = true;
      discard.checked = false;
    }
    syncChoice();
  }

  function recoveryControls(target, status) {
    const { operationId, token, children, error, canRestore, canRetry, pendingCleanup } = status;
    target.innerHTML =
      '<h2>Grouping interrupted</h2><p class="inline-error">' +
      escape(error) +
      '</p><ul>' +
      children.map((child) => '<li>' + escape(child.title) + ' · ' + escape(child.status) + '</li>').join('') +
      '</ul><details><summary>View details</summary><p>Grouping operation ' +
      escape(operationId) +
      '</p><p>Only continue after the previous runner has stopped. Retry uses the saved request and the same master.</p><p>' +
      escape(pendingCleanup.join(' · ')) +
      '</p></details>';
    $('folder-group-error').hidden = true;
    const buttons = document.createElement('div');
    buttons.className = 'folder-controls';
    target.append(buttons);
    function offer(recovery, label) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'small-button';
      button.textContent = label;
      button.onclick = async () => {
        if (!window.confirm(label + '? Continue here only if the previous runner has stopped.')) return;
        const result = await action('folder-group-recover', { operationId, token, recovery }, { global: true });
        if (result?.issue) selectIssue(result.issue.id);
        else await refresh(target, children[0].id);
        await load(true);
      };
      buttons.append(button);
    }
    if (canRetry) offer('retry', 'Retry grouping');
    if (canRestore) offer('restore', 'Restore original work');
  }

  async function refresh(target, childId) {
    target.dataset.child = childId;
    try {
      const status = await postFlowAction({ action: 'folder-group-status', childId });
      if (target.dataset.child !== childId) return;
      target.hidden = !status;
      if (!target.hidden) recoveryControls(target, status);
      syncChoice();
    } catch (error) {
      showError(error.message);
    }
  }

  function issue(current, pendingCleanup = []) {
    const cleanup = $('group-pending-cleanup');
    cleanup.hidden = !pendingCleanup.length;
    cleanup.textContent = 'Pending local cleanup · ' + pendingCleanup.join(' · ');
    const target = $('issue-recovery');
    const id = current.groupingInterrupted ? current.id : '';
    if (target.dataset.child !== id) {
      target.hidden = true;
      target.dataset.child = id;
      if (id) void refresh(target, id);
    }
    $('group-history').hidden = !current.preservedWork;
    $('group-history').onclick = () => showHistory(current.id);
  }

  async function download(masterId, childId, path) {
    try {
      const { base64 } = await postFlowAction({ action: 'folder-group-history', masterId, childId, path });
      const link = document.createElement('a');
      link.download = path.split('/').pop();
      link.href = 'data:application/octet-stream;base64,' + base64;
      link.click();
    } catch (error) {
      $('group-history-content').prepend(error.message);
    }
  }

  function historyEntry(masterId, { id, head, history, files }) {
    const record = document.createElement('section');
    const attempts = history.flow.blocks.flatMap(({ label, attempts }) =>
      attempts.map(
        ({ status, summary }) => '<li>' + escape(label) + ' · ' + escape(status) + ' ' + escape(summary) + '</li>'
      )
    );
    record.innerHTML =
      '<h3>' +
      escape(history.issue.title) +
      '</h3><code>' +
      escape(head) +
      '</code>' +
      '<details><summary>Execution history</summary><ul>' +
      attempts.join('') +
      '</ul>' +
      '<details><summary>Full record and conversation</summary><pre style="white-space:pre-wrap;overflow-wrap:anywhere">' +
      escape(JSON.stringify(history, null, 2)) +
      '</pre></details></details>';
    for (const path of files) {
      const button = document.createElement('button');
      button.textContent = 'Download ' + path.split('/').pop();
      button.title = path;
      button.onclick = () => download(masterId, id, path);
      record.append(button);
    }
    return record;
  }

  async function showHistory(masterId) {
    const content = $('group-history-content');
    content.textContent = 'Loading…';
    $('group-history-dialog').showModal();
    try {
      const records = await postFlowAction({ action: 'folder-group-history', masterId });
      content.replaceChildren(...records.map((entry) => historyEntry(masterId, entry)));
    } catch (error) {
      content.textContent = error.message;
    }
  }

  return { preview, workMode, issue, failure: (childId) => refresh($('folder-recovery'), childId) };
}
