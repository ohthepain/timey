import { connectedDesignSkills, designSuggestions, withDesignSkills } from './design-skills.mjs';
import { DesignShares } from '../design-shares.mjs';
import { DesignLibrary, galleryEntry } from '../design-library.mjs';
import { readStoreConfig } from './stores/config.mjs';
import { storeUnavailable } from './stores/availability.mjs';
import { designApprovalAction } from '../design-approval.mjs';
import { DesignSessions } from '../design-session.mjs';
import { modelAgent } from './agent-models.mjs';
import {
  currentOperatorConnection,
  openAiOperator,
  legacyRemoteConnection,
  requireConnectionOwner,
  requireSavedOperatorConnection,
} from './openai-operator.mjs';
import { chatContext, contextUsage } from './chat-context.mjs';
import { chatMatch } from './chat-match.mjs';
import { answerBoss, bossMessages, fixerIdentity, fixerIssueName, mirroredBossMessages } from './boss-chat.mjs';
import { NightRunPlanner, publicNightProposal } from './night-run-planner.mjs';
import { readSkillExtension, personalSkillExtension, ensureSkillExtension } from './skill-list.mjs';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { bossProjectName } from './project-settings.mjs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { digest, readJson, requireThat, writeJson } from './common.mjs';
import { readModelSettings } from './model-settings.mjs';
import { createProjectDiscussProvider, reopenedContextWarning } from './project-discuss-provider.mjs';
import {
  deleteAndAdvance,
  discussionRecommendations,
  executeNoteRecommendation,
  isProjectDiscussionSuggestion,
} from './discuss-recommendations.mjs';
import { noteIssueUrl, typedConversion, conversionSnapshot, convertNote } from './note-conversion.mjs';
import { LocalNotes } from './local-notes.mjs';
import { agentRecovery, recoverAgentSession } from './agent-recovery.mjs';
import { retainReportConversation } from './report-conversation.mjs';
import { isCodexWriterConflict } from './codex-thread-writer.mjs';
import { prototypeAttachmentInputs } from './discuss-prototype-files.mjs';
import {
  chatProgress,
  hasChatProgress,
  isChatCommentary,
  recordChatProgress,
  stripChatProgress,
} from './chat-progress.mjs';

const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const chatIndexes = new WeakMap();
const projectDiscussionId = 'project-discussion';
const serverShutdown = new Error('The server stopped during a response.');
const addressedToBoss = /^@(?:the[ -])?boss(?:\b|$)/i;
const assistantSenders = new Map([
  ['poteto-mode', { name: 'Poteto Mode', icon: 'chat_potato.png' }],
  ['hillclimb', { name: 'Hill Climb', icon: 'chat_hill-climb.png' }],
  ['hill-climb', { name: 'Hill Climb', icon: 'chat_hill-climb.png' }],
  ['grilling', { name: 'Grilling', icon: 'chat_grill.png' }],
  ['grill-with-docs', { name: 'Grill with docs', icon: 'chat_book-on-grill.png' }],
  ['wayfinder', { name: 'Wayfinder', icon: 'chat_magnifying-glass.png' }],
]);

const isAddressedToBoss = ({ text }) => addressedToBoss.test(text?.trim() ?? '');

function conversationSummary({ id, title, status, updatedAt, design }) {
  const ready = design?.versions.findLast((v) => v.html && !v.discarded && v.status !== 'failed');
  return {
    id,
    title,
    status,
    updatedAt,
    gallery: galleryEntry(design),
    ...(ready && { readyDesign: { id: ready.id, page: ready.source.page } }),
  };
}

function designActor() {
  return openAiOperator.getStore()?.operatorId;
}
function otherDesignOperator(session, operator) {
  const owner = session.executionConnection?.operatorId;
  return [
    session.design,
    !session.ownership,
    !session.noteContext,
    owner,
    operator,
    owner !== operator?.operatorId,
  ].every(Boolean);
}
function designAccess(session, operator) {
  if ([session.noteContext, session.fixerAssignmentId].some(Boolean)) return false;
  if (!operator || !session.executionConnection) return true;
  return session.executionConnection.operatorId === operator.operatorId;
}
function forkOrigin(history, ids = []) {
  const [selected] = ids;
  if (selected && !history.versions.some((v) => v.id === selected)) throw Error('Choose a saved origin version.');
  return selected || null;
}
function designFork(session, input) {
  const history = copy(session.design ?? { versions: [] });
  delete history.proposal;
  delete history.previousProposals;
  history.creator = designActor();
  const versionId = forkOrigin(history, input.ids);
  const version = history.versions.find((entry) => entry.id === versionId);
  const source = version?.source ?? input.source;
  const origin = { conversationId: session.id, versionId, source };
  return {
    mode: 'Design',
    title: 'Design from ' + session.title,
    design: { ...history, origin },
    messages: session.messages
      .filter((entry) => entry.text)
      .map(({ role, text, id, createdAt, identity, settings }) => ({
        id,
        role,
        text,
        createdAt,
        identity,
        settings,
        status: 'historical',
        imported: true,
        attachments: [],
        events: [],
      })),
  };
}
function designSubmission(session, input, library) {
  if (!input.source) return {};
  const { ids = [] } = input;
  const { versions = [] } = session.design ?? {};
  const byId = new Map(versions.map((v) => [v.id, v]));
  const designContext = ids
    .map((id) => byId.get(id))
    .filter(Boolean)
    .map(({ id, instructions, design }) => ({ id, instructions, design }));
  return { source: input.source, ids, designContext, guidelines: library.read(), actor: designActor() };
}

function submittedScreen(files) {
  const reference = files.findLast((file) => /^screen-\d+\.json$/.test(file.name));
  if (!reference) return null;
  try {
    const capture = JSON.parse(readFileSync(reference.path, 'utf8'));
    const image = files.find((file) => file.name === reference.name.replace(/\.json$/, '.png'));
    return { ...capture, image: image && 'data:image/png;base64,' + readFileSync(image.path).toString('base64') };
  } catch {
    return null;
  }
}

function assistantIdentity({ skills = [], clarificationSkill } = {}) {
  const skill = [...skills, clarificationSkill].find((name) => assistantSenders.has(name));
  return assistantSenders.get(skill) ?? { name: 'Assistant', icon: 'chat_project.png' };
}

const stamp = () => new Date().toISOString();
const copy = (value) => structuredClone(value);

function checkedSkills(skills) {
  requireThat(
    Array.isArray(skills) &&
      skills.length <= 8 &&
      skills.every((name) => typeof name === 'string') &&
      new Set(skills).size === skills.length,
    'Choose up to eight distinct skills.'
  );
  return skills;
}

export async function projectDiscussionSkills(discussions, model = discussions.choices().defaults.model, id) {
  const session = id ? discussions.readOwned(id, undefined) : null;
  const noteDiscussion = Boolean(deleteAndAdvance(discussions.service.root, session));
  if (discussions.options.skills)
    return withDesignSkills(discussions.service.root, await discussions.options.skills({ noteDiscussion }));
  return discussions.provider('_discovery').skills(model, { noteDiscussion });
}
export function readClarificationSkills(root) {
  const paths = [
    fileURLToPath(new URL('../../factory/system/chat/grilling.md', import.meta.url)),
    personalSkillExtension('chat/grilling.md'),
    join(root, 'user/chat/grilling.md'),
  ];
  const entries = new Map(paths.flatMap(readSkillExtension).map((entry) => [entry.name, entry]));
  return [...entries.values()]
    .map(({ name, source }) => ({
      kind: 'skill',
      name,
      label: name
        .split('-')
        .map((word) => word[0].toUpperCase() + word.slice(1))
        .join(' '),
      skill: name,
      ...(source ? { source } : {}),
    }))
    .concat({ kind: 'value', name: 'none', label: 'No Grilling' });
}

const noteSentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });

function noteDiscussionTitle(text) {
  const name = noteSentences.segment(text).containing(0)?.segment ?? text;
  return 'Note: ' + name.trim();
}

const ownedConversationTitles = { issue: 'Issue Discuss', folder: 'Folder Chat', night: 'Night Run' };

