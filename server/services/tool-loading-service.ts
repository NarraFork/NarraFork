import { canonicalizeToolNames } from "@server/lib/agent/tool-name";
import { resolveMcpLoadingMode } from "@shared/mcp-loading-mode";
import { resolveEffectiveToolRoutineMode, type RoutineModeConfig } from "@shared/routine-modes";
import { toolDisplayName } from "@shared/tool-display-name";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { narrators, projects, users } from "../db/schema";
import { readQueryFirst } from "../db/worker-read";
import {
	classifyToolAdditions,
	rebaselineRequests,
	type ToolDefinitionSnapshot,
} from "../lib/agent/tool-loading";
import { toolRegistry } from "../lib/agent/tool-registry";
import { KNOWLEDGE_KIND_DENY_CORE } from "../lib/agent/tools/knowledge-kind";
import type { ToolContext, ToolDefinition } from "../lib/agent/types";
import {
	getBuiltinRoutine,
	getBuiltinToolNames,
	getBuiltinToolRoutines,
} from "../lib/builtin-routines";
import { resolveInjectedDevices } from "../lib/device-injection-trait";
import { getDisabledToolSet } from "../lib/narrator-custom-traits";
import { isKnowledgeStewardNarrator } from "../lib/narrator-utils";
import { getToolMessageWithParams, type Locale } from "../lib/prompt-i18n";
import { policySourceIdOf } from "../lib/runtime-source";
import { type ModelProtocol, settings } from "../lib/settings";
import { broadcastToNarrator } from "../websocket/narrator-ws";
import { narratorStore } from "./narrator-store";
import { assertOAuthNarratorRuntimeActive } from "./oauth-narrator-runtime-policy";
import { runtimeToolFilter } from "./subagent-tools";
import {
	ADMIN_ONLY_LOAD_TOOLS,
	mcpServerMarker,
	mcpToolMarker,
	parseMcpServerMarker,
	parseMcpToolMarker,
} from "./tool-load-markers";
import {
	resolveEffectiveTraits,
	resolveNarratorProjectId,
	resolveNarratorRuntimePolicy,
} from "./trait-layer-service";

function parseProjectRoutineConfig(raw: unknown): RoutineModeConfig | undefined {
	try {
		const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
		const routines = (parsed as { routines?: RoutineModeConfig } | null)?.routines;
		return routines && typeof routines === "object" ? routines : undefined;
	} catch {
		return undefined;
	}
}

function toolDescription(tool: ToolDefinition | undefined): string {
	if (!tool) return "";
	// Discovery needs only metadata, never schema resolution or serialization.
	return typeof tool.description === "string" ? tool.description.slice(0, 2048) : "";
}

export interface LoadableToolGroup {
	id: string;
	description: string;
	toolNames: string[];
	marker?: string;
	/** What ToolSearch matches a query against. */
	searchText?: string;
}

const queues = new Map<string, Promise<unknown>>();
export async function serializeToolChanges<T>(
	id: string,
	operation: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	signal?.throwIfAborted();
	const previous = queues.get(id) ?? Promise.resolve();
	const pending = previous
		.catch(() => {})
		.then(() => {
			signal?.throwIfAborted();
			return operation();
		});
	queues.set(id, pending);
	const cleanup = () => {
		if (queues.get(id) === pending) queues.delete(id);
	};
	void pending.then(cleanup, cleanup);
	if (!signal) return pending;
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
		if (signal.aborted) abort();
	});
}

interface CatalogView {
	tools: readonly ToolDefinition[];
	byName: ReadonlyMap<string, ToolDefinition>;
	allowed: (tool: ToolDefinition) => boolean;
	disabled: ReadonlySet<string>;
	isAdmin: boolean;
	globalConfig: RoutineModeConfig | undefined;
	projectConfig: RoutineModeConfig | undefined;
	mcpServers: readonly { id: string; name: string; mode?: unknown; enabled?: unknown }[];
	signal?: AbortSignal;
}

