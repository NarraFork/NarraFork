import { ANTIGRAVITY_PROVIDER, type AntigravityThoughtLevel } from "@shared/antigravity";
import type { ProxyOverride } from "../../settings/types";

export const AGY_PROVIDER_PREFIX = ANTIGRAVITY_PROVIDER;

export type AgyThoughtLevel = AntigravityThoughtLevel;

export interface AgyProviderSettings {
	/** Disable the built-in Antigravity provider without clearing saved config or accounts. */
	disabled?: boolean;
	/** Optional explicit absolute path to the `agy` executable; blank auto-detects. */
	executablePath?: string;
	/** Bare default model ID (without `antigravity:` prefix), e.g. `gemini-4-neon`. */
	defaultModel?: string;
	/** Default thought level when the narrator does not override `reasoningEffort`. */
	defaultThoughtLevel?: AgyThoughtLevel | null;
	/** Silently switch to another enabled saved account when quota is exhausted. */
	autoSwitchAccount?: boolean;
	/**
	 * Keep agy's background updater quiet. Left unset it defaults to on: without the flag
	 * agy spawns `--bg-updater` every few minutes, which opens a console window on Windows.
	 */
	disableAutoUpdate?: boolean;
	/** Optional per-provider outbound proxy override. Absent/"default" follows global policy. */
	proxy?: ProxyOverride;
}
