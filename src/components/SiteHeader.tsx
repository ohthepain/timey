import { Link } from '@tanstack/react-router';
import { FiSun, FiMoon, FiChevronDown, FiSliders, FiLayers } from 'react-icons/fi';
import { type ReactNode } from 'react';
import { LoginButton } from './auth/LoginButton';

import { UserMenu } from './auth/UserMenu';

import type { DesignPreferences } from './design';
import { designs, modes } from './design';
export function SiteHeader({ design, choose, mode, setMode, children }: DesignPreferences & { children: ReactNode }) {
  return (
    <header className="home-bar">
      <Link to="/" className="wordmark" aria-label="themethod.live">
        <img src="/meter.svg" width="34" height="34" alt="" />
        <span>
          themethod<span className="brand-end">.live</span>
        </span>
      </Link>
      <nav className="home-nav" aria-label="Main">
        <Link to="/methods">Exercises</Link>
        <Link to="/sequence">Sequence</Link>
        <Link to="/users">Users</Link>
      </nav>
      <label className="design-picker">
        <FiLayers />
        <span>Design</span>
        <select
          aria-label="Site design"
          value={design}
          onChange={(event) => {
            const selected = designs.find((name) => name === event.target.value);
            if (selected) choose(selected);
          }}
        >
          {designs.map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
        <FiChevronDown />
      </label>
      <div className="mode-switch" role="group" aria-label="Colour mode">
        {modes.map((name) => (
          <button
            key={name}
            type="button"
            title={name + ' mode'}
            aria-label={name + ' mode'}
            aria-pressed={mode === name}
            onClick={() => setMode(name)}
          >
            {name === 'Light' ? <FiSun /> : <FiMoon />}
          </button>
        ))}
      </div>
      <button
        className="home-tools"
        title="Practice settings"
        aria-label="Practice settings"
        popoverTarget="practice-tools"
      >
        <FiSliders />
      </button>
      <div popover="auto" id="practice-tools" className="practice-tools controls rounded-xl shadow-xl p-4">
        <div className="flex flex-wrap gap-3 items-center">{children}</div>
      </div>
      <div className="home-account">
        <LoginButton>Sign in</LoginButton>
        <UserMenu />
      </div>
    </header>
  );
}
