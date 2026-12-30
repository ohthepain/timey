import { digest, requireThat } from './common.mjs';
import { groupChildren, groupChildScopes } from './issue-group.mjs';

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const strings = (values) => (Array.isArray(values) ? [...new Set(values.map(text).filter(Boolean))] : []);

export function recordedDecision(record = {}) {
  if (record.blocker !== 'human-input') return {};
  const value = record.decision;
  if (!text(value?.question)) return { blocker: record.blocker };
  return {
    blocker: record.blocker,
    decision: {
      question: text(value.question),
      subject: text(value.subject),
      options: strings(value.options),
      recommendation: text(value.recommendation),
      childIds: strings(value.childIds),
      visual: value.visual === true,
    },
  };
}

const judgmentSignals = [
  /\b(?:placement|layout|requirements?|children|sub-issues|requests?)\b.{0,100}\b(?:disagree|mutually exclusive|incompatible|contradict|conflict)\b/i,
  /\b(?:need|waiting for|requires?) (?:your|the user's) (?:answer|choice|decision|input|confirmation)\b/i,
  /\b(?:child|scope) decision (?:is )?(?:needed|required)\b/i,
  /\b(?:human|user|owner|product|placement|design)[ -](?:input|decision|judgment|choice|clarification)\b/i,
  /\b(?:conflicting|incompatible|contradictory) (?:placement|requests|requirements|instructions|child|sub-issue)/i,
  /\b(?:requests|requirements?|placements?|scope|instructions|children|sub-issues) conflict/i,
  /\b(?:please (?:choose|decide|clarify)|(?:decide|choose) (?:between|whether|which)|needs? clarification)/i,
  /\b(?:which .{1,60} should|should (?:we|I) .+\?|where should .+\?)/i,
  /\b(?:need|require|await)(?:s|ing)? (?:a |the )?(?:decision|choice) (?:from|on|about|between|whether)/i,
];

function dedicatedControl({ result, factoryBlocker }, summary) {
  return (
    [factoryBlocker, result?.humanInput, result?.mergeConfirmation].some(Boolean) ||
    /\b(approval required|requires? approval|waiting for .*review|approve (the |this )?(plan|candidate)|(?:plan|candidate|permission|command|review) approval)\b/i.test(
      summary
    )
  );
}

function technicalFailure({ operationalBlocker, result }) {
  return operationalBlocker || result?.liveProofRequirements;
}
function needsJudgment(attempt, summary, decision) {
  if (dedicatedControl(attempt, summary)) return false;
  if (attempt.blocker) return attempt.blocker === 'human-input';
  if (technicalFailure(attempt)) return false;
  return summaryNeedsDecision(summary, decision);
}
function summaryNeedsDecision(summary, decision) {
  if (decision.question) return true;
  if (/\b(?:no|without) (?:human|user|product) (?:input|decision)\b/i.test(summary)) return false;
  return judgmentSignals.some((pattern) => pattern.test(summary));
}

function numberedChildren(issue, issues) {
  const numbers = new Map(issues.map(({ id, issueNumber }) => [id, issueNumber]));
  return groupChildScopes(issue).map((child) => ({
    ...child,
    issueNumber: numbers.get(child.id) ?? child.issueNumber,
  }));
}

function scopeQuestion(children) {
  const labels = children.map(({ id, title, issueNumber }) => (issueNumber ? '#' + issueNumber : id) + ' ' + title);
  return {
    clarifyScope: true,
    question: 'Which sub-issues are involved in this conflict?',
    options: [],
    recommendation:
      'List the affected issue numbers or IDs separated by commas. Then answer the original question. Available issues: ' +
      labels.join(', '),
    visual: false,
  };
}

function byTitle(eligible, summary) {
  const named = eligible.filter(({ title }) => title && summary.includes(title));
  const titles = new Set(named.map((c) => c.title));
  if (titles.size < named.length) return { children: [], candidates: eligible };
  if (named.length || !/conflict|incompatible|contradict|sub-issues|children/i.test(summary))
    return { children: named };
  return { children: [], candidates: eligible };
}

function affectedChildren(issue, attempt, summary, ids, issues) {
  const active = new Set(groupChildren(issue).map((child) => child.id));
  const all = numberedChildren(issue, issues);
  const eligible = all.filter(
    ({ id }) => active.has(id) && (!attempt.groupIssueIds || attempt.groupIssueIds.includes(id))
  );
  if (ids.length || !eligible.length) return { children: eligible.filter(({ id }) => ids.includes(id)) };
  return summaryScope(all, eligible, summary);
}

function summaryScope(all, eligible, summary) {
  const refs = new Set(summary.match(/#\d+\b/g) ?? []);
  const matched = all.filter(({ id, issueNumber }) => summary.includes(id) || refs.has('#' + issueNumber));
  const unknown = [...refs].some((ref) => matched.filter((c) => '#' + c.issueNumber === ref).length !== 1);
  if (unknown) return { children: [], candidates: eligible };
  if (matched.length) return { children: eligible.filter((child) => matched.includes(child)) };
  return byTitle(eligible, summary);
}

export function recordDecisionReply(attempt, decision, answer, issue, issues) {
  if (!decision.clarifyScope) {
    attempt.decisionAnswer = { ...decision, answer: answer.trim(), answeredAt: new Date().toISOString() };
    return;
  }
  const { candidates } = affectedChildren(issue, attempt, decisionSummary(attempt), [], issues);
  const childIds = answer
    .trim()
    .split(/[\s,]+/)
    .map((ref) => {
      const matches = candidates.filter((c) => c.id === ref || (c.issueNumber && '#' + c.issueNumber === ref));
      requireThat(matches.length === 1, 'Enter only the listed sub-issue numbers or IDs, separated by commas.');
      return matches[0].id;
    });
  attempt.decision = { ...decisionData(attempt), childIds: strings(childIds) };
}

function dashboardPlacement(description) {
  if (![/card/i, /box/i, /dashboard/i].every((pattern) => pattern.test(description))) return;
  const subject = placementSubject(description);
  const alongside = /Investigate and Review/i.test(description)
    ? 'alongside Investigate and Review'
    : 'on the dashboard';
  return placementChoices(subject, alongside);
}
function placementSubject(description) {
  const named = description.match(
    /(?:placement (?:for|of)|where (?:to put|to place|should))\s+["“`']?([^."”`'?!,:;\n]+?)(?: go)?(?:[."”`'?!,:;\n]|$)/i
  )?.[1];
  return named || description.match(/["“`']([^"”`'\n]{1,60})["”`']/)?.[1];
}
function placementChoices(subject, alongside) {
  return {
    subject,
    question: subject ? 'Where should ' + subject + ' go?' : 'Where should the new dashboard action go?',
    options: ['Card ' + alongside, 'Separate box below the dashboard', 'Both'],
    recommendation: 'Use the card ' + alongside + ' to group related actions and avoid duplicate entry points.',
    visual: true,
  };
}

function suggestedChoice(choice) {
  if (/^keep|^retain/i.test(choice))
    return 'Choose “' + choice + '” to preserve access while the change is under review.';
  return 'Start with “' + choice + '” to follow the first stated requirement.';
}
function firstQuestion(summary) {
  return summary.match(/[^.?!\n]+\?/)?.[0].trim() || 'How should we proceed?';
}
function inferredChoices(summary, children) {
  const description = [summary, ...children.map(({ title, wording }) => [title, wording].join(' '))].join('\n');
  const placement = dashboardPlacement(description);
  if (placement) return placement;
  const question = firstQuestion(summary);
  const pair = question.match(/(?:should (?:we|I)|choose|use) (.+?) or (.+?)\?/i);
  const options = pair ? pair.slice(1) : children.map(({ title }) => title);
  if (options.length < 2)
    return {
      question,
      options: ['Keep the current behavior', 'Defer this change and continue independent work'],
      recommendation: 'Keep the current behavior to avoid an unintended change while the requirements are unclear.',
      visual: false,
    };
  return {
    question,
    options,
    recommendation: suggestedChoice(options[0]),
    visual: /\b(layout|visual|placement|interaction|button|sidebar|design|dashboard)\b/i.test(description),
  };
}

const preferText = (value, fallback) => text(value) || fallback;
function decisionFields(decision, summary, children) {
  const inferred = inferredChoices(summary, children);
  const options = strings(decision.options);
  return {
    question: preferText(decision.question, inferred.question),
    options: options.length >= 2 ? options : inferred.options,
    recommendation: preferText(decision.recommendation, inferred.recommendation),
    visual: decision.visual ?? inferred.visual,
    subject: preferText(decision.subject, inferred.subject),
  };
}

function pendingAttempt(block) {
  const attempt = block.attempts.findLast((item) => !['running', 'stopping'].includes(item.status));
  if (attempt?.status !== 'blocked') return;
  if ([attempt.invalidatedAt, attempt.cancelledByEdit, attempt.decisionAnswer].some(Boolean)) return;
  return attempt;
}

function decisionData(attempt) {
  return attempt.decision ?? attempt.result?.decision ?? {};
}
function decisionSummary(attempt) {
  return [text(attempt.summary), text(attempt.input?.message)].filter(Boolean).join(' ');
}
function pendingJudgment(block) {
  const attempt = pendingAttempt(block);
  if (!attempt) return;
  const summary = decisionSummary(attempt);
  const decision = decisionData(attempt);
  if (needsJudgment(attempt, summary, decision)) return { attempt, summary, decision };
}
export function hasFlowDecision(flow) {
  return flow.blocks.some(pendingJudgment);
}
function blockDecision(block, issue, issues) {
  const pending = pendingJudgment(block);
  if (!pending) return;
  const { attempt, summary, decision } = pending;
  const { children, candidates } = affectedChildren(issue, attempt, summary, strings(decision.childIds), issues);
  return decisionPrompt(block, attempt, summary, decision, children, candidates);
}

function decisionPrompt(block, attempt, summary, decision, children, candidates) {
  const scope = candidates ? candidates.map((c) => [c.id, c.issueNumber]) : children.map((c) => c.id);
  return {
    id: 'decision-' + digest(JSON.stringify([block.id, summary, decision, scope])),
    blockId: block.id,
    attemptId: attempt.id,
    message: [summary, (block.label || block.kind) + ' needs this decision before it can continue.'].join(' '),
    ...(candidates ? scopeQuestion(candidates) : decisionFields(decision, summary, children)),
    children: children.map(({ id, title }) => ({ id, title })),
  };
}

export function flowDecisions(flow, issue = {}, issues = []) {
  return flow.blocks.map((block) => blockDecision(block, issue, issues)).filter(Boolean);
}

export function confirmedDecisions(flow, childId) {
  const answers = (flow?.blocks ?? []).flatMap((block) =>
    block.attempts
      .filter((a) => !a.invalidatedAt)
      .map((a) => a.decisionAnswer)
      .filter(Boolean)
  );
  if (!childId) return answers;
  return answers.filter((answer) => answer.children.some((child) => child.id === childId));
}

function separateChildInput(attempt, pending) {
  return attempt.input && !pending.children.length;
}
export function requireStackDecision(child, attempt, master) {
  const [pending] = flowDecisions({ blocks: [{ id: child.id, kind: 'work', attempts: [attempt] }] }, master);
  if (!pending) return;
  propagateStackDecision(pending, attempt, child);
}

function propagateStackDecision(pending, attempt, child) {
  if (pending.clarifyScope)
    throw Object.assign(Error(attempt.summary), { blocker: 'human-input', decision: decisionData(attempt) });
  if (separateChildInput(attempt, pending)) return;
  const childIds = pending.children.map((c) => c.id);
  if (!childIds.length) childIds.push(child.id);
  throw Object.assign(Error(child.title + ' · ' + attempt.summary), {
    blocker: 'human-input',
    decision: { ...pending, childIds },
  });
}
