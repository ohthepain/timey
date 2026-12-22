import { HeadContent, Outlet, Scripts, createRootRoute, useRouterState } from '@tanstack/react-router';
import siteCss from '~/styles/home.css?url';
import workspaceCss from '~/styles/workspace.css?url';
import { PracticeSession } from '~/components/auth/PracticeSession';
import { DefaultCatchBoundary } from '~/components/DefaultCatchBoundary';
import { NotFound } from '~/components/NotFound';
import appCss from '~/styles/app.css?url';
import { seo } from '~/utils/seo';
import { DesignContext, designs, modes } from '~/components/design';
import { useEffect, useState } from 'react';
import MidiSelector from '~/components/DeviceSelector/MidiSelector';
import MetronomeMidiSettings from '~/components/DeviceSelector/MetronomeMidiSettings';
import { AppHeader } from '~/components/AppHeader';
import { useSession } from '~/server/auth-runtime/client';
import { useFactoryUrl } from '~/components/FactoryReturnLink';
import { TimeyProjectChat } from '~/components/TimeyProjectChat';
import { SettingsModal } from '~/components/SettingsModal';
import { useRestoreLastUrl } from '~/hooks/useRestoreLastUrl';

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      ...seo({
        title: 'themethod.live',
        description: `The groove trainer for drummers and musicians. Develop your internal sense of time and subdivision with real-time visual feedback as you play.`,
      }),
    ],
    links: [
      { rel: 'stylesheet', href: appCss },
      { rel: 'stylesheet', href: siteCss },
      { rel: 'stylesheet', href: workspaceCss },
      { rel: 'icon', type: 'image/svg+xml', href: '/meter.svg' },
      { rel: 'manifest', href: '/site.webmanifest' },
    ],
  }),
  errorComponent: (props) => (
    <>
      <RootComponent />
      <DefaultCatchBoundary {...props} />
    </>
  ),
  notFoundComponent: () => <NotFound />,
  component: RootComponent,
});

function RootComponent() {
  const accountFrame = useRouterState({ select: (state) => state.location.pathname === '/auth/factory-account' });
  const frameStyle = accountFrame ? { background: 'transparent', colorScheme: 'dark' } : undefined;
  return (
    <html style={frameStyle}>
      <head>
        <HeadContent />
      </head>
      <body style={frameStyle}>
        {accountFrame ? <Outlet /> : <TimeyApp />}
        <Scripts />
      </body>
    </html>
  );
}

function TimeyApp() {
  useRestoreLastUrl();
  const preferences = useSiteDesign();
  const isHome = useRouterState({ select: (state) => state.location.pathname === '/' });
  const [showMidiPopup, setShowMidiPopup] = useState(false);
  const [showMetronomeSettings, setShowMetronomeSettings] = useState(false);

  return (
    <DesignContext.Provider value={preferences.design}>
      <div data-design={preferences.design} data-mode={preferences.mode} className="home-site">
        <AppHeader
          preferences={preferences}
          onOpenMetronome={() => setShowMetronomeSettings(true)}
          onOpenMidi={() => setShowMidiPopup(true)}
        />
        <div className={isHome ? undefined : 'workspace controls'}>
          <Outlet />
        </div>
        <footer className="practice-account">
          <PracticeSession />
        </footer>
        <SettingsModal
          open={showMetronomeSettings}
          onClose={() => setShowMetronomeSettings(false)}
          overlayClassName="fixed inset-0 bg-black bg-opacity-30 flex items-center justify-center z-50"
          panelClassName="bg-white p-4 rounded shadow-lg relative"
        >
          <MetronomeMidiSettings />
        </SettingsModal>
        <SettingsModal open={showMidiPopup} onClose={() => setShowMidiPopup(false)} title="MIDI Settings">
          <MidiSelector />
        </SettingsModal>
      </div>
      <ProjectChat />
    </DesignContext.Provider>
  );
}

function ProjectChat() {
  const { data: session } = useSession();
  if (import.meta.env.VITE_FACTORY_ORIGIN) return <TimeyProjectChat />;
  return session ? <DiscoveredChat key={session.session.id} /> : null;
}

function DiscoveredChat() {
  const url = useFactoryUrl();
  return url ? <TimeyProjectChat origin={new URL(url).origin} /> : null;
}

function useSiteDesign() {
  const [design, choose] = usePreference('timey.meterDesign', designs);
  const [mode, setMode] = usePreference('timey.meterMode', modes);
  return { design, choose, mode, setMode };
}

function usePreference<T extends string>(key: string, choices: readonly T[]) {
  const [value, setValue] = useState<T>(choices[0]);
  useEffect(() => {
    try {
      const saved = localStorage.getItem(key);
      setValue(choices.find((option) => option === saved) ?? choices[0]);
    } catch {
      return;
    }
  }, [key, choices]);
  function choose(next: T) {
    setValue(next);
    try {
      localStorage.setItem(key, next);
    } catch {
      return;
    }
  }
  return [value, choose] as const;
}
