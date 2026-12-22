import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { digest, requireThat } from './factory-ui/common.mjs';
import { submitDesignHandoff } from './design-handoff.mjs';

function required(value, label) {
  requireThat(typeof value === 'string' && value.trim(), 'Provide ' + label + '.');
  return value.trim();
}

async function screenshot(version) {
  const require = createRequire(import.meta.url);
  const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');
  let browser;
  try {
    browser = await chromium.launch({ channel: 'chrome' });
    const page = await browser.newPage({ offline: true, serviceWorkers: 'block' });
    await page.route('**/*', (route) => route.abort());
    const url = 'https://design-preview.invalid/';
    await page.route(url, (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<style>*{margin:0}iframe{width:100vw;height:100vh;border:0}</style><iframe sandbox="allow-scripts"></iframe>',
      })
    );
    await page.goto(url);
    await page.locator('iframe').evaluate((frame, html) => {
      frame.srcdoc = html;
    }, version.html);
    const body = page.frameLocator('iframe').locator('body');
    await body.waitFor({ state: 'visible', timeout: 10000 });
    const height = await body.evaluate(async (element) => {
      await document.fonts.ready;
      await Promise.all(Array.from(document.images, (image) => image.decode().catch(() => {})));
      return element.ownerDocument.documentElement.scrollHeight;
    });
    await page.locator('iframe').evaluate((frame, pixels) => {
      frame.style.height = pixels + 'px';
    }, height);
    return 'data:image/png;base64,' + (await page.screenshot({ fullPage: true, timeout: 10000 })).toString('base64');
  } catch {
    throw Error(
      'Factory could not capture the approved preview. Check that Chrome is available on the runner and retry approval.'
    );
  } finally {
    await browser?.close();
  }
}

function components(version) {
  const { elements = [], members = [] } = version.capture || {};
  const selected = members.length ? elements.filter((e) => members.includes(e.id)) : elements;
  return [...new Set(selected.map((e) => e.component).filter(Boolean))];
}

function impactScreens(history, version, input) {
  const selected = components(version);
  const screens = (input.impactIds || []).map((id) => history.versions.find((entry) => entry.id === id));
  requireThat(
    screens.every((screen) => screen?.capture?.image && components(screen).some((name) => selected.includes(name))),
    'Choose captured screens containing the selected shared component.'
  );
  if (input.scope !== 'instance')
    requireThat(screens.length, 'Review a representative screen before approving a shared change.');
  if (input.scope === 'app')
    requireThat(
      new Set(screens.map((screen) => screen.source.page)).size >= 2,
      'Review representative captures from different app pages.'
    );
  return screens.map((screen) => ({
    versionId: screen.id,
    page: screen.source.page,
    image: screen.capture.image,
    components: components(screen),
  }));
}

function approvalVersion(history, ids = []) {
  const version = history.versions.find((v) => v.id === ids[0]);
  requireThat(version, 'Choose a saved version.');
  requireThat(
    [version.html, version.capture?.image, !version.discarded, version.status !== 'failed'].every(Boolean),
    'Choose a runnable version with its original screen capture.'
  );
  return version;
}

async function approve(discuss, session, input, actor) {
  const version = approvalVersion(session.design, input.ids);
  requireThat(['instance', 'context', 'app'].includes(input.scope), 'Choose the scope of this change.');
  const decision = JSON.stringify([
    session.id,
    version.id,
    input.scope,
    input.scopeDescription,
    input.rationale,
    input.unaffected,
    [...(input.impactIds || [])].sort(),
    actor,
  ]);
  const id = createHash('sha256').update(decision).digest('hex');
  if (session.design.approvals?.some((record) => record.id === id)) return;
  const record = {
    id,
    versionId: version.id,
    version,
    scope: input.scope,
    rationale: required(input.rationale, 'the approval rationale'),
    scopeDescription: required(input.scopeDescription, 'the agreed scope'),
    unaffected: required(input.unaffected, 'the unaffected cases'),
    impact: impactScreens(session.design, version, input),
    actor,
    createdAt: new Date().toISOString(),
    proposedImage: await screenshot(version),
  };
  discuss.change(session.id, (saved) => {
    const current = approvalVersion(saved.design, [version.id]);
    requireThat(current.html === version.html, 'The selected version changed during approval.');
    const approvals = (saved.design.approvals ||= []);
    if (!approvals.some((existing) => existing.id === id)) approvals.push(record);
  });
}

function prepare(history, input, actor) {
  const { proposal: current, approvals = [], previousProposals = [] } = history;
  if (['draft', 'confirmed'].includes(current?.status)) {
    requireThat(current.approvalId === input.approvalId, 'Finish the current proposal before preparing another.');
    return;
  }
  const approval = approvals.find((item) => item.id === input.approvalId);
  requireThat(approval, 'Choose an approval.');
  if (current) history.previousProposals = [...previousProposals, current];
  history.proposal = {
    id: randomUUID(),
    approvalId: approval.id,
    actor,
    revision: 1,
    decisions: [],
    status: 'draft',
    items: suggestedItems(approval),
    relatedIssues: input.relatedIssues,
  };
}

