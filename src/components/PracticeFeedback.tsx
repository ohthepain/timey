import { useEffect, useState } from 'react';
import { TempoService } from '~/lib/TempoService';
import { BeatRecorder } from '~/lib/BeatRecorder';
import { BeatNoteFeedback } from '~/lib/PerformanceFeedback';
import { MeterFace } from './MeterFace';
import { Ladder } from './Ladder';

function feedbackGrade() {
  const last8 = BeatRecorder.getInstance().performanceFeedback.beatNoteFeedback.slice(-8);
  const maxError = Math.max(0, ...last8.map((feedback) => Math.abs(feedback.timingDifferenceMs ?? 0)));
  const grade = Math.max(1, Math.ceil(Math.log2(maxError / 2)));
  return Number.isFinite(grade) ? grade : 1;
}

export function PracticeFeedback() {
  const [hit, setHit] = useState<{ offset: number | null; grade: number }>({ offset: null, grade: 0 });
  useEffect(() => {
    const recorder = BeatRecorder.getInstance();
    const receive = (feedback: BeatNoteFeedback) => {
      if (feedback.timingDifferenceMs != null) setHit({ offset: feedback.timingDifferenceMs, grade: feedbackGrade() });
    };
    const tempo = TempoService.getInstance();
    const unsubscribe = tempo.subscribeTransportState(() => {
      if (tempo.isRecording) setHit({ offset: null, grade: 0 });
    });
    recorder.on('beatNoteFeedback', receive);
    return () => {
      unsubscribe();
      recorder.off('beatNoteFeedback', receive);
    };
  }, []);
  const limit = 2 ** (hit.grade + 1);
  return (
    <section className="instrument live-meter" aria-label="Live timing meter">
      <div className="meter-bar">
        <h2>Timing meter</h2>
        <span className="mode">
          <i />
          Live
        </span>
      </div>
      <MeterFace value={hit.offset} limit={limit} placeholder="Waiting for a hit" />
      <div className="grade-row">
        <span>Grade</span>
        <Ladder values={Array.from({ length: Math.max(5, hit.grade) }, (_, i) => i + 1)} currentValue={hit.grade} />
        <span>±{limit} ms</span>
      </div>
    </section>
  );
}
