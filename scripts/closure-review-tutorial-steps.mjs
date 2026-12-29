export function closureReviewSteps({ historical, repeat, earlier, boss }, evidence) {
  const panel = '#project-review';
  const review = '#project-tab-review';
  const row = ({ id }) => `[data-closure-entry][data-issue-id="${id}"]`;
  const report = '[data-closure-report]';
  const first = `${row(repeat)}:first-of-type`;
  const entries = (root) => [...root.querySelectorAll(row(repeat))];
  const text = (root, selector) => root?.querySelector(selector)?.textContent.trim();
  const reviewReady = (root) => Boolean(root.querySelector('#project-review:not([hidden]) [data-closure-entry]'));
  const selected = (fixture) => (root) => text(root, '#issue-title')?.includes(fixture.title);
  const closed = (root) => Boolean(root.querySelector('#reopen-issue:not([hidden])'));
  const action = (id, instruction, target, expected, ready, event = 'click', frame = false) => ({
    id,
    instruction,
    target,
    expected,
    ready,
    event,
    frame,
  });
  const examine = (id, instruction, target, expected, ready) => ({ id, instruction, target, expected, ready });
  const openReview = (id, loaded = reviewReady) =>
    action(id, 'Select Review.', review, 'The daily closure list loads.', (root) => reviewReady(root) && loaded(root));
  const openIssue = (fixture, id) =>
    action(
      id,
      `Open “${fixture.title}” in the issue sidebar.`,
      `[data-issue="${fixture.id}"]`,
      'The original issue opens.',
      selected(fixture)
    );
  const acknowledgeOutstandingProof = action(
    'boss-close-proof',
    'Select Close with outstanding child proof.',
    '#close-with-unresolved-proof',
    'The outstanding proof is acknowledged.',
    (root) => root.querySelector('#close-with-unresolved-proof')?.checked === true,
    'change'
  );
  const explainOutstandingProof = action(
    'boss-close-proof-details',
    'Enter a reason for closing with outstanding proof.',
    '#reopen-reason',
    'The reason is ready to save with the proof verdicts.',
    (root) => Boolean(root.querySelector('#reopen-reason')?.value.trim()),
    'value'
  );
  const closeSteps = (key, reason, label, closeWithOutstandingProof = false) => [
    action(
      key + '-open',
      'Select Close.',
      '#close-with-reason',
      'The Close dialog shows the issue number and title.',
      (root) => Boolean(root.querySelector('#issue-closure-dialog[open] #closure-reason'))
    ),
    action(
      key + '-reason',
      `Choose “${label}” as the closure reason.`,
      '#closure-reason',
      `The reason is “${label}”.`,
      (root) => root.querySelector('#closure-reason')?.value === reason,
      'change'
    ),
    ...(closeWithOutstandingProof ? [acknowledgeOutstandingProof, explainOutstandingProof] : []),
    action(
      key + '-confirm',
      'Confirm the closure.',
      '#confirm-issue-closure',
      'The original issue is shown as closed.',
      closed
    ),
  ];
  const comment = 'Please check the saved result again.';
  const find = (root, selector) => root.querySelector(selector);
  const openOriginal = (id) =>
    action(
      id,
      'Select Open original issue on the closure report.',
      row(repeat) + ' a',
      'Factory opens the original issue.',
      selected(repeat)
    );
  const issueMode = (mode, label) => {
    const target = `[data-project-issue-mode="${mode}"]`;
    return action(
      'issues-' + mode,
      `Select ${label}.`,
      target,
      `${label} issues are displayed.`,
      (root) => find(root, target)?.getAttribute('aria-pressed') === 'true',
      'click',
      true
    );
  };
  const selectRepeat = `[data-select-issue="${repeat.id}"]`;
  const selectIssue = (mode, whenSelected) =>
    action(
      'select-' + mode,
      `Select the checkbox next to “${repeat.title}”.`,
      selectRepeat,
      'The bulk action becomes available.',
      (root) => Boolean(find(root, whenSelected)),
      'change',
      true
    );

  return [
    openReview('reach-review'),
    examine(
      'historical',
      `Look for “${historical.title}” in Review.`,
      panel,
      'The historical closure is absent and the seeded previous-day closure is visible.',
      (root) => !find(root, row(historical)) && Boolean(find(root, row(earlier)))
    ),
    openIssue(repeat, 'open-filed'),
    ...closeSteps('first-close', 'duplicate', 'Duplicate'),
    openReview('first-report'),
    action(
      'today',
      'Select Today.',
      '#closure-review-today',
      'Only today’s closures appear.',
      (root) => entries(root).length === 1 && !find(root, row(earlier))
    ),
    examine(
      'verified-report',
      'Read Verified behavior under this closure.',
      row(repeat) + ' ' + report,
      'One report lists the behavior that passed. Failed and skipped checks are absent.',
      (root) =>
        entries(root).length === 1 &&
        text(root, row(repeat) + ' ' + report)?.includes(evidence.passed) &&
        !text(root, row(repeat) + ' ' + report)?.includes(evidence.failed) &&
        !text(root, row(repeat) + ' ' + report)?.includes(evidence.judgment)
    ),
    action(
      'reviewed',
      'Select Mark reviewed.',
      row(repeat) + ' button[data-closure-review]',
      'The entry displays Reviewed.',
      (root) => text(root, row(repeat) + ' [data-closure-status]') === 'Reviewed'
    ),
    openOriginal('original-link'),
    openReview('back-to-review'),
    action(
      'open-reopen',
      'Expand Reopen on the closure report.',
      row(repeat) + ' summary',
      'A Comment field opens.',
      (root) => Boolean(find(root, row(repeat) + ' details[open] textarea'))
    ),
    action(
      'comment',
      `Enter “${comment}” in Comment.`,
      row(repeat) + ' textarea',
      'The comment is ready to submit.',
      (root) => find(root, row(repeat) + ' textarea')?.value.trim() === comment,
      'value'
    ),
    action(
      'reopen',
      'Select Reopen issue.',
      row(repeat) + ' form button[type="submit"]',
      'Factory confirms that the issue reopened.',
      (root) => !find(root, row(repeat) + ' summary')
    ),
    openOriginal('open-reopened'),
    ...closeSteps('second-close', 'cannot-reproduce', 'Cannot Reproduce'),
    openReview('second-report', (root) => entries(root).length === 2),
    examine(
      'order-status',
      'Compare both closures from today.',
      panel,
      'The newest closure is first. The new report is Unreviewed and the previous report is Reviewed.',
      (root) => {
        const [newest, oldest] = entries(root);
        return (
          entries(root).length === 2 &&
          !find(root, row(earlier)) &&
          text(newest, '[data-closure-status]') === 'Unreviewed' &&
          text(oldest, '[data-closure-status]') === 'Reviewed'
        );
      }
    ),
    examine(
      'empty-report',
      'Read Verified behavior on the latest closure.',
      first + ' ' + report,
      'The report says that no verified behaviors were recorded.',
      (root) => text(entries(root)[0], report)?.includes('No verified behaviors were recorded')
    ),
    openIssue(boss, 'open-boss'),
    ...closeSteps('boss-close', 'cannot-reproduce', 'Cannot Reproduce', boss.closeWithOutstandingProof),
    openReview('boss-review'),
    examine(
      'boss-omitted',
      `Look for “${boss.title}”.`,
      panel,
      'The closed Boss batch does not appear.',
      (root) => !find(root, row(boss))
    ),
    action('issues', 'Select Issues.', '#project-tab-issues', 'The project issue list opens.', (root) =>
      Boolean(find(root, '#project-issues:not([hidden]) iframe[src]'))
    ),
    issueMode('closed', 'Closed'),
    selectIssue('closed', '[data-archive-project-issues]'),
    action(
      'archive',
      'Select Archive selected.',
      '[data-archive-project-issues]',
      'The issue is removed from the Closed list.',
      (root) => !find(root, selectRepeat),
      'click',
      true
    ),
    issueMode('archive', 'Archived'),
    selectIssue('archive', '[data-delete-project-issues]'),
    action(
      'deletion-preview',
      'Select Delete selected.',
      '[data-delete-project-issues]',
      'The disposable issue appears in the deletion preview.',
      (root) => Boolean(find(root, '#delete-issues[open] #delete-issues-confirm:not([hidden])')),
      'click',
      true
    ),
    action(
      'delete',
      'Select Delete permanently.',
      '#delete-issues-confirm',
      'Factory accepts the request, closes the dialog, and removes the issue from the list.',
      (root) => !find(root, '#delete-issues[open]') && !find(root, selectRepeat),
      'click',
      true
    ),
    openReview('return-after-delete', (root) => !find(root, row(repeat) + ' a')),
    examine(
      'retained',
      'Read the retained reports for the deleted issue.',
      row(repeat),
      'Both reports remain visible. The original issue link has been removed.',
      (root) => entries(root).length === 2 && entries(root).every((entry) => find(entry, report) && !find(entry, 'a'))
    ),
  ];
}