/**
 * Build only from the resolved catalog's single raw tool view; never re-query the registry.
 * `manual` groups are allowed here but only the user can load them.
 */
async function buildCandidates(
	view: CatalogView,
): Promise<{ groups: LoadableToolGroup[]; manual: LoadableToolGroup[] }> {
	const { tools, byName, allowed, globalConfig, projectConfig, mcpServers, signal } = view;
	const groups: LoadableToolGroup[] = [];
	const manual: LoadableToolGroup[] = [];
	const descriptions = new Map<string, string>();
	const describe = (name: string) => {
		const cached = descriptions.get(name);
		if (cached !== undefined) return cached;
		const value = toolDescription(byName.get(name));
		descriptions.set(name, value);
		return value;
	};
	for (const routine of getBuiltinToolRoutines()) {
		if (!routine.tool) continue;
		const { mode } = resolveEffectiveToolRoutineMode(routine, globalConfig, projectConfig);
		if (mode === "resident") continue;
		const toolNames = getBuiltinToolNames(routine.tool);
		if (
			!toolNames.every((name) => {
				const tool = byName.get(name);
				return tool && allowed(tool);
			})
		)
			continue;
		const description = [routine.tool.descriptionEn, routine.tool.descriptionZh]
			.filter(Boolean)
			.join(" ")
			.slice(0, 8192);
		// The full tool descriptions stay out: words they mention in passing outrank the tool
		// that is really about them.
		(mode === "auto" ? groups : manual).push({
			id: routine.id,
			toolNames,
			description,
			searchText: `${toolNames.join(" ")} ${description} ${routine.tool.searchKeywords}`,
		});
	}
	const autoServers = new Map(
		mcpServers
			.filter((server) => resolveMcpLoadingMode(server) === "auto")
			.map((server) => [server.id, server]),
	);
	for (const [index, tool] of tools.entries()) {
		if (index % 32 === 0) {
			await new Promise<void>((resolve) => setImmediate(resolve));
			signal?.throwIfAborted();
		}
		const serverId = tool.metadata?.mcpServerId;
		const server = serverId ? autoServers.get(serverId) : undefined;
		if (!server || !allowed(tool)) continue;
		groups.push({
			id: tool.name,
			marker: mcpToolMarker(server.id, tool.name),
			toolNames: [tool.name],
			description: `${tool.name} ${server.name.slice(0, 512)} ${describe(tool.name)}`,
		});
	}
	return { groups, manual };
}

function residentToolNames(view: CatalogView): Set<string> {
	const resident = new Set<string>();
	for (const routine of getBuiltinToolRoutines()) {
		if (
			routine.tool &&
			resolveEffectiveToolRoutineMode(routine, view.globalConfig, view.projectConfig).mode ===
				"resident"
		) {
			for (const name of getBuiltinToolNames(routine.tool)) {
				const tool = view.byName.get(name);
				if (tool && view.allowed(tool)) resident.add(name);
			}
		}
	}
	const servers = new Set(
		view.mcpServers
			.filter((server) => resolveMcpLoadingMode(server) === "resident")
			.map((server) => server.id),
	);
	for (const tool of view.tools) {
		if (tool.metadata?.mcpServerId && servers.has(tool.metadata.mcpServerId) && view.allowed(tool))
			resident.add(tool.name);
	}
	return resident;
}

