window.timeyEscapeHTML = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );
window.timeyChatSendIcon = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 16V4M5 9l5-5 5 5"/></svg>';
function spokenInsertion(before, text, after) {
  if (after) return before + text + after;
  if (!before) return text;
  if (/\s$/.test(before)) return before + text;
  return before + ' ' + text;
}
async function prepareLocalSpeech(SpeechRecognition, options) {
  try {
    const availability = await SpeechRecognition.available(options);
    if (availability === 'available') return true;
    if (['downloadable', 'downloading'].includes(availability)) return await SpeechRecognition.install(options);
  } catch {
    return false;
  }
  return false;
}
function dictationTooltip(button, tooltip, supported) {
  button.setAttribute('aria-describedby', tooltip.id);
  const paint = () => {
    const shortcuts = supported
      ? ['dictateHot', 'dictateCold'].map((action) => window.FactoryHotkeys.label(action)).filter(Boolean)
      : [];
    const label = button.getAttribute('aria-label') === 'Stop dictation' ? 'Stop dictation' : 'Dictate';
    tooltip.textContent = shortcuts.length ? label + ' (' + shortcuts.join(' / ') + ')' : label;
  };
  paint();
  return paint;
}
function paintDictationButton(button, paintTooltip, active) {
  const icon = active
    ? '<rect x="4" y="4" width="8" height="8" rx="1"/>'
    : '<rect x="6" y="2" width="4" height="8" rx="2"/><path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2m-2 0h4"/>';
  button.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true">' + icon + '</svg>';
  button.setAttribute('aria-label', active ? 'Stop dictation' : 'Start dictation');
  paintTooltip();
}
function isSpokenSend(transcript, restart) {
  if (restart && /^go[.!?]*$/i.test(transcript.trim())) return false;
  return /(?:^|\s)go[.!?]*\s*$/i.test(transcript);
}
function applySpokenSend(draft, changed, submit, status) {
  draft.value = draft.value.replace(/(?:^|\s)go[.!?]*\s*$/i, '').trimEnd();
  changed();
  status.textContent = 'Dictation finished. There is no prompt to send.';
  if (!draft.value.trim()) return;
  status.textContent = 'Dictation finished. Sending your prompt.';
  submit();
}
function createChatSpeech({ recognition, draft, getConversationId, changed, submit, status, finish, previous }) {
  const original = draft.value;
  const before = original.slice(0, draft.selectionStart);
  const after = original.slice(draft.selectionEnd);
  const dictation = { conversationId: getConversationId(), draft: original, finalTranscript: '', failed: false };
  const restart = previous?.draft === original && previous.conversationId === dictation.conversationId;
  const ownsDraft = () => getConversationId() === dictation.conversationId && draft.value === dictation.draft;
  let completed;
  recognition.onresult = (event) => {
    if (dictation.failed || !ownsDraft()) return;
    const results = [...event.results];
    const text = results.map((result) => result[0].transcript).join(' ');
    dictation.finalTranscript = results.every((result) => result.isFinal) ? text : '';
    dictation.draft = spokenInsertion(before, text, after);
    completed = dictation;
    draft.value = dictation.draft;
    const caret = draft.value.length - after.length;
    draft.setSelectionRange(caret, caret);
    changed();
  };
  recognition.onerror = (event) => {
    if (dictation.failed) return;
    dictation.failed = true;
    if (ownsDraft() && draft.value !== original) {
      draft.value = original;
      changed();
    }
    status.textContent = 'Dictation failed: ' + event.error + '. Your draft is preserved; retry or type.';
  };
  recognition.onend = () => {
    if (dictation.failed || !ownsDraft()) return finish();
    if (isSpokenSend(dictation.finalTranscript, restart)) applySpokenSend(draft, changed, submit, status);
    finish(completed);
  };
  return () => {
    dictation.failed = true;
  };
}
function startChatSpeech(SpeechRecognition, recognition, status, begin) {
  const supportsPacks = ['available', 'install'].every((method) => typeof SpeechRecognition[method] === 'function');
  if (!('processLocally' in recognition && supportsPacks)) {
    begin(false);
    return;
  }
  const language = document.documentElement.lang;
  recognition.lang = language === 'en' ? 'en-US' : language;
  const options = { langs: [recognition.lang], processLocally: true };
  status.textContent = 'Preparing dictation…';
  void prepareChatSpeech(SpeechRecognition, recognition, options).then(begin);
}
async function prepareChatSpeech(SpeechRecognition, recognition, options) {
  if ('quality' in recognition && (await prepareLocalSpeech(SpeechRecognition, { ...options, quality: 'dictation' }))) {
    recognition.quality = 'dictation';
    return true;
  }
  return prepareLocalSpeech(SpeechRecognition, options);
}
window.createChatDictation = ({ button, tooltip, draft, status, getConversationId, changed, submit, projectChat }) => {
  let previous;
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const paintTooltip = dictationTooltip(button, tooltip, Boolean(SpeechRecognition));
  const listeners = new AbortController();
  document.addEventListener('factory-hotkeys-changed', paintTooltip, { signal: listeners.signal });
  let disposeSession;
  function startDictation(continuous, finished) {
    if (!SpeechRecognition) {
      status.textContent = 'Dictation is unavailable in this browser. You can keep typing.';
      return;
    }
    const recognition = new SpeechRecognition();
    recognition.continuous = continuous;
    recognition.interimResults = true;
    let started = false;
    let ended = false;
    function finish(completed) {
      if (projectChat) previous = completed;
      ended = true;
      disposeSession = null;
      paintDictationButton(button, paintTooltip, false);
      if (status.textContent === 'Listening…') status.textContent = 'Dictation finished. Edit the text before sending.';
      finished();
    }
    const discard = createChatSpeech({
      recognition,
      draft,
      getConversationId,
      changed,
      submit,
      status,
      finish,
      previous,
    });
    const session = {
      stop() {
        if (ended) return;
        if (started) recognition.stop();
        else {
          status.textContent = '';
          finish();
        }
      },
    };
    disposeSession = () => {
      discard();
      session.stop();
    };
    paintDictationButton(button, paintTooltip, true);
    function begin(local) {
      if (ended) return;
      try {
        if (local) recognition.processLocally = true;
        recognition.start();
        started = true;
        status.textContent = 'Listening…';
      } catch (failure) {
        status.textContent = 'Dictation could not start. Your draft is preserved. ' + failure.message;
        finish();
      }
    }
    startChatSpeech(SpeechRecognition, recognition, status, begin);
    return ended ? undefined : session;
  }
  window.FactoryTextControls.registerDictation(button, draft, startDictation);
  return {
    stop() {
      listeners.abort();
      disposeSession?.();
    },
  };
};

