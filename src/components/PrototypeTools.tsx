import { useEffect, useRef, useState, type RefObject } from 'react';
import { useProjectDictation } from './useProjectDictation';
import type { Attachment, ChatView } from './useProjectChatBridge';

type Fields = Record<string, number | string>;
type Changes = Record<string, Fields>;
type Item = { x: number; y: number; width: number; height: number; text: string; color: string; background: string };
type Step = { action: string; at: number; items: Item[]; width: number; height: number };
type Point = { label: string; path: string; index: number };
export type ToolActions = {
  commit: (id: string, edits: Changes) => void;
  append: (words: string, file?: Attachment) => void;
};

function Replay({ steps }: { steps: Step[] }) {
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const step = steps[index] || steps[0];
  useEffect(() => {
    if (!playing) return;
    const next = steps[index + 1];
    const timer = setTimeout(
      () => {
        if (next) setIndex(index + 1);
        else setPlaying(false);
      },
      next ? Math.max(120, next.at - step.at) : 300
    );
    return () => clearTimeout(timer);
  }, [index, playing, steps, step]);
  return (
    <>
      <button
        onClick={() => {
          setIndex(0);
          setPlaying(true);
        }}
      >
        Replay
      </button>
      <button onClick={() => setPlaying(false)}>Pause</button>
      <input
        type="range"
        min={0}
        max={steps.length - 1}
        aria-label="Replay step"
        value={index}
        onChange={(e) => setIndex(+e.target.value)}
      />
      <output>{step.action}</output>
      <svg
        aria-label="Replay frame"
        style={{ background: 'white', width: '100%', height: 120 }}
        viewBox={`0 0 ${step.width} ${step.height}`}
      >
        {step.items.map((item, i) => (
          <g key={i}>
            <rect x={item.x} y={item.y} width={item.width} height={item.height} fill={item.background} />
            <text x={item.x} y={item.y + 16} fill={item.color}>
              {item.text}
            </text>
          </g>
        ))}
      </svg>
    </>
  );
}
function Clip({ steps, attach }: { steps: Step[]; attach: (file: Attachment) => void }) {
  const [start, setStart] = useState(1),
    [end, setEnd] = useState(steps.length),
    [mask, setMask] = useState('');
  const trimmed = steps.slice(start - 1, end);
  const redact = (text: string) => (mask ? text.split(mask).join('████') : text);
  const clip = trimmed.map((step) => ({
    ...step,
    at: step.at - trimmed[0].at,
    action: redact(step.action),
    items: step.items.map((item) => ({ ...item, text: redact(item.text) })),
  }));
  function save() {
    const bytes = new TextEncoder().encode(JSON.stringify(clip));
    attach({
      name: 'interaction.json',
      mime: 'application/json',
      data: btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join('')),
    });
  }
  return (
    <fieldset>
      <legend>Recorded interaction · {steps.length} steps</legend>
      <label>
        First step <input type="number" min={1} max={end} value={start} onChange={(e) => setStart(+e.target.value)} />
      </label>
      <label>
        Last step{' '}
        <input type="number" min={start} max={steps.length} value={end} onChange={(e) => setEnd(+e.target.value)} />
      </label>
      <label>
        Mask text <input value={mask} onChange={(e) => setMask(e.target.value)} />
      </label>
      {clip.length > 0 && start >= 1 && end <= steps.length && (
        <>
          <Replay key={start + '-' + end} steps={clip} />
          <button onClick={save}>Attach edited recording</button>
        </>
      )}
    </fieldset>
  );
}

