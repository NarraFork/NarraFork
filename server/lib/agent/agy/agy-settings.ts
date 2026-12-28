import { ANTIGRAVITY_PROVIDER, type AntigravityThoughtLevel } from "@shared/antigravity";
import type { ProxyOverride } from "../../settings/types";

export const AGY_PROVIDER_PREFIX = ANTIGRAVITY_PROVIDER;

export type AgyThoughtLevel = AntigravityThoughtLevel;

/** The one place that decides whether Antigravity is on. Missing settings mean off. */
export function isAgyEnabled(config: AgyProviderSettings | undefined): boolean {
	return config?.enabled === true;
}

type PrefixedConnection = { id: string; prefix?: string };
interface PrefixedConnections {
	customApiProviders?: readonly PrefixedConnection[];
	nugProviders?: readonly PrefixedConnection[];
}

/**
 * The connection that already used the prefix `antigravity` before this provider existed.
 * It keeps working as long as the built-in provider is off.
 */
export function agyPrefixOwner(source: PrefixedConnections): PrefixedConnection | undefined {
	return [...(source.customApiProviders ?? []), ...(source.nugProviders ?? [])].find(
		(connection) => connection.prefix === AGY_PROVIDER_PREFIX,
	);
}

export interface AgyProviderSettings {
	/**
	 * Off unless an administrator turned it on. While off NarraFork never looks for `agy`,
	 * starts it or reads the system keyring; saved config and accounts are kept.
	 */
	enabled?: boolean;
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