function suggestedItems(approval) {
  const version = approval.version;
  const { sections: designSections = [], actions: designActions = [] } = version.design || {};
  const sections = designSections.map(({ heading, body }) => [heading, body || heading]);
  const actions = designActions.map(({ label, target }) => [label, [label, target].filter(Boolean).join(' · ')]);
  const changes = [[version.instructions, version.instructions], ...sections, ...actions];
  return changes.map(([title, behavior]) => ({
    id: randomUUID(),
    requestId: randomUUID(),
    title,
    criteria: behavior + ' within ' + approval.scopeDescription,
    selected: true,
    dependencies: [],
    status: 'pending',
  }));
}

function reviewedItems(previous, items) {
  requireThat(Array.isArray(items) && items.length, 'Provide the reviewed items.');
  const ids = new Set(items.map((item) => required(item.id, 'an item identifier')));
  requireThat(ids.size === items.length, 'Each proposal item needs its own identifier.');
  return items.map((item) => ({
    id: item.id,
    requestId: previous.find((old) => old.id === item.id)?.requestId || randomUUID(),
    title: required(item.title, 'an issue title'),
    criteria: required(item.criteria, 'acceptance criteria'),
    selected: item.selected === true,
    existingIssueId: item.existingIssueId || undefined,
    dependencies: [...new Set(item.dependencies)],
    status: 'pending',
  }));
}

function verifyDependencies(items) {
  const selected = new Map(items.filter((item) => item.selected).map((item) => [item.id, item]));
  requireThat(selected.size, 'Select at least one change.');
  const remaining = new Set(selected.keys());
  while (remaining.size) {
    const ready = [...remaining].filter((id) =>
      selected.get(id).dependencies.every((dep) => selected.has(dep) && !remaining.has(dep))
    );
    requireThat(ready.length, 'Review missing, excluded or circular dependencies.');
    ready.forEach((id) => remaining.delete(id));
  }
}

function confirm(proposal, issues) {
  const targets = proposal.items
    .filter((item) => item.selected && item.existingIssueId)
    .map((item) => item.existingIssueId);
  requireThat(new Set(targets).size === targets.length, 'Combine changes to the same existing issue.');
  for (const id of targets) {
    const old = proposal.relatedIssues.find((issue) => issue.id === id);
    requireThat(
      old && issues.some((issue) => issue.id === id && issue.revision === old.revision),
      'An existing issue changed. Cancel this proposal and review its current report.'
    );
  }

  verifyDependencies(proposal.items);
  proposal.status = 'confirmed';
}

function confirmUpdate(proposal, input) {
  const item = proposal.items.find((entry) => entry.id === input.itemId);
  requireThat(
    proposal.status === 'confirmed' && item?.status === 'conflict',
    'Resume the handoff to check this update.'
  );
  requireThat(item.conflict.revision === input.reportRevision, 'The report changed. Review the refreshed report.');
  const target = proposal.relatedIssues.find((issue) => issue.id === item.existingIssueId);
  target.revision = item.conflict.revision;
  delete item.conflict;
  item.status = 'pending';
  return { itemId: item.id, reportRevision: target.revision };
}

function applyReview(proposal, input) {
  if (input.command === 'confirm-update') return confirmUpdate(proposal, input);
  requireThat(proposal.status === 'draft', 'This breakdown has already been submitted or cancelled.');
  const changes = {
    'save-proposal': () => {
      proposal.items = reviewedItems(proposal.items, input.items);
    },
    'cancel-proposal': () => {
      proposal.status = 'cancelled';
    },
    'confirm-proposal': () => confirm(proposal, input.relatedIssues),
  };
  changes[input.command]();
}

function review(history, input, actor) {
  const proposal = history.proposal;
  requireThat(proposal, 'Prepare the breakdown first.');
  requireThat(
    [proposal.id === input.proposalId, proposal.revision === input.revision].every(Boolean),
    'Reopen the current reviewed breakdown.'
  );
  if (input.command === 'confirm-proposal' && ['confirmed', 'completed'].includes(proposal.status)) return;
  const decision = applyReview(proposal, input);
  proposal.revision++;
  proposal.decisions.push({
    command: input.command,
    ...decision,
    actor,
    revision: proposal.revision,
    at: new Date().toISOString(),
  });
}

function relatedIssueChoices(discuss, command) {
  if (!['prepare', 'confirm-proposal'].includes(command)) return [];
  const issues = discuss.options.flows?.().issues?.() || [];
  return issues
    .filter((issue) => !issue.closed)
    .map(({ id, title, content }) => ({
      id,
      title,
      revision: digest(content),
      excerpt: content.split('## Original request').at(-1).trim().slice(0, 300),
    }));
}
export async function designApprovalAction(discuss, session, input, actor) {
  if (input.command === 'approve') await approve(discuss, session, input, actor);
  else {
    const relatedIssues = relatedIssueChoices(discuss, input.command);
    const act = input.command === 'prepare' ? prepare : review;
    discuss.change(session.id, (saved) => act(saved.design, { ...input, relatedIssues }, actor));
    if (['confirm-proposal', 'confirm-update'].includes(input.command))
      await submitDesignHandoff(discuss, session.id, input.proposalId);
  }
}

export function publicDesignVersion(version) {
  return { originalImage: version.capture?.image, components: components(version) };
}
