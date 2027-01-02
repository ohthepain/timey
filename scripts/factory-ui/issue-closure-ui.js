(() => {
  'use strict';

  const esc = (value) =>
    String(value ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
    );

  window.confirmProposalDeletion = (title, number) =>
    confirm(
      `Permanently delete ${number ? '#' + number + ' ' : ''}“${title}” and any evidence Factory verifies is no longer referenced? Evidence still in use is kept. This cannot be undone.`
    );

  window.createIssueClosureDialog = ({ dialog, panel, approve, error, request }) => {
    let current;
    const selectedItems = () =>
      new Set(
        [...panel.querySelectorAll('[data-cleanup-choice]:checked:not(:disabled)')].map(
          (input) => input.dataset.cleanupChoice
        )
      );
    const showing = (session) => dialog.open && current === session && panel.contains(session.heading);
    const showError = (session, failure) => {
      if (showing(session)) error.textContent = failure.message;
    };

    function closeHeading({ issueNumber, title = 'this issue' } = {}) {
      return issueNumber == null ? 'Close ' + title : `Close #${issueNumber} — ${title}`;
    }

    async function open(getContext, issue) {
      const session = { heading: document.createElement('h2'), resources: null };
      current = session;
      session.heading.id = 'issue-closure-heading';
      session.heading.textContent = closeHeading(issue);
      const loading = document.createElement('p');
      loading.setAttribute('role', 'status');
      loading.textContent = 'Loading issue details…';
      panel.replaceChildren(session.heading, loading);
      error.textContent = '';
      approve.textContent = 'Close issue';
      approve.disabled = true;
      dialog.showModal();
      try {
        const { closureReasons, sharedQueue, subIssues, groupProof, repairReview, acceptance, ...decision } =
          await getContext();
        if (!showing(session)) return;
        session.decision = decision;
        session.acceptance = acceptance;
        session.requiresProofReason = addProofDecision(groupProof, decision.cleanupOnly);
        if (decision.cleanupOnly) {
          session.heading.textContent = 'Clean up this issue';
          approve.textContent = 'Run Cleanup';
        }
        initializeFields(session, closureReasons, sharedQueue);
        session.heading.insertAdjacentHTML(
          'afterend',
          acceptanceMessage(acceptance) + closureReviewSummary(subIssues, groupProof, decision.issueId, repairReview)
        );
        offerChecks(session, () => open(getContext, issue));
      } catch (failure) {
        showError(session, failure);
      } finally {
        loading.remove();
      }
    }

    function offerChecks(session, review) {
      if (!session.acceptance?.missingChecks) return;
      const { token } = session.acceptance.missingChecks;
      const summary = checkSummary(session.acceptance.missingChecks);
      session.heading.nextElementSibling.after(summary);
      summary.querySelector('[data-recover]').onclick = review;
      summary.querySelector('[data-approve-checks]').onclick = async () => {
        summary.disabled = true;
        session.running = true;
        session.updateApproval();
        try {
          await request('acceptance-checks', { issueId: session.decision.issueId, token });
          if (showing(session)) await review();
        } catch (failure) {
          showError(session, failure);
          if (showing(session)) {
            summary.disabled = false;
            summary.querySelector('[data-approve-checks]').disabled = true;
            session.running = false;
            session.updateApproval();
          }
        }
      };
    }

    function addProofDecision(groupProof, cleanupOnly) {
      if (!groupProof || !requiresProofConfirmation(groupProof)) return false;
      panel.insertAdjacentHTML(
        'beforeend',
        '<label data-closure-checkbox><input type="checkbox" id="close-with-unresolved-proof"> Close with outstanding child proof</label>'
      );
      return groupProof.kind === 'boss-batch' && !cleanupOnly;
    }

    function proofDecision() {
      return panel.querySelector('#close-with-unresolved-proof')?.checked ? { closeWithUnresolvedProof: true } : {};
    }

    function acceptanceMessage(acceptance) {
      return acceptance ? '<p><strong>' + esc(acceptance.label) + '</strong> ' + esc(acceptance.reason) + '</p>' : '';
    }
    function cannotAccept(decision, acceptance) {
      if (decision.cleanupOnly) return false;
      if (!acceptance) return decision.resolved === false;
      return acceptance.state !== 'ready' && !acceptance.requiresConfirmation;
    }
    function closureFields({ decision, requiresProofReason, acceptance }, reasons, sharedQueue) {
      const fixedUnavailable = cannotAccept(decision, acceptance);
      const explanation = closureExplanation(decision.cleanupOnly, sharedQueue);
      const options = reasons.map((choice) => reasonOption(choice, fixedUnavailable)).join('');
      const placeholder = fixedUnavailable ? '<option value="" selected disabled>Choose a reason</option>' : '';
      return `<p>${explanation}</p>
        ${decision.resolved === false ? '<p>Fixed becomes available after this issue is Resolved.</p>' : ''}
        <label>Reason<select class="closure-reason" id="closure-reason" aria-label="Reason">${placeholder}${options}</select></label>
        ${closureDetailsField(requiresProofReason)}`;
    }

    function detailsLabel(required) {
      return required ? 'Reason for closing with outstanding proof (required)' : 'Details or related issue (optional)';
    }
    function closureDetailsField(required) {
      const label = detailsLabel(required);
      return `<label>${label}<textarea id="reopen-reason" maxlength="4000"${required ? ' required' : ''}></textarea></label>`;
    }

    function closureExplanation(cleanupOnly, sharedQueue) {
      if (sharedQueue) return sharedExplanation;
      if (cleanupOnly) return 'Review the resources before running Cleanup.';
      return 'Acceptance is optional. Choose Fixed to verify and accept the result.';
    }

    function exceptionDecision(resolution) {
      if (resolution === 'fixed' && panel.querySelector('#hosted-proof-exception')?.checked)
        return { hostedProofException: current.acceptance.hostedBasis };
      return {};
    }

    function hostedException(session, reason, details) {
      if (!session.acceptance?.hostedBasis || session.decision.cleanupOnly) return () => false;
      const label = details.closest('label');
      label.insertAdjacentHTML(
        'beforebegin',
        '<label data-closure-checkbox><input type="checkbox" id="hosted-proof-exception"> Accept as Fixed with outstanding hosted proof. Keep the missing checks in Close history.</label>'
      );
      const box = panel.querySelector('#hosted-proof-exception');
      const original = label.firstChild.textContent;
      box.addEventListener('change', () => session.updateApproval());
      return () => {
        const fixed = reason.value === 'fixed';
        box.closest('label').hidden = !fixed;
        if (!fixed) box.checked = false;
        label.firstChild.textContent = fixed ? 'Reason for the hosted proof exception (required)' : original;
        details.required = fixed;
        return fixed && !box.checked;
      };
    }

    function updateChildProof(session, reason, details) {
      const box = panel.querySelector('#close-with-unresolved-proof');
      if (!box) return;
      const skip = reason.value === 'without-acceptance';
      box.closest('label').hidden = skip;
      if (skip) box.checked = false;
      if (session.requiresProofReason) {
        details.required = !skip;
        details.closest('label').firstChild.textContent = detailsLabel(!skip);
      }
    }

    function missingReason(details) {
      return details.required && !details.value.trim();
    }

    function initializeFields(session, reasons, sharedQueue) {
      session.heading.insertAdjacentHTML('afterend', closureFields(session, reasons, sharedQueue));
      const reason = panel.querySelector('#closure-reason');
      const details = panel.querySelector('#reopen-reason');
      selectSuggestedReason(reason, session.decision.suggestedResolution);
      addRetroChoice(session, reason);
      if (session.decision.cleanupOnly) {
        reason.closest('label').hidden = true;
        details.closest('label').hidden = true;
        reason.value = session.decision.resolution || reason.value;
      }
      const needsException = hostedException(session, reason, details);
      session.updateApproval = () => {
        const unchecked = needsException();
        updateChildProof(session, reason, details);
        approve.disabled = [unchecked, !reason.value, missingReason(details), session.checking, session.running].some(
          Boolean
        );
      };
      reason.addEventListener('change', session.updateApproval);
      details.addEventListener('input', session.updateApproval);
      session.updateApproval();
      initializeCleanupOptions(session, reason);
    }

    function initializeCleanupOptions(session, reason) {
      if (!session.decision.cleanupOnly && !session.decision.reviewWorkspace) return;
      panel.insertAdjacentHTML('beforeend', '<fieldset id="cleanup-options"></fieldset>');
      reason.onchange = () => void loadCleanup(session, reason.value, selectedItems());
      void loadCleanup(session, reason.value);
    }

    function selectSuggestedReason(select, suggestion) {
      if ([...select.options].some((option) => option.value === suggestion && !option.disabled))
        select.value = suggestion;
    }

    function addRetroChoice(session, reason) {
      const { fixedRetroDefault } = session.decision;
      if (fixedRetroDefault === undefined) return;
      reason
        .closest('label')
        .insertAdjacentHTML(
          'afterend',
          '<label data-closure-checkbox><input type="checkbox" id="run-closure-retro"> Run Retro before Cleanup</label>'
        );
      const retro = panel.querySelector('#run-closure-retro');
      const updateRetro = () => {
        retro.checked = reason.value === 'fixed' && fixedRetroDefault;
      };
      reason.addEventListener('change', updateRetro);
      updateRetro();
    }

    async function loadCleanup(session, resolution, selections) {
      const preview = { resolution };
      session.preview = preview;
      session.resources = null;
      session.checking = true;
      session.updateApproval();
      error.textContent = '';
      panel.querySelector('#cleanup-options').innerHTML =
        '<legend>Optional cleanup</legend><p>Checking linked resources…</p>';
      const isCurrent = () => showing(session) && session.preview === preview;
      const issueId = session.decision.issueId;
      try {
        const { resources } = await request('issue-cleanup-identities', { issueId, resolution });
        if (!isCurrent()) return;
        const flow = session.decision.flowRevision !== undefined;
        session.resources = cleanupSelections(
          flow
            ? resources
                .filter((item) => (session.decision.cleanupOnly ? item.kind !== 'chat' : item.kind === 'workspace'))
                .map((item) => ({ ...item, defaultSelected: false, mandatory: item.kind === 'workspace' }))
            : resources,
          selections
        );
        renderCleanup(session.resources);
        session.checking = session.resources.length > 0;
        session.updateApproval();
        session.resources.forEach((item) => void checkResource(item));
      } catch (failure) {
        if (isCurrent()) showError(session, failure);
      }

      async function checkResource(item) {
        try {
          const { resource } = await request('issue-cleanup-resource', { issueId, resourceId: item.id, resolution });
          updateResource(cleanupPreview(resource));
        } catch (failure) {
          updateResource({
            ...item,
            state: 'unknown',
            eligible: false,
            reason: `Status unknown; preserved. ${failure.message}`,
          });
        }
      }

      function updateResource(resource) {
        if (!isCurrent()) return;
        const selected = selectedItems();
        session.resources = session.resources.map((item) =>
          item.id === resource.id ? { ...item, ...resource, defaultSelected: selected.has(item.id) } : item
        );
        renderCleanup(session.resources);
        session.checking = session.resources.some((item) => item.state === 'checking');
        session.updateApproval();
      }
    }

    function renderCleanup(resources) {
      if (current.decision.reviewWorkspace) {
        panel.querySelector('#cleanup-options').innerHTML =
          '<legend>Cleanup after Close</legend><p>Factory removes the checkout only if safe and unchanged. Branches and pull requests stay unchanged.</p>' +
          resources.map(cleanupChoice).join('');
        return;
      }
      panel.querySelector('#cleanup-options').innerHTML =
        `<legend>Optional cleanup</legend><p>Factory rechecks each selection. Removing a remote branch may close its pull request. Issue closure remains saved if cleanup is incomplete.</p>${resources.map(cleanupChoice).join('') || '<p>No linked resources were found.</p>'}`;
    }

    function decision() {
      const resolution = panel.querySelector('#closure-reason').value;
      const selected = [...selectedItems()];
      const { fixedRetroDefault, suggestedResolution, resolved, reviewWorkspace, ...decision } = current.decision;
      return {
        ...decision,
        reason: panel.querySelector('#reopen-reason').value,
        resolution,
        ...proofDecision(),
        ...exceptionDecision(resolution),
        ...(fixedRetroDefault !== undefined
          ? { runClosureRetro: panel.querySelector('#run-closure-retro').checked }
          : {}),
        cleanup: current.resources
          ? {
              basis: null,
              resolution,
              selected,
              selectedResources: current.resources
                .filter((item) => item.mandatory || selected.includes(item.id))
                .map(({ protectedFiles, reason, unpublished, discard, ...snapshot }) => snapshot),
            }
          : null,
      };
    }

    return { open, decision };
  };

  const sharedExplanation = 'The factory prepares a queue PR for the report. Local work is preserved.';
  const verdictLabels = { missing: 'Missing', failed: 'Failed', passed: 'Passed' };

  function requiresProofConfirmation({ requiresProofConfirmation, children = [] }) {
    return requiresProofConfirmation ?? children.some(hasOutstandingProof);
  }

  function hasOutstandingProof({ requirements = [], children = [] }) {
    return requirements.some(({ status }) => status === 'unresolved') || children.some(hasOutstandingProof);
  }

  const repairRunLink = ({ pr, run, url }) => {
    const label = `PR #${esc(pr)} run ${esc(run)}`;
    return /^https:\/\/github\.com\//.test(url)
      ? `<a href="${esc(url)}" target="_blank" rel="noopener">${label}</a>`
      : label;
  };
  function targetVerification(current, stale) {
    if (!current) return '';
    return (stale ? 'Previous target verified on ' : 'Current target verified on ') + repairRunLink(current) + '.';
  }
  function requiredRepairSummary({ original, repair, current, matched, stale }) {
    if (!repair) return `<p>Required check failed on ${repairRunLink(original)}.</p>`;
    return `<p>${stale ? 'Previous review only. ' : ''}Required check failed on ${repairRunLink(original)}. Repair passed on ${repairRunLink(repair)}.
      ${targetVerification(current, stale)}
      <strong>${esc(matched)}/${esc(matched)} previously failing tests passed.</strong></p>`;
  }

  function closureReviewSummary(subIssues, groupProof, issueId, repairReview) {
    const warning = subIssues?.some(({ removed }) => !removed)
      ? '<p>Closing as Fixed or without acceptance also closes the attached sub-issues.</p>'
      : '';
    return (
      warning +
      (repairReview ? requiredRepairSummary(repairReview) : '') +
      closureProofSummary(subIssues, groupProof, issueId)
    );
  }

  function closureProofSummary(subIssues, groupProof, issueId, headingPrefix = 'closure') {
    if (!groupProof) return subIssueSummary(subIssues);
    const revisions =
      revisionProofSummary(groupProof.proofRevisions, issueId) + deliveryReferences(groupProof, issueId);
    if (groupProof.kind === 'boss-batch') return revisions + bossProofSummary(groupProof, issueId, headingPrefix);
    return (
      revisions +
      subIssueSummary(subIssues, groupProof, issueId, headingPrefix) +
      featureCheckSummary(groupProof.featureProof, issueId)
    );
  }

  window.renderSavedClosureProof = (groupProof, issueId, attemptId) => {
    const decision = groupProof.proofDecision;
    const proofLabel = decision?.outstandingHosted ? 'hosted' : 'child';
    const recorded = decision
      ? `<p>Closed with outstanding ${proofLabel} proof · ${esc(decision.resolution)} ${esc(decision.reason)}</p>`
      : '';
    return recorded + closureProofSummary([], groupProof, issueId, 'closure-' + attemptId);
  };

  const revisionLabels = {
    issueCandidate: 'Issue candidate',
    contributionMerge: 'Contribution merge',
    batchCandidate: 'Batch candidate',
    verificationCandidate: 'Verification candidate',
    delivered: 'Delivered revision',
    observedCheckout: 'Later observed checkout',
  };

  function revisionText({ commit, tree } = {}) {
    return `Commit <code>${esc(commit || 'Unavailable')}</code> · Tree <code>${esc(tree || 'Unavailable')}</code>`;
  }

  function revisionProofSummary(proof, issueId) {
    if (!proof) return '';
    const revisions = deliveryRevisionGroups(proof);
    for (const item of proof.items.filter(({ kind }) => kind !== 'work'))
      revisionGroup(revisions, item.source).rows.push(revisionProofRow(item, issueId));
    const rows = [...revisions.values()].map(deliveryRevisionRow).join('');
    const gap = proof.deliveryReplayGap ? `<p>${esc(proof.deliveryReplayGap)}</p>` : '';
    return proofSection('Delivery revisions', rows) + gap;
  }

  function deliveryRevisionGroups({ revisions: roles, verificationRerun }) {
    const revisions = new Map();
    for (const [role, revision] of Object.entries(roles).filter(([, revision]) => revision)) {
      revisionGroup(revisions, revision).labels.push(deliveryRevisionLabel(role, verificationRerun));
    }
    return revisions;
  }

  function deliveryRevisionLabel(role, verificationRerun) {
    const label = revisionLabels[role];
    return role === 'observedCheckout' && verificationRerun === false ? label + ' · No verification rerun' : label;
  }

  function deliveryRevisionRow({ revision, labels, rows }) {
    if (!revision.commit)
      return `<li>${proofDisclosure('Evidence without a recorded revision', `<ul>${rows.join('')}</ul>`)}</li>`;
    const label = labels.join(' · ') || 'Evidence source revision ' + revision.commit.slice(0, 12);
    const evidence = rows.length ? proofDisclosure('Evidence by revision', `<ul>${rows.join('')}</ul>`) : '';
    return `<li>${proofDisclosure(label, `<p>${revisionText(revision)}</p>` + evidence)}</li>`;
  }

  function revisionGroup(revisions, revision = {}) {
    const key = JSON.stringify([revision.commit, revision.tree]);
    if (!revisions.has(key)) revisions.set(key, { revision, labels: [], rows: [] });
    return revisions.get(key);
  }

  function proofDisclosure(label, body) {
    return `<details data-closure-disclosure><summary>${esc(label)}</summary>${body}</details>`;
  }

  const revisionProofLabels = {
    browser: 'Browser replay',
    'focused-command': 'Focused command',
    'issue-ci': 'Issue CI',
    'batch-ci': 'Batch CI',
  };

  const environmentLabel = { 'browser-fixture': 'Local browser fixture' };

  const evidenceLabels = {
    'exact-commit': 'Exact delivered commit',
    'same-tree': 'Same tree as delivery',
    'different-tree': 'Different tree from delivery',
    'different-candidate': 'Result identifies a different candidate',
    'digest-mismatch': 'Attachment hash mismatch',
    'invalid-results': 'Unreadable replay results',
    verified: 'Verified attachment',
    missing: 'Missing evidence',
    unqualified: 'Unqualified observation',
    unavailable: 'Unavailable',
  };

  function revisionProofRow(item, issueId) {
    const { source, command, evidence, attachmentGaps = [] } = item;
    const run = command ? ` · <code>${esc(command.join(' '))}</code>` : '';
    const details = scenarioRows(item) + ciProofRows(item) + attachmentGaps.map(attachmentGapText).join('');
    return `<li>${revisionProofMetadata(item)}${run}<p>${revisionText(source)}${proofLinks(issueId, evidence)}</p>${details ? `<ul>${details}</ul>` : ''}</li>`;
  }

  function revisionProofMetadata({
    kind,
    pr,
    status,
    relationship,
    batchRelationship,
    scope,
    unavailable,
    environment = {},
    ...item
  }) {
    return [
      scope === 'boss-batch' ? 'Boss batch browser replay' : revisionProofLabels[kind],
      pr && 'PR #' + pr,
      evidenceStatus(status),
      environmentLabel[environment.kind],
      evidenceLabels[relationship],
      batchRelationship === 'same-tree' && 'Same tree as batch candidate',
      ...proofOrigin(item),
      unavailable,
    ]
      .filter(Boolean)
      .map(esc)
      .join(' · ');
  }

  function proofOrigin({ round, attemptId, comparisonTarget }) {
    return [
      round && 'Repair round ' + round,
      attemptId && 'Attempt ' + attemptId,
      comparisonTarget && 'Comparison target ' + comparisonTarget,
    ];
  }

  function evidenceStatus(status) {
    return verdictLabels[status] ?? evidenceLabels[status] ?? status;
  }

  function scenarioRows({ scenarios = [] }) {
    return scenarios.map(({ name, passed }) => `<li>${esc(name)} · ${scenarioOutcome(passed)}</li>`).join('');
  }

  function scenarioOutcome(passed) {
    if (passed === true) return 'Passed';
    if (passed === false) return 'Failed';
    return 'Outcome unavailable';
  }

  function ciProofRows({ checks = [], jobs = [] }) {
    const urls = new Map(jobs.map(({ name, url }) => [name, url]));
    const rows = checks.length ? checks : jobs;
    return rows.map((check) => ciProofRow({ url: urls.get(check.name ?? check.context), ...check })).join('');
  }

  function ciProofRow({ name, context, conclusion, state, url }) {
    const label = [name, context, 'CI check'].find(Boolean);
    const reference = /^https:\/\/github\.com\//.test(url) ? `<a href="${esc(url)}">${esc(label)}</a>` : esc(label);
    return `<li>${reference} · ${esc(conclusion ?? state ?? 'Observed')}</li>`;
  }

  function attachmentGapText({ file, status }) {
    return `<li>${esc(file.label ?? 'Browser attachment')} · ${esc(evidenceStatus(status))}</li>`;
  }

  function bossProofSummary(groupProof, issueId, headingPrefix) {
    if (groupProof.scopeUnavailable) return '<p>The sealed Boss batch contribution list is unavailable.</p>';
    const rows = groupProof.children.map((row) => bossProofIssue(row, issueId)).join('');
    const headingId = esc(headingPrefix + '-boss-issues');
    return `${batchCheckSummary(groupProof)}<section aria-labelledby="${headingId}"><h3 id="${headingId}">Integrated issues</h3>${candidateTree(groupProof)}<ul>${rows}</ul></section>`;
  }

  function bossProofIssue(
    { id, title, number, requestedProof, requirements = [], children = [], deliveryReceipt, acceptedClosure, deleted },
    issueId
  ) {
    const label = issueProofLabel(number, title) + (acceptedClosure ? ' · Accepted as Fixed on this delivery' : '');
    const request = proofRequestText(requestedProof, requirements);
    const receipt = receiptLink(id, deliveryReceipt, 'Contribution receipt');
    const subIssues = children.map((child) => bossProofIssue(child, id)).join('');
    const link = deleted
      ? '<p>This issue was permanently deleted.</p>'
      : `<p><a href="/?issue=${encodeURIComponent(id)}">Open issue</a></p>`;
    const details =
      link +
      receipt +
      request +
      requirementSummary(requirements, issueId) +
      (subIssues ? `<ul aria-label="Sub-issues">${subIssues}</ul>` : '');
    return `<li>${proofDisclosure(label, details)}</li>`;
  }

  function issueProofLabel(number, title) {
    return number == null ? title : '#' + number + ' ' + title;
  }

  function proofRequestText(request, requirements) {
    return request && requirements.some(({ command }) => command) ? `<p>${esc(request)}</p>` : '';
  }

  function receiptLink(issueId, receipt, label) {
    return receipt ? `<p>${proofLinks(issueId, [{ ...receipt, label }])}</p>` : '';
  }

  function deliveryReferences({ contributionReceipt, deliveryReceipt, repairs = [] }, issueId) {
    const receipt =
      receiptLink(issueId, contributionReceipt, 'Contribution receipt') +
      receiptLink(issueId, deliveryReceipt, 'Batch delivery receipt');
    const rows = repairs.map((repair) => deliveryRepairRow(repair, issueId)).join('');
    return receipt + proofSection('Merge repairs', rows);
  }

  function deliveryRepairRow({ candidate, repairAttemptId, attemptId, round, evidence = [] }, issueId) {
    const origin = proofOrigin({ round, attemptId: repairAttemptId ?? attemptId })
      .filter(Boolean)
      .map(esc);
    return `<li>${origin.join(' · ')}${proofLinks(issueId, evidence)}<p>${revisionText(candidate)}</p></li>`;
  }

  function batchCheckSummary({ fullSuite, requiredChecks = [] }) {
    const suite = fullSuite ? '<p>Full suite · Passed</p>' : '';
    const checks = requiredChecks
      .map(({ name, result }) => `<p>Required CI · ${esc(name)} · ${esc(result === 'SUCCESS' ? 'Passed' : result)}</p>`)
      .join('');
    return suite + checks;
  }

  function subIssueSummary(subIssues = [], groupProof, issueId, headingPrefix = 'closure') {
    const proof = new Map(groupProof?.children?.map((row) => [row.id, row]));
    const children = new Map([...proof, ...subIssues.map((row) => [row.id, row])]);
    if (!children.size) return '';
    const rows = [...children.values()].map((child) => subIssueRow(child, proof.get(child.id), issueId)).join('');
    const headingId = esc(headingPrefix + '-sub-issues');
    return `<section aria-labelledby="${headingId}"><h3 id="${headingId}">Sub-issues</h3>${candidateTree(groupProof)}<ul>${rows}</ul></section>`;
  }

  function checkSummary(plan) {
    const { issueId, commit, tree, commands, failures = [], history } = plan;
    const summary = document.createElement('fieldset');
    const retry = failures.length > 0;
    const [title, review, action] = retry
      ? ['Failed verification', 'Review again', 'Retry failed checks']
      : ['Missing verification', 'Recover existing proof', 'Approve and run listed checks'];
    const checks = retry
      ? failedRows(failures, issueId)
      : commands.map((command) => '<li><code>' + esc(command.join(' ')) + '</code></li>').join('');
    summary.innerHTML = `<legend>${title}</legend><p>Issue ${esc(issueId)} · commit ${esc(commit)} · tree ${esc(tree)}</p>
        <ul>${checks}</ul>${failureHistory(history, issueId)}
        <button type="button" class="small-button" data-recover>${review}</button>
        <button type="button" class="small-button" data-approve-checks>${action}</button>`;
    return summary;
  }

  function failedRows(rows, issueId) {
    return rows
      .map(
        ({ command, exit, log }) =>
          `<li>Failed (exit ${esc(exit)}) · <code>${esc(command.join(' '))}</code>${proofLinks(issueId, [{ ...log, label: 'View log' }])}</li>`
      )
      .join('');
  }

  function failureHistory(history = [], issueId) {
    return proofSection('Previous Close failures', failedRows(history, issueId));
  }

  window.renderDeliveryLogs = (verification, issueId) =>
    (verification?.failures ?? [])
      .map(
        ({ command, log }) =>
          '<p>' + proofLinks(issueId, [{ ...log, label: 'View failure log for ' + command.join(' ') }]) + '</p>'
      )
      .join('');

  function failedReplayLink(issueId, status, replay) {
    if (status !== 'failed' || !replay?.log) return '';
    return proofLinks(issueId, [{ ...replay.log, label: 'View log' }]);
  }

  function featureCheckSummary(featureProof, issueId) {
    if (!featureProof) return '';
    const { current, retainedWork = [], outstandingHosted = [], outstandingBrowser = [] } = featureProof;
    const work = retainedWork.map((attempt) => retainedWorkRow(attempt, issueId)).join('');
    const checks = (current?.checks ?? [])
      .map(
        ({ command, status, workAttempt, replay }) =>
          `<li>${verdictLabels[workAttempt ? 'missing' : status]} · <code>${esc(command.join(' '))}</code>${failedReplayLink(issueId, status, replay)}</li>`
      )
      .join('');
    const hosted = outstandingHosted.map(hostedProofRow).join('');
    return (
      proofSection('Retained Work proof', work) +
      featureReplayStatus(current) +
      proofSection('Merge replay', checks) +
      failureHistory(featureProof.history, issueId) +
      proofSection('Outstanding browser proof', outstandingBrowser.map(hostedProofRow).join('')) +
      proofSection('Outstanding hosted proof', hosted)
    );
  }

  function retainedWorkRow({ attemptId, head, tree, focusedTests, file }, issueId) {
    const commands = focusedTests.map((command) => `<li><code>${esc(command.join(' '))}</code></li>`).join('');
    const source = `Attempt <code>${esc(attemptId)}</code> · Commit <code>${esc(head || 'Unavailable')}</code> · Tree <code>${esc(tree || 'Unavailable')}</code>`;
    return `<li>Passed in Work · ${source}${proofLinks(issueId, [file])}<ul>${commands}</ul></li>`;
  }

  function hostedProofRow({ check, status, reason }) {
    const label = verdictLabels[status] ?? 'Outstanding';
    return `<li>${label} · ${esc(check)}${reason ? ` · ${esc(reason)}` : ''}</li>`;
  }

  function featureReplayStatus({ status, checks = [], reason } = {}) {
    if (status === 'passed') return checks.some(({ workAttempt }) => workAttempt) ? '' : '<p>Feature replay passed</p>';
    if (checks.some((check) => check.status === 'failed')) return '<p>Delivery verification failed</p>';
    return pendingReplay(reason);
  }

  function pendingReplay(reason) {
    return reason ? `<p>Delivery verification pending · ${esc(reason)}</p>` : '';
  }

  function proofSection(title, rows) {
    return rows ? `<section><h3>${title}</h3><ul>${rows}</ul></section>` : '';
  }

  function candidateTree(groupProof) {
    if (!groupProof) return '';
    return `<p>Candidate tree <code>${esc(groupProof.candidate.tree || 'Unavailable')}</code></p>`;
  }

  function subIssueRow({ title, number, removed }, proof, issueId) {
    const label = issueProofLabel(number, title);
    return `<li>${esc(label)} · ${removed ? 'Removed' : 'Attached'}${proof ? subIssueProof(proof, issueId) : ''}</li>`;
  }

  function proofVerdict({ status, tree } = {}) {
    const label = verdictLabels[status] ?? verdictLabels.missing;
    return tree ? `${label} · Proof tree <code>${esc(tree)}</code>` : label;
  }

  function subIssueProof(
    { verdict, applicability, outstandingProof, browserReplay, repairObservation, requirements },
    issueId
  ) {
    const prior = `<p>Latest verdict · ${proofVerdict(verdict ?? undefined)}</p>`;
    const evidence = replaySummary(browserReplay) + repairSummary(repairObservation);
    const detail = requirements?.length
      ? requirementSummary(requirements, issueId)
      : workProofSummary(applicability, outstandingProof);
    return prior + evidence + detail;
  }

  function workProofSummary(applicability, outstandingProof) {
    const outstanding = outstandingProof ? `<p>Outstanding proof · ${esc(outstandingProof)}</p>` : '';
    return `<p>${esc(applicability)}</p>${outstanding}`;
  }

  function repairSummary(proof) {
    if (!proof) return '';
    const status = verdictLabels[proof.status];
    const fixture = proof.environment?.fixture ? ` <span>${esc(proof.environment.fixture)}</span>` : '';
    return `<p>Repair proof · ${status} · ${esc(proof.observation)}${fixture}</p>`;
  }

  function proofLinks(issueId, evidence = []) {
    if (!issueId) return '';
    return evidence
      .map((file) => {
        const query = new URLSearchParams({ issue: file.issueId ?? issueId, path: file.path });
        if (file.sha256) query.set('sha256', file.sha256);
        const url = `/api/flow-file?${query}`;
        return ` <a href="${esc(url)}" target="_blank" rel="noopener">${esc(file.label || 'Proof')}</a>`;
      })
      .join('');
  }

  function requirementSummary(requirements, issueId) {
    return requirements.map((requirement) => requirementRow(requirement, issueId)).join('');
  }

  function requirementRow(
    { check, status, reason, candidate, attemptId, result, relationship, evidence = [] },
    issueId
  ) {
    const label = status === 'satisfied' ? 'Satisfied' : 'Outstanding proof';
    const detail = [check, reason, proofExit(result)].filter(Boolean).map(esc).join(' · ');
    const source = requirementSource(candidate, attemptId);
    const replay = requirementReplay(result, relationship, issueId);
    return `<p>${label} · ${detail}${proofLinks(issueId, evidence)}</p>${source}${replay}`;
  }

  function proofExit({ exit } = {}) {
    if (Number.isInteger(exit)) return `Exit ${exit}`;
  }

  function requirementSource(candidate = {}, attemptId) {
    if (![candidate.commit, candidate.tree].some(Boolean)) return '';
    const attempt = attemptId ? ` · Attempt ${esc(attemptId)}` : '';
    return `<p>Requested in Work · ${revisionText(candidate)}${attempt}</p>`;
  }

  function requirementReplay(
    { candidate, repairOrigin, recoveredFrom, authorizationId, evidence } = {},
    relationship,
    issueId
  ) {
    if (!candidate) return '';
    const origin = proofOrigin([repairOrigin, recoveredFrom, {}].find(Boolean));
    const authorization = authorizationId ? `Authorization ${authorizationId}` : '';
    const details = [evidenceLabels[relationship], ...origin, authorization].filter(Boolean).map(esc);
    return `<p>${['Replay', revisionText(candidate), ...details].join(' · ')}${proofLinks(issueId, evidence)}</p>`;
  }

  function replaySummary(replay) {
    if (!replay) return '';
    const qualification = replay.qualification ? ` <span>${esc(replay.qualification)}</span>` : '';
    return `<p>${replayLabel(replay)} · <code>${esc(replay.command.join(' '))}</code> · Exit ${esc(replay.exit)}${qualification}</p>`;
  }

  function replayLabel(replay) {
    if (replay.shared) return 'Shared final browser replay';
    return replay.coversEarlierCheck ? 'Final browser replay' : 'Partial final browser replay';
  }

  function reasonOption(choice, fixedUnavailable) {
    const attributes = choice.id === 'fixed' ? (fixedUnavailable ? ' disabled' : ' selected') : '';
    return `<option value="${esc(choice.id)}"${attributes}>${esc(choice.label)} — ${esc(choice.description)}</option>`;
  }

  function cleanupSelections(resources, selections) {
    if (!selections) return resources;
    return resources.map((item) => ({ ...item, defaultSelected: selections.has(item.id) }));
  }

  const resourceState = {
    'already-deleted': 'Already deleted',
    'already-archived': 'Already archived',
    unknown: 'Status unknown; preserved',
  };
  const resourceLabel = {
    workspace: (resource) => [`Workspace ${resource.name}`, resource.branch].filter(Boolean).join(' · '),
    'remote-branch': (resource) => `Remote branch ${resource.repository}:${resource.name}`,
    chat: (resource) => `Thread ${resource.threadId}`,
  };

  function cleanupPreview(resource) {
    // A running server may still send the full inventory until its next restart.
    const files = resource.protectedFiles;
    if (!files || files.length <= 5) return resource;
    return {
      ...resource,
      protectedFiles: files.slice(0, 5),
      reason: `Workspace preserved. Protected files: ${files.length} (showing the first 5).`,
    };
  }

  function protectedItems(resource) {
    return [...(resource.protectedFiles || []), ...(resource.unpublished || [])]
      .map((item) => '<small>' + esc(item) + '</small>')
      .join('');
  }
  function cleanupChoice(resource) {
    const label = [(resourceLabel[resource.kind] ?? localBranchLabel)(resource), resource.revision]
      .filter(Boolean)
      .join(' · ');
    const state = resourceState[resource.state] ?? resource.reason;
    const detail = resource.discardCount
      ? `<small>Deleting discards ${esc(resource.discardCount)} unmerged commits. ${esc(resource.discard.join(', '))}</small>`
      : '';
    const checkbox = resource.mandatory ? '' : cleanupCheckbox(resource);
    return `<label class="cleanup-choice">${checkbox}<span><strong>${esc(label)}</strong>${state ? `<small>${esc(state)}</small>` : ''}${detail}${protectedItems(resource)}${workspaceChats(resource)}</span></label>`;
  }

  function localBranchLabel(resource) {
    return `Local branch ${resource.name}`;
  }

  function cleanupCheckbox(resource) {
    const disabled = !resource.eligible || resource.state.startsWith('already-');
    return `<input type="checkbox" data-cleanup-choice="${esc(resource.id)}" ${resource.defaultSelected ? 'checked' : ''} ${disabled ? 'disabled' : ''}>`;
  }

  function workspaceChats(resource) {
    if (resource.kind !== 'workspace' || !resource.chats?.length) return '';
    const count = resource.chats.length;
    return `<small>Linked issue chats (${count}).</small>`;
  }
})();
