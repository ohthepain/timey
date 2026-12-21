import { createContext } from 'react';
export const designs = ['Studio', 'Analogue', 'Precision', 'Industrial', 'Steampunk'] as const;
export type Design = (typeof designs)[number];

export const DesignContext = createContext<Design>('Studio');
export const modes = ['Dark', 'Light'] as const;
type Mode = (typeof modes)[number];
export type DesignPreferences = {
  design: Design;
  choose: (value: Design) => void;
  mode: Mode;
  setMode: (value: Mode) => void;
};
