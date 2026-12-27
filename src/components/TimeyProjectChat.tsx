import { ChatSuggestions } from './ChatSuggestions';
import { DesignLibrary } from './DesignLibrary';
import { DesignSharing } from './DesignSharing';
import { DeliveryReview } from './DeliveryReview';
import { DesignReview } from './DesignReview';
import chatStyles from './project-chat.css?inline';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useProjectChatSources } from './useProjectChatSources';
import { useProjectDictation } from './useProjectDictation';
import { createPortal } from 'react-dom';
import { useRouterState } from '@tanstack/react-router';
import { screenPath } from './screenCapture';
import { useScreenComposer } from './ScreenComposer';
import { ProjectChatWindow } from './ProjectChatWindow';
import { environment, useProjectChatBridge, type Attachment, type ChatView } from './useProjectChatBridge';

type ScreenComposer = ReturnType<typeof useScreenComposer>;
type Request = ReturnType<typeof useProjectChatBridge>['request'];
const revision = import.meta.env.VITE_FACTORY_REVISION || 'unknown revision';
const emptyView: ChatView = {
  mode: 'Chat',
  messages: [],
  queue: [],
  draft: { text: '', attachments: [] },
  status: 'Connecting',
  conversations: [],
};
function Microphone({ mic }: { mic: ReturnType<typeof useProjectDictation> }) {
  if (!mic.supported) return null;
  return (
    <button aria-label="Dictate message" aria-pressed={mic.recording} onClick={mic.recording ? mic.stop : mic.start}>
      <Icon name="mic" />
    </button>
  );
}
function hasSubmission(current: ChatView, clientId: string) {
  return [...current.messages, ...current.queue].some(({ id }) => id === clientId);
}
type Submission = { clientId: string; text: string; suggestionId?: string };

function storedSubmission(key: string): Submission | null {
  const stored = localStorage.getItem(key);
  if (!stored) return null;
  try {
    const { clientId, text, suggestionId } = JSON.parse(stored);
    if ([clientId, text].every((field) => typeof field === 'string')) return { clientId, text, suggestionId };
  } catch {
    // Invalid JSON cannot identify a submitted message.
  }
  localStorage.removeItem(key);
  return null;
}
function nextSubmission(previous: Submission | null, text: string, suggestionId?: string) {
  if (previous?.text === text) return previous;
  return { text, suggestionId, clientId: crypto.randomUUID() };
}
function hasNewDraft(key: string, next: ChatView, submission: Submission) {
  const draft = localStorage.getItem(key) ?? next.draft.text;
  return draft && draft !== submission.text;
}
function expiredSuggestion(next: ChatView, submission: Submission) {
  return submission.suggestionId && next.messages.at(-1)?.id !== submission.suggestionId;
}
function rejected(reason: unknown) {
  return reason instanceof Error && 'status' in reason && reason.status === 400;
}
async function deliver(request: Request, submission: Submission, payload: Record<string, unknown>, retry: boolean) {
  if (retry) {
    const latest = await request('view');
    if (hasSubmission(latest, submission.clientId)) return latest;
  }
  return request('send', { ...submission, ...payload });
}