async function resolveLoadCatalog(
	narratorId: string,
	userId?: string | null,
	context?: ToolContext,
	includeCandidates = true,
) {
	context?.signal.throwIfAborted();
	const narrator = await db.query.narrators.findFirst({ where: eq(narrators.id, narratorId) });
	if (!narrator) throw new Error("Narrator not found");
	const projectId = await resolveNarratorProjectId(narrator);
	const traits = await resolveEffectiveTraits({
		narratorTraits: narrator.traits,
		projectId,
		actingUserId: userId ?? null,
		policySourceId: policySourceIdOf(narrator),
	});
	const disabled = getDisabledToolSet(traits.traits);
	const policy = await resolveNarratorRuntimePolicy(narratorId, userId);
	const runtimeFilter = runtimeToolFilter(policy);
	const contextFilter = context?.runtimePolicy
		? runtimeToolFilter(context.runtimePolicy)
		: undefined;
	const oauth = await assertOAuthNarratorRuntimeActive(narratorId, userId);
	const user = userId
		? await db.query.users.findFirst({ where: eq(users.id, userId), columns: { role: true } })
		: undefined;
	const enabledMcpServers = new Set(
		(settings.mcpServers ?? [])
			.filter((server) => resolveMcpLoadingMode(server) !== "disabled")
			.map((server) => server.id),
	);
	const isKnowledgeSteward = isKnowledgeStewardNarrator(narrator.traits);
	const { filterOAuthSessionDevices, resolveSessionDevices } = await import("./narrator-session");
	const rawSessionDevices = (await resolveSessionDevices(projectId ?? null, userId ?? null)) ?? [];
	const authorizedDevices = oauth
		? filterOAuthSessionDevices(rawSessionDevices, oauth)
		: rawSessionDevices;
	const sessionDevices = resolveInjectedDevices(authorizedDevices, traits.deviceInjection);
	const hasOnlineRemoteDevice = sessionDevices.some((device) => device.online);
	const hasRemoteDefault = !!(oauth?.defaultDeviceId ?? narrator.defaultDeviceId);
	const allowed = (tool: ToolDefinition) =>
		(!tool.metadata?.mcpServerId || enabledMcpServers.has(tool.metadata.mcpServerId)) &&
		(!tool.isAvailable || tool.isAvailable()) &&
		!disabled.has(tool.name) &&
		!(isKnowledgeSteward && KNOWLEDGE_KIND_DENY_CORE.has(tool.name)) &&
		(tool.name !== "SwitchDevice" || hasOnlineRemoteDevice || hasRemoteDefault) &&
		(tool.name !== "TransferFile" || hasOnlineRemoteDevice) &&
		runtimeFilter(tool) &&
		(!contextFilter || contextFilter(tool)) &&
		(!oauth || oauth.allowedTools.has(tool.name)) &&
		(!ADMIN_ONLY_LOAD_TOOLS.has(tool.name) || user?.role === "admin");
	const project = projectId
		? await db.query.projects.findFirst({
				where: eq(projects.id, projectId),
				columns: { chapterSettings: true },
			})
		: undefined;
	const projectConfig = parseProjectRoutineConfig(project?.chapterSettings);
	const tools = toolRegistry.all();
	const view: CatalogView = {
		tools,
		byName: new Map(tools.map((tool) => [tool.name, tool])),
		allowed,
		disabled,
		isAdmin: user?.role === "admin",
		globalConfig: settings.routines,
		projectConfig,
		mcpServers: settings.mcpServers ?? [],
		...(context ? { signal: context.signal } : {}),
	};
	const { groups: candidates, manual } = includeCandidates
		? await buildCandidates(view)
		: { groups: [], manual: [] };
	const resident = residentToolNames(view);
	context?.signal.throwIfAborted();
	return { narrator, candidates, manual, resident, ...view };
}

export async function getToolSearchCandidates(
	narratorId: string,
	userId?: string | null,
	context?: ToolContext,
): Promise<LoadableToolGroup[]> {
	return (await resolveLoadCatalog(narratorId, userId, context)).candidates;
}

/**
 * What ToolSearch looks through: the groups it can load, and the allowed ones set to manual,
 * which it can only point the user to. `loadedManual` holds those the user already loaded.
 */
