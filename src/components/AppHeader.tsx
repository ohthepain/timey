import { usePersistedStore } from '~/state/PersistedStore';
import { useNavigationStore } from '~/state/NavigationStore';

import { SiteHeader } from './SiteHeader';
import type { DesignPreferences } from './design';
type ToolsProps = {
  onOpenMetronome: () => void;
  onOpenMidi: () => void;
};

function PracticeTools({ onOpenMetronome, onOpenMidi }: ToolsProps) {
  const { enableAdmin, setAdmin, devMode, setDevMode, midiSlave, setMidiSlave } = usePersistedStore();
  const { isUsingExternalMidiClock } = useNavigationStore();

  return (
    <>
      <button aria-pressed={devMode} onClick={() => setDevMode(!devMode)} title="Toggle Dev Mode">
        Dev
      </button>
      <button aria-pressed={enableAdmin} onClick={() => setAdmin(!enableAdmin)} title="Toggle Admin Mode">
        Admin
      </button>
      <button aria-pressed={midiSlave} onClick={() => setMidiSlave(!midiSlave)} title="Toggle MIDI Slave Mode">
        {midiSlave ? 'Slave' : 'INT'}
      </button>
      <button
        className="text-amber-800 px-2 py-1 rounded hover:bg-amber-200 border-amber-700 border-2 rounded-e-md text-sm"
        popoverTarget="practice-tools"
        popoverTargetAction="hide"
        onClick={onOpenMetronome}
        title="Metronome Settings"
      >
        Metronome
      </button>
      <span className="clock-state">{isUsingExternalMidiClock ? 'External clock' : 'Internal clock'}</span>
      <button
        className="text-green-700 px-2 py-1 rounded hover:bg-green-200 border-green-600 border-2 rounded-e-md text-sm"
        popoverTarget="practice-tools"
        popoverTargetAction="hide"
        onClick={onOpenMidi}
        title="MIDI Settings"
      >
        MIDI
      </button>
    </>
  );
}
export function AppHeader({ preferences, ...tools }: ToolsProps & { preferences: DesignPreferences }) {
  return (
    <SiteHeader {...preferences}>
      <PracticeTools {...tools} />
    </SiteHeader>
  );
}
