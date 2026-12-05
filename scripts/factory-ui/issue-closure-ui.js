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

    async function open(getContext) {
      const session = { heading: document.createElement('h2'), resources: null };
      current = session;
      session.heading.id = 'issue-closure-heading';
      session.heading.textContent = 'Close this issue';
      const loading = document.createElement('p');
      loading.setAttribute('role', 'status');
      loading.textContent = 'Loading issue details…';
      panel.replaceChildren(session.heading, loading);
      error.textContent = '';
      approve.textContent = 'Close issue';
      approve.disabled = true;
      dialog.showModal();
      try {
        const { closureReasons, sharedQueue, subIssues, groupProof, ...decision } = await getContext();
        if (!showing(session)) return;
        session.decision = decision;
        if (decision.cleanupOnly) {
          session.heading.textContent = 'Clean up this issue';
          approve.textContent = 'Run Cleanup';
        }
        initializeFields(session, closureReasons, sharedQueue);
        session.heading.insertAdjacentHTML('afterend', closureProofSummary(subIssues, groupProof, decision.issueId));
        addProofDecision(groupProof);
      } catch (failure) {
        showError(session, failure);
      } finally {
        loading.remove();
      }
    }

    function addProofDecision(groupProof) {
      if (groupProof?.children.some(({ requirements }) => requirements?.some(({ status }) => status === 'unresolved')))
        panel.insertAdjacentHTML(
          'beforeend',
          '<label data-closure-checkbox><input type="checkbox" id="close-with-unresolved-proof"> Close with outstanding child proof</label>'
        );
    }

    function proofDecision() {
      return panel.querySelector('#close-with-unresolved-proof')?.checked ? { closeWithUnresolvedProof: true } : {};
    }

    function closureFields({ decision }, reasons, sharedQueue) {
      const fixedUnavailable = decision.resolved === false && !decision.cleanupOnly;
      const explanation = closureExplanation(decision.cleanupOnly, sharedQueue);
      const options = reasons.map((choice) => reasonOption(choice, fixedUnavailable)).join('');
      const placeholder = fixedUnavailable ? '<option value="" selected disabled>Choose a reason</option>' : '';
      return `<p>${explanation}</p>
        ${fixedUnavailable ? '<p>Fixed becomes available after this issue is Resolved.</p>' : ''}
        <label>Reason<select class="closure-reason" id="closure-reason" aria-label="Reason">${placeholder}${options}</select></label>
        <label>Details or related issue (optional)<textarea id="reopen-reason" maxlength="4000"></textarea></label>`;
    }

    function closureExplanation(cleanupOnly, sharedQueue) {
      if (sharedQueue) return sharedExplanation;
      if (cleanupOnly) return 'Review the resources before running Cleanup.';
      return 'Fixed requires the existing acceptance checks.';
    }

    function initializeFields(session, reasons, sharedQueue) {
      session.heading.insertAdjacentHTML('afterend', closureFields(session, reasons, sharedQueue));
      const reason = panel.querySelector('#closure-reason');
      selectSuggestedReason(reason, session.decision.suggestedResolution);
      addRetroChoice(session, reason);
      if (session.decision.cleanupOnly) {
        reason.closest('label').hidden = true;
        panel.querySelector('#reopen-reason').closest('label').hidden = true;
        reason.value = session.decision.resolution || reason.value;
      }
      if (!session.decision.cleanupOnly || !reason.value) {
        const updateApproval = () => {
          approve.disabled = !reason.value;
        };
        reason.addEventListener('change', updateApproval);
        updateApproval();
        return;
      }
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
      approve.disabled = true;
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
                .filter((item) => item.kind !== 'chat')
                .map((item) => ({ ...item, defaultSelected: false, mandatory: item.kind === 'workspace' }))
            : resources,
          selections
        );
        renderCleanup(session.resources);
        approve.disabled = false;
        session.resources.forEach((item) => void checkResource(item));
      } catch (failure) {
        if (isCurrent()) showError(session, failure);
      }

      async function checkResource(item) {
        try {
          const { resource } = await request('issue-cleanup-resource', { issueId, resourceId: item.id, resolution });
          updateResource(resource);
          if (isCurrent()) void loadWorkspaceSize(issueId, resource, updateResource);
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
      }
    }

    async function loadWorkspaceSize(issueId, resource, updateResource) {
      if (resource.kind !== 'workspace' || resource.sizeStatus !== 'pending') return;
      const updateSize = ({ estimatedBytes, sizeStatus }) =>
        updateResource({ id: resource.id, estimatedBytes, sizeStatus });
      await request('issue-cleanup-workspace-size', { issueId, resourceId: resource.id })
        .then(({ resource: size }) => updateSize(size))
        .catch(() => updateSize({ estimatedBytes: null, sizeStatus: 'unavailable' }));
    }

    function renderCleanup(resources) {
      panel.querySelector('#cleanup-options').innerHTML =
        `<legend>Optional cleanup</legend><p>Selected resources are rechecked before each action. Issue closure remains saved if cleanup is incomplete.</p>${resources.map(cleanupChoice).join('') || '<p>No linked resources were found.</p>'}`;
    }

    function decision() {
      const resolution = panel.querySelector('#closure-reason').value;
      const selected = [...selectedItems()];
      const { fixedRetroDefault, suggestedResolution, resolved, ...decision } = current.decision;
      return {
        ...decision,
        reason: panel.querySelector('#reopen-reason').value,
        resolution,
        ...proofDecision(),
        ...(fixedRetroDefault !== undefined
          ? { runClosureRetro: panel.querySelector('#run-closure-retro').checked }
          : {}),
        cleanup: current.resources
          ? {
              basis: null,
              resolution,
              selected,
              selectedResources: current.resources.filter((item) => selected.includes(item.id)),
            }
          : null,
      };
    }

    return { open, decision };
  };

  const sharedExplanation = 'The factory prepares a queue PR for the report. Local work is preserved.';
  const verdictLabels = { missing: 'Missing', failed: 'Failed', passed: 'Passed' };

  function closureProofSummary(subIssues, groupProof, issueId) {
    if (!groupProof) return subIssueSummary(subIssues);
    const revisions = revisionProofSummary(groupProof.proofRevisions, issueId);
    if (groupProof.kind === 'boss-batch') return revisions + bossProofSummary(groupProof, issueId);
    return revisions + subIssueSummary(subIssues, groupProof) + featureCheckSummary(groupProof.featureProof, issueId);
  }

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
    const revisions = Object.entries(proof.revisions)
      .filter(([, revision]) => revision)
      .map(([role, revision]) => {
        const observed =
          role === 'observedCheckout' && proof.verificationRerun === false ? ' · No verification rerun' : '';
        return `<li>${revisionLabels[role]} · ${revisionText(revision)}${observed}</li>`;
      })
      .join('');
    const items = proof.items
      .filter(({ kind }) => kind !== 'work')
      .map((item) => revisionProofRow(item, issueId))
      .join('');
    const gap = proof.deliveryReplayGap ? `<p>${esc(proof.deliveryReplayGap)}</p>` : '';
    return proofSection('Delivery revisions', revisions) + gap + proofSection('Evidence by revision', items);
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
    unavailable,
    environment = {},
    ...item
  }) {
    return [
      revisionProofLabels[kind],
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
    return scenarios.map(({ name, passed }) => `<li>${esc(name)} · ${passed ? 'Passed' : 'Failed'}</li>`).join('');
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

  function bossProofSummary(groupProof, issueId) {
    if (groupProof.scopeUnavailable) return '<p>The sealed Boss batch contribution list is unavailable.</p>';
    const rows = groupProof.children
      .map(({ id, title, number, requestedProof, requirements }) => {
        const label = number == null ? title : '#' + number + ' ' + title;
        const request =
          requestedProof && requirements.some(({ command }) => command) ? `<p>${esc(requestedProof)}</p>` : '';
        return `<li><a href="/?issue=${encodeURIComponent(id)}">${esc(label)}</a>${request}${requirementSummary(requirements, issueId)}</li>`;
      })
      .join('');
    return `${batchCheckSummary(groupProof)}<section aria-labelledby="closure-boss-issues"><h3 id="closure-boss-issues">Integrated issues</h3>${candidateTree(groupProof)}<ul>${rows}</ul></section>`;
  }

  function batchCheckSummary({ fullSuite, requiredChecks = [] }) {
    const suite = fullSuite ? '<p>Full suite · Passed</p>' : '';
    const checks = requiredChecks
      .map(({ name, result }) => `<p>Required CI · ${esc(name)} · ${esc(result === 'SUCCESS' ? 'Passed' : result)}</p>`)
      .join('');
    return suite + checks;
  }

  function subIssueSummary(subIssues, groupProof) {
    if (!subIssues?.length) return '';
    const proof = new Map(groupProof?.children?.map((row) => [row.id, row]));
    const rows = subIssues.map((child) => subIssueRow(child, proof.get(child.id))).join('');
    return `<section aria-labelledby="closure-sub-issues"><h3 id="closure-sub-issues">Sub-issues</h3><p>Closing as Fixed also closes the attached sub-issues.</p>${candidateTree(groupProof)}<ul>${rows}</ul></section>`;
  }

  function featureCheckSummary(featureProof, issueId) {
    if (!featureProof) return '';
    const { current, retainedWork = [], outstandingHosted = [], outstandingBrowser = [] } = featureProof;
    const work = retainedWork.map((attempt) => retainedWorkRow(attempt, issueId)).join('');
    const checks = (current?.checks ?? [])
      .map(
        ({ command, status, workAttempt }) =>
          `<li>${verdictLabels[workAttempt ? 'missing' : status]} · <code>${esc(command.join(' '))}</code></li>`
      )
      .join('');
    const hosted = outstandingHosted.map(hostedProofRow).join('');
    return (
      proofSection('Retained Work proof', work) +
      featureReplayStatus(current) +
      proofSection('Merge replay', checks) +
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

  function featureReplayStatus(current = {}) {
    if (current.status === 'passed' && !current.checks?.some(({ workAttempt }) => workAttempt)) {
      return '<p>Feature replay passed</p>';
    }
    if (current.reason) return `<p>Delivery verification pending · ${esc(current.reason)}</p>`;
    return '';
  }

  function proofSection(title, rows) {
    return rows ? `<section><h3>${title}</h3><ul>${rows}</ul></section>` : '';
  }

  function candidateTree(groupProof) {
    if (!groupProof) return '';
    return `<p>Candidate tree <code>${esc(groupProof.candidate.tree || 'Unavailable')}</code></p>`;
  }

  function subIssueRow({ title, number, removed }, proof) {
    const label = number == null ? title : '#' + number + ' ' + title;
    return `<li>${esc(label)} · ${removed ? 'Removed' : 'Attached'}${proof ? subIssueProof(proof) : ''}</li>`;
  }

  function proofVerdict({ status, tree } = {}) {
    const label = verdictLabels[status] ?? verdictLabels.missing;
    return tree ? `${label} · Proof tree <code>${esc(tree)}</code>` : label;
  }

  function subIssueProof({ verdict, applicability, outstandingProof, browserReplay, repairObservation, requirements }) {
    const prior = `<p>Latest verdict · ${proofVerdict(verdict ?? undefined)}</p>`;
    const evidence = replaySummary(browserReplay) + repairSummary(repairObservation);
    const detail = requirements?.length
      ? requirementSummary(requirements)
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

  function proofLinks(issueId, evidence) {
    if (!issueId) return '';
    return evidence
      .map((file) => {
        const url = `/api/flow-file?issue=${encodeURIComponent(issueId)}&path=${encodeURIComponent(file.path)}`;
        return ` <a href="${esc(url)}" target="_blank" rel="noopener">${esc(file.label || 'Proof')}</a>`;
      })
      .join('');
  }

  function requirementSummary(requirements, issueId) {
    return requirements
      .map(({ check, status, reason, result, relationship, evidence = [] }) => {
        const label = status === 'satisfied' ? 'Satisfied' : 'Outstanding proof';
        const detail = [check, reason, result && `Exit ${result.exit}`].filter(Boolean).map(esc).join(' · ');
        const source = requirementRevision(result, relationship);
        return `<p>${label} · ${detail}${proofLinks(issueId, evidence)}</p>${source}`;
      })
      .join('');
  }

  function requirementRevision({ candidate } = {}, relationship) {
    if (!candidate) return '';
    return `<p>${revisionText(candidate)} · ${esc(evidenceLabels[relationship] ?? 'Recorded evidence')}</p>`;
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
    workspace: (resource) => `Workspace ${resource.name} · ${workspaceEstimate(resource)}`,
    'remote-branch': (resource) => `Remote branch ${resource.repository}:${resource.name}`,
    chat: (resource) => `Thread ${resource.threadId}`,
  };

  function cleanupChoice(resource) {
    const label = (resourceLabel[resource.kind] ?? localBranchLabel)(resource);
    const state = resourceState[resource.state] ?? resource.reason;
    const detail = resource.discardCount
      ? `<small>Deleting discards ${esc(resource.discardCount)} unmerged commits. ${esc(resource.discard.join(', '))}</small>`
      : '';
    const checkbox = resource.mandatory ? '' : cleanupCheckbox(resource);
    return `<label class="cleanup-choice">${checkbox}<span><strong>${esc(label)}</strong>${state ? `<small>${esc(state)}</small>` : ''}${detail}${workspaceChats(resource)}</span></label>`;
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

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const tier = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return `${(bytes / 1024 ** tier).toFixed(tier ? 1 : 0)} ${units[tier]}`;
  }
  function workspaceEstimate(resource) {
    if (Number.isFinite(resource.estimatedBytes)) return `about ${formatBytes(resource.estimatedBytes)}`;
    return resource.sizeStatus === 'pending' ? 'size estimate pending' : 'size estimate unavailable';
  }
})();