export async function getToolSearchCatalog(
	narratorId: string,
	userId?: string | null,
	context?: ToolContext,
): Promise<{
	candidates: LoadableToolGroup[];
	manual: LoadableToolGroup[];
	loadedManual: Set<string>;
}> {
	const { candidates, manual, narrator } = await resolveLoadCatalog(narratorId, userId, context);
	const { getEnabledOptionalTools } = await import("./narrator-session");
	const loaded = new Set([
		...getEnabledOptionalTools(narratorId),
		...canonicalizeToolNames(
			Array.isArray(narrator.enabledTools)
				? narrator.enabledTools.filter((name): name is string => typeof name === "string")
				: [],
		),
	]);
	const loadedManual = new Set(
		manual
			.filter((group) => group.toolNames.every((name) => loaded.has(name)))
			.map((group) => group.id),
	);
	return { candidates, manual, loadedManual };
}

/** Guidance only: it neither loads tools nor grants data access to an unattended run. */
export async function getScheduledRecallHint(options: {
	projectId: string | null;
	locale: Locale;
	canDeclare: (name: string) => boolean;
	canCall: (name: string) => boolean;
	signal?: AbortSignal;
}): Promise<string | undefined> {
	const routine = getBuiltinRoutine("recall");
	if (!routine?.tool || !options.canDeclare("Recall")) return;
	const canDiscover =
		options.canCall("ToolSearch") && getBuiltinToolNames(routine.tool).every(options.canDeclare);
	const canRecall = options.canCall("Recall");
	if (!canDiscover && !canRecall) return;
	const project = options.projectId
		? await readQueryFirst(
				db.query.projects.findMany({
					where: eq(projects.id, options.projectId),
					columns: { chapterSettings: true },
					limit: 1,
				}),
				{ executionPolicy: "worker-required", maxRows: 1, signal: options.signal },
			)
		: undefined;
	if (options.projectId && !project) return;
	const { mode } = resolveEffectiveToolRoutineMode(
		routine,
		settings.routines,
		parseProjectRoutineConfig(project?.chapterSettings),
	);
	if (mode === "manual" || (!canRecall && !(mode === "auto" && canDiscover))) return;
	const zh = options.locale === "zh-CN";
	// Keep the auto-mode wording stable when ToolSearch adds Recall during this run.
	const discover =
		mode === "auto" && canDiscover
			? zh
				? '若尚未加载 Recall，先调用 ToolSearch（query: "Recall", limit: 1）。'
				: 'If Recall is not loaded, first call ToolSearch (query: "Recall", limit: 1). '
			: "";
	return zh
		? `如果本次定时任务需要回顾历史会话，${discover}使用 Recall 的 list_conversations（all_narrators: true）按标题或创建时间分页查找。后续跨会话读取请指定返回的 narrator_id。`
		: `If this scheduled task needs conversation history, use Recall. ${discover}Use list_conversations (all_narrators: true) to page through conversations by title or creation time, then pass the returned narrator_id for follow-up reads.`;
}

export function localizedGroupDescription(group: LoadableToolGroup, locale: Locale): string {
	const routine = getBuiltinToolRoutines().find(
		(candidate) =>
			candidate.id === group.id ||
			(candidate.tool &&
				(candidate.tool.toolName === group.id ||
					group.toolNames.includes(candidate.tool.toolName))),
	);
	if (!routine?.tool) return group.description;
	return (
		(locale === "zh-CN" ? routine.tool.descriptionZh : undefined) ??
		routine.tool.descriptionEn ??
		group.description
	);
}

/**
 * Prompt text listing every tool group ToolSearch can load right now, derived from the
 * same candidate view ToolSearch searches so it never advertises an unreturnable group.
 * Load state is deliberately not part of the text, keeping the prompt part stable.
 */
