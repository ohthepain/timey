(() => {
  const numbers = new Map();
  const ids = new Map();

  function register(id, number) {
    if (!Number.isSafeInteger(number) || numbers.has(id)) return;
    numbers.set(id, number);
    ids.set(String(number), id);
  }

  const saved = document.getElementById('factory-issue-numbers');
  for (const [id, number] of Object.entries(JSON.parse(saved.textContent))) register(id, number);

  function replaceLegacyAddress() {
    const url = new URL(location.href);
    const number = numbers.get(url.searchParams.get('issue'));
    if (!number) return;
    url.searchParams.set('issue', number);
    history.replaceState(history.state, '', url);
  }

  const selector = 'a[href*="issue="]';
  const pages = new Set([location.origin + '/', location.origin + '/flow']);
  function updateLink(link) {
    const href = link.getAttribute('href');
    const url = URL.parse(link.href);
    if (!url || !pages.has(url.origin + url.pathname)) return;
    const number = numbers.get(url.searchParams.get('issue'));
    if (!number) return;
    url.searchParams.set('issue', number);
    const relative = href.split('?')[0];
    link.setAttribute('href', relative + url.search + url.hash);
  }

  function updateTree(node) {
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    if (node.matches(selector)) updateLink(node);
    node.querySelectorAll(selector).forEach(updateLink);
  }

  new MutationObserver((changes) => {
    for (const change of changes) {
      if (change.type === 'attributes') {
        if (change.target.matches(selector)) updateLink(change.target);
      } else change.addedNodes.forEach(updateTree);
    }
  }).observe(document, { childList: true, subtree: true, attributeFilter: ['href'] });

  window.issueLinks = {
    id: (reference) => ids.get(reference) ?? reference,
    reference: (id) => numbers.get(id) ?? id,
    observe({ issue, issues }) {
      const size = numbers.size;
      const learn = (row) => register(row.id, row.factoryIssueNumber ?? row.issueNumber);
      if (issue) learn(issue);
      if (Array.isArray(issues)) issues.forEach(learn);
      if (numbers.size !== size) {
        replaceLegacyAddress();
        document.querySelectorAll(selector).forEach(updateLink);
      }
    },
  };
  replaceLegacyAddress();
})();
