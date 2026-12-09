window.createIssueFolderDrag = ({ list, sidebar, review, canMove, canMoveGroup, move, moveGroup, dragging }) => {
  const issueRow = 'a[data-issue]';
  let selection = { ids: new Set(), completed: new Map() };
  let anchor = null;
  let controlClick = null;
  let drag = null;
  let target = null;
  let batchOnly = false;
  let movingGroup = false;
  const payload = 'application/x-timey-issue';
  const batchDrop = '[data-issue-boss-batch-drop]';
  const allDrops = `${batchDrop}, [data-issue-folder-drop], [data-issue-master-drop], [data-issue-night-drop]`;

  function isSelected(id) {
    return selection.ids.has(id);
  }

  function setSelection(ids) {
    selection = { ids, completed: new Map() };
    for (const row of sidebar.querySelectorAll(issueRow))
      row.toggleAttribute('data-drag-selected', isSelected(row.dataset.issue));
  }

  function clearSelection() {
    anchor = null;
    if (selection.ids.size) setSelection(new Set());
  }

  function range(row) {
    const ordered = [...row.closest('[data-sidebar-list]').querySelectorAll(issueRow)]
      .filter(({ dataset }) => dataset.issueFolder === row.dataset.issueFolder)
      .map(({ dataset }) => dataset.issue);
    const end = ordered.indexOf(row.dataset.issue);
    const start = ordered.indexOf(anchor);
    return start === -1 ? [row.dataset.issue] : ordered.slice(Math.min(start, end), Math.max(start, end) + 1);
  }

  function selectRange(row, event) {
    const id = row.dataset.issue;
    if (controlClick === id && (event.type === 'contextmenu' || event.detail !== 0)) return;
    controlClick = id;
    setSelection(new Set(range(row)));
  }

  function toggleIssue(id) {
    const ids = new Set(selection.ids);
    if (!ids.delete(id)) ids.add(id);
    setSelection(ids);
  }

  function select(row, event) {
    const id = row.dataset.issue;
    if (event.ctrlKey || event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      if (event.ctrlKey) selectRange(row, event);
      else toggleIssue(id);
    }
    anchor = id;
  }

  function sidebarIssue(event) {
    const row = event.target.closest(issueRow);
    return sidebar.contains(row) ? row : null;
  }

  document.addEventListener(
    'pointerdown',
    () => {
      controlClick = null;
    },
    true
  );
  document.addEventListener(
    'click',
    (event) => {
      const row = sidebarIssue(event);
      if (row) select(row, event);
      else if (!(movingGroup && review.contains(event.target))) clearSelection();
    },
    true
  );
  document.addEventListener(
    'contextmenu',
    (event) => {
      if (!event.ctrlKey) return;
      const row = sidebarIssue(event);
      if (row) select(row, event);
    },
    true
  );

  function clearTarget() {
    target?.classList.remove('issue-folder-drop-active');
    target = null;
  }

  function finish() {
    clearTarget();
    if (!drag) return;
    drag = null;
    batchOnly = false;
    dragging(null);
  }

  function destination(event) {
    const row = event.target.closest(batchOnly ? batchDrop : allDrops);
    return row && list.contains(row) ? row : null;
  }

  function destinationKey(drop) {
    return drop.issueMasterDrop ? 'master:' + drop.issueMasterDrop : 'folder:' + drop.issueFolderDrop;
  }

  function dropIssues(drop) {
    if (!drop) return [];
    if (drag.group) return groupDropIssues(drag.group, drop);
    return canMove(drag.id, drop) ? [drag.id] : [];
  }

  function groupDropIssues(group, drop) {
    const key = destinationKey(drop);
    const ids = [...group.ids].filter((id) => group.completed.get(id) !== key);
    return ids.length && canMoveGroup(ids, drop) ? ids : [];
  }

  async function dropGroup(group, ids, drop) {
    movingGroup = true;
    try {
      const moved = new Set(await moveGroup(ids, drop));
      for (const id of moved) group.completed.set(id, destinationKey(drop));
      if (ids.every((id) => moved.has(id)) && selection === group) clearSelection();
    } finally {
      movingGroup = false;
    }
  }

  function groupForRow(row) {
    return sidebar.contains(row) && isSelected(row.dataset.issue) ? selection : null;
  }

  function moveDroppedIssues({ id, group }, ids, drop) {
    if (!ids.length) return;
    if (group) void dropGroup(group, ids, drop);
    else void move(id, drop);
  }

  function dragTarget(row) {
    const id = row.dataset.bossBatchDragIssue ?? row.dataset.issue;
    const batch = Boolean(row.dataset.bossBatchDragIssue);
    return { id, batch, group: batch ? null : groupForRow(row) };
  }

  list.addEventListener('dragstart', (event) => {
    const row = event.target.closest('[draggable="true"]:is([data-issue], [data-boss-batch-drag-issue])');
    if (!row) return;
    const subject = dragTarget(row);
    if (movingGroup || !canMove(subject.id)) {
      event.preventDefault();
      return;
    }
    batchOnly = subject.batch;
    drag = { id: subject.id, group: subject.group };
    event.dataTransfer.clearData();
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(payload, subject.id);
    dragging(subject.id);
  });

  list.addEventListener('dragover', (event) => {
    if (!drag) return;
    const row = destination(event);
    const drop = row?.dataset;
    if (!dropIssues(drop).length) {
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
    if (!drag) return;
    const drop = destination(event)?.dataset;
    const dropped = drag;
    event.preventDefault();
    const ids = event.dataTransfer.getData(payload) === dropped.id ? dropIssues(drop) : [];
    finish();
    moveDroppedIssues(dropped, ids, drop);
  });

  list.addEventListener('dragend', finish);
  return { isSelected };
};