function chatAiAttributes(user, source, key, id) {
  if (user || source === undefined) return '';
  const escape = window.timeyEscapeHTML;
  return ` data-ai-text data-ai-key="${escape(key || id)}" data-ai-source="${escape(source)}"`;
}
function chatSpeaker(icon, escape) {
  return `<img data-speaker-icon src="/assets/chat-icons/${escape(icon)}" alt="" width="26" height="26" />`;
}

function chatSpeakerName(name, label, user) {
  return name || label || (user ? 'You' : 'Assistant');
}

const chatClockFormat = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
const chatDateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'long' });
const chatAvatars = { user: 'chat_notes.png', assistant: 'chat_project.png' };

function chatTimeMarkup(date) {
  const escape = window.timeyEscapeHTML;
  return `<time datetime="${date.toISOString()}">${escape(chatClockFormat.format(date))}</time>`;
}

function chatAnchor(anchor, hasMenu, escape) {
  const id = anchor ? ` id="${escape(anchor)}"` : '';
  return id + (hasMenu ? ' tabindex="0"' : anchor ? ' tabindex="-1"' : '');
}

function messageCopyButton() {
  return '<button class="discuss-icon-button" type="button" data-chat-copy aria-label="Copy message" title="Copy message"><svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5" y="5" width="8" height="9" rx="1"/><path d="M3 11V3h8"/></svg></button>';
}

function messageMenu(source, user, escape) {
  const explain =
    user || !source.trim()
      ? ''
      : '<button type="button" data-ai-action="bro" data-chat-explain>Explain simply</button>';
  return `<div popover data-chat-message-menu data-chat-source="${escape(JSON.stringify(source))}" role="group" aria-label="Message actions"><button type="button" data-chat-menu-copy autofocus>Copy</button>${explain}</div>`;
}

function messageActionMarkup({ aiSource, user, copySource, actions }, escape) {
  if (copySource === undefined) return { heading: actions, menu: '' };
  const heading = `<div class="discuss-message-actions" data-chat-copy-source="${escape(JSON.stringify(copySource))}">${messageCopyButton()}${actions}</div>`;
  return { heading, menu: messageMenu(aiSource, user, escape) };
}

function chatMessageHeading(heading, { meta, actions, speakerHref }, time, escape) {
  const metadata = meta ? `<span class="muted" title="${escape(meta)}">${escape(meta)}</span>` : '';
  const name = speakerHref ? `<a href="${escape(speakerHref)}">${escape(heading)}</a>` : escape(heading);
  return `<div class="discuss-message-heading"><div data-chat-sender><strong>${name}</strong>${metadata}${actions}</div>${time}</div>`;
}

