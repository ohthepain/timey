import { useEffect, useRef, useState } from 'react';

interface Recognition {
  interimResults?: boolean;
  continuous?: boolean;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onend: (() => void) | null;
}
type SpeechWindow = Window & {
  SpeechRecognition?: new () => Recognition;
  webkitSpeechRecognition?: new () => Recognition;
};
export function useProjectDictation(
  shortcut: string,
  onText: (words: string, send: boolean) => void,
  onInterim?: (text: string) => void
) {
  const api = (window as SpeechWindow).SpeechRecognition || (window as SpeechWindow).webkitSpeechRecognition;
  const recognition = useRef<Recognition | null>(null);
  const callback = useRef(onText);
  callback.current = onText;
  const [recording, setRecording] = useState(false);
  function start() {
    if (!api || recognition.current) return;
    const session = new api();
    recognition.current = session;
    if (onInterim) {
      session.interimResults = true;
      session.continuous = true;
    }
    let text = '';
    session.onresult = (event) => {
      text = Array.from(event.results, (r) => r[0]?.transcript || '')
        .join(' ')
        .trim();
      onInterim?.(text);
    };
    session.onend = () => {
      if (recognition.current !== session) return;
      const go = /(?:^|\s)go[.!?]?$/i;
      if (onInterim) callback.current(text, false);
      else callback.current(text.replace(go, '').trim(), go.test(text));
      recognition.current = null;
      setRecording(false);
    };
    session.start();
    setRecording(true);
  }
  const stop = () => recognition.current?.stop();
  useEffect(() => {
    const parts = shortcut.toLowerCase().split('+'),
      key = parts.at(-1);
    const match = (e: KeyboardEvent) =>
      [key, 'key' + key, 'digit' + key].includes(e.code.toLowerCase()) || e.key.toLowerCase() === key;
    const down = (e: KeyboardEvent) => {
      const modifiers = { alt: e.altKey, shift: e.shiftKey, ctrl: e.ctrlKey, meta: e.metaKey };
      const matchesModifiers = Object.entries(modifiers).every(([name, pressed]) => parts.includes(name) === pressed);
      if (![shortcut, !e.repeat, match(e), matchesModifiers].every(Boolean)) return;
      e.preventDefault();
      start();
    };
    const up = (e: KeyboardEvent) => {
      if (match(e)) stop();
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    if (shortcut) window.addEventListener('blur', stop);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', stop);
      const session = recognition.current;
      if (session) {
        session.onend = null;
        session.onresult = null;
        session.abort();
      }
    };
  }, [api, shortcut]);
  return { supported: !!api, recording, start, stop };
}
