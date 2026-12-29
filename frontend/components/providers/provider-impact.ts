import type { SavedSnapshot } from "./providers-reducer";

/** A provider that a save would delete, or switch from on to off. */
export interface AffectedProvider {
	prefix: string;
	name: string;
	change: "removed" | "disabled";
}

function providersByPrefix(state: SavedSnapshot) {
	const disabled = new Set(state.disabledProviders);
	return [...state.customApiProviders, ...state.nugProviders].map((provider) => ({
		...provider,
		off: !!provider.disabled || disabled.has(provider.prefix),
	}));
}

/** Which providers `next` deletes or turns off compared with what is stored. */
export function affectedProviders(
	saved: SavedSnapshot,
	next: SavedSnapshot,
	/** Display names of providers without an entry of their own. */
	labels: Record<string, string> = {},
): AffectedProvider[] {
	const nextById = new Map(providersByPrefix(next).map((provider) => [provider.id, provider]));
	const affected: AffectedProvider[] = [];
	const configured = new Set<string>();
	for (const provider of providersByPrefix(saved)) {
		configured.add(provider.prefix);
		if (!provider.prefix) continue;
		const after = nextById.get(provider.id);
		if (after && (provider.off || !after.off)) continue;
		affected.push({
			prefix: provider.prefix,
			name: provider.name?.trim() || provider.prefix,
			change: after ? "disabled" : "removed",
		});
	}
	const turnedOff = (prefix: string, name = prefix) =>
		affected.push({ prefix, name, change: "disabled" });
	// Codex account groups and plugin providers have no entry of their own, only the list of switched-off
	// prefixes. A prefix that a configured provider was just renamed to is not one of them.
	for (const provider of nextById.values()) configured.add(provider.prefix);
	for (const prefix of next.disabledProviders)
		if (!configured.has(prefix) && !saved.disabledProviders.includes(prefix))
			turnedOff(prefix, prefix === "codex" ? "Codex" : labels[prefix] || prefix);
	if (next.commandCode.disabled && !saved.commandCode.disabled)
		turnedOff("CommandCode", "Command Code");
	if (next.tokenDanceDisabled && !saved.tokenDanceDisabled) turnedOff("tokendance", "TokenDance");
	if (saved.antigravityEnabled && !next.antigravityEnabled) turnedOff("antigravity", "Antigravity");
	return affected;
}

/** The stored model choices this page can break, `agent` of GET /api/settings. */
export interface ModelRoleSettings {
	defaultModel?: string;
	summaryModel?: string;
	translationModel?: string;
	promptOptimizeModel?: string;
	subagentModels?: Partial<Record<"explore" | "plan" | "search" | "review", string>>;
}

/**
 * The locale key of each non-default role, and its stored model. The same roles the server
 * clears when a provider is deleted (`purgeStaleAgentModelRefs`); it never touches the default.
 */
export function modelRolesUsing(agent: ModelRoleSettings | undefined, prefixes: string[]) {
	const uses = (model: string | undefined) =>
		prefixes.some((prefix) => model?.startsWith(`${prefix}:`));
	const roles = [
		["summaryModel", agent?.summaryModel],
		["translationModel", agent?.translationModel],
		["promptOptimizeModel", agent?.promptOptimizeModel],
		["subagentExploreModel", agent?.subagentModels?.explore],
		["subagentPlanModel", agent?.subagentModels?.plan],
		["subagentSearchModel", agent?.subagentModels?.search],
		["subagentReviewModel", agent?.subagentModels?.review],
	] as const;
	return {
		roles: roles.filter(([, model]) => uses(model)).map(([key]) => key),
		defaultModel: uses(agent?.defaultModel) ? agent?.defaultModel : undefined,
	};
}
