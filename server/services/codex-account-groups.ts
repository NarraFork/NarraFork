/**
 * Management of Codex account groups (see `lib/codex-groups.ts` for what a group is).
 * A group is created and edited in settings.json; the accounts themselves never change.
 */
import type { CodexAccountGroups } from "@shared/codex-groups";
import { codexAccountScope, codexGroupOwners, extraCodexGroups } from "../lib/codex-groups";
import { getCodexManager } from "../lib/codex-manager";
import { NotFoundError, ValidationError } from "../lib/errors";
import { generateShortId } from "../lib/id";
import {
	type NarraForkSettings,
	purgeStaleAgentModelRefs,
	saveSettings,
	settings,
} from "../lib/settings";
import type { CodexAccountGroup } from "../lib/settings/types";
import { createGroupAllocator } from "../lib/sourcing/allocate-group";

export function listCodexAccountGroups(): CodexAccountGroups {
	const groups = extraCodexGroups(settings);
	const idByPrefix = new Map(groups.map((group) => [group.prefix, group.id]));
	const owners = codexGroupOwners(settings);
	const manager = getCodexManager();
	return {
		groups: groups.map(({ id, prefix, name }) => ({
			id,
			prefix,
			name,
			available: manager.countAvailable(codexAccountScope(settings, prefix)),
		})),
		accounts: manager.snapshot().entries.map((entry) => ({
			id: entry.id,
			label: entry.displayName || entry.email || entry.accountId || entry.id,
			...(entry.usage?.plan_type ? { plan: entry.usage.plan_type } : {}),
			disabled: entry.disabled,
			archived: !!entry.archivedAt,
			groupId: idByPrefix.get(owners.get(entry.id) ?? "") ?? null,
		})),
	};
}

function update(change: (groups: CodexAccountGroup[], next: NarraForkSettings) => void): void {
	const next = structuredClone(settings) as NarraForkSettings;
	const groups = structuredClone(extraCodexGroups(settings)) as CodexAccountGroup[];
	change(groups, next);
	next.codex = { ...next.codex, groups };
	if (groups.length === 0) delete next.codex.groups;
	saveSettings(next);
}

function find(groups: CodexAccountGroup[], id: string): CodexAccountGroup {
	const group = groups.find((entry) => entry.id === id);
	if (!group) throw new NotFoundError("Codex account group", id);
	return group;
}

/** An account is in one group only, so it leaves the others when it joins one. */
function place(groups: CodexAccountGroup[], ids: readonly string[], target?: CodexAccountGroup) {
	const known = new Set(
		getCodexManager()
			.snapshot()
			.entries.map((entry) => entry.id),
	);
	const moving = new Set(ids.filter((id) => known.has(id)));
	for (const group of groups)
		group.credentialIds = (group.credentialIds ?? []).filter((id) => !moving.has(id));
	target?.credentialIds.push(...moving);
}

export function createCodexAccountGroup(input: {
	name: string;
	prefix?: string;
	credentialIds?: readonly string[];
}): CodexAccountGroup {
	const allocated = createGroupAllocator().allocate(
		{ id: generateShortId(), prefix: input.prefix ?? "codex" },
		settings.codex?.nextGroupNumber,
	);
	if (input.prefix && allocated.prefix !== input.prefix)
		throw new ValidationError(
			`Provider prefix "${input.prefix}" is already in use. Please choose a different prefix.`,
			"CODEX_GROUP_PREFIX_TAKEN",
		);
	const group: CodexAccountGroup = { ...allocated, name: input.name, credentialIds: [] };
	update((groups) => {
		groups.push(group);
		place(groups, input.credentialIds ?? [], group);
	});
	return group;
}

export function renameCodexAccountGroup(id: string, name: string): void {
	update((groups) => {
		find(groups, id).name = name;
	});
}

export function moveCodexAccounts(ids: readonly string[], groupId: string | null): void {
	update((groups) => place(groups, ids, groupId === null ? undefined : find(groups, groupId)));
}

/** Its accounts fall back to the built-in group; settings naming its prefix are cleared. */
export function deleteCodexAccountGroup(id: string): void {
	update((groups, next) => {
		const { prefix } = find(groups, id);
		groups.splice(
			groups.findIndex((entry) => entry.id === id),
			1,
		);
		// Sessions store only the prefix. Keep a single high-water mark rather than a
		// list of old groups; an explicit prefix remains an administrator's choice.
		const number = Number(/^codex-([1-9]\d{0,14})$/.exec(prefix)?.[1]);
		if (number >= (next.codex?.nextGroupNumber ?? 2)) {
			next.codex = { ...next.codex, nextGroupNumber: number + 1 };
		}
		if (next.agent.defaultModel.startsWith(`${prefix}:`)) next.agent.defaultModel = "";
		purgeStaleAgentModelRefs(next, (candidate) => candidate === prefix);
		// A later source with the same prefix must not start out switched off.
		next.agent.disabledProviders = (next.agent.disabledProviders ?? []).filter(
			(entry) => entry !== prefix,
		);
	});
}

/** Deleted accounts leave no id behind. */
export function forgetCodexGroupAccounts(ids: readonly string[]): void {
	const gone = new Set(ids);
	if (!extraCodexGroups(settings).some((g) => g.credentialIds?.some((id) => gone.has(id)))) return;
	update((groups) => {
		for (const group of groups)
			group.credentialIds = (group.credentialIds ?? []).filter((id) => !gone.has(id));
	});
}