function conversationTitle(ownership) {
  if (!ownership) return 'New conversation';
  return ownedConversationTitles[ownership.kind] ?? 'Investigation discussion';
}

function checkedId(id) {
  requireThat(typeof id === 'string' && idPattern.test(id), 'Choose a valid project conversation or message.');
  return id;
}
function text(value, empty = false) {
  requireThat(
    typeof value === 'string' && value.length <= 100000 && (empty || value.trim()),
    'Enter a message of up to 100,000 characters.'
  );
  return value;
}

function failedCodexTurn({ settings = {}, terminalStatus, chatActivity = [] } = {}) {
  if (modelAgent(settings.model) !== 'codex') return false;
  return (
    terminalStatus === 'failed' ||
    chatActivity.some((entry) => entry.kind === 'blocked' && entry.text?.startsWith('Codex turn failed'))
  );
}

function retryRoots(messages) {
  const roots = new Map();
  for (const { id, retryOf } of messages) {
    if (retryOf) roots.set(id, roots.get(retryOf) ?? retryOf);
  }
  return roots;
}

function retriedAfterRejection(messages, messageId) {
  const roots = retryRoots(messages);
  const root = roots.get(messageId) ?? messageId;
  return (
    messages.some((m) => m.replyTo === root && m.attachRejected) &&
    messages.some((m) => roots.get(m.replyTo) === root && !m.attachRejected)
  );
}

function alreadyRan(messages, messageId) {
  const reply = messages.find((m) => m.replyTo === messageId);
  return failedCodexTurn(reply) || retriedAfterRejection(messages, messageId);
}

function retryMessage(session, messageId) {
  const selected = session.messages.find((m) => m.id === messageId);
  const original = selected?.role === 'assistant' ? session.messages.find((m) => m.id === selected.replyTo) : selected;
  requireThat(original?.role === 'user', 'Choose the message to retry.');

  requireThat(
    !alreadyRan(session.messages, original.id),
    'Codex already ran this message. Review any changes and send a new message instead of repeating it.'
  );
  return original;
}

function containsMessage(session, id) {
  return [...session.messages, ...session.queue].some((message) => message.id === id);
}
function screenPair(image = {}, context = {}) {
  return [
    image.mime === 'image/png',
    /^screen-\d+\.png$/.test(image.name),
    context.mime === 'application/json',
    context.name === String(image.name).replace(/\.png$/, '.json'),
  ].every(Boolean);
}
function screenPairs(files = []) {
  if (!Array.isArray(files)) return false;
  for (let index = 0; index < files.length; index += 2) {
    if (!screenPair(files[index], files[index + 1])) return false;
  }
  return true;
}
function checkInlineSuggestion(session, input) {
  if (input.suggestionId == null) return;
  const reply = session.messages.at(-1) ?? {};
  const current = [
    session.status === 'idle',
    !session.activeMessageId,
    !session.queue.length,
    !session.approvals.length,
    reply.role === 'assistant',
    reply.status === 'completed',
    reply.id === input.suggestionId,
    reply.suggestion === input.text,
    Boolean(input.text),
    !input.recommendationId,
    screenPairs(input.attachments),
    !input.settings?.skills?.includes('dnextnote'),
    input.text !== '/dnextnote',
    !isAddressedToBoss(input),
  ];
  requireThat(current.every(Boolean), 'This inline suggestion is no longer available. Check the latest reply.');
}

function continueAfterReply(session) {
  if (session.activeMessageId) return false;
  const latest = session.messages.findLast(({ role }) => role === 'assistant');
  if (!['failed', 'stopped'].includes(latest?.status)) return false;
  session.paused = false;
  return true;
}

function chatKind(session) {
  const { ownership = {} } = session;
  if (session.id === projectDiscussionId) return 'project';
  if (session.fixerAssignmentId) return 'fixer';
  return session.noteContext ? 'note' : ownership.kind;
}

function requestsAnswer({ role, status, text = '', needsInput } = {}) {
  if (role !== 'assistant' || status !== 'completed') return false;
  if (typeof needsInput === 'boolean') return needsInput;
  const prompt = discussionPreview(text)
    .replace(/\n\n\[[^\]]+\]\([^)]*\)$/, '')
    .trimEnd();
  return /[?？]$|^(?:please (?:approve|choose|confirm|decide|select)|(?:approval|decision|input) (?:required|needed)\b)/im.test(
    prompt
  );
}

function isCatchUp(message) {
  return message?.role === 'user' && message.text?.trim() === '$catch-up';
}

function isUserReply(message) {
  return message.role === 'user' && !isCatchUp(message);
}

function endsQuestion(message = {}) {
  return (
    isUserReply(message) ||
    (message.role === 'assistant' && message.status === 'completed' && message.needsInput === false)
  );
}

