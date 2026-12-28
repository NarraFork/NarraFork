/**
 * Writes the stored palette and wallpaper before React mounts.
 *
 * `main.tsx` cannot accept an HMR update, so any module it reaches reloads the whole
 * page when edited. A dynamic `import()` does not change that: Vite walks dynamic
 * importers too. This module accepts its own updates instead, which keeps the palette
 * and wallpaper modules off the entry's reload path.
 */

import { applyInitialBackground } from "./app-background";
import { applyInitialPalette } from "./palette-apply";

export function applyInitialAppearance(): void {
	applyInitialPalette();
	applyInitialBackground();
}

// Nothing to re-run: the bootstrap call has already happened, and the React hooks that
// use these modules re-apply the new version themselves.
if (import.meta.hot) import.meta.hot.accept();
