export const inlinePromptInstructions = `Consider the most useful next request even if the immediate task is complete. Write one concise, ready-to-send prompt in the person's voice, using their objective, the latest evidence, settled decisions, remaining uncertainties and tools or skills available here. Look for a consequential overlooked case, a questionable assumption to test, a concrete comparison or meaningful work to delegate within scope. For a suspected defect, consider a reproducer that exposes the coverage gap and a regression check before and after a fix. For performance claims, consider matched workloads, timing breakdowns and tail behavior. Name the specific object and the outcome or evidence to return. Prefer this over repeating an available button. Never reopen a settled choice, invent preferences or consent, authorize actions, or bypass a confirmation, permission or approval. Leave the suggestion empty at a natural stopping point or when only generic follow-up remains.`;

export function verifySuggestedReply(input, id, suggestion) {
  if (input.suggestionId == null) return;
  if (id !== input.suggestionId || input.message !== suggestion)
    throw Error('The suggested prompt changed. Check the latest reply.');
}

export function inlinePrompt(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (/^(?:@(?:the[ -])?boss\b|\/dnextnote$)|[\r\n]|```/i.test(text)) return '';
  return text.length <= 1000 ? text : '';
}

export function extractInlinePrompt(body) {
  const match = body.match(
    /(?:^|\n)```timey-suggestion[ \t]*\r?\n((?:(?!```)[\s\S])*?)\r?\n```(?=\s*(?:```flow-result\s|$))/
  );
  if (!match) return { text: body, suggestion: '' };
  return {
    text: (body.slice(0, match.index) + body.slice(match.index + match[0].length)).trimEnd(),
    suggestion: inlinePrompt(match[1]),
  };
}

const maximumPrompts = 4;

export const nextPromptInstructions =
  'After the reply, suggest the next prompts that would help with this conversation. Use the latest outcome, decisions already made, unresolved questions and available actions or skills. Offer one clear next step, up to four genuinely distinct options, or an empty list when nothing remains. Give each a concise label and a self-contained prompt the person can choose to send. Never suggest an action the person ruled out or an action or skill unavailable here. Name any required tool in tool, any required skill in skill, and include issueId and action when invoking issue_control. Preserve required confirmation and approval.';

function promptText(value, length) {
  return typeof value === 'string' ? value.trim().slice(0, length) : '';
}

function available(entry, { skills, tools, allowsIssueAction }) {
  if (![undefined, null, ...skills].includes(entry.skill)) return false;
  if (![undefined, null, ...tools].includes(entry.tool)) return false;
  return entry.tool !== 'issue_control' || allowsIssueAction(entry);
}

function distinct(options, label, prompt) {
  return label && prompt && !options.some((option) => option.label === label || option.prompt === prompt);
}

function matchingEntries(value, capabilities) {
  return Array.isArray(value) ? value.filter(Boolean).filter((entry) => available(entry, capabilities)) : [];
}

export function normalizeChatRecommendations(value, capabilities = { skills: [], tools: [] }) {
  const options = [];
  for (const entry of matchingEntries(value, capabilities)) {
    const label = promptText(entry.label, 40);
    const prompt = promptText(entry.prompt, 2000);
    if (distinct(options, label, prompt)) options.push({ id: 'context-' + options.length, label, prompt });
    if (options.length === maximumPrompts) break;
  }
  return options;
}
