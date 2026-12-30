/**
 * Codex account groups: the built-in `codex` source plus the extra ones an administrator adds
 * (`settings.codex.groups`), each with its own model prefix, such as `codex-1:gpt-5.5`.
 *
 * Every account belongs to exactly one group. An account no extra group lists stays in
 * `codex`, so installations without extra groups behave exactly as before. All groups share
 * one CodexManager (sign-in, token refresh, usage) and the Codex settings (proxy, client
 * identity, balancing mode); a group only narrows which accounts may serve a request.
 */
import type { CodexAccountGroup, NarraForkSettings } from "./settings/types";

export const CODEX_PREFIX = "codex";

type CodexSettings = Pick<NarraForkSettings, "codex">;
/** Whether an account may serve; absent means the whole pool. */
export type CodexAccountScope = (credentialId: string) => boolean;

const NONE: readonly CodexAccountGroup[] = [];

/** The extra groups. A hand-edited file can hold anything, so incomplete entries are skipped. */
export function extraCodexGroups(source: CodexSettings): readonly CodexAccountGroup[] {
	const groups = source.codex?.groups;
	if (!Array.isArray(groups) || groups.length === 0) return NONE;
	return groups.filter(
		(group) =>
			!!group?.id && !!group.prefix && group.prefix !== CODEX_PREFIX && group.id !== CODEX_PREFIX,
	);
}

export function extraCodexGroup(
	source: CodexSettings,
	prefix: string | undefined | null,
): CodexAccountGroup | undefined {
	return prefix ? extraCodexGroups(source).find((group) => group.prefix === prefix) : undefined;
}

/** Whether a model prefix is served by the built-in Codex adapter. */
export function isCodexPrefix(source: CodexSettings, prefix: string | undefined | null): boolean {
	return prefix === CODEX_PREFIX || extraCodexGroup(source, prefix) !== undefined;
}

/** The provider name shared code compares against: extra groups count as `codex`. */
export function codexRouteName(source: CodexSettings, prefix: string): string {
	return isCodexPrefix(source, prefix) ? CODEX_PREFIX : prefix;
}

/** Account id → prefix of the extra group that holds it. The first group listing an id wins. */
export function codexGroupOwners(source: CodexSettings): ReadonlyMap<string, string> {
	const owners = new Map<string, string>();
	for (const group of extraCodexGroups(source))
		for (const id of Array.isArray(group.credentialIds) ? group.credentialIds : [])
			if (!owners.has(id)) owners.set(id, group.prefix);
	return owners;
}

/**
 * The accounts behind a prefix. A prefix that is no longer a group matches nothing, so a
 * running session never falls back to another group's accounts.
 */
export function codexAccountScope(source: CodexSettings, prefix: string): CodexAccountScope {
	let indexedGroups = source.codex?.groups;
	let owners = codexGroupOwners(source);
	return (credentialId) => {
		if (indexedGroups !== source.codex?.groups) {
			indexedGroups = source.codex?.groups;
			owners = codexGroupOwners(source);
		}
		return (owners.get(credentialId) ?? CODEX_PREFIX) === prefix;
	};
}