function chatMessageMarkup(
  {
    id,
    anchor,
    user,
    label,
    name,
    icon,
    speakerHref,
    meta = '',
    content = '',
    tail = '',
    actions = '',
    aiSource,
    aiKey,
    copySource,
  },
  time
) {
  const escape = window.timeyEscapeHTML;
  const attributes = chatAiAttributes(user, aiSource, aiKey, id);
  const role = user ? 'user' : 'assistant';
  const avatar = chatSpeaker(icon || chatAvatars[role], escape);
  const actionMarkup = messageActionMarkup({ aiSource, user, copySource, actions }, escape);
  const heading = chatMessageHeading(
    chatSpeakerName(name, label, user),
    { meta, actions: actionMarkup.heading, speakerHref },
    time,
    escape
  );
  return `<article class="discuss-message ${role}" data-speaker data-discuss-message="${escape(id)}"${chatAnchor(anchor, actionMarkup.menu, escape)}>${avatar}${heading}<div class="discuss-message-body" data-chat-body${attributes}>${content}</div>${tail}${actionMarkup.menu}</article>`;
}

async function copyChatMessage(button, text) {
  await navigator.clipboard.writeText(text);
  button.setAttribute('aria-label', 'Copied');
  button.title = 'Copied';
  setTimeout(() => {
    if (!button.isConnected) return;
    button.setAttribute('aria-label', 'Copy message');
    button.title = 'Copy message';
  }, 1200);
}

function openMessageMenu(message) {
  const menu = message.querySelector(':scope > [data-chat-message-menu]');
  if (!menu) return;
  menu.showPopover({ source: message });
}

function activateMessageButton(button) {
  if (button.hasAttribute('data-chat-copy')) {
    void copyChatMessage(button, JSON.parse(button.parentElement.dataset.chatCopySource));
    return;
  }
  const menu = button.closest('[data-chat-message-menu]');
  if (!menu) return;
  if (button.hasAttribute('data-chat-menu-copy'))
    void navigator.clipboard.writeText(JSON.parse(menu.dataset.chatSource));
  menu.hidePopover();
}

function canOpenMessageMenu(target) {
  const interactive = 'a, input, select, textarea, label, summary, [contenteditable], [role="button"]';
  return !target.closest(interactive) && window.getSelection().isCollapsed;
}

document.addEventListener('click', (event) => {
  const message = event.target.closest('.discuss-message');
  if (!message) return;
  const button = event.target.closest('button');
  if (button) return activateMessageButton(button);
  if (canOpenMessageMenu(event.target)) openMessageMenu(message);
});

document.addEventListener('keydown', (event) => {
  if (event.target.matches('.discuss-message[tabindex="0"]') && ['Enter', ' '].includes(event.key)) {
    event.preventDefault();
    openMessageMenu(event.target);
  }
});

function chatDayLabel(day, date, today, yesterday) {
  if (day === today) return 'Today';
  if (day === yesterday) return 'Yesterday';
  return chatDateFormat.format(date);
}

window.createChatMessageRenderer = () => {
  const now = new Date();
  const today = now.toDateString();
  now.setDate(now.getDate() - 1);
  const yesterday = now.toDateString();
  let previousDay;
  return (message) => {
    const date = new Date(message.at ?? NaN);
    if (Number.isNaN(date.getTime())) return chatMessageMarkup(message, '');
    const day = date.toDateString();
    const divider =
      day === previousDay
        ? ''
        : `<div data-chat-day-divider>${window.timeyEscapeHTML(chatDayLabel(day, date, today, yesterday))}</div>`;
    previousDay = day;
    return divider + chatMessageMarkup(message, chatTimeMarkup(date));
  };
};