function annotated(text: string, points: Point[]) {
  const words = text.trim().split(/\s+/);
  const refs = points.map(({ index, label, path }, i) => {
    const at = Math.min(words.length - 1, Math.max(0, index - 1));
    words[at] += ' [' + (i + 1) + ']';
    return '[' + (i + 1) + '] ' + label + ' · ' + path;
  });
  return [words.join(' '), ...refs].join('\n');
}
type Mode = 'browse' | 'edit' | 'record' | 'point';
type Props = ToolActions & { id: string; frame: RefObject<HTMLIFrameElement | null> };
function useTools({ frame }: Props) {
  const [mode, setMode] = useState<Mode>('browse');
  const [fields, setFields] = useState<Fields>();
  const [changes, setChanges] = useState<Changes>();
  const [steps, setSteps] = useState<Step[]>([]);
  const [text, setText] = useState('');
  const wordCount = useRef(0);
  function updateTranscript(words: string) {
    wordCount.current = words.match(/\S+/g)?.length ?? 0;
    setText(words);
  }
  const [points, setPoints] = useState<Point[]>([]);
  function post(payload: object) {
    frame.current?.contentWindow?.postMessage(payload, '*');
  }
  function changeMode(next: Mode) {
    post({ type: 'preview-mode', mode: next });
    setMode(next);
  }
  const mic = useProjectDictation(
    '',
    (words) => {
      setText(words);
      changeMode('browse');
    },
    updateTranscript
  );
  useEffect(() => {
    function receive(event: MessageEvent) {
      if (event.source !== frame.current?.contentWindow) return;
      const { type, fields, edits, step, path, label } = event.data;
      const handlers = new Map<string, () => void>([
        ['edit-selection', () => setFields(fields)],
        ['preview-edits', () => setChanges(edits)],
        ['preview-step', () => setSteps((old) => (old.length >= 200 ? old : [...old, step]))],
        ['preview-point', () => setPoints((old) => [...old, { path, label, index: wordCount.current }])],
      ]);
      handlers.get(type)?.();
    }
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [frame]);
  function patch(key: string, value: string) {
    const update = { [key]: key === 'text' ? value : Number(value) };
    setFields({ ...fields, ...update });
    post({ type: 'preview-patch', patch: { x: fields?.x, y: fields?.y, ...update } });
  }
  function dictate() {
    updateTranscript('');
    setPoints([]);
    mic.start();
    changeMode('point');
  }
  return {
    mode,
    changeMode,
    fields,
    changes,
    patch,
    steps,
    hasClip: mode !== 'record' && steps.length > 0,
    record: () => {
      setSteps([]);
      changeMode('record');
    },
    mic,
    dictate,
    transcript: annotated(text, points),
  };
}
function EditControls({
  fields,
  patch,
  changeMode,
}: Pick<ReturnType<typeof useTools>, 'fields' | 'patch' | 'changeMode'>) {
  return (
    <>
      <button onClick={() => changeMode('browse')}>Interact</button>
      <span>Click an element or drag to move it</span>
      {Object.entries(fields || {})
        .filter(([, v]) => v !== undefined)
        .map(([key, value]) => (
          <label key={key}>
            {key}{' '}
            <input
              style={{ width: key === 'text' ? 180 : 74 }}
              type={key === 'text' ? 'text' : 'number'}
              value={value}
              onChange={(e) => patch(key, e.target.value)}
            />
          </label>
        ))}
    </>
  );
}
function Transcript({
  transcript,
  recording,
  append,
}: {
  transcript: string;
  recording: boolean;
  append: ToolActions['append'];
}) {
  if (recording)
    return (
      <pre aria-live="polite" style={{ whiteSpace: 'pre-wrap', height: '6em', overflow: 'auto', margin: 0 }}>
        {transcript || 'Listening…'}
      </pre>
    );
  if (!transcript) return null;
  return (
    <>
      <pre style={{ whiteSpace: 'pre-wrap' }}>{transcript}</pre>
      <button onClick={() => append(transcript)}>Add references to draft</button>
    </>
  );
}
export function PrototypeTools(props: Props) {
  const { mode, changeMode, fields, changes, patch, steps, hasClip, record, mic, dictate, transcript } =
    useTools(props);
  return (
    <section style={{ maxHeight: '45%', overflow: 'auto' }}>
      <div className="chat-tools">
        {
          {
            browse: (
              <>
                <button onClick={() => changeMode('edit')}>Edit elements</button>
                <button onClick={record}>Record interaction</button>
                <button disabled={!mic.supported} onClick={dictate}>
                  Dictate and point
                </button>
              </>
            ),
            point: <button onClick={mic.stop}>Finish dictation</button>,
            record: <button onClick={() => changeMode('browse')}>Stop recording ({steps.length}/200)</button>,
            edit: <EditControls fields={fields} patch={patch} changeMode={changeMode} />,
          }[mode]
        }
        {changes && <button onClick={() => props.commit(props.id, changes)}>Save new version</button>}
      </div>
      <Transcript transcript={transcript} recording={mic.recording} append={props.append} />
      {hasClip && <Clip steps={steps} attach={(file) => props.append('', file)} />}
    </section>
  );
}

export function SpeakReply({ messages }: { messages: ChatView['messages'] }) {
  const { text = '' } = messages.filter((item) => item.role === 'assistant').at(-1) ?? {};
  const speech = window.speechSynthesis;
  const [playing, setPlaying] = useState(false);
  useEffect(
    () => () => {
      if (playing) speech.cancel();
    },
    [playing, speech]
  );
  if (![text, speech].every(Boolean)) return null;
  function speak() {
    if (playing) {
      setPlaying(false);
      return;
    }
    const reply = new SpeechSynthesisUtterance(text);
    reply.onend = reply.onerror = () => setPlaying(false);
    speech.speak(reply);
    setPlaying(true);
  }
  return <button onClick={speak}>{playing ? 'Interrupt reply' : 'Speak latest reply'}</button>;
}
