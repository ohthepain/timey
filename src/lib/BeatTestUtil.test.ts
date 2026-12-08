import { expect, it } from 'vite-plus/test';
import { checkBeatNoteFeedback, createTestBeat, type BeatTestEvents } from './BeatTestUtil';
import { BeatNoteFeedback, PerformanceFeedback } from './PerformanceFeedback';
import { BeatNote } from '~/types/BeatNote';

const beat = createTestBeat();

it('accepts matched timing, missed notes, and extra hits that were left unmatched', () => {
  const expected: BeatTestEvents = {
    playedNotes: [
      { noteString: 'kick', microtiming: 5 },
      { noteString: 'snare', microtiming: -2 },
      { noteString: 'kick', microtiming: 0 },
    ],
    missedNotes: [{ index: 3 }],
    extraNotes: [{ index: 1, microtiming: 10, actualTime: 1250, noteString: 'hihat' }],
  };
  const played = expected.playedNotes.map(
    ({ noteString, microtiming }, index) =>
      new BeatNoteFeedback({
        beat,
        index,
        beatNote: beat.beatNotes[index],
        performanceNote: new BeatNote({ ...beat.beatNotes[index], noteString, microtiming }),
        timingDifferenceMs: microtiming,
        velocityDifference: 0,
      })
  );
  const missed = new BeatNoteFeedback({ beat, index: 3, beatNote: beat.beatNotes[3], missedNotes: ['snare'] });
  const result = checkBeatNoteFeedback(beat, new PerformanceFeedback([...played, missed]), expected);

  expect(result).toEqual({ success: true, errors: [] });
});

it('reports missing, unexpected, and incorrectly matched notes together', () => {
  const expected: BeatTestEvents = {
    playedNotes: [
      { noteString: 'kick', microtiming: 0 },
      { noteString: 'snare', microtiming: 0 },
    ],
    missedNotes: [{ index: 1 }],
    extraNotes: [{ index: 0, microtiming: 1, actualTime: 1, noteString: 'kick' }],
  };
  const feedback = new PerformanceFeedback([
    new BeatNoteFeedback({
      beat,
      index: 0,
      beatNote: beat.beatNotes[0],
      performanceNote: new BeatNote({ ...beat.beatNotes[0], noteString: 'kick', microtiming: 1 }),
      timingDifferenceMs: 1,
      velocityDifference: 0,
    }),
    new BeatNoteFeedback({ beat, index: 2, beatNote: beat.beatNotes[2], missedNotes: ['snare'] }),
  ]);
  expect(checkBeatNoteFeedback(beat, feedback, expected)).toEqual({
    success: false,
    errors: [
      'Expected played note not found: kick with microtiming 0ms',
      'Expected played note not found: snare with microtiming 0ms',
      'Expected missed note not found for beat index 1',
      'Extra note incorrectly matched: kick at index 0',
      'Unexpected played note in feedback: kick at index 0',
      'Unexpected missed note in feedback at index 2',
    ],
  });
});

it('accepts fractional timing inside the tolerance for the same note', () => {
  const performanceNote = new BeatNote({ ...beat.beatNotes[0], noteString: 'hihat', microtiming: 0.5 });
  const hit = new BeatNoteFeedback({ beat, index: 0, beatNote: beat.beatNotes[0], performanceNote });
  const expected: BeatTestEvents = {
    playedNotes: [{ noteString: 'hihat', microtiming: 0 }],
    missedNotes: [],
    extraNotes: [],
  };

  expect(checkBeatNoteFeedback(beat, new PerformanceFeedback([hit]), expected)).toEqual({ success: true, errors: [] });
});
