import { useEffect, useState } from 'react';
import { FiPause, FiPlay, FiRotateCcw } from 'react-icons/fi';
import { MeterFace } from './MeterFace';

const examples = [-12, -8, 3, 7, 5, 0, -5, -14, -6, -2, 6, 11, 8, 2, 0, -4];
function useExample() {
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [start, setStart] = useState<number | null>(null);
  const [hit, setHit] = useState<number | null>(null);
  useEffect(() => {
    setPaused(window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }, []);
  useEffect(() => {
    if (paused || start !== null) return;
    const timer = setInterval(() => setIndex((i) => (i + 1) % examples.length), 750);
    return () => clearInterval(timer);
  }, [paused, start]);
  function tap() {
    if (start === null) {
      setStart(performance.now());
      setHit(null);
      return;
    }
    const elapsed = performance.now() - start;
    setHit(Math.round(elapsed - Math.round(elapsed / 1000) * 1000));
  }
  return {
    value: start === null ? examples[index] : hit,
    playing: start !== null,
    paused,
    tap,
    reset: () => setStart(null),
    toggle: () => setPaused(!paused),
  };
}

function TapButton({ playing, tap }: { playing: boolean; tap: () => void }) {
  if (!playing)
    return (
      <button className="tap" onClick={tap}>
        Try tapping
      </button>
    );
  return (
    <button
      className="tap"
      onPointerDown={(event) => {
        if (event.button === 0) tap();
      }}
      onKeyDown={(event) => {
        if (![' ', 'Enter'].includes(event.key)) return;
        event.preventDefault();
        if (!event.repeat) tap();
      }}
      onClick={(event) => {
        if (event.detail === 0) tap();
      }}
    >
      <i className="flash" />
      Tap here
    </button>
  );
}

export function TimingDemo() {
  const { value, playing, paused, tap, reset, toggle } = useExample();
  const control = paused ? (
    <>
      <FiPlay />
      Play demo
    </>
  ) : (
    <>
      <FiPause />
      Pause demo
    </>
  );
  return (
    <section className="instrument" aria-label="Timing meter">
      <div className="meter-bar">
        <h2>Timing meter</h2>
        <span className="mode">
          <i />
          {playing ? 'Tap · 60 BPM' : 'Demo'}
        </span>
      </div>
      <MeterFace value={value} limit={demoLimit(value)} placeholder="Tap on the flash" />
      <div className="meter-buttons">
        {playing ? (
          <button onClick={reset}>
            <FiRotateCcw />
            Back to demo
          </button>
        ) : (
          <button onClick={toggle}>{control}</button>
        )}
        <TapButton playing={playing} tap={tap} />
      </div>
    </section>
  );
}
function demoLimit(value: number | null) {
  return Math.max(20, Math.ceil(Math.abs(value ?? 0) / 20) * 20);
}
