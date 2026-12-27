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

export const nextPromptInstructions =
  'After the reply, suggest distinct next prompts in decreasing order of relevance. Use the latest outcome, decisions already made, unresolved questions and available actions or skills. Return all useful suggestions or an empty list when nothing remains. Give each a concise label and a self-contained prompt the person can choose to send. Never suggest an action the person ruled out or an action or skill unavailable here. Name any required tool in tool, any required skill in skill, and include issueId and action when invoking issue_control. Suggestions grant no authority. Preserve required confirmation and approval.';

export function projectSuggestionInstructions(noteSteps) {
  const common =
    'Rank special suggestions alongside ordinary prompts in the same recommendations array. Use {"catchUp":true} only when the catch-up skill is available and revisiting a stale discussion would help. Use {"prototypePrompt":"..."} only when the conversation defines a specific UI change clearly enough to prototype and a prototype is a useful next step. Request that prototype now, naming the UI, agreed behavior and constraints. Use {"yesToAll":true} only for at least two unresolved questions where yes to each is meaningful. Never use it for approvals, open-ended questions or mutually exclusive choices.';
  if (!noteSteps) return common;
  return (
    common +
    '\nAvailable note steps: ' +
    JSON.stringify(noteSteps) +
    '. For note controls use {"steps":["create","delete","next"]} with only useful available steps in that order. Any subset is possible. Replace next with prev for the previous note. Offer grill alone for unresolved scope. Include standalone create once scope is sufficiently defined, never earlier. Proactively suggest delete for redundant or resolved notes. Only explicit delete removes the note. Rank available next and prev too. Never perform a suggested step unless requested.'
  );
}

function promptText(value, length) {
  return typeof value === 'string' ? value.trim().slice(0, length) : '';
}

function available(entry, { skills, tools, allowsIssueAction }) {
  if (![undefined, null, ...skills].includes(entry.skill)) return false;
  if (![undefined, null, ...tools].includes(entry.tool)) return false;
  return entry.tool !== 'issue_control' || allowsIssueAction(entry);
}

function specialSuggestion(entry, skills) {
  if ([entry.catchUp === true, skills.includes('catch-up')].every(Boolean))
    return { id: 'context-catch-up', label: 'Catch up', prompt: '$catch-up' };
  if (entry.yesToAll === true) return { id: 'context-yes-to-all', label: 'Yes to all', prompt: 'Yes to all' };
  const prompt = promptText(entry.prototypePrompt, 2000);
  if (prompt) return { id: 'context-prototype', label: 'Prototype', prompt };
}

function promptSuggestion(entry, index) {
  const label = promptText(entry.label, 40);
  const prompt = promptText(entry.prompt, 2000);
  if (!label || !prompt) return;
  if (/^(prototype|yes to all|catch up)$/i.test(label)) return;
  return { id: 'context-' + index, label, prompt };
}

function noteSuggestion(steps, availableSteps = []) {
  if (!Array.isArray(steps) || !steps.length) return;
  if (steps.every((step) => availableSteps.includes(step))) return { steps };
}

function suggestion(entry, capabilities, index) {
  if (entry.steps !== undefined) return noteSuggestion(entry.steps, capabilities.noteSteps);
  const special = capabilities.projectSuggestions && specialSuggestion(entry, capabilities.skills);
  return special || promptSuggestion(entry, index);
}

function suggestionKeys(option) {
  if (option.steps) return ['steps:' + option.steps.join('-')];
  return [option.label.toLowerCase(), option.prompt.toLowerCase()];
}

export function distinctSuggestions(options) {
  const seen = new Set();
  return options.filter(Boolean).filter((option) => {
    const keys = suggestionKeys(option);
    if (keys.some((key) => seen.has(key))) return false;
    keys.forEach((key) => seen.add(key));
    return true;
  });
}

export function normalizeChatRecommendations(value, capabilities = { skills: [], tools: [] }) {
  if (!Array.isArray(value)) return [];
  const entries = value.filter(Boolean).filter((entry) => available(entry, capabilities));
  return distinctSuggestions(entries.map((entry, index) => suggestion(entry, capabilities, index)));
}