export async function buildToolCatalogHint(input: {
	narratorId: string;
	userId?: string | null;
	locale: Locale;
}): Promise<string> {
	const candidates = await getToolSearchCandidates(input.narratorId, input.userId ?? null);
	if (candidates.length === 0) return "";
	const lines = candidates.map((group) => {
		if (group.marker) {
			// Do not inject untrusted external MCP tool descriptions into the system prompt
			// before selection; advertise the tool name only for ToolSearch discovery.
			return `- ${group.toolNames.join(", ")}`;
		}
		const description = localizedGroupDescription(group, input.locale).replace(/\s+/g, " ").trim();
		return `- ${group.toolNames.map(toolDisplayName).join(", ")} — ${description}`;
	});
	const header =
		input.locale === "zh-CN"
			? "## 可选工具目录\n\n以下工具未在本次请求中声明；用 ToolSearch 按名称或能力搜索并加载，加载后的完整定义会在下一次请求中声明："
			: "## Optional tool catalogue\n\nThese tools are not declared in this request; use ToolSearch with a name or capability to load a group, and its full definitions are declared on the next request:";
	return [header, ...lines].join("\n");
}

export type ToolGroupChangeStatus =
	| "loaded"
	/** Loaded; the next request opens a new epoch to declare it (prompt cache discarded). */
	| "loaded_new_epoch"
	| "already_loaded"
	| "unloaded"
	| "not_loaded"
	| "denied"
	| "denied_trait"
	| "denied_admin";

function denialReason(catalog: CatalogView, toolNames: readonly string[]): ToolGroupChangeStatus {
	if (toolNames.some((name) => catalog.disabled.has(name))) return "denied_trait";
	if (!catalog.isAdmin && toolNames.some((name) => ADMIN_ONLY_LOAD_TOOLS.has(name)))
		return "denied_admin";
	return "denied";
}

type ResolvedLoadCatalog = Awaited<ReturnType<typeof resolveLoadCatalog>>;

/** Reconcile canonical single-tool selections and explicit server-group markers. */
async function normalizePersistedToolState(
	narratorId: string,
	catalog: ResolvedLoadCatalog,
	context?: ToolContext,
) {
	const { getEnabledOptionalTools, updateActiveLoadedTools } = await import("./narrator-session");
	const persisted = Array.isArray(catalog.narrator.enabledTools)
		? catalog.narrator.enabledTools.filter((name): name is string => typeof name === "string")
		: [];
	const current = new Set(
		canonicalizeToolNames(persisted).filter((name) => !name.startsWith("mcp__")),
	);
	if (current.size !== persisted.length || persisted.some((name) => !current.has(name))) {
		context?.signal.throwIfAborted();
		context?.assertFinalExecutionPermission?.();
		await db
			.update(narrators)
			.set({ enabledTools: [...current] })
			.where(eq(narrators.id, narratorId));
	}
	const active = getEnabledOptionalTools(narratorId);
	const authorized = new Set(
		catalog.tools
			.filter((tool) => {
				const serverId = tool.metadata?.mcpServerId;
				return (
					serverId &&
					catalog.allowed(tool) &&
					(current.has(mcpToolMarker(serverId, tool.name)) ||
						current.has(mcpServerMarker(serverId)) ||
						catalog.resident.has(tool.name))
				);
			})
			.map((tool) => tool.name),
	);
	const stale = [...active].filter((name) => {
		if (name.startsWith("mcp__")) return !authorized.has(name);
		const marker = parseMcpServerMarker(name) || parseMcpToolMarker(name);
		return marker ? !current.has(name) : false;
	});
	updateActiveLoadedTools(narratorId, stale, false);
	updateActiveLoadedTools(
		narratorId,
		[...current].filter((name) => !!parseMcpServerMarker(name) || !!parseMcpToolMarker(name)),
		true,
	);
	updateActiveLoadedTools(narratorId, authorized, true);
	return { active, current, updateActiveLoadedTools };
}

