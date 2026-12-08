// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeatRecorder } from './BeatRecorder';
import { createTestBeat } from './createTestBeat';
import { EventRecorderService } from './EventRecorderService';
import { midiService } from './MidiService';
import { TempoService } from './TempoService';

vi.mock('webmidi', () => ({ WebMidi: { time: 1000, outputs: [] } }));
vi.mock('~/lib/MidiService', async () => {
  const { EventEmitter } = await import('node:events');
  const emitter = new EventEmitter();
  return {
    midiService: Object.assign(emitter, {
      emitMidiNote: (note: number, velocity: number) => emitter.emit('midiNote', { note, velocity }),
    }),
  };
});
vi.mock('~/services/performanceService', () => ({
  fetchUserPerformancesForBeatServerFn: vi.fn(),
  savePerformanceServerFn: vi.fn(),
}));

let recorder: BeatRecorder;
let tempo: TempoService;

beforeEach(() => {
  tempo = TempoService.getInstance();
  tempo.startSimulatedIntervalTimerForTesting();
  tempo.bpm = 120;
  recorder = BeatRecorder.getInstance();
  recorder.setBeat(createTestBeat());
  tempo.record();
});

afterEach(() => {
  BeatRecorder.shutdown();
  TempoService.shutdown();
  EventRecorderService.shutdown();
});

it('loads a CSV performance, scores it, and backs up the original before saving', () => {
  const directory = mkdtempSync(join(tmpdir(), 'timey-beat-recorder-'));
  const filename = join(directory, 'practice.csv');
  const backup = join(directory, 'practice-prev.csv');
  const csv = [
    'timestamp,noteIndex,type,note,timing,velocity',
    '0,0,midi,kick,,100',
    '0,0,midi,hihat,,100',
    '250,0,timing,,250,',
  ].join('\n');

  try {
    writeFileSync(filename, csv);
    expect(existsSync(backup)).toBe(false);
    const events = EventRecorderService.getInstance();
    events.loadFromCsvFile(filename);
    recorder.replay();

    expect(recorder.performance.notes.map(({ noteString, microtiming }) => [noteString, microtiming])).toEqual([
      ['36', 0],
      ['42', 0],
    ]);
    expect(recorder.performanceFeedback.beatNoteFeedback.map(({ index, missedNotes }) => [index, missedNotes])).toEqual(
      [
        [0, undefined],
        [0, undefined],
      ]
    );
    events.saveToCsv(filename, true);
    expect(readFileSync(filename, 'utf8')).toBe(events.toCsv());
    expect(readFileSync(backup, 'utf8')).toBe(csv);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('advances once when a repeated hit belongs to the next position', () => {
  midiService.emitMidiNote(36, 100);
  expect(recorder.performanceFeedback.beatNoteFeedback.map(({ index }) => index)).toEqual([0]);

  midiService.emitMidiNote(42, 100);
  midiService.emitMidiNote(42, 100);
  midiService.emitMidiNote(42, 100);

  expect(recorder.performance.notes.map(({ noteString }) => noteString)).toEqual(['36', '42', '42', '42']);
  expect(recorder.performanceFeedback.beatNoteFeedback.map(({ index, missedNotes }) => [index, missedNotes])).toEqual([
    [0, undefined],
    [0, undefined],
    [1, undefined],
  ]);
});

it('scores every hit in an on-time bar and wraps to the first position', () => {
  const bar = [[36, 42], [42], [38, 42], [42], [36, 42], [42], [38, 42], [42]];
  for (const notes of bar) {
    for (const note of notes) midiService.emitMidiNote(note, 100);
    tempo.simulateInterval(250);
  }
  midiService.emitMidiNote(36, 100);

  expect(recorder.performance.notes.map(({ noteString, microtiming }) => [noteString, microtiming])).toEqual(
    [...bar.flat(), 36].map((note) => [String(note), 0])
  );
  expect(recorder.performanceFeedback.beatNoteFeedback.map(({ index, missedNotes }) => [index, missedNotes])).toEqual(
    [...bar.flatMap((notes, index) => notes.map(() => index)), 0].map((index) => [index, undefined])
  );
});

it('reports a missed kick when the first position closes with only a hi-hat', () => {
  midiService.emitMidiNote(42, 100);
  tempo.simulateInterval(250);

  expect(recorder.performance.notes.map(({ noteString, microtiming }) => [noteString, microtiming])).toEqual([
    ['42', 0],
  ]);
  expect(recorder.performanceFeedback.beatNoteFeedback.map(({ index, missedNotes }) => [index, missedNotes])).toEqual([
    [0, undefined],
    [0, ['kick']],
  ]);
});

it('preserves an unmatched snare in the recording without scoring it as a hit', () => {
  midiService.emitMidiNote(42, 100);
  midiService.emitMidiNote(38, 90);
  tempo.simulateInterval(250);
  midiService.emitMidiNote(42, 100);

  expect(recorder.performance.notes.map(({ noteString }) => noteString)).toEqual(['42', '38', '42']);
  expect(recorder.performanceFeedback.beatNoteFeedback.map(({ index, missedNotes }) => [index, missedNotes])).toEqual([
    [0, undefined],
    [0, ['kick']],
    [1, undefined],
  ]);
  expect(EventRecorderService.getInstance().toCsv()).toContain('0,0,extra,snare,,');
});

it('scores the first hit immediately with its recorded velocity', () => {
  midiService.emitMidiNote(36, 78);

  expect(recorder.performance.notes).toMatchObject([{ noteString: '36', microtiming: 0, velocity: 78 }]);
  expect(recorder.performanceFeedback.beatNoteFeedback).toMatchObject([{ index: 0, timingDifferenceMs: 0 }]);
});

it('refuses replay when the recorder has no selected beat', () => {
  BeatRecorder.shutdown();
  const fresh = BeatRecorder.getInstance();

  expect(() => fresh.replay()).toThrow('Select a beat before replaying.');
});
