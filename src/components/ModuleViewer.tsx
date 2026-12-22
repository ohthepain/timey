import { Module } from '~/types/Module';
import { BeatProgressView } from '~/services/userProgressServerService';
import { BeatViewer } from './BeatViewer';
import { useNavigationStore } from '~/state/NavigationStore';
import { BeatEditor } from './BeatEditor';
import { Link } from '@tanstack/react-router';

export interface ModuleProps {
  module: Module;
  beatProgress: BeatProgressView[];
  onCreated: () => void;
}

export const ModuleViewer = ({ module, beatProgress, onCreated }: ModuleProps) => {
  const userId = useNavigationStore((state) => state.practiceUserId);
  const canCreate = useNavigationStore((state) => state.isAdmin && state.practiceUserId === module.authorId);
  return (
    <div className="module-page">
      <div className="flex-1">
        <div className="module-header mb-4 text-center">
          {module.method && (
            <h2 className="font-medium text-gray-500 mb-1 text-xl">
              <Link to="/method/$id" params={{ id: module.method.id }} className="hover:underline">
                {module.method.title}
              </Link>
            </h2>
          )}
          <h1 data-screen-title="" className="page-title">
            {module.title}
          </h1>
        </div>
        <div className="mt-4">
          <ModuleBeats module={module} beatProgress={beatProgress} onCreated={onCreated} />
        </div>
      </div>
      {canCreate && (
        <>
          <hr className="my-8" />
          <section aria-label="New beat">
            <h2>New Beat</h2>
            <BeatEditor key={`${module.id}:${userId}`} beat={null} module={module} onSave={onCreated} />
          </section>
        </>
      )}
    </div>
  );
};

function ModuleBeats({ module, beatProgress, onCreated }: ModuleProps) {
  const userId = useNavigationStore((state) => state.practiceUserId);
  const beatProgressMap = new Map(beatProgress.map((progress) => [progress.beatId, progress]));

  // Sort beats by index
  const sortedBeats = module.beats ? [...module.beats].sort((a, b) => a.index - b.index) : [];

  if (!sortedBeats.length) return <p className="text-gray-500">No beats yet.</p>;
  return (
    <div className="space-y-4">
      {sortedBeats.map((beat) => (
        <BeatViewer
          key={`${beat.id}:${userId}`}
          beat={beat}
          module={module}
          beatProgress={beatProgressMap.get(beat.id!)}
          onSaved={onCreated}
        />
      ))}
    </div>
  );
}