/** All entry points share this queue; notice + persistent state commit in one DB transaction. */
export async function changeLoadedToolGroup(
	narratorId: string,
	group: LoadableToolGroup,
	loaded: boolean,
	userId?: string | null,
	context?: ToolContext,
	locale: Locale = "en",
): Promise<ToolGroupChangeStatus> {
	return serializeToolChanges(
		narratorId,
		async () => {
			context?.signal.throwIfAborted();
			await context?.recheckAuthorization?.();
			const catalog = await resolveLoadCatalog(
				narratorId,
				userId,
				context,
				!!context && !group.marker,
			);
			if (group.marker) {
				const selection = parseMcpToolMarker(group.marker);
				const serverId = selection?.serverId ?? parseMcpServerMarker(group.marker);
				const server = catalog.mcpServers.find((item) => item.id === serverId);
				const members = selection
					? [catalog.byName.get(selection.canonicalName)].filter(
							(tool): tool is ToolDefinition => !!tool,
						)
					: catalog.tools;
				const toolNames = members
					.filter((tool) => tool.metadata?.mcpServerId === serverId && catalog.allowed(tool))
					.map((tool) => tool.name);
				if (loaded && (!server || resolveMcpLoadingMode(server) !== "auto" || !toolNames.length))
					return denialReason(catalog, group.toolNames);
				group = { ...group, toolNames };
			} else if (context) {
				const fresh = catalog.candidates.find((item) => item.id === group.id);
				if (fresh) group = fresh;
				else if (loaded) return denialReason(catalog, group.toolNames);
			}
			const containsMcpTool = group.toolNames.some(
				(name) => name.startsWith("mcp__") || !!catalog.byName.get(name)?.metadata?.mcpServerId,
			);
			if (!group.marker && containsMcpTool) return denialReason(catalog, group.toolNames);
			if (
				loaded &&
				!context &&
				!group.marker &&
				!group.toolNames.every((name) => {
					const tool = catalog.byName.get(name);
					return tool && catalog.allowed(tool);
				})
			)
				return denialReason(catalog, group.toolNames);
			const { active, current, updateActiveLoadedTools } = await normalizePersistedToolState(
				narratorId,
				catalog,
				context,
			);
			let changed: string[] = [];
			if (group.marker) {
				// Only durable markers authorize a group. Active concrete names are derived
				// runtime state and can never suppress the commit that persists a missing marker.
				const selection = parseMcpToolMarker(group.marker);
				const exists =
					current.has(group.marker) ||
					(loaded && !!selection && current.has(mcpServerMarker(selection.serverId)));
				if (exists !== loaded) changed = [...group.toolNames];
			} else {
				for (const name of group.toolNames) {
					const exists = active.has(name) || current.has(name) || catalog.resident.has(name);
					if (exists !== loaded) changed.push(name);
				}
			}
			if (!changed.length && !loaded) return "not_loaded";
			let rebaseline = false;

			// Freeze only the newly authorized definitions, before publishing their notice.
			// Old load events keep their own snapshot; never rebuild them from the registry.
			let definitionSnapshotRef: string | undefined;
			if (loaded) {
				const { snapshotToolDefinitions, toolLoadingEpochOf } = await import("./narrator-epochs");
				const { narratorService } = await import("./narrator-service");
				const history = await narratorService.getModelHistorySinceLastCompact(
					narratorId,
					undefined,
					{ signal: context?.signal },
				);
				const epoch = await toolLoadingEpochOf(narratorId, history);
				// A tool that is already on (resident, device) may still be undeclared in this
				// epoch; an explicit load is then what asks for it to be declared, once.
				if (!changed.length) {
					const requested = rebaselineRequests(history, epoch?.markerId);
					changed = classifyToolAdditions(epoch, group.toolNames).blocked.filter(
						(name) => !requested.has(name),
					);
				}
				if (!changed.length) return "already_loaded";
				// The epoch's strategy cannot append these declarations. The load still
				// commits; its notice asks the next request to open a new epoch that declares
				// them, which discards this prefix's prompt cache once.
				rebaseline = classifyToolAdditions(epoch, changed).blocked.length > 0;
				const { putPrefixToolDefinitions } = await import("./narrator-prefix-snapshots");
				const frozenByName = new Map<string, ToolDefinitionSnapshot>();
				if (epoch?.prefix) {
					for (const definition of epoch.definitionSnapshots ?? []) {
						if (!frozenByName.has(definition.name)) frozenByName.set(definition.name, definition);
					}
				}
				const definitions = changed.map((name) => {
					const tool = catalog.byName.get(name);
					if (!tool || !catalog.allowed(tool)) {
						throw new Error(`Tool "${name}" is no longer available for loading.`);
					}
					return tool;
				});
				definitionSnapshotRef = await putPrefixToolDefinitions(
					definitions.flatMap((tool) => {
						// Authorization is live, but reloading a name cannot revise its first declaration.
						const frozen = frozenByName.get(tool.name);
						return frozen ? [frozen] : snapshotToolDefinitions([tool]);
					}),
					context?.signal,
				);
			}
			if (group.marker) {
				if (loaded) current.add(group.marker);
				else current.delete(group.marker);
				for (const name of group.toolNames) current.delete(name);
			} else {
				for (const name of group.toolNames) {
					if (loaded) current.add(name);
					else current.delete(name);
				}
			}

			const noticeLocale: Locale = (context?.locale ?? locale) === "zh-CN" ? "zh-CN" : "en";
			const block = {
				type: loaded ? ("tool_loaded" as const) : ("tool_unloaded" as const),
				toolName: group.id,
				toolNames: changed,
				...(definitionSnapshotRef ? { definitionSnapshotRef } : {}),
				...(rebaseline ? { rebaseline: true as const } : {}),
				text: loaded
					? getToolMessageWithParams("toolLoaded", noticeLocale, {
							toolName: toolDisplayName(group.id),
							toolDescription: localizedGroupDescription(group, noticeLocale).slice(0, 2048),
						})
					: getToolMessageWithParams("toolUnloaded", noticeLocale, {
							toolName: toolDisplayName(group.id),
						}),
			};
			context?.signal.throwIfAborted();
			context?.assertFinalExecutionPermission?.();
			const { withPrefixSnapshotPublication } = await import("./narrator-prefix-snapshots");
			const msg = await withPrefixSnapshotPublication(
				definitionSnapshotRef ? [definitionSnapshotRef] : [],
				() => {
					context?.assertFinalExecutionPermission?.();
					return narratorStore.appendToolChange(narratorId, block, undefined, [...current]);
				},
				context?.signal,
			);
			if (group.marker) {
				const selection = parseMcpToolMarker(group.marker);
				const serverId = parseMcpServerMarker(group.marker);
				const previousNames = selection
					? [selection.canonicalName]
					: catalog.tools
							.filter((tool) => tool.metadata?.mcpServerId === serverId)
							.map((tool) => tool.name);
				updateActiveLoadedTools(narratorId, [group.marker, ...previousNames], false);
				if (loaded) updateActiveLoadedTools(narratorId, [group.marker, ...group.toolNames], true);
			} else {
				updateActiveLoadedTools(narratorId, group.toolNames, loaded);
			}
			broadcastToNarrator(narratorId, {
				type: "user_message",
				narratorId,
				message: {
					id: msg.id,
					narratorId,
					role: "user",
					contentJson: msg.contentJson,
					contentText: msg.contentText,
					createdAt: msg.createdAt,
					children: [],
				},
			});
			return loaded ? (rebaseline ? "loaded_new_epoch" : "loaded") : "unloaded";
		},
		context?.signal,
	);
}

