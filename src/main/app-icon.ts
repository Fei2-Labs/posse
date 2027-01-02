import * as fs from 'fs';
import * as path from 'path';

export type AppIconEnvironment = {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  resourcesPath: string;
  appPath: string;
  dirname: string;
};

/**
 * Candidate icon paths, highest priority first.
 *
 * Packaged builds must read the icon from `extraResources` (process.resourcesPath):
 * electron-builder's `files` list only packs dist/, mobile/client/ and node_modules/,
 * so the repo's `build/` directory is not inside app.asar. Windows prefers the
 * multi-size .ico for the tray and window icon; macOS/Linux use the .png.
 */
export function getAppIconCandidatePaths(env: AppIconEnvironment): string[] {
  const isWindows = env.platform === 'win32';
  const candidates: string[] = [];
  if (env.isPackaged && env.resourcesPath) {
    if (isWindows) candidates.push(path.join(env.resourcesPath, 'icon.ico'));
    candidates.push(path.join(env.resourcesPath, 'icon.png'));
  }
  // Dev runs (and a fallback for unpackaged builds) read the repo's build/ dir.
  if (isWindows) {
    candidates.push(path.join(env.appPath, 'build', 'icon.ico'));
    candidates.push(path.join(env.dirname, '..', '..', 'build', 'icon.ico'));
  }
  candidates.push(path.join(env.appPath, 'build', 'icon.png'));
  candidates.push(path.join(env.dirname, '..', '..', 'build', 'icon.png'));
  if (env.platform === 'darwin') {
    candidates.push(path.join(env.appPath, 'build', 'icon.icns'));
    candidates.push(path.join(env.dirname, '..', '..', 'build', 'icon.icns'));
  }
  return [...new Set(candidates)];
}

/** First candidate that exists on disk, or undefined when none do. */
export function resolveAppIconPath(
  candidates: string[],
  exists: (candidate: string) => boolean,
): string | undefined {
  for (const candidate of candidates) {
    try {
      if (exists(candidate)) return candidate;
    } catch {
      /* try the next candidate */
    }
  }
  return undefined;
}

export function isIcoIconPath(iconPath: string | undefined): boolean {
  return Boolean(iconPath && iconPath.toLowerCase().endsWith('.ico'));
}

/**
 * A Windows .ico already carries multiple sizes (16/24/32/48/...); pass it to
 * Tray unchanged so Windows picks the size that matches the display scale.
 * PNG sources are resized to the 16x16 tray slot.
 */
export function shouldResizeTrayIcon(platform: NodeJS.Platform, iconPath: string | undefined): boolean {
  return !(platform === 'win32' && isIcoIconPath(iconPath));
}
