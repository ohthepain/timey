import { BeatSource } from '~/types/BarSource';
import { ParseBeatSource, ParseBeatString } from '~/lib/ParseBeat';
import { useState, useEffect } from 'react';
import { createFileRoute } from '@tanstack/react-router';
import { ScoreView } from '~/components/ScoreView';
import { Transport } from '~/components/Transport';
import { Beat } from '~/types/Beat';
import { getBeatByNameServerFn } from '~/services/beatService';
import { PracticeFeedback } from '~/components/PracticeFeedback';
import { beatPlayer } from '~/lib/BeatPlayer';
import { BeatRecorder } from '~/lib/BeatRecorder';
import { useLoadedResource } from '~/hooks/useLoadedResource';
import MetronomeMidiSettings from '~/components/DeviceSelector/MetronomeMidiSettings';

export const Route = createFileRoute('/sequence/')({
  component: SequenceIndexComponent,
});

function SequenceIndexComponent() {
  const {
    data: saved,
    loading,
    error,
  } = useLoadedResource(async () => {
    const raw = await getBeatByNameServerFn({ data: { name: 'Basic Beat2' } });
    return raw ? new Beat(raw) : null;
  }, null);
  const [local, setLocal] = useState<Beat | null>(null);
  const beat = local ?? saved;
  useEffect(() => {
    if (!beat) return;
    beatPlayer.setBeat(beat);
    BeatRecorder.getInstance().setBeat(beat);
  }, [beat]);
  return (
    <main className="sequence-page">
      <h1 className="page-title">Sequence</h1>
      <div className="panel sequence-panel">
        {beat ? (
          <>
            <div className="sequence-controls">
              <div className="beat-heading">
                <h2 className="beat-name">{beat.name}</h2>
                <Transport localOnly={!!local} />
              </div>
              {local && <p>Local practice · Recordings won’t be saved.</p>}
            </div>
            <PracticeFeedback />
            <div id="scoreview" className="notation mt-6">
              <ScoreView beat={beat} />
            </div>
          </>
        ) : (
          <SequenceStart loading={loading} error={error} start={() => setLocal(localBeat())} />
        )}
      </div>
      <details className="panel">
        <summary>Metronome settings</summary>
        <MetronomeMidiSettings />
      </details>
    </main>
  );
}

function SequenceStart({ loading, error, start }: { loading: boolean; error: string | null; start: () => void }) {
  const unavailable = error ? 'Unable to load your sequence.' : 'Basic Beat2 is unavailable.';
  return (
    <>
      <p>{loading ? 'Loading sequence…' : unavailable}</p>
      <button className="btn-create local-start" onClick={start}>
        Practise a local beat
      </button>
    </>
  );
}
function localBeat() {
  const source = new BeatSource([
    { kick: 'k,,,,k,,,', hihat: 'h,h,h,h,h,h,h,h', snare: ',,s,,,,s,', accent: 'a,,a,,a,,a,' },
  ]);
  const { beatNotes } = ParseBeatString(ParseBeatSource(source));
  return new Beat({ name: 'Eighth-note groove', beatNotes });
}
