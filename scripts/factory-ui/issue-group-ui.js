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

  function sourceIcon(source) {
    if (source === 'github')
      return `<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" role="img" aria-label="GitHub issue" focusable="false"><path d="M12 .75a11.25 11.25 0 0 0-3.56 21.92c.56.1.77-.24.77-.54v-2.09c-3.13.68-3.79-1.33-3.79-1.33-.51-1.3-1.25-1.65-1.25-1.65-1.02-.7.08-.69.08-.69 1.13.08 1.72 1.16 1.72 1.16 1.01 1.72 2.64 1.22 3.28.94.1-.73.39-1.22.71-1.5-2.5-.28-5.13-1.25-5.13-5.56 0-1.23.44-2.23 1.16-3.02-.12-.28-.5-1.43.11-2.98 0 0 .95-.3 3.09 1.15a10.77 10.77 0 0 1 5.63 0c2.15-1.45 3.09-1.15 3.09-1.15.62 1.55.23 2.7.12 2.98.72.79 1.15 1.79 1.15 3.02 0 4.32-2.63 5.27-5.14 5.55.4.35.76 1.03.76 2.08v3.09c0 .3.21.65.78.54A11.25 11.25 0 0 0 12 .75Z"></path></svg>`;
    return '<span role="img" aria-label="Factory issue">🏭</span>';
  }

  function githubIssueUrl(repository, number) {
    return (
      'https://github.com/' +
      repository.split('/').map(encodeURIComponent).join('/') +
      '/issues/' +
      encodeURIComponent(number)
    );
  }

  window.issueGroupUI = { sourceIcon, githubIssueUrl, issueGroups, issueBadges, badgeLabels, badgeControls };
})();
