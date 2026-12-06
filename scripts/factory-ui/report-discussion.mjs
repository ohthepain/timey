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
  return discuss.view(session?.id, owner);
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
  return discuss.action(discussionInput(input, existing, owner), {
    ownership: owner,
    messages,
    reportContext: reportContext(report),
  });
}

function discussionInput(input, existing, owner) {
  return {
    ...input,
    conversationId: existing?.id || input.conversationId,
    ...(input.action === 'create' ? { requestId: 'investigation-' + owner.issueId } : {}),
  };
}