function inputBlock(message) {
  if (typeof message.inputBlock === 'string') return message.inputBlock.toLowerCase();
  const text = discussionPreview(message.text);
  if (/\bapprove (?:this |the )?issue\b/i.test(text)) return 'issue-approval';
  return /\b(?:resume|retry|restart|rerun|approve)\s+(?:the )?[`*_]*(merge|work|request|verify|publish|plan|review)\b/i
    .exec(text)?.[1]
    .toLowerCase();
}

function pendingInputs({ approvals = [], messages }) {
  const request = approvals.findLast((item) => item.notificationId) ?? approvals[0];
  if (request) return [{ id: request.requestId ?? request.id, notificationId: request.notificationId }];
  const lastAnswer = messages.findLastIndex(
    (message, index) => endsQuestion(message) && !(message.role === 'assistant' && isCatchUp(messages[index - 1]))
  );
  return messages
    .filter(
      (message, index) => requestsAnswer(message) && (index > lastAnswer || inputBlock(message) === 'issue-approval')
    )
    .reverse()
    .map((message) => ({ id: message.id, at: message.createdAt, block: inputBlock(message) }));
}

function resolvedAfter(attempt, at) {
  const completed = attempt.status === 'completed' && attempt.endedAt;
  const dates = [attempt.decisionAnswer?.answeredAt, attempt.invalidatedAt, completed];
  return dates.some((date) => date && (!at || Date.parse(date) >= Date.parse(at)));
}

function workflowPending(flows, owner, { block, at }) {
  const issue = flows.issues(owner)[0];
  if (!issue || issue.closed) return false;
  if (block === 'issue-approval') return issue.state === 'needs-approval';
  return blockPending(flows.read(issue), block, at);
}

function blockPending(flow, block, at) {
  const exact = flow.blocks.find((item) => item.id.toLowerCase() === block);
  const matches = exact ? [exact] : flow.blocks.filter((item) => item.kind === block);
  if (matches.length !== 1) return true;
  return !matches[0].attempts.some((attempt) => resolvedAfter(attempt, at));
}

function currentChat({ inputs, ...chat }, flows) {
  const linked = chat.owner && flows?.issues;
  const pending = inputs.find((input) => !(linked && input.block) || workflowPending(flows, chat.owner, input));
  if (pending) {
    const { block, ...input } = pending;
    chat.input = input;
  }
  return chat;
}

function chatTitle(session) {
  return session.noteContext ? noteDiscussionTitle(session.noteContext.text) : session.title;
}

function recentChat(session) {
  const kind = chatKind(session);
  if (session.closedAt || !['issue', 'note', 'fixer', 'project'].includes(kind)) return null;
  const { id, updatedAt, ownership = {} } = session;
  return {
    id,
    updatedAt,
    kind,
    inputs: pendingInputs(session),
    owner: ownership.issueId,
    title: chatTitle(session),
  };
}

function ignoreMissingConversation(error) {
  if (error.code !== 'ENOENT') throw error;
}

async function chatSummary(path, previous = {}) {
  const file = await stat(path, { bigint: true }).catch(ignoreMissingConversation);
  if (!file) return;
  const generation = [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':');
  if (previous.generation === generation) return previous;
  const body = await readFile(path, 'utf8').catch(ignoreMissingConversation);
  if (body === undefined) return;
  const session = JSON.parse(body);
  const chat = recentChat(session);
  const lastReply = lastUserReply(session.messages);
  return { generation, createdAt: session.createdAt, chat, lastReply };
}

function lastUserReply(messages) {
  return messages.findLast(isUserReply)?.createdAt;
}

function chatSummaryOrder(a, b) {
  return (
    b.chat.updatedAt.localeCompare(a.chat.updatedAt) ||
    a.createdAt.localeCompare(b.createdAt) ||
    a.chat.id.localeCompare(b.chat.id)
  );
}

function conversationDirectory(entry) {
  return entry.isDirectory() && idPattern.test(entry.name);
}

async function chatDirectories(discuss) {
  const entries = (await readdir(discuss.directory, { withFileTypes: true }).catch(ignoreMissingConversation)) ?? [];
  return entries.filter(conversationDirectory);
}

async function collectChatIndex(discuss, index) {
  const summaries = new Map();
  for (const entry of await chatDirectories(discuss)) {
    const path = discuss.file(entry.name);
    const summary = await chatSummary(path, index.summaries.get(path));
    if (summary) summaries.set(path, summary);
  }
  index.summaries = summaries;
  return inboxChats(discuss, index);
}

async function inboxChats(discuss, index) {
  await refreshBossInput(discuss.service.projectStores?.coordination, index);
  const chats = recentConversations(index.summaries, discuss.options.flows?.());
  addDecisionChats(chats, discuss.options);
  if (index.bossInput) chats.push({ kind: 'boss', input: index.bossInput });
  await Promise.all(chats.filter((chat) => chat.input).map((chat) => loadNotification(discuss, chat)));
  return chats.sort((a, b) => Number(Boolean(b.input)) - Number(Boolean(a.input)));
}

function notificationFile(discuss, key) {
  return join(discuss.directory, '.notifications', key + '.json');
}

async function loadNotification(discuss, chat) {
  const { kind, owner, id, input } = chat;
  const { notificationId, ...target } = input;
  const conversation = input.attemptId ? owner : id;
  const notificationKey = digest(JSON.stringify([kind, conversation, target, notificationId]));
  const saved = await readFile(notificationFile(discuss, notificationKey), 'utf8').catch(ignoreMissingConversation);
  chat.input = { ...target, notificationKey };
  if (!saved) return;
  const { hiddenUntil } = JSON.parse(saved);
  chat.input.hiddenUntil = hiddenUntil;
  if (hiddenUntil !== null) chat.input.remainingMs = Math.max(0, hiddenUntil - Date.now());
}

export async function hideChatNotification(discuss, { notificationKey, action }) {
  requireThat(['dismiss', 'postpone'].includes(action), 'Choose Dismiss or Postpone for 24 hours.');
  const now = Date.now();
  const chats = await discussChatIndex(discuss);
  const input = chats.find((chat) => chat.input && chat.input.notificationKey === notificationKey)?.input;
  requireThat(input, 'This request has changed. Refresh Chats.');
  const hiddenUntil = action === 'dismiss' ? null : now + 86_400_000;
  return saveNotification(discuss, input.notificationKey, hiddenUntil, now);
}

function saveNotification(discuss, key, hiddenUntil, now) {
  const path = notificationFile(discuss, key);
  if (existsSync(path)) {
    const previous = readJson(path);
    if (previous.hiddenUntil === null || previous.hiddenUntil > now) return previous;
  }
  mkdirSync(join(discuss.directory, '.notifications'), { recursive: true });
  const saved = { hiddenUntil };
  writeJson(path, saved);
  return saved;
}

function addDecisionChats(chats, options) {
  const entries = options.flows?.()?.decisionChats?.() ?? [];
  for (const entry of entries) {
    attachDecision(chats, entry);
  }
}
function attachDecision(chats, entry) {
  const current = chats.find((chat) => chat.kind === 'issue' && chat.owner === entry.owner);
  if (current) Object.assign(current, entry);
  else chats.push({ ...entry, kind: 'issue', id: 'issue-' + entry.owner });
}

function recentConversations(summaries, flows) {
  const recent = [...summaries.values()].filter(({ chat }) => chat).sort(chatSummaryOrder);
  const replies = new Map(
    recent
      .filter(({ chat, lastReply }) => chat.kind === 'issue' && lastReply)
      .sort((a, b) => a.lastReply.localeCompare(b.lastReply))
      .map(({ chat, lastReply }) => [chat.owner, lastReply])
  );
  return recent
    .map(({ chat: summary }) => {
      const chat = currentChat(summary, flows);
      if (chat.kind === 'fixer' && replies.get(chat.owner) > chat.input?.at) return { ...chat, input: undefined };
      return { ...chat };
    })
    .filter((chat) => chat.kind !== 'project' || chat.input);
}

function bossThread(scope) {
  return scope.issueId ?? scope.conversation ?? projectDiscussionId;
}

function unanswered(answered, thread, message) {
  return !answered.has(thread) && requestsAnswer(message);
}

function bossInboxVersion(store) {
  return store?.records?.bossMessageVersion?.();
}

async function refreshBossInput(store, index) {
  try {
    const version = await bossInboxVersion(store);
    if ([version, index.bossStore === store, version === index.bossVersion].every(Boolean)) return;
    index.bossInput = await bossInput(store);
    index.bossStore = store;
    index.bossVersion = version;
  } catch (error) {
    if (!storeUnavailable(error)) throw error;
  }
}

function answersThread(type, message) {
  return type === 'status-request' || endsQuestion(message);
}

async function bossInput(store) {
  const answered = new Set();
  for (const { type, scope, message } of (await bossMessages(store)).reverse()) {
    const thread = bossThread(scope);
    if (answersThread(type, message)) answered.add(thread);
    if (unanswered(answered, thread, message)) return { id: message.id };
  }
}

function discussionOwnerMatches(session, ownership) {
  return JSON.stringify(session.ownership) === JSON.stringify(ownership);
}
function reportMessageContext(input) {
  return input.reportContext ? { reportContext: copy(input.reportContext) } : {};
}
function editorMessageContext(session, input) {
  return session.ownership?.kind === 'markdown' ? { markdownDraft: input.markdownDraft } : {};
}

function retainMarkdownEdit(response, message, result) {
  if (typeof result.markdownEdit === 'string' && message.markdownDraft?.writable)
    response.markdownEdit = result.markdownEdit;
}
function publicEvent(event) {
  if (
    ['item/agentMessage/delta', 'ui/transportPhase', 'ui/approval', 'serverRequest/resolved'].includes(event.method) ||
    hasChatProgress(event)
  )
    return null;
  return event;
}

function exposeAssistant(message) {
  message.needsInput ??= requestsAnswer(message);
  message.identity ??= assistantIdentity(message.settings);
  message.text = visibleReply(message.text);
}

function visibleReply(text) {
  return text.replace(/\n?```timey-(?:suggestion|recommendations|markdown-edit)[\s\S]*$/, '');
}

function exposeChatProgress(message) {
  restoreChatActivity(message);
  if (!message.chatActivity) return;
  message.progress = chatProgress(message.chatActivity);
  message.events = (message.events || []).filter((event) => !hasChatProgress(event));
  delete message.chatActivity;
}

function restoreChatActivity(message) {
  if (message.chatActivity) return;
  for (const event of message.events || []) recordChatProgress(message, event);
}

