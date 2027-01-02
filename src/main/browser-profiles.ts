import { join } from 'node:path';

export type BrowserProfile = {
  id: string;
  label: string;
  partition: string;
  persistHistory: boolean;
  private: boolean;
};

export const BROWSER_PROFILES: BrowserProfile[] = [
  {
    id: 'default',
    label: 'Default',
    partition: 'persist:posse-browser-default',
    persistHistory: true,
    private: false,
  },
  {
    id: 'private',
    label: 'Private',
    partition: 'posse-browser-private',
    persistHistory: false,
    private: true,
  },
];

export function resolveBrowserProfile(id: string | undefined): BrowserProfile {
  return BROWSER_PROFILES.find((profile) => profile.id === id) ?? BROWSER_PROFILES[0];
}

export function historyFilePath(userDataDir: string, profileId: string): string | undefined {
  const profile = resolveBrowserProfile(profileId);
  if (!profile.persistHistory) return undefined;
  return join(userDataDir, `browser-history-${profile.id}.json`);
}