/**
 * A core tool just became available to a session whose current epoch cannot append it: a
 * session turned into a team coordinator gains `Team`, and on a `replace_tools` epoch the tool
 * would stay undeclared until the next compaction. Writes the same rebaseline notice an explicit
 * load writes, so the next request opens a new epoch that declares it (one prompt-cache miss).
 *
 * Writes nothing when the epoch's strategy can append the tool (the runtime reconciles it as an
 * ordinary `tool_loaded` notice on the next request), when the epoch already declares it, or when
 * a rebaseline for it is already pending. Returns whether a notice was written.
 */
export async function requestToolDeclarationRebaseline(
	narratorId: string,
	toolName: string,
	locale: Locale = "en",
): Promise<boolean> {
	return serializeToolChanges(narratorId, async () => {
		const tool = toolRegistry.get(toolName);
		if (!tool) return false;
		const { optionalToolDescription, snapshotToolDefinitions, toolLoadingEpochOf } =
			await import("./narrator-epochs");
		const { narratorService } = await import("./narrator-service");
		const history = await narratorService.getModelHistorySinceLastCompact(narratorId);
		const epoch = await toolLoadingEpochOf(narratorId, history);
		if (classifyToolAdditions(epoch, [toolName]).blocked.length === 0) return false;
		if (rebaselineRequests(history, epoch?.markerId).has(toolName)) return false;
		const { putPrefixToolDefinitions, withPrefixSnapshotPublication } =
			await import("./narrator-prefix-snapshots");
		const definitionSnapshotRef = await putPrefixToolDefinitions(snapshotToolDefinitions([tool]));
		const noticeLocale: Locale = locale === "zh-CN" ? "zh-CN" : "en";
		const block = {
			type: "tool_loaded" as const,
			toolName,
			toolNames: [toolName],
			definitionSnapshotRef,
			rebaseline: true as const,
			text: getToolMessageWithParams("toolLoaded", noticeLocale, {
				toolName,
				toolDescription: optionalToolDescription(toolName, noticeLocale).slice(0, 2048),
			}),
		};
		const msg = await withPrefixSnapshotPublication([definitionSnapshotRef], () =>
			narratorStore.appendToolChange(narratorId, block, "system"),
		);
		broadcastToNarrator(narratorId, {
			type: "user_message",
			narratorId,
			message: {
				id: msg.id,
				narratorId,
				role: "user",
				contentJson: msg.contentJson,
				contentText: msg.contentText,
				createdAt: msg.createdAt,
				children: [],
			},
		});
		return true;
	});
}

