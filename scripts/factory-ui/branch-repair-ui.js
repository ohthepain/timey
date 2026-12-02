(() => {
  const retryLabel = 'Retry Branch Fix';
  const labels = {
    idle: 'Fix Branch',
    broken: 'Fix Branch',
    running: 'Fixing Branch',
    stopping: 'Stopping Branch Fix',
    ready: 'Approve Branch Fix',
    failed: retryLabel,
    stopped: retryLabel,
    interrupted: 'Review Branch Fix',
    retryable: retryLabel,
    stale: 'Recheck Branch Fix',
    passed: 'Branch Checks Passed',
    applied: 'Branch Fix Applied',
  };
  const dialogLabels = { ...labels, stale: 'Recheck Branch', passed: 'Recheck Branch', applied: 'Recheck Branch' };
  const actionProgress = {
    'update-worktree': 'Fixing the branch…',
    'branch-repair-reconcile': 'Checking whether the previous worker stopped…',
  };
  const recoveryProgress = { retryable: 'The previous worker stopped. Its run is saved and you can retry.' };
  const hasConflicts = (environment) => Boolean(environment?.merge?.conflicts?.length);
  const selectedIssue = (view) => view?.issue?.id;
  window.createBranchRepairUI = ({ button, action, isBusy }) => {
    const dialog = document.getElementById('branch-repair-dialog');
    const actionError = document.getElementById('branch-repair-action-error');
    const spinner = document.createElement('span');
    spinner.className = 'status-icon active-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    const buttonLabel = document.createTextNode('');
    button.replaceChildren(spinner, buttonLabel);
    let view;
    let issueId;
    let pendingCommand;
    let updateAttempted = false;
    const find = (name) => dialog.querySelector(`[data-repair-${name}]`);
    const busy = (status) => ['running', 'stopping'].includes(status);
    const actionIsPending = () => Boolean(pendingCommand) || isBusy();
    const updateRetryLabel = (status) => (updateAttempted && status === 'broken' ? retryLabel : null);
    function render() {
      const repair = view?.branchRepair || { status: 'idle' };
      const status = repair.status;
      const ineligible =
        !view?.environment?.worktreeExists ||
        view?.issue?.closure ||
        view?.issue?.status === 'closed' ||
        view?.issue?.state === 'needs-approval' ||
        view?.grouping?.master;
      button.hidden = !view?.issue || view.flow?.routeType === 'investigation';
      const actionPending = actionIsPending();
      button.disabled = Boolean(actionPending || (ineligible && !busy(status)));
      button.dataset.repairState = status;
      renderButton(repair);
      renderDetails(repair);
      renderActions(repair, ineligible, actionPending);
    }
    function renderButton(repair) {
      const status = repair.status;
      spinner.hidden = !busy(status);
      const label = (busy(status) ? ' ' : '') + (updateRetryLabel(status) ?? labels[status]);
      if (buttonLabel.data !== label) buttonLabel.data = label;
      button.title = [
        repair.error,
        repair.failure?.summary,
        repair.step,
        'Repair checks that prevent work on this issue branch.',
      ].find(Boolean);
    }
    function repairError(repair) {
      if (repair.error) return repair.error;
      if (repair.status === 'stale')
        return 'The issue or repair candidate changed. Start a fresh check before approval.';
      if (repair.status === 'interrupted')
        return 'The worker disconnected. Check that it has stopped before retrying. Its candidate and logs are saved.';
      return '';
    }
    function renderDetails(repair) {
      window.timeyView.text(find('status'), statusMessage(repair));
      window.timeyView.text(
        find('timing'),
        repair.startedAt
          ? `${repair.branch || ''} · ${Math.max(0, Math.floor(((repair.endedAt ? Date.parse(repair.endedAt) : Date.now()) - Date.parse(repair.startedAt)) / 1000))}s elapsed${repair.lastActiveAt ? ' · Last activity ' + new Date(repair.lastActiveAt).toLocaleTimeString() : ''}`
          : ''
      );
      window.timeyView.text(find('error'), repairError(repair));
      find('error').hidden = !find('error').textContent;
      window.timeyView.text(find('output'), repair.output || 'No output collected yet.');
      find('review').hidden = repair.status !== 'ready';
      window.timeyView.text(find('diff'), repair.diff || '');
      window.timeyView.text(find('checks'), (repair.checks || []).map(({ label }) => label).join('\n'));
    }
    function renderActions(repair, ineligible, actionPending) {
      const status = repair.status;
      find('command').hidden = busy(status) || status === 'interrupted';
      window.timeyView.text(find('command'), updateRetryLabel(status) ?? dialogLabels[status]);
      find('command').disabled = Boolean(ineligible || actionPending);
      find('reconcile').hidden = status !== 'interrupted';
      find('reconcile').disabled = actionPending;
      renderStop(status, actionPending);
    }
    function renderStop(status, actionPending) {
      const stop = find('stop');
      stop.hidden = !busy(status);
      stop.disabled = status === 'stopping' || actionPending;
    }
    function statusMessage(repair) {
      return [
        actionProgress[pendingCommand],
        recoveryProgress[repair.status],
        view?.branchUpdateSummary,
        repair.step,
        repair.failure?.summary,
        'Run the blocking checks and prepare a branch repair for review.',
      ].find(Boolean);
    }
    function nextCommand(repair) {
      if (repair.failure?.kind === 'merge-conflict') return 'update-worktree';
      return repair.status === 'ready' ? 'branch-repair-approve' : 'branch-repair-start';
    }
    async function perform(command) {
      if (actionIsPending()) return;
      pendingCommand = command;
      if (command === 'update-worktree') updateAttempted = true;
      actionError.hidden = true;
      render();
      try {
        const { id: repairId, candidateTree } = view.branchRepair ?? {};
        await action(command, { repairId, candidateTree }, { errorId: actionError.id });
      } finally {
        pendingCommand = undefined;
        render();
      }
    }
    function update(next) {
      const nextIssueId = selectedIssue(next);
      if (nextIssueId !== issueId) {
        dialog.close();
        actionError.hidden = true;
        updateAttempted = false;
      }
      if (!hasConflicts(next?.environment)) updateAttempted = false;
      issueId = nextIssueId;
      view = next;
      render();
    }
    button.addEventListener('click', () => {
      render();
      dialog.showModal();
    });
    find('close').addEventListener('click', () => dialog.close());
    find('command').addEventListener('click', () => void perform(nextCommand(view.branchRepair || { status: 'idle' })));
    find('stop').addEventListener('click', () => void perform('branch-repair-stop'));
    find('reconcile').addEventListener('click', () => void perform('branch-repair-reconcile'));
    return { update };
  };
})();
