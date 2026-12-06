import { requireThat } from './common.mjs';
import { conversationMessages } from './conversation-store.mjs';
import { InvestigationReports } from './investigation-reports.mjs';

function reportContext(report) {
  return {
    reportId: report.id,
    title: report.title,
    publishedAt: report.publishedAt,
    source: report.source,
    outputAttemptId: report.attemptId,
    content: report.content,
    evidence: report.evidence,
  };
}

function localReportId(link, origin) {
  const url = URL.parse(link.replace(/[.,!?;:]+$/, ''), origin ?? 'http://127.0.0.1');
  if (!url) return;
  if (isLocalReportUrl(url, origin)) return url.searchParams.get('report');
}

function isLocalReportUrl(url, origin) {
  return ['/', '/api/report-evidence'].includes(url.pathname) && sameReportOrigin(url, origin);
}

function sameReportOrigin(url, origin) {
  if (origin) return url.origin === origin;
  return ['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
}

function checkedReportContext(store, id) {
  try {
    const report = store.read(id);
    if (report.contentVerified) return reportContext(report);
  } catch {
    // Missing or damaged publications are reported as unavailable in the turn.
  }
}

export function linkedReportIds(text, origin) {
  const links = text.match(/(?:https?:\/\/|(?<![^\s(])\/(?:api\/report-evidence)?\?)[^\s<>()[\]"`]+/g) ?? [];
  return [...new Set(links.map((link) => localReportId(link, origin)).filter((id) => /^[a-f0-9]{64}$/.test(id)))];
}

export function linkedReportContext(root, origin, text) {
  const ids = linkedReportIds(text, origin);
  if (!ids.length) return;
  const store = new InvestigationReports(root);
  const resolved = ids.map((id) => ({ id, report: checkedReportContext(store, id) }));
  return {
    kind: 'linked-reports',
    reports: resolved.map(({ report }) => report).filter(Boolean),
    unavailable: resolved.filter(({ report }) => !report).map(({ id }) => id),
  };
}

function ownership(report) {
  return { kind: 'investigation', issueId: report.source.issueId };
}

function ordinaryMessages(discuss, report) {
  return conversationMessages(discuss.service.root, report.source.issueId).map((message) => ({
    id: message.id,
    role: message.actor === 'human' ? 'user' : 'assistant',
    text: message.body,
    status: message.status || 'historical',
    imported: true,
    attachments: [],
    events: [],
    createdAt: message.at,
    investigationContext: { issueId: report.source.issueId, blockId: message.blockId, source: message.source },
    reportContext: message.reportContext,
  }));
}

function mergeHistory(discuss, session, messages) {
  const known = new Set(session.messages.map(({ id }) => id));
  const additional = messages.filter(({ id }) => !known.has(id));
  if (!additional.length) return;
  discuss.change(session.id, (saved) => {
    saved.messages.push(...additional);
    saved.messages.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  });
}

export function reportDiscussionView(discuss, report) {
  const owner = ownership(report);
  const session = discuss
    .records()
    .find((entry) => entry.ownership?.kind === owner.kind && entry.ownership.issueId === owner.issueId);
  if (session) mergeHistory(discuss, session, ordinaryMessages(discuss, report));
  return withReportRecommendations(discuss.view(session?.id, owner), report);
}

function withReportRecommendations(view, report) {
  if (!view.selected) return view;
  return { ...view, selected: { ...view.selected, recommendations: reportRecommendations(view.selected, report) } };
}

function reportRecommendations(session, report) {
  const reply = session.messages.findLast(({ role, status }) => role === 'assistant' && status === 'completed');
  const current = recommendationsForReply(reply, report.id);
  return current?.length ? current : suggestedReportPrompts(report.title, latestExchange(session, reply));
}

function recommendationsForReply(reply, reportId) {
  return reply?.reportContext?.reportId === reportId ? reply.recommendations : undefined;
}

function latestExchange(session, reply) {
  if (!reply) return '';
  const question = session.messages.find(({ id }) => id === reply.replyTo);
  return `\n\nLatest exchange\nQuestion: ${question?.text.slice(0, 2000) || ''}\nAnswer: ${reply.text.slice(0, 2000)}`;
}

function suggestedReportPrompts(title, latest) {
  return [
    {
      id: 'report-findings',
      label: latest ? 'Connect the findings to our discussion' : `Explain ${title}`,
      prompt: latest
        ? `Which findings in “${title}” support or change the conclusions of our latest exchange?${latest}`
        : `Explain the most important finding in “${title}”.`,
    },
    {
      id: 'report-priorities',
      label: 'Prioritize recommendations',
      prompt: `Which recommendations from “${title}” should we act on first, and why?${latest}`,
    },
    {
      id: 'report-followups',
      label: 'Create follow-up issues',
      prompt: `Create approval-needed follow-up issues for uncovered work in “${title}”, linking matching existing issues.${latest}`,
    },
  ];
}

function legacyMessages(investigations, owner) {
  return [...investigations.sessions.values()]
    .filter((entry) => entry.issueId === owner.issueId)
    .flatMap((entry) =>
      (entry.messages || []).map((message, index) => ({
        id: 'historical-' + entry.id + '-' + index,
        role: message.role,
        text: message.text,
        status: 'historical',
        attachments: [],
        events: [],
        createdAt: message.at || entry.createdAt,
        investigationContext: { issueId: owner.issueId, attemptId: entry.attemptId },
      }))
    );
}

export async function reportDiscussionAction(discuss, investigations, report, input) {
  const owner = ownership(report);
  const existing = reportDiscussionView(discuss, report).selected;
  requireThat(
    !['close', 'delete-note'].includes(input.action),
    'Investigation discussion remains attached to its reports.'
  );
  const messages = [...ordinaryMessages(discuss, report), ...legacyMessages(investigations, owner)].sort((a, b) =>
    String(a.createdAt).localeCompare(String(b.createdAt))
  );
  if (existing) mergeHistory(discuss, existing, messages);
  const result = await discuss.action(discussionInput(input, existing, owner), {
    ownership: owner,
    messages,
    reportContext: reportContext(report),
  });
  return withReportRecommendations(result, report);
}

function chosenRecommendation(input, existing) {
  const { recommendationId, text } = input;
  if (!recommendationId) return;
  const recommendation = existing?.recommendations.find(({ id }) => id === recommendationId);
  requireThat(recommendation?.prompt === text, 'This recommendation changed. Choose a current prompt.');
  return recommendation;
}

function discussionInput(input, existing, owner) {
  const { recommendationId: _id, ...fields } = input;
  return {
    ...fields,
    recommendation: chosenRecommendation(input, existing),
    conversationId: existing?.id || input.conversationId,
    ...(input.action === 'create' ? { requestId: 'investigation-' + owner.issueId } : {}),
  };
}
