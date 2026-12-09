window.createIssueFolderDrag = ({ list, canMove, move, dragging }) => {
  let issueId = null;
  let target = null;
  let batchOnly = false;
  const payload = 'application/x-timey-issue';
  const batchDrop = '[data-issue-boss-batch-drop]';
  const allDrops = `${batchDrop}, [data-issue-folder-drop], [data-issue-master-drop], [data-issue-night-drop]`;

  function clearTarget() {
    target?.classList.remove('issue-folder-drop-active');
    target = null;
  }

  function finish() {
    clearTarget();
    if (!issueId) return;
    issueId = null;
    batchOnly = false;
    dragging(null);
  }

  function destination(event) {
    const row = event.target.closest(batchOnly ? batchDrop : allDrops);
    return row && list.contains(row) ? row : null;
  }

  list.addEventListener('dragstart', (event) => {
    const row = event.target.closest('[draggable="true"]:is([data-issue], [data-boss-batch-drag-issue])');
    if (!row) return;
    const id = row.dataset.bossBatchDragIssue ?? row.dataset.issue;
    if (!canMove(id)) {
      event.preventDefault();
      return;
    }
    issueId = id;
    batchOnly = Boolean(row.dataset.bossBatchDragIssue);
    event.dataTransfer.clearData();
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(payload, issueId);
    dragging(issueId);
  });

  list.addEventListener('dragover', (event) => {
    if (!issueId) return;
    const row = destination(event);
    const drop = row?.dataset;
    if (!row || !canMove(issueId, drop)) {
      clearTarget();
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (target !== row) clearTarget();
    target = row;
    target.classList.add('issue-folder-drop-active');
  });

  list.addEventListener('dragleave', (event) => {
    if (target?.contains(event.relatedTarget)) return;
    clearTarget();
  });

  list.addEventListener('drop', (event) => {
    if (!issueId) return;
    const row = destination(event);
    const drop = row?.dataset;
    const id = issueId;
    event.preventDefault();
    const allowed = row && event.dataTransfer.getData(payload) === id && canMove(id, drop);
    finish();
    if (allowed) void move(id, drop);
  });

  list.addEventListener('dragend', finish);
};
