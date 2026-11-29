(() => {
  const badgeLabels = {
    blocked: 'Blocked',
    'has-prerequisite': 'Has prerequisite',
    'has-dependent': 'Has dependent',
    'holds-for-review': 'Holds for review',
    'held-for-review': 'Held for review',
    'requires-factory-version': 'Requires Factory version',
    'not-ready': 'Not ready',
    investigate: 'Investigate',
    'needs-approval': 'Needs approval',
    'needs-git-approval': 'Needs Git approval',
    'master-issue': 'Master issue',
    'sub-issue': 'Sub-issue',
    empty: 'Empty',
    'removed-from-master': 'Removed from master',
  };
  const attention = [new Set(['blocked']), new Set(['not-ready']), new Set(['needs-approval', 'needs-git-approval'])];

  function issueGroups(issues, attentionFirst = false) {
    const groups = new Map(issues.map((issue) => [issue.id, { issue, children: [] }]));
    for (const issue of issues) groups.get(issue.masterId)?.children.push(issue);
    const roots = [...groups.values()].filter(({ issue }) => !groups.has(issue.masterId));
    for (const group of roots) orderChildren(group, attentionFirst);
    if (!attentionFirst) return roots;
    return roots
      .map((group) => ({ ...group, rank: attentionRank([group.issue, ...group.children]) }))
      .sort((left, right) => left.rank - right.rank);
  }

  function orderChildren({ issue, children }, attentionFirst) {
    if (issue.subIssueOrder) {
      const priorities = new Map(issue.subIssueOrder.map((id, index) => [id, index]));
      children.sort((a, b) => priorities.get(a.id) - priorities.get(b.id));
    } else if (attentionFirst) {
      children.sort((a, b) => attentionRank([a]) - attentionRank([b]));
    }
  }

  function attentionRank(issues) {
    const rank = attention.findIndex((labels) =>
      issues.some((issue) => issue.badges?.some((label) => labels.has(label)))
    );
    return rank === -1 ? attention.length : rank;
  }

  function masterBadge(compact = false) {
    return compact
      ? '<span class="master-badge" data-issue-badge="master-issue" data-compact aria-label="Master" title="Master issue">m</span>'
      : '<span class="master-badge" data-issue-badge="master-issue" title="Master issue">Master</span>';
  }

  function badgeMarkup(badge, compact) {
    if (!Object.hasOwn(badgeLabels, badge)) return '';
    if (badge === 'master-issue') return masterBadge(compact);
    return `<span class="issue-badge" data-issue-badge="${badge}">${badgeLabels[badge]}</span>`;
  }

  function incomingReferenceBadge(count) {
    if (!Number.isSafeInteger(count) || count < 1) return '';
    const label = count === 1 ? 'reference' : 'references';
    return `<span class="issue-badge" data-incoming-reference-count title="Incoming issue references">${count} ${label}</span>`;
  }

  function issueBadges({ badges, isMaster, incomingReferenceCount } = {}, compact = false) {
    const labels = badges ?? (isMaster ? ['master-issue'] : []);
    const markup = [...new Set(labels)].map((badge) => badgeMarkup(badge, compact));
    markup.push(incomingReferenceBadge(incomingReferenceCount));
    return markup.filter(Boolean).join(' ');
  }

  function badgeControls(badge = '', attentionFirst = false) {
    const options = Object.entries(badgeLabels)
      .map(([value, name]) => `<option value="${value}"${badge === value ? ' selected' : ''}>${name}</option>`)
      .join('');
    return `<div class="issue-badge-controls"><label>Badge <select aria-label="Filter by badge" data-issue-badge-filter><option value="">All badges</option>${options}</select></label><label><input type="checkbox" data-issue-attention-first${attentionFirst ? ' checked' : ''}> Attention first</label></div>`;
  }

  window.issueGroupUI = { issueGroups, issueBadges, badgeLabels, badgeControls };
})();