function discussionPreview(text) {
  return String(text ?? '')
    .split(/\n?```timey-(?:suggestion|recommendations|markdown-edit)/, 1)[0]
    .trimEnd();
}

function appendReplyDelta(response, { itemId, delta = '' }) {
  const stream = response.stream || { id: itemId, text: '' };
  response.stream = { id: itemId, text: (stream.id === itemId ? stream.text : '') + delta };
  response.text = discussionPreview(stripChatProgress(response.stream.text));
}

function recordCodexUsage(session, { last, modelContextWindow } = {}) {
  const usage = contextUsage(last?.totalTokens, modelContextWindow);
  if (usage) session.contextUsage = usage;
}

const contextChanges = {
  'thread/tokenUsage/updated': (session, params) => recordCodexUsage(session, params.tokenUsage),
  'thread/compacted': (session) => {
    session.contextUsage = null;
  },
  'ui/chatContextUsage': (session, params) => {
    session.contextUsage = params.usage;
  },
  'item/completed': () => {},
  'turn/completed': () => {},
};

function recordContextUsage(session, { method, params }) {
  const update = contextChanges[method];
  if (!update) return;
  session.contextRevision = (session.contextRevision ?? 0) + 1;
  update(session, params);
}

function updateReplyPreview(response, { method, params = {} }) {
  if (method === 'item/agentMessage/delta') return appendReplyDelta(response, params);
  if (method === 'item/completed') setCompletedPreview(response, params);
}

function setCompletedPreview(response, { item }) {
  if (item?.type !== 'agentMessage') return;
  delete response.stream;
  response.text = isChatCommentary(item) ? '' : discussionPreview(item.text);
}

function retainRecommendations(session, response, result) {
  response.needsInput = result.needsInput;
  response.inputBlock = result.inputBlock;
  response.recommendations = result.recommendations ?? [];
  if (session.noteContext && result.grillingComplete === true) session.noteContext.grilled = true;
}

function isNoteCreation(message) {
  return message.recommendation?.steps?.includes('create');
}

function recommendationInput(input, recommendation) {
  if (isProjectDiscussionSuggestion(recommendation.id))
    return { ...input, recommendation: undefined, settings: { ...input.settings, skills: [] } };
  return { ...input, text: recommendation.prompt, recommendation };
}

function exposeNightPlan(plan) {
  if (plan) plan.proposal = publicNightProposal(plan.proposal);
}

function migrateNightThread(session) {
  if (!session.threadId) return;
  session.priorConversations = [
    ...(session.priorConversations ?? []),
    { threadId: session.threadId, at: stamp(), summary: 'Night Run planning tools were added.' },
  ];
  Object.assign(session, { threadId: null, turnId: null, startup: null });
}

function matchesOwner(saved, current) {
  return !saved || saved === current;
}

function searchableChat(session, projectId) {
  const operatorId = designActor();
  if (!matchesOwner(session.creator, operatorId)) return false;
  return [session, ...session.messages].every(({ executionConnection: connection }) => {
    return matchesOwner(connection?.projectId, projectId) && matchesOwner(connection?.operatorId, operatorId);
  });
}

function savedChatMessage({ id, role, text = '', attachments = [] }) {
  return {
    id,
    role,
    text: role === 'assistant' ? visibleReply(text) : text,
    attachments: attachments.map(({ name }) => ({ name })),
  };
}

function matchingExcerpt(text, match) {
  const start = Math.max(0, match.start - 48);
  const end = match.end + 64;
  return (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
}

function canReopen(session) {
  return Boolean(session.closedAt) && projectTab(session);
}

function projectTab(session) {
  return !session.ownership && !session.noteContext && !session.fixerAssignmentId && session.id !== projectDiscussionId;
}

function searchHit({ id, title, closed, reopenable, messages }, query) {
  const { text, id: messageId } = messages.findLast(({ text }) => text.toLowerCase().includes(query)) ?? {
    text: title,
  };
  const match = chatMatch(text, query);
  if (!match) return;
  return { id, title, closed, reopenable, excerpt: matchingExcerpt(text, match), messageId };
}

async function readSearchChat(discuss, name, projectId) {
  const body = await readFile(discuss.file(name), 'utf8').catch(ignoreMissingConversation);
  if (!body) return;
  const session = JSON.parse(body);
  if (session.id !== name || !searchableChat(session, projectId)) return;
  return {
    id: name,
    title: chatTitle(session),
    closed: Boolean(session.closedAt),
    reopenable: canReopen(session),
    messages: session.messages.map(savedChatMessage),
  };
}

export async function searchChats(discuss, params) {
  const selected = params.get('conversation');
  const { projectId } = readStoreConfig(discuss.service.root);
  const directories = await chatDirectories(discuss);
  if (selected !== null) {
    const entry = directories.find(({ name }) => name === selected);
    const chat = entry && (await readSearchChat(discuss, selected, projectId));
    requireThat(chat, 'Chat unavailable.');
    return chat;
  }
  return matchingChats(discuss, directories, projectId, params.get('q')?.trim().toLowerCase());
}

async function matchingChats(discuss, directories, projectId, query) {
  const results = [];
  if (!query) return results;
  for (const { name } of directories) {
    const chat = await readSearchChat(discuss, name, projectId);
    if (chat) results.push(searchHit(chat, query));
  }
  return results.filter(Boolean);
}

export function discussChatIndex(discuss) {
  const index = chatIndexes.get(discuss) ?? { summaries: new Map() };
  chatIndexes.set(discuss, index);
  index.pending ??= collectChatIndex(discuss, index).finally(() => {
    index.pending = undefined;
  });
  return index.pending;
}

export function recordFixerMessage(discuss, assignment, message) {
  const id = 'fixer-' + assignment.id;
  const ownership = { kind: 'issue', issueId: assignment.issueId };
  const session = existsSync(discuss.file(id))
    ? discuss.readOwned(id, ownership)
    : {
        ...discuss.createSession(id, {}, { ownership, title: 'Fixer · ' + fixerIssueName(assignment) }),
        id,
        fixerAssignmentId: assignment.id,
      };
  if (containsMessage(session, message.id)) return;
  session.messages.push({
    id: message.id,
    role: 'assistant',
    identity: fixerIdentity,
    text: message.text,
    createdAt: message.createdAt ?? stamp(),
    status: 'completed',
  });
  discuss.save(session);
}

export function discussionContext(discussions, id, details) {
  const { threadId, contextPath, contextUsage, closedAt } = discussions.read(id);
  requireThat(!closedAt, 'Open this conversation before inspecting its context.');
  return chatContext(threadId, contextPath, contextUsage, details);
}

export class ProjectDiscuss {
  constructor(service, options = {}) {
    this.service = service;
    this.options = options;
    this.nightPlanner = new NightRunPlanner(() => options.flows());
    this.directory = join(service.root, '.issues/factory-ui/project-discuss');
    this.library = new DesignLibrary(this.directory);
    this.shares = new DesignShares();
    this.designs = new DesignSessions(
      this,
      (id) => this.designConversations(this.read(id)),
      options.buildDesignPreview,
      options.designConcurrency
    );
    this.active = new Map();
    this.providers = new Map();
    this.closed = false;
  }
  file(id) {
    return join(this.directory, checkedId(id), 'conversation.json');
  }
  read(id) {
    const path = this.file(id);
    if (id === projectDiscussionId && !existsSync(path)) return this.projectDiscussion();
    requireThat(existsSync(path), 'This project conversation no longer exists.');
    return JSON.parse(readFileSync(path, 'utf8'));
  }
  projectDiscussion() {
    const session = this.createSession(projectDiscussionId, {}, { title: 'Project Discussion' });
    return { ...session, id: projectDiscussionId };
  }
  save(session) {
    mkdirSync(join(this.directory, checkedId(session.id)), { recursive: true });
    session.updatedAt = stamp();
    writeJson(this.file(session.id), session);
    return session;
  }
  change(id, update) {
    const session = this.read(id);
    update(session);
    return this.save(session);
  }
  records() {
    if (!existsSync(this.directory)) return [];
    return readdirSync(this.directory, { withFileTypes: true })
      .filter(conversationDirectory)
      .filter((entry) => existsSync(this.file(entry.name)))
      .map((entry) => this.read(entry.name))
      .filter((session) => !session.closedAt)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }
  choices() {
    return (this.options.modelSettings || readModelSettings)(this.service.root, { initialize: false });
  }
  settings(input = {}, previous = {}) {
    const choices = this.choices();
    const result = { ...choices.defaults, clarificationSkill: 'none', skills: [], ...previous, ...input };
    requireThat(
      choices.models.some(({ id }) => id === result.model),
      'Choose an available model.'
    );
    requireThat(choices.efforts.includes(result.effort), 'Choose an available effort level.');
    requireThat(
      readClarificationSkills(this.service.root).some(({ name }) => name === result.clarificationSkill),
      'Choose a listed clarification skill.'
    );
    checkedSkills(result.skills);
    return result;
  }
  attachment(sessionId, id) {
    const path = join(this.directory, checkedId(sessionId), 'attachments', checkedId(id) + '.json');
    requireThat(existsSync(path), 'This attachment is no longer available.');
    const metadata = JSON.parse(readFileSync(path, 'utf8'));
    return { ...metadata, path: join(this.directory, sessionId, 'attachments', id + '.bin') };
  }
  attachments(sessionId, files = []) {
    requireThat(Array.isArray(files) && files.length <= 8, 'Attach up to eight files.');
    let total = 0;
    return files.map((file) => {
      if (file.id) {
        const saved = this.attachment(sessionId, file.id);
        total += saved.size;
        requireThat(total <= 8 * 1024 * 1024, 'Attachments must total at most 8 MB.');
        return saved;
      }
      requireThat(
        typeof file.name === 'string' &&
          file.name.length > 0 &&
          file.name.length <= 255 &&
          typeof file.data === 'string' &&
          /^[A-Za-z0-9+/]*={0,2}$/.test(file.data),
        'Choose a valid attachment.'
      );
      const bytes = Buffer.from(file.data, 'base64');
      total += bytes.length;
      requireThat(total <= 8 * 1024 * 1024, 'Attachments must total at most 8 MB.');
      const id = randomUUID();
      const folder = join(this.directory, checkedId(sessionId), 'attachments');
      mkdirSync(folder, { recursive: true });
      const metadata = {
        id,
        name: file.name,
        mime: typeof file.mime === 'string' ? file.mime.slice(0, 120) : 'application/octet-stream',
        size: bytes.length,
      };
      writeFileSync(join(folder, id + '.bin'), bytes, { mode: 0o600, flag: 'wx' });
      writeJson(join(folder, id + '.json'), metadata);
      return { ...metadata, path: join(folder, id + '.bin') };
    });
  }
  publicAttachment(sessionId, file) {
    const { path, ...metadata } = file;
    return {
      ...metadata,
      url:
        '/api/project-discuss-attachment?conversation=' +
        encodeURIComponent(sessionId) +
        '&attachment=' +
        encodeURIComponent(file.id),
    };
  }
  presentation(session) {
    const title = chatTitle(session);
    return {
      title,
      canDeleteAndAdvance: Boolean(deleteAndAdvance(this.service.root, session)),
      recommendations: this.recommendations(session),
    };
  }

  retainPrototypeFiles(session, paths) {
    requireThat(!session.ownership, 'Open Project Discuss to retain a prototype.');
    const files = this.attachments(session.id, prototypeAttachmentInputs(this.service.root, paths));
    return { files: files.map((file) => this.publicAttachment(session.id, file)) };
  }
  designView(session) {
    const design = this.designs.public(session.id, session.design);
    if (design) design.shares = this.shares.list(session.id);
    const guidelines = session.mode === 'Design' || design ? this.library.view(session.design) : undefined;
    return { design, guidelines };
  }
  publicSession(session) {
    const result = { ...copy(session), ...this.presentation(session) };
    Object.assign(result, this.designView(result));
    result.designSkills = designSuggestions(this.service.root, session);
    result.contextWarning = reopenedContextWarning(this.service.root, session);
    delete result.executionConnection;
    delete result.threadId;
    delete result.contextPath;
    delete result.startup;
    delete result.turnId;
    delete result.toolReceipts;
    delete result.noteConversion;
    exposeNightPlan(result.nightPlan);
    const expose = (message) => {
      if (message.role === 'assistant') exposeAssistant(message);
      if (isCodexWriterConflict(message.error))
        message.error =
          'Another Codex session held the conversation lock. Retry to check whether it has been released.';
      exposeChatProgress(message);
      message.attachments = (message.attachments || []).map((file) => this.publicAttachment(session.id, file));
      delete message.executionConnection;
      delete message.stream;
      return message;
    };
    result.messages = result.messages.map(expose);
    result.queue = result.queue.map(expose);
    result.draft.attachments = (result.draft.attachments || []).map((file) => this.publicAttachment(session.id, file));
    if (result.activeMessageId && !this.active.has(result.id)) {
      result.status = 'interrupted';
      result.paused = true;
      result.recovery = 'The server stopped during a response. Retry explicitly to reconcile the saved conversation.';
      delete result.threadLock;
    }
    return result;
  }
  recommendations(session) {
    if (session.fixerAssignmentId) return [];
    return discussionRecommendations(this.service.root, session, readClarificationSkills(this.service.root));
  }
  recommendedMessage(session, input) {
    if (input.recommendationId) {
      const recommendation = this.recommendations(session).find(({ id }) => id === input.recommendationId);
      requireThat(recommendation?.prompt === input.text, 'This recommendation changed. Choose a current prompt.');
      return recommendationInput(input, recommendation);
    }
    if (input.text?.trim() === '/dnextnote' || input.settings?.skills?.includes('dnextnote')) {
      const recommendation = deleteAndAdvance(this.service.root, session);
      requireThat(recommendation && !session.closedAt, 'Open a current local note discussion to use /dnextnote.');
      requireThat(
        (!input.text?.trim() || input.text.trim() === '/dnextnote') &&
          !input.attachments?.length &&
          !input.settings?.skills?.some((name) => name !== 'dnextnote'),
        'Send /dnextnote by itself.'
      );
      return {
        ...input,
        text: recommendation.prompt,
        settings: { ...input.settings, skills: [] },
        recommendation,
      };
    }
    return { ...input, recommendation: typedConversion(session, input.text) };
  }
  readOwned(id, ownership) {
    const session = this.read(id);
    requireThat(discussionOwnerMatches(session, ownership), 'Choose a conversation belonging to this workspace.');
    return session;
  }
  readOpenOwned(id, ownership) {
    const session = this.readOwned(id, ownership);
    requireThat(!session.closedAt, 'This project conversation is closed.');
    return session;
  }
  view(id, ownership) {
    const sessions = this.records().filter(
      (session) => discussionOwnerMatches(session, ownership) && !session.noteContext
    );
    const requested = id ? this.readOwned(id, ownership) : null;
    const selected =
      requested && !requested.closedAt ? requested : sessions.find((session) => !session.fixerAssignmentId);
    return {
      conversations: sessions.map(conversationSummary),
      selected: selected ? this.publicSession(selected) : null,
      ...this.choices(),
      clarificationSkills: readClarificationSkills(this.service.root),
    };
  }
  async coordinationView(view) {
    if (!view.selected || this.service.reviewMode === 'preview') return view;
    const messages = await mirroredBossMessages(
      this.service.projectStores?.coordination,
      view.selected,
      bossProjectName(this.service.root)
    );
    view.selected.messages = [...view.selected.messages, ...messages].sort((a, b) =>
      (a.createdAt || '').localeCompare(b.createdAt || '')
    );
    return view;
  }
  provider(id) {
    if (!this.providers.has(id))
      this.providers.set(
        id,
        this.options.createProvider
          ? this.options.createProvider(this.service)
          : createProjectDiscussProvider(this.service, this.options)
      );
    return this.providers.get(id);
  }
  envelope(session, input) {
    return {
      id: checkedId(input.clientId || randomUUID()),
      role: 'user',
      identity: { name: 'You', icon: 'chat_notes.png' },
      mode: session.mode,
      ...designSubmission(session, input, this.library),
      text: text(input.text ?? '', Boolean(input.attachments?.length)),
      settings: this.settings(connectedDesignSkills(this.service.root, session, input), session.settings),
      attachments: this.attachments(session.id, input.attachments || []),
      status: 'queued',
      ...reportMessageContext(input),
      ...editorMessageContext(session, input),
      recommendation: conversionSnapshot(this.service.root, session, input.recommendation),
      createdAt: stamp(),
    };
  }
  async prepareNote(note) {
    const value = await this.action({ action: 'create', requestId: 'local-note-' + note.id });
    const id = value.selected.id;
    this.change(id, (session) => {
      if (!session.noteContext || session.noteContext.text !== note.text) {
        const initial = !session.noteContext;
        session.noteContext = { ...session.noteContext, id: note.id, text: note.text };
        session.title = noteDiscussionTitle(note.text);
        session.messages.push({
          ...this.envelope(session, {
            text:
              'We are discussing this local note:\n\n' +
              note.text +
              '\n\nContext prepared. Wait for my first prompt before answering.',
          }),
          status: 'context',
        });
        if (initial) session.draft.text = 'Ask me questions before creating the issue.';
      }
      if (note.issueId && !session.messages.some((message) => message.id === 'issue-' + note.issueId)) {
        session.messages.push({
          id: 'issue-' + note.issueId,
          role: 'assistant',
          status: 'completed',
          createdAt: stamp(),
          text:
            'Created [the new issue](' +
            noteIssueUrl(this.service.root, note.issueId) +
            '). We can continue discussing it here.',
          localNoteId: note.id,
        });
        session.noteContext.issueId = note.issueId;
      }
    });
    return this.view(id);
  }
  createSession(requestId, input, context) {
    const ownership = context.ownership;
    return {
      id: randomUUID(),
      requestId,
      creator: designActor(),
      ...(ownership ? { ownership } : {}),
      title: context.title || conversationTitle(ownership),
      createdAt: stamp(),
      updatedAt: stamp(),
      status: 'idle',
      settings: this.settings(input.settings),
      draft: { text: '', attachments: [] },
      messages: context.messages || [],
      queue: [],
      approvals: [],
      paused: false,
      activeMessageId: null,
    };
  }
  setupNightPlan(session, folder) {
    const runId = session.ownership.runId;
    this.requireNightPlanIdle(runId);
    if (!session.nightPlan) {
      requireThat(!session.activeMessageId, 'Stop or reconcile the current conversation first.');
      session.nightPlan = { folders: this.nightPlanner.initialFolders(runId, folder) };
      migrateNightThread(session);
    } else if (folder !== undefined) {
      session.nightPlan.folders = this.nightPlanner.folders([...session.nightPlan.folders, folder]);
    }
    return this.save(session);
  }
  requireNightPlanIdle(runId) {
    requireThat(!this.nightPlanner.applying.has(runId), 'Wait for the proposal to finish applying.');
  }
  nightAction(input, context) {
    const { ownership = {} } = context;
    if (ownership.kind !== 'night') return;
    this.requireNightPlanIdle(ownership.runId);
    if (input.action === 'create') {
      const view = this.create({ ...input, requestId: 'night-' + ownership.runId }, context);
      const session = this.readOwned(view.selected.id, ownership);
      this.setupNightPlan(session, input.folder);
      return this.view(session.id, ownership);
    }
    if (input.action === 'apply-plan')
      return this.applyNightPlan(this.readOwned(input.conversationId, ownership), input.proposalId);
  }
  async nightPlanScope(id, { folders = [] } = {}) {
    const session = this.read(id);
    requireThat(session.ownership?.kind === 'night' && session.nightPlan, 'Open a Night Run planning conversation.');
    const planner = this.nightPlanner;
    if (folders.length) {
      requireThat(!planner.applying.has(session.ownership.runId), 'Wait for the proposal to finish applying.');
      session.nightPlan.folders = planner.folders([...session.nightPlan.folders, ...folders]);
      this.save(session);
    }
    return planner.scope(session.ownership.runId, session.nightPlan);
  }
  async nightPlanPropose(id, input) {
    const session = this.read(id);
    requireThat(session.ownership?.kind === 'night' && session.nightPlan, 'Open a Night Run planning conversation.');
    const planner = this.nightPlanner;
    const { runId } = session.ownership;
    const proposal = await planner.propose(runId, session.nightPlan, input);
    this.change(id, (current) => {
      requireThat(
        !planner.applying.has(runId) && current.nightPlan.folders.join('\0') === proposal.folders.join('\0'),
        'The planning scope changed. Review it again before proposing.'
      );
      current.nightPlan.proposal = proposal;
    });
    return publicNightProposal(proposal);
  }
  async applyNightPlan(session, proposalId) {
    const proposal = session.nightPlan?.proposal;
    requireThat(proposal?.id === String(proposalId), 'Review the current Night Run proposal before applying.');
    requireThat(!session.activeMessageId && !session.queue.length, 'Wait for the planning conversation to finish.');
    requireThat(
      session.nightPlan.folders.join('\0') === proposal.folders.join('\0'),
      'The planning scope changed. Review a new proposal before applying.'
    );
    await this.nightPlanner.apply(session.ownership.runId, proposal, (updated) =>
      this.change(session.id, (saved) => {
        saved.nightPlan.proposal = updated;
      })
    );
    return this.view(session.id, session.ownership);
  }
  create(input, context) {
    const ownership = context.ownership;
    const resultView = (id) => this.view(id, ownership);
    const requestId = checkedId(input.requestId || randomUUID());
    const existing = this.records().find(
      (session) => session.requestId === requestId && discussionOwnerMatches(session, ownership)
    );
    if (existing) return resultView(existing.id);
    const session = this.createSession(requestId, input, context);
    if (input.draftText !== undefined) session.draft.text = text(input.draftText, true);
    this.save(session);
    return resultView(session.id);
  }
  admitAction(input) {
    requireThat(!this.closed && this.service.reviewMode !== 'preview', 'Open the live project to use Discuss.');
    this.service.ownServer();
    if (['send', 'retry', 'resume', 'steer'].includes(input.action))
      this.service.serverControl?.allow('/api/project-discuss-action', input);
  }

  deleteNote(session, id, input) {
    requireThat(
      session.messages.some((message) => message.localNoteId === input.noteId),
      'Choose the original note offered in this conversation.'
    );
    const notes = new LocalNotes(this.service.root);
    const current = notes.view();
    const source = current.notes.find((note) => note.id === input.noteId);
    if (source) notes.deleteDiscussed(source, session.noteContext, current.basis);
    this.change(id, (saved) => {
      for (const message of saved.messages) if (message.localNoteId === input.noteId) message.localNoteDeleted = true;
    });
  }

  saveDraft(id, input) {
    const { text: draftText, attachments, skills } = input ?? {};
    this.change(id, (session) => {
      if (skills !== undefined) session.settings.skills = checkedSkills(skills);
      session.draft = {
        text: text(draftText ?? '', true),
        attachments: this.attachments(id, attachments ?? session.draft.attachments),
      };
    });
  }

  createDesign(id, input) {
    this.designs.create(id, input);
  }
  requireThreadContext(session, operation) {
    if (['send', 'resume', 'retry'].includes(operation)) {
      const warning = reopenedContextWarning(this.service.root, session);
      requireThat(!warning, warning);
    }
  }
  authorizeDesignAction(session, operation) {
    const operator = openAiOperator.getStore();
    const connection = session.executionConnection;
    if (!otherDesignOperator(session, operator)) return requireConnectionOwner(connection);
    requireThat(
      connection.projectId === readStoreConfig(this.service.root).projectId,
      'This design belongs to another project.'
    );
    if (['design', 'draft', 'close'].includes(operation)) return;
    if (operation !== 'send') return requireConnectionOwner(connection);
    requireThat(
      ![session.activeMessageId, session.queue.length, session.approvals.length, this.active.has(session.id)].some(
        Boolean
      ),
      'Wait for the current operator turn to finish.'
    );
  }
  designConversations(session) {
    const operator = openAiOperator.getStore();
    return this.records().filter(
      (candidate) => discussionOwnerMatches(candidate, session.ownership) && designAccess(candidate, operator)
    );
  }
  async designAction(session, input, context) {
    const commands = new Map([
      [
        'archive',
        () =>
          this.designs.change(session.id, (history) => {
            history.archived = input.archived === true;
            history.archivedBy = designActor();
          }),
      ],
      ...['approve', 'prepare', 'save-proposal', 'cancel-proposal', 'confirm-proposal', 'confirm-update'].map(
        (command) => [command, () => designApprovalAction(this, session, input, designActor())]
      ),
      ...['share', 'revoke'].map((command) => [command, () => this.shares.action(session, input, designActor())]),
      ...['save-guidelines', 'approve-preference'].map((command) => [
        command,
        () => this.library.save(session.design, input, designActor()),
      ]),
    ]);
    if (commands.has(input.command)) {
      await commands.get(input.command)();
      return this.view(session.id, context.ownership);
    }
    if (!['duplicate', 'branch'].includes(input.command)) {
      this.designs.action(session.id, input);
      return this.view(session.id, context.ownership);
    }
    const initial = designFork(session, input);
    const fork = this.create({ requestId: checkedId(input.clientId), settings: session.settings }, context).selected;
    if (!fork.design) this.change(fork.id, (saved) => Object.assign(saved, initial));
    return this.view(fork.id, context.ownership);
  }
  async openExtension(input, resultView) {
    const path = ensureSkillExtension(join(this.service.root, 'user/chat/grilling.md'));
    if (this.options.openFile) await this.options.openFile(path);
    else await promisify(execFile)('/usr/bin/open', [path]);
    return resultView(input.conversationId || undefined);
  }
  closeTab(session, returnTo, resultView) {
    requireThat(session.id !== projectDiscussionId, 'Project Discussion is pinned.');
    this.closeConversation(session);
    return resultView(returnTo ? checkedId(returnTo) : undefined);
  }
  reopen(id, ownership) {
    const session = this.readOwned(id, ownership);
    const { projectId } = readStoreConfig(this.service.root);
    requireThat(session.id === id && projectTab(session) && searchableChat(session, projectId), 'Chat unavailable.');
    this.authorizeDesignAction(session, 'reopen');
    if (session.closedAt) {
      delete session.closedAt;
      session.reopenedAt = stamp();
      this.save(session);
    }
    return this.coordinationView(this.view(id));
  }
  async action(input, context = {}) {
    const ownership = context.ownership;
    const resultView = (id) => this.coordinationView(this.view(id, ownership));
    this.admitAction(input);
    const nightResult = this.nightAction(input, context);
    if (nightResult) return nightResult;
    const operation = input.action;
    if (operation === 'open-skill-extension') return this.openExtension(input, resultView);
    if (operation === 'create') return this.create(input, context);
    const id = checkedId(input.conversationId);
    if (operation === 'reopen') return this.reopen(id, ownership);
    const session = this.readOpenOwned(id, ownership);
    this.authorizeDesignAction(session, operation);
    this.requireThreadContext(session, operation);
    requireThat(!session.fixerAssignmentId, 'Fixer conversations record recovery activity.');
    if (operation === 'design') return this.designAction(session, input, context);
    if (operation === 'delete-note') this.deleteNote(session, id, input);
    else if (operation === 'close') return this.closeTab(session, input.returnTo, resultView);
    else if (operation === 'settings')
      this.change(id, (s) => {
        s.settings = this.settings(input.settings, s.settings);
      });
    else if (operation === 'mode') {
      requireThat(['Chat', 'Design', 'Review'].includes(input.mode), 'Choose a conversation mode.');
      this.change(id, (saved) => {
        saved.mode = input.mode;
      });
    } else if (operation === 'draft') this.saveDraft(id, input.draft);
    else if (operation === 'send') await this.send(session, input, context);
    else if (operation === 'edit-queued') {
      const previous = session.queue.find((m) => m.id === input.messageId);
      requireThat(previous, 'That message has already started or was removed.');
      const next = this.envelope(
        session,
        this.recommendedMessage(session, {
          ...previous,
          ...input,
          recommendation: undefined,
          clientId: previous.id,
          reportContext: this.resolveReportContext(input, context, previous.reportContext),
        })
      );
      this.change(id, (s) => {
        s.queue[s.queue.findIndex((m) => m.id === previous.id)] = {
          ...next,
          executionConnection: previous.executionConnection,
        };
      });
    } else if (operation === 'remove-queued') {
      requireThat(
        session.queue.some((m) => m.id === input.messageId),
        'That queued message is no longer available.'
      );
      this.change(id, (s) => {
        s.queue = s.queue.filter((m) => m.id !== input.messageId);
      });
    } else if (operation === 'retry') {
      requireThat(!this.active.has(id), 'Stop the active response before retrying.');
      const clientId = checkedId(input.clientId || randomUUID());
      if (containsMessage(session, clientId)) return resultView(id);
      const original = retryMessage(session, input.messageId);
      if (agentRecovery(this.service.root, session.threadId))
        recoverAgentSession(this.service.root, session.threadId, input.confirmedAgentRecovery);
      this.change(id, (s) => {
        for (const m of s.messages) if (m.status === 'running') m.status = 'interrupted';
        s.queue.unshift({
          ...copy(original),
          id: clientId,
          retryOf: original.id,
          status: 'queued',
          createdAt: stamp(),
        });
        s.activeMessageId = null;
        s.paused = false;
      });
      this.dispatch(id);
    } else if (operation === 'stop') {
      this.change(id, (s) => {
        s.paused = true;
      });
      const active = this.active.get(id);
      if (active) {
        active.controller.abort();
        await this.provider(id).stop(session);
      }
    } else if (operation === 'resume') {
      requireThat(
        !session.activeMessageId || this.active.has(id),
        'Retry the interrupted message before resuming queued work.'
      );
      this.change(id, (s) => {
        s.paused = false;
      });
      this.dispatch(id);
    } else if (operation === 'steer') {
      requireThat(this.active.has(id), 'There is no active response to steer.');
      const message = session.queue.find((m) => m.id === input.messageId);
      requireThat(message, 'Choose a queued message to steer.');
      requireThat(!message.recommendation?.steps, 'Send note actions as separate messages.');
      await this.provider(id).steer(session, message);
      this.change(id, (s) => {
        s.queue = s.queue.filter((m) => m.id !== message.id);
        s.messages.push({ ...message, status: 'steered' });
      });
    } else if (operation === 'answer') {
      await this.answer(session, input);
    } else throw Error('Unknown project conversation operation.');
    return resultView(id);
  }
  async send(session, input, context) {
    const clientId = checkedId(input.clientId || randomUUID());
    if (containsMessage(session, clientId)) return;
    checkInlineSuggestion(session, input);
    return this.routeMessage(session, input, clientId, context);
  }
  async routeMessage(session, input, clientId, context) {
    if (isAddressedToBoss(input) && this.bossScope(session, context)) {
      await this.sendToBoss(session, input, clientId, context);
      return;
    }
    this.enqueue(session, input, clientId, context);
    this.dispatch(session.id);
  }
  resolveReportContext(input, context, fallback) {
    if (!context.resolveReportContext) return fallback;
    return context.resolveReportContext(text(input.text ?? '', Boolean(input.attachments?.length)));
  }
  bossScope({ ownership, id }, context) {
    const kind = ownership?.kind ?? 'project';
    if (!['project', 'issue', 'night'].includes(kind)) return;
    return { kind, ...ownership, conversation: id, ...context.bossScope };
  }
  async sendToBoss(session, input, clientId, context) {
    requireThat(!input.attachments?.length, 'Send a text request to the Boss.');
    const message = this.envelope(session, { ...input, clientId });
    await answerBoss(this.service.projectStores?.coordination, this.bossScope(session, context), message);
    this.change(session.id, (saved) => {
      saved.draft = { text: '', attachments: [] };
    });
  }
  enqueue(session, input, clientId, context) {
    const message = this.envelope(session, {
      ...this.recommendedMessage(session, input),
      clientId,
      reportContext: this.resolveReportContext(input, context, context.reportContext),
    });
    this.change(session.id, (saved) => {
      this.bindMessageConnection(saved, message);
      if (saved.title === 'New conversation') saved.title = message.text.slice(0, 80) || 'Attached files';
      if (continueAfterReply(saved)) saved.queue.unshift(message);
      else saved.queue.push(message);
      saved.draft = { text: '', attachments: [] };
    });
  }
  switchDesignOperator(saved) {
    const operator = openAiOperator.getStore();
    if (otherDesignOperator(saved, operator)) {
      this.authorizeDesignAction(saved, 'send');
      for (const field of [
        'executionConnection',
        'threadId',
        'turnId',
        'startup',
        'contextPath',
        'contextUsage',
        'threadLock',
        'toolReceipts',
      ])
        delete saved[field];
      this.providers.get(saved.id)?.close();
      this.providers.delete(saved.id);
      saved.design.continuedBy = operator.operatorId;
    }
  }
  bindMessageConnection(saved, message) {
    this.switchDesignOperator(saved);
    if (modelAgent(message.settings.model) === 'codex') {
      message.executionConnection = saved.executionConnection
        ? requireSavedOperatorConnection(this.service, saved.executionConnection)
        : saved.threadId
          ? legacyRemoteConnection(this.service, saved)
          : currentOperatorConnection(this.service);
      saved.executionConnection = message.executionConnection;
    }
  }
  closeConversation(session) {
    this.active.get(session.id)?.issueDecisionRequests.forEach((resolve) => resolve(false));
    this.change(session.id, (saved) => {
      saved.closedAt = stamp();
    });
  }
  async answer(session, { requestId, response }) {
    const active = this.active.get(session.id);
    requireThat(
      [active, !session.closedAt, session.approvals.some((approval) => approval.requestId === requestId)].every(
        Boolean
      ),
      'This request is no longer pending.'
    );
    const resolveDecision = active.issueDecisionRequests.get(requestId);
    if (resolveDecision) {
      requireThat(['confirm', 'cancel'].includes(response?.decision), 'Choose Confirm or Cancel.');
      active.issueDecisionRequests.delete(requestId);
      resolveDecision(response.decision === 'confirm');
    } else {
      await this.provider(session.id).answer(session, requestId, response);
    }
    this.change(session.id, (saved) => {
      saved.approvals = saved.approvals.filter((approval) => approval.requestId !== requestId);
    });
  }
  dispatch(id) {
    const { paused, queue, activeMessageId, title, ownership } = this.read(id);
    if (this.closed || this.active.has(id) || paused || !queue.length || activeMessageId) return;
    const controller = new AbortController();
    const active = { controller, startedAt: Date.now(), issueDecisionRequests: new Map(), title, ownership };
    this.active.set(id, active);
    active.task = this.run(id, controller).finally(() => {
      for (const resolve of active.issueDecisionRequests.values()) resolve(false);
      this.active.delete(id);
      if (!this.closed) this.dispatch(id);
    });
    active.task.catch(() => {});
  }
  async confirmIssueDecision(id, method, params, { signal, event }) {
    signal.throwIfAborted();
    requireThat(!this.read(id).closedAt, 'This project conversation is closed.');
    const { issueDecisionRequests } = this.active.get(id);
    const requestId = randomUUID();
    const { promise, resolve } = Promise.withResolvers();
    const cancel = () => resolve(false);
    issueDecisionRequests.set(requestId, resolve);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      event({ method: 'ui/approval', params: { method, requestId, params } });
      return await promise;
    } finally {
      issueDecisionRequests.delete(requestId);
      signal.removeEventListener('abort', cancel);
    }
  }
  async visitNote(from, message, target, beforeNavigate) {
    const { selected } = await this.prepareNote(target);
    this.active.get(from).controller.signal.throwIfAborted();
    requireThat(!this.read(from).closedAt, 'This project conversation is closed.');
    beforeNavigate?.();
    this.change(from, (session) => {
      session.noteNavigation = { id: selected.id, messageId: message.id };
    });
  }
  async runTurn(id, message, context) {
    const visit = (note, beforeNavigate) => this.visitNote(id, message, note, beforeNavigate);
    const session = this.read(id);
    const outcome = await executeNoteRecommendation(this.service.root, message, visit, session.noteContext);
    if (outcome) return outcome;
    requireSavedOperatorConnection(this.service, session.executionConnection);
    const turn = (controls) =>
      this.provider(id).turn(session, message, {
        ...context,
        ...controls,
        nightPlanScope: (input) => this.nightPlanScope(id, input),
        nightPlanPropose: (input) => this.nightPlanPropose(id, input),
        retainPrototypeFiles: (paths) => this.retainPrototypeFiles(session, paths),
        confirmIssueDeletion: (proposal) => this.confirmIssueDecision(id, 'factory/issueDeletion', proposal, context),
        confirmIssueClosure: (preview) => this.confirmIssueDecision(id, 'factory/issueClosure', preview, context),
      });
    if (isNoteCreation(message)) return convertNote(this, id, message, context, visit, turn);
    return turn();
  }
  applyDesignReply(id, message, result) {
    if (result.discard && message.ids.length) {
      this.designs.action(id, { command: 'discard', ids: message.ids });
    } else {
      const alternatives = Array.isArray(result.designs) ? result.designs : [result.design];
      const { guidelines = {} } = message;
      alternatives.filter(Boolean).forEach((design, index) =>
        this.createDesign(id, {
          instructions:
            alternatives.length > 1 ? message.text + ' · ' + (design.title || String(index + 1)) : message.text,
          clientId: index ? message.id + '/' + index : message.id,
          submissionId: message.id,
          capture: submittedScreen(message.attachments),
          design: { ...guidelines.defaults, ...design },
          source: { ...message.source, actor: message.actor },
          ids: message.ids,
        })
      );
    }
  }
  async run(id, controller) {
    let message, responseId;
    this.change(id, (s) => {
      message = s.queue.shift();
      message.status = 'sent';
      s.messages.push(message);
      responseId = randomUUID();
      s.activeMessageId = message.id;
      s.status = 'running';
      s.messages.push({
        id: responseId,
        role: 'assistant',
        identity: assistantIdentity(message.settings),
        replyTo: message.id,
        ...(message.reportContext ? { reportContext: copy(message.reportContext) } : {}),
        text: '',
        status: 'running',
        settings: copy(message.settings),
        attachments: [],
        events: [],
        createdAt: stamp(),
      });
    });
    try {
      this.service.serverControl?.allow('/api/project-discuss-action', { action: 'send' });
      const result = await this.runTurn(id, message, {
        signal: controller.signal,
        retain: (patch) => this.change(id, (s) => Object.assign(s, patch)),
        event: (event) =>
          this.change(id, (s) => {
            const response = s.messages.find((m) => m.id === responseId);
            recordContextUsage(s, event);
            updateReplyPreview(response, event);
            recordChatProgress(response, event);
            const activity = publicEvent(event);
            if (activity) response.events = [...response.events, activity].slice(-300);
            if (event.method === 'ui/approval') {
              const approval = event.params;
              s.approvals = s.approvals.filter((a) => a.requestId !== approval.requestId);
              s.approvals.push({ ...approval, notificationId: randomUUID() });
            }
            if (event.method === 'serverRequest/resolved')
              s.approvals = s.approvals.filter((a) => a.requestId !== String(event.params.requestId));
          }),
      });
      if (!controller.signal.aborted && message.source) this.applyDesignReply(id, message, result);
      this.change(id, (s) => {
        const response = s.messages.find((m) => m.id === responseId);
        response.text = stripChatProgress(result.text);
        delete response.stream;
        response.suggestion = result.suggestion || '';
        retainMarkdownEdit(response, message, result);
        retainRecommendations(s, response, result);
        response.status = controller.signal.aborted ? 'stopped' : 'completed';
      });
    } catch (error) {
      this.change(id, (s) => {
        const response = s.messages.find((m) => m.id === responseId);
        response.status = controller.signal.aborted ? 'stopped' : 'failed';
        response.error = error.message;
        response.attachRejected = error.attachRejected;
        response.terminalStatus = error.terminalStatus;
        if (error.partialText && !response.text) response.text = stripChatProgress(error.partialText);
        delete response.stream;
        s.paused = true;
      });
    } finally {
      this.change(id, (s) => {
        if (controller.signal.reason === serverShutdown) {
          s.messages.find((m) => m.id === responseId).status = 'interrupted';
          s.paused = true;
        }
        s.activeMessageId = null;
        s.approvals = [];
        s.status = s.paused ? 'paused' : 'idle';
      });
      retainReportConversation(this.service.root, this.read(id));
    }
  }
  close() {
    this.shares.close();
    this.closed = true;
    for (const { controller } of this.active.values()) controller.abort(serverShutdown);
    for (const provider of this.providers.values()) provider.close();
  }
}