function useChatDraft(request: Request, conversation: string, expand: () => void = () => {}) {
  const key = 'timey.projectChat.draft.' + conversation;
  const pending = key + '.submission';
  const [uncertain, setUncertain] = useState(() => storedSubmission(pending));
  const [view, setView] = useState<ChatView | null>(null);
  const [text, setText] = useState(() => localStorage.getItem(key) || '');
  const [error, setError] = useState('');
  const [operation, setOperation] = useState<'send' | 'switch' | null>(null);
  const busy = operation !== null;
  const dirty = useRef(localStorage.getItem(key) !== null);
  const sequence = useRef(Promise.resolve());
  const generation = useRef(0);
  function forgetSubmission() {
    localStorage.removeItem(pending);
    setUncertain(null);
  }
  function accept(next: ChatView) {
    forgetSubmission();
    setView(next);
    setText(next.draft.text);
    dirty.current = false;
    localStorage.removeItem(key);
    setError('');
  }
  function reconcile(next: ChatView) {
    setView(next);
    if (!dirty.current) setText(next.draft.text);
    if (uncertain) reconcileDelivery(next, uncertain);
  }
  function reconcileDelivery(next: ChatView, uncertain: Submission) {
    if (hasNewDraft(key, next, uncertain)) return forgetSubmission();
    if (hasSubmission(next, uncertain.clientId)) return accept(next);
    if (expiredSuggestion(next, uncertain)) {
      forgetSubmission();
      save(uncertain.text);
      setError('This inline suggestion is no longer available. Check the latest reply.');
      return;
    }
    setText(uncertain.text);
    setError((error) => error || 'Delivery unconfirmed. Check history or retry.');
  }
  useEffect(() => {
    let active = true;
    async function read() {
      const version = generation.current;
      try {
        const next = await request('view');
        if (!active || version !== generation.current) return;
        reconcile(next);
      } catch (reason) {
        setError(String(reason));
      }
    }
    if (!view) void read();
    const timer = window.setInterval(read, 2000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [request, uncertain]);
  function save(value: string, attachments?: Attachment[]) {
    if (uncertain && value !== uncertain.text) forgetSubmission();
    generation.current++;
    setText(value);
    dirty.current = true;
    localStorage.setItem(key, value);
    const version = generation.current;
    sequence.current = sequence.current.then(async () => {
      if (staleText(version, generation.current, attachments)) return;
      try {
        const next = await request('draft', { text: value, attachments });
        if (version === generation.current) {
          setView(next);
          dirty.current = false;
          localStorage.removeItem(key);
        }
      } catch (reason) {
        setError(String(reason));
      }
    });
  }
  function deliveryError(reason: unknown, submission: Submission) {
    setError(String(reason));
    setText(submission.text);
    if (rejected(reason)) {
      forgetSubmission();
      save(submission.text);
    } else {
      setUncertain(submission);
    }
  }
  async function send(value: string, screen: ScreenComposer, ids: string[], page: string, suggestionId?: string) {
    const draft = resolvedView(view).draft;
    if ([busy, !screen.canSend, !hasMessage(value, draft)].some(Boolean)) return;
    expand();
    setOperation('send');
    generation.current++;
    const submission = nextSubmission(uncertain, value, suggestionId);
    try {
      const captures = screen.attachments();
      await sequence.current;
      localStorage.setItem(pending, JSON.stringify(submission));
      const next = await deliver(
        request,
        submission,
        {
          attachments: [...draft.attachments, ...captures],
          ids,
          source: { page, revision, environment },
        },
        submission === uncertain
      );
      generation.current++;
      accept(next);
    } catch (reason) {
      deliveryError(reason, submission);
    } finally {
      setOperation(null);
    }
  }
  async function switchConversation(id?: string) {
    setOperation('switch');
    try {
      await sequence.current;
      if (dirty.current) throw new Error('Save your draft before switching.');
      if (id) await request('select', { id });
      else await request('create', { clientId: crypto.randomUUID() });
    } catch (reason) {
      setError(String(reason));
    } finally {
      setOperation(null);
    }
  }
  return {
    view,
    setView,
    text,
    setError,
    busy,
    retry: uncertain?.text === text,
    sending: operation === 'send',
    error,
    save,
    send,
    switchConversation,
  };
}
const paths = {
  mic: 'M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0z M5 11a7 7 0 0 0 14 0 M12 18v4',
  attach: 'M20 11 11 20a6 6 0 0 1-8-8l9-9a4 4 0 0 1 6 6l-9 9a2 2 0 0 1-3-3l8-8',
  send: 'M12 20V4m-7 7 7-7 7 7',
};
function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
function AttachmentNames({ files }: { files: Attachment[] }) {
  return files.map((file) => <small key={file.id || file.name}>{file.name} </small>);
}

type ReadingPosition = { position: { current: number | null } };
function Transcript({ view, position }: { view: ChatView } & ReadingPosition) {
  const list = useRef<HTMLDivElement>(null);
  const following = useRef(position.current === null);
  const [unread, setUnread] = useState(false);
  const entries = [...view.messages, ...view.queue];
  const { id, text, error } = entries.at(-1) ?? {};
  function latest() {
    const el = list.current!;
    el.scrollTop = el.scrollHeight;
    following.current = true;
    position.current = null;
    setUnread(false);
  }
  useLayoutEffect(() => {
    if (position.current !== null) list.current!.scrollTop = position.current;
  }, []);
  useLayoutEffect(() => {
    if (following.current) latest();
    else setUnread(true);
  }, [entries.length, id, text, error]);
  useLayoutEffect(() => {
    const resize = new ResizeObserver(() => {
      if (following.current && list.current) latest();
    });
    resize.observe(list.current!);
    return () => resize.disconnect();
  }, []);
  return (
    <div className="chat-log">
      <div
        ref={list}
        className="timey-chat-history"
        aria-label="Conversation history"
        role="log"
        onScroll={(event) => {
          const el = event.currentTarget;
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 1;
          position.current = following.current ? null : el.scrollTop;
          if (following.current) setUnread(false);
        }}
      >
        {entries.map(({ id, role, text, createdAt, attachments, error }) => (
          <p key={id} data-role={role}>
            <strong data-role={role}>
              {role === 'user' ? 'You' : 'Factory'}
              {createdAt && (
                <time dateTime={createdAt}>
                  {new Date(createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </time>
              )}
            </strong>
            {text}
            <AttachmentNames files={attachments} />
            {error && <span role="alert">{error}</span>}
          </p>
        ))}
        {!entries.length && <small>Ask about this page or select something to change.</small>}
      </div>
      {unread && (
        <button className="chat-latest" onClick={latest}>
          ↓ Latest
        </button>
      )}
    </div>
  );
}
function pageName(page: string) {
  const route =
    page
      .split('/')
      .filter((part) => part && part !== '~')
      .at(-1) || 'Home';
  return route.charAt(0).toUpperCase() + route.slice(1).replaceAll('-', ' ');
}
function History({
  position,
  view,
  conversation,
  busy,
  switchConversation,
}: ReadingPosition & {
  view: ChatView;
  conversation: string;
  busy: boolean;
  switchConversation: (id?: string) => Promise<void>;
}) {
  return (
    <>
      <div className="chat-conversations">
        <select
          aria-label="Conversation"
          value={conversation}
          disabled={busy}
          onChange={(event) => void switchConversation(event.target.value)}
        >
          {(view.conversations || []).map((item) => (
            <option key={item.id} value={item.id}>
              {item.title}
            </option>
          ))}
        </select>
        <button disabled={busy} onClick={() => void switchConversation()}>
          New chat
        </button>
      </div>
      <div className="chat-ready">
        {view.conversations
          ?.filter((item) => item.id !== conversation && item.readyDesign)
          .map((item) => (
            <button
              key={item.id}
              disabled={busy}
              onClick={() => {
                localStorage.setItem('timey.design.review.' + item.id, JSON.stringify([item.readyDesign!.id]));
                void switchConversation(item.id);
              }}
            >
              Open prototype from {item.title} · {item.readyDesign?.page}
            </button>
          ))}
      </div>
      <Transcript view={view} position={position} />
    </>
  );
}
function visibleSuggestion(node: HTMLSpanElement | null) {
  return node?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ? node.textContent : '';
}

function usePromptEntry(
  text: string,
  view: ChatView,
  blocked: (boolean | number)[],
  save: (text: string) => void,
  send: (text: string, id?: string) => Promise<void>
) {
  const hint = useRef<HTMLSpanElement>(null);
  const suggestion = [text, view.draft.attachments.length, ...blocked].some(Boolean) ? '' : view.suggestion;
  function submit() {
    if (!suggestion) return send(text);
    if (visibleSuggestion(hint.current) === suggestion) return send(suggestion, view.messages.at(-1)?.id);
  }
  function accept(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (!suggestion || visibleSuggestion(hint.current) !== suggestion) return;
    event.preventDefault();
    save(suggestion);
  }
  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if ([event.shiftKey, event.nativeEvent.isComposing, event.repeat].some(Boolean)) return;
    if (event.key === 'Tab') return accept(event);
    if ([event.key === 'Enter', [text.trim(), suggestion].some(Boolean)].every(Boolean)) {
      event.preventDefault();
      void submit();
    }
  }
  const field = (busy: boolean) => (
    <div className="chat-draft">
      <textarea
        aria-label="Project Chat message"
        placeholder={suggestion ? '' : 'Describe a change…'}
        disabled={busy}
        value={text}
        onChange={(event) => save(event.target.value)}
        onKeyDown={onKeyDown}
      />
      {suggestion && (
        <span ref={hint} aria-hidden="true">
          {suggestion}
        </span>
      )}
    </div>
  );
  return { field, submit };
}

function hasMessage(value: string, draft: ChatView['draft']) {
  return Boolean(value.trim() || draft.attachments.length);
}
function resolvedView(current: ChatView | null) {
  return current ?? emptyView;
}
function readyForReview(v: import('./DesignReview').DesignVersion) {
  return Boolean(v.html) && !v.discarded && v.status !== 'failed';
}
function useReadyNotifications(view: ChatView | null, conversation: string) {
  const [notices, setNotices] = useState<{ id: string; instructions: string }[]>([]);
  const key = 'timey.design.notified.' + conversation;
  const versions = view?.design?.versions;
  useEffect(() => {
    if (!versions) return;
    const seen = new Set<string>(JSON.parse(sessionStorage.getItem(key) || '[]'));
    const ready = versions.filter(readyForReview).filter((v) => !seen.has(v.id));
    if (!ready.length) return;
    sessionStorage.setItem(key, JSON.stringify([...seen, ...ready.map((v) => v.id)]));
    setNotices((previous) => [...previous, ...ready.map(({ id, instructions }) => ({ id, instructions }))]);
  }, [versions, key]);
  if (!notices.length) return null;
  return createPortal(
    <aside data-factory-ui="" className="timey-project-chat design-ready-notices" aria-label="Prototype notifications">
      <div role="status">
        {notices.map((notice) => (
          <p key={notice.id}>Prototype ready · {notice.instructions}</p>
        ))}
      </div>
      <button onClick={() => setNotices([])}>Dismiss notifications</button>
    </aside>,
    document.body
  );
}
function suggestionTarget(screen: ScreenComposer, ids: string[]) {
  if (screen.selected) return 'the selected components in the attached screen references';
  if (ids.length) return 'the selected prototype design';
  if (screen.aware) return 'the referenced page';
  return 'this project using the available repository context';
}
function SkillStatus({ view }: { view: ChatView | null }) {
  if (!view || view.designSkills) return null;
  return <small role="status">Design skills unavailable. Update or restart Factory and reconnect.</small>;
}
function ResponseStatus({ view, sending }: { view: ChatView; sending: boolean }) {
  const response = sending ? 'Thinking…' : (view.response ?? view.status);
  return (
    <small className="chat-response" role="status" title={response}>
      {response === 'Thinking…' ? (
        <>
          Thinking
          <span className="chat-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
        </>
      ) : (
        response
      )}
    </small>
  );
}
function Composer({
  request,
  conversation,
  expanded,
  expand,
  collapsed = false,
  screen,
  shortcut,
  page,
}: {
  expand?: () => void;
  collapsed?: boolean;
  screen: ScreenComposer;
  shortcut: string;
  page: string;
  request: Request;
  conversation: string;
  expanded: boolean;
}) {
  const {
    view: current,
    setView,
    text,
    setError,
    busy,
    sending,
    retry,
    error,
    save,
    send,
    switchConversation,
  } = useChatDraft(request, conversation, expand);
  const view = resolvedView(current);
  const selectionKey = 'timey.design.review.' + conversation;
  const [ids, setIds] = useState<string[]>(() => JSON.parse(localStorage.getItem(selectionKey) ?? '[]'));
  function select(next: string[]) {
    setIds(next);
    localStorage.setItem(selectionKey, JSON.stringify(next));
  }
  const submit = (value: string) => send(value, screen, ids, page);
  const sendDisabled = [!current, busy, !screen.canSend].some(Boolean);
  const entry = usePromptEntry(text, view, [sendDisabled, ids.length], save, (value, suggestionId) =>
    send(value, screen, ids, page, suggestionId)
  );
  const mic = useProjectDictation(shortcut, (words, go) => {
    if (!words) return;
    const value = [text.trim(), words].filter(Boolean).join(' ');
    if (go) void submit(value);
    else save(value);
  });
  const notifications = useReadyNotifications(current, conversation);
  const position = useRef<number | null>(null);
  const indicator = <ResponseStatus view={view} sending={sending} />;
  if (collapsed)
    return (
      <>
        {notifications}
        <div hidden>{screen.controls}</div>
        <Microphone mic={mic} />
        {indicator}
      </>
    );
  return (
    <section className="chat-composer">
      {notifications}
      {expanded && (
        <History
          position={position}
          view={view}
          conversation={conversation}
          busy={busy}
          switchConversation={switchConversation}
        />
      )}
      <div className="chat-context">
        <DesignPanel
          {...{
            view,
            request,
            setView,
            setError,
            select,
            conversation,
            switchConversation,
            ids,
            screen,
            page,
            text,
            save,
          }}
        />
        <fieldset className="chat-screen-tools" disabled={busy}>
          {screen.controls}
        </fieldset>
        <AttachmentNames files={view.draft.attachments} />
      </div>
      <SkillStatus view={current} />
      <p hidden={!error} role="alert">
        {error}
      </p>
      <button hidden={!retry} disabled={sendDisabled} onClick={() => void submit(text)}>
        Retry
      </button>
      <div className="chat-entry">
        <ChatSuggestions
          skills={view.designSkills}
          prototype={Boolean(ids.length)}
          target={suggestionTarget(screen, ids)}
          selected={screen.selected}
          attachments={view.draft.attachments}
          disabled={sendDisabled}
          text={text}
          submit={submit}
        />
        <div className="chat-input">
          {entry.field(busy)}
          <div className="chat-tools">
            {screen.aware && (
              <button
                aria-label="Select components"
                title="Select components (Alt+S)"
                disabled={busy}
                onMouseDown={(e) => e.preventDefault()}
                onClick={screen.open}
              >
                ⌖ Select
              </button>
            )}
            <FileInput attach={(file) => save(text, [...view.draft.attachments, file])} />
            <Microphone mic={mic} />
            {indicator}
            <button
              aria-label="Send"
              title="Send"
              className="chat-send"
              disabled={sendDisabled}
              onClick={() => void entry.submit()}
            >
              <Icon name="send" />
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}

function hasDelivery(view: ChatView) {
  return (
    view.design?.proposal?.status === 'completed' ||
    view.design?.previousProposals?.some((p) => p.status === 'completed')
  );
}
function DesignPanel({
  view,
  request,
  setView,
  setError,
  select,
  conversation,
  switchConversation,
  ids,
  screen,
  page,
  text,
  save,
}: Pick<ReturnType<typeof useChatDraft>, 'setView' | 'setError' | 'switchConversation' | 'text' | 'save'> & {
  view: ChatView;
  request: Request;
  select: (ids: string[]) => void;
  conversation: string;
  ids: string[];
  screen: ScreenComposer;
  page: string;
}) {
  const count = view.design?.versions.length;
  return (
    <details className="chat-designs" open={Boolean(count)}>
      <summary>{count ? 'Prototypes · ' + count : 'Design library'}</summary>
      {hasDelivery(view) && (
        <DeliveryReview design={view.design} draft={(note) => save([text, note].filter(Boolean).join(' '))} />
      )}
      <DesignLibrary
        view={view}
        request={request}
        setView={setView}
        onError={setError}
        open={(id, version) => {
          const next = version ? [version] : [];
          if (id === conversation) return select(next);
          localStorage.setItem('timey.design.review.' + id, JSON.stringify(next));
          void switchConversation(id);
        }}
      />
      {view.design && (
        <>
          <DesignSharing view={view} ids={ids} request={request} setView={setView} onError={setError} />
          <DesignReview
            saveDraft={save}
            conversation={conversation}
            capture={screen.designCapture}
            page={page}
            view={view}
            revision={revision}
            request={request}
            setView={setView}
            instructions={text}
            onError={setError}
            ids={ids}
            select={select}
          />
        </>
      )}
    </details>
  );
}
function FileInput({ attach }: { attach: (file: Attachment) => void }) {
  return (
    <label className="chat-attach" title="Attach file">
      <Icon name="attach" />
      <input
        type="file"
        aria-label="Attach file"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (!file) return;
          const reader = new FileReader();
          reader.onload = () => attach({ name: file.name, mime: file.type, data: String(reader.result).split(',')[1] });
          reader.readAsDataURL(file);
          event.target.value = '';
        }}
      />
    </label>
  );
}

export function useDetachedWindow(conversation: string) {
  const [popup, setPopup] = useState<Window | null>(null);

  useEffect(() => {
    if (!popup) return;
    const close = () => setPopup(null);
    const sourceLeft = () => {
      popup.document.body.replaceChildren('Source unavailable');
    };
    window.addEventListener('pagehide', sourceLeft);
    popup.addEventListener('pagehide', close);
    return () => {
      window.removeEventListener('pagehide', sourceLeft);
      popup.removeEventListener('pagehide', close);
      popup.close();
    };
  }, [popup]);
  useEffect(() => {
    if (!conversation) setPopup(null);
  }, [conversation]);
  const popOut = () => {
    const win = window.open('', '_blank', 'popup,width=450,height=620');
    if (win) {
      win.document.title = 'Project Chat';
      win.document.body.className = 'timey-project-chat chat-detached';
      setPopup(win);
    }
  };
  return { popup, popOut };
}
export function TimeyProjectChat({ page, origin }: { page?: string; origin?: string }) {
  const factoryOrigin = import.meta.env.VITE_FACTORY_ORIGIN || origin;
  if (!factoryOrigin) return null;
  return page ? (
    <ConfiguredChat page={page} factoryOrigin={factoryOrigin} />
  ) : (
    <RouterChat key={factoryOrigin} factoryOrigin={factoryOrigin} />
  );
}
function RouterChat({ factoryOrigin }: { factoryOrigin: string }) {
  const page = useRouterState({ select: (state) => screenPath(state.location.pathname) });
  return <ConfiguredChat page={page} factoryOrigin={factoryOrigin} />;
}
function ConfiguredChat({ page, factoryOrigin }: { page: string; factoryOrigin: string }) {
  const bridge = useProjectChatBridge(page, factoryOrigin);
  const detached = useDetachedWindow(bridge.conversation);
  if (!bridge.conversation)
    return (
      <button
        type="button"
        onClick={() =>
          window.open(
            factoryOrigin + '/?projectTab=discuss&timeySource=' + encodeURIComponent(location.origin),
            '_blank'
          )
        }
      >
        Connect Project Chat
      </button>
    );
  const scope = JSON.stringify([factoryOrigin, bridge.conversation]);
  return <ConnectedChat key={scope} scope={scope} bridge={bridge} page={page} detached={detached} />;
}
export function ConnectedChat({
  scope,
  bridge,
  page,
  detached,
}: {
  scope: string;
  bridge: ReturnType<typeof useProjectChatBridge>;
  page: string;
  detached: ReturnType<typeof useDetachedWindow>;
}) {
  const { conversation, request, disconnect, shortcut, tabId } = bridge;
  const { popup, popOut } = detached;
  const source = useProjectChatSources(conversation, page, tabId.current, !!popup);
  const screen = useScreenComposer(!popup || source.selectedId === tabId.current, scope, pageName(page));
  if (popup)
    return createPortal(
      <>
        <style>{chatStyles}</style>
        <header>
          {source.label} · {environment} · {revision}
        </header>
        <button onClick={source.toggle}>{source.pinLabel}</button>
        {source.available ? (
          <Composer
            key={conversation}
            page={source.page}
            screen={screen}
            shortcut={shortcut}
            request={request}
            conversation={conversation}
            expanded
          />
        ) : (
          source.connected.map((tab) => (
            <button key={tab.id} onClick={() => source.pin(tab.id)}>
              Pin {tab.page}
            </button>
          ))
        )}
      </>,
      popup.document.body
    );
  return (
    <>
      <style>{chatStyles}</style>
      <ProjectChatWindow
        selecting={screen.editing}
        label={page + ' · ' + environment + ' · ' + revision}
        disconnect={() => {
          screen.clear();
          disconnect();
        }}
        popOut={popOut}
      >
        {(expanded, collapsed, expand) => (
          <Composer
            page={page}
            screen={screen}
            shortcut={shortcut}
            key={conversation}
            request={request}
            conversation={conversation}
            collapsed={collapsed}
            expand={expand}
            expanded={expanded}
          />
        )}
      </ProjectChatWindow>
    </>
  );
}

function staleText(version: number, current: number, attachments?: Attachment[]) {
  return version !== current && !attachments;
}