window.createSkillComposer = function createSkillComposer(form, draft, load) {
  const selector = document.createElement('div');
  selector.className = 'skill-selector';
  selector.setAttribute('role', 'listbox');
  selector.hidden = true;
  let anchor = draft;
  while (anchor.parentElement !== form) anchor = anchor.parentElement;
  form.insertBefore(selector, anchor);
  const knownNames = new Set();
  let options = [],
    loaded = null,
    query = '',
    start = 0,
    active = 0,
    generation = 0;
  const commands = () => new Set(Array.from(draft.value.matchAll(/(?:^|\s)\/(\S+)/g), ([, name]) => name));
  const skills = () => [...commands()].filter((name) => knownNames.has(name));
  const matches = () =>
    options.filter((skill) =>
      `${skill.name} ${skill.description}`.toLocaleLowerCase().includes(query.toLocaleLowerCase())
    );
  function close() {
    generation++;
    selector.hidden = true;
    selector.replaceChildren();
  }
  function show() {
    if (!matches().length) {
      close();
      return;
    }
    const found = matches();
    active = Math.min(active, found.length - 1);
    selector.replaceChildren();
    found.forEach((skill, index) => {
      const option = document.createElement('button');
      option.type = 'button';
      option.className = 'skill-option';
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(index === active));
      const icon = document.createElement('span');
      icon.className = 'skill-option-icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = skill.icon || '✦';
      const details = document.createElement('span');
      details.className = 'skill-option-details';
      const name = document.createElement('strong');
      name.textContent = skill.name;
      const description = document.createElement('span');
      description.textContent = skill.description;
      const source = document.createElement('small');
      source.textContent = skill.source;
      details.append(name, description);
      option.append(icon, details, source);
      option.addEventListener('click', (event) => {
        if (event.isTrusted) choose(skill);
      });
      selector.append(option);
    });
    selector.hidden = false;
  }
  function choose(skill) {
    const selected = skills();
    if (selected.length >= 8 && !selected.includes(skill.name)) return;
    const suffix = draft.value.slice(draft.selectionEnd);
    const end = draft.selectionEnd + suffix.match(/^[^\s]*/)[0].length;
    const space = /\s/.test(draft.value.charAt(end)) ? '' : ' ';
    draft.setRangeText(`/${skill.name}${space}`, start, end, 'end');
    draft.focus();
    draft.dispatchEvent(new Event('input', { bubbles: true }));
    close();
  }
  async function querySkills(value, slashStart) {
    const request = ++generation;
    query = value;
    start = slashStart;
    loaded ||= Promise.resolve().then(load);
    try {
      const result = await loaded;
      if (request !== generation) return;
      options = result.skills || result;
      for (const { name } of options) knownNames.add(name);
    } catch (error) {
      if (request !== generation) return;
      loaded = null;
      selector.replaceChildren();
      const message = document.createElement('p');
      message.textContent = `Skills could not load: ${error.message}`;
      selector.append(message);
      selector.hidden = false;
      return;
    }
    active = 0;
    show();
  }
  draft.addEventListener('input', () => {
    const before = draft.value.slice(0, draft.selectionStart);
    const match = /(?:^|\s)\/([^\s/]*)$/.exec(before);
    if (!match) return close();
    const slash = before.lastIndexOf('/');
    void querySkills(match[1], slash);
  });
  draft.addEventListener('keydown', (event) => {
    if (selector.hidden) return;
    const count = matches().length;
    if (event.key === 'ArrowDown' && count) {
      event.preventDefault();
      active = (active + 1) % count;
      show();
    } else if (event.key === 'ArrowUp' && count) {
      event.preventDefault();
      active = (active + count - 1) % count;
      show();
    } else if (['Enter', 'Tab'].includes(event.key) && !event.shiftKey && !event.isComposing && count) {
      event.preventDefault();
      choose(matches()[active]);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  });
  return {
    isOpen: () => !selector.hidden,
    refresh: () => {
      loaded = null;
      options = [];
      close();
    },
    skills,
    reset: close,
    restore: (names) => {
      const existing = commands();
      for (const name of names) knownNames.add(name);
      const missing = [...new Set(names)].filter((name) => !existing.has(name));
      if (missing.length) {
        const space = /\S/.test(draft.value.slice(-1)) ? ' ' : '';
        draft.value += space + missing.map((name) => `/${name}`).join(' ');
      }
      close();
    },
  };
};

function bindIssueChatDivider(handle) {
  const panel = handle.parentElement;
  const main = panel.parentElement;
  let drag;

  function resize(height, bottom) {
    const limit = main.clientHeight;
    const size = Math.min(limit, Math.max(Math.min(128, limit), height));
    panel.style.setProperty('--issue-chat-height', size + 'px');
    main.scrollTop += panel.getBoundingClientRect().bottom - bottom;
  }

  new ResizeObserver(() => {
    if (panel.clientHeight && main.clientHeight)
      handle.setAttribute('aria-valuenow', Math.round((100 * panel.offsetHeight) / main.clientHeight));
  }).observe(panel);

  handle.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    const bounds = panel.getBoundingClientRect();
    drag = { y: event.clientY, height: bounds.height, bottom: bounds.bottom };
    handle.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  handle.addEventListener('pointermove', (event) => {
    if (drag && handle.hasPointerCapture(event.pointerId)) resize(drag.height + drag.y - event.clientY, drag.bottom);
  });
  handle.addEventListener('lostpointercapture', () => {
    drag = null;
  });
  handle.addEventListener('keydown', (event) => {
    const delta = { ArrowUp: 24, ArrowDown: -24 }[event.key];
    if (!delta) return;
    event.preventDefault();
    const bounds = panel.getBoundingClientRect();
    resize(bounds.height + delta, bounds.bottom);
  });
}

const issueChatDivider = document.getElementById('issue-chat-divider');
if (issueChatDivider) bindIssueChatDivider(issueChatDivider);