/** The names the provider settings' protocol picker shows (`customApiProtocol*`). */
const PROTOCOL_LABELS: Record<ModelProtocol, Record<Locale, string>> = {
	"anthropic-messages": { en: "Anthropic Messages", "zh-CN": "Anthropic Messages" },
	"openai-responses": { en: "OpenAI Responses", "zh-CN": "OpenAI Responses" },
	"completions-compatible": { en: "Legacy Completions Compatible", "zh-CN": "Completions老旧兼容" },
	"gemini-compatible": { en: "Gemini Compatible", "zh-CN": "Gemini 兼容" },
};

/**
 * After a `loaded_new_epoch` load: the protocols this connection can select for the
 * session's model on which later loads would keep the prompt cache, as settings-page
 * labels. Best effort; an unresolvable model simply yields no suggestion.
 */
export async function suggestProtocolsForToolLoading(
	narratorId: string,
	locale: Locale,
	identity?: { model?: string; provider?: string },
): Promise<string[]> {
	try {
		const { activeNarrators } = await import("./narrator-session-state");
		const active = activeNarrators.get(narratorId);
		const { resolveProviderAndModel, suggestToolAppendingProtocols } = await import("../lib/agent");
		let model = identity?.model ?? active?.model;
		let provider = identity?.provider ?? active?.provider;
		if (!model || !provider) {
			// An idle session after a restart: resolve its stored selection.
			const row = await db.query.narrators.findFirst({
				where: eq(narrators.id, narratorId),
				columns: { model: true },
			});
			const resolved = resolveProviderAndModel(row?.model ?? undefined);
			model = resolved.model;
			provider = resolved.provider;
		}
		return suggestToolAppendingProtocols(model, provider).map(
			(protocol) => PROTOCOL_LABELS[protocol][locale],
		);
	} catch {
		return [];
	}
}
