import {
	dispatchRecentTabsListStateSnapshot,
	RECENT_TABS_LIST_EVENT_TYPES,
} from "@frontend/hooks/useRecentTabsWS";
import { ApiError } from "@frontend/lib/api/client";
import type { CommunicationTopologySubscriptions } from "@frontend/lib/communication-subscription";
import type { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import { isCanvasNarratorId } from "@shared/canvas";
import {
	CANVAS_DATA_LIMITS,
	type CanvasDataUpdate,
	type CanvasMessage,
	type CanvasNarrator,
	type CanvasNarratorGraph,
	type CanvasTask,
} from "@shared/canvas-data";
import type { CommunicationTopology } from "@shared/narrator-communication";
import type { OutlineTaskBoardResponse } from "@shared/outline-task-board";
import {
	ACTIVITY_EVENT_TYPES,
	type ActivityState,
	applyActivityEvent,
} from "../dashboard/dashboard-activity";
import type { CanvasDataSource, CanvasDataSources } from "./canvas-data";

type Emit = (update: CanvasDataUpdate) => void;
type Row = Record<string, unknown>;

export interface CanvasDataDependencies {
	api: {
		listNarratorsPaginated(options: {
			projectId?: string;
			status?: string;
			limit?: number;
			cursor?: string;
		}): Promise<{ items: Row[]; nextCursor: string | null }>;
		getNarrator(id: string, signal?: AbortSignal): Promise<unknown>;
		getNarratorGitSummary(
			id: string,
			signal?: AbortSignal,
		): Promise<{ branch: string | null } | null>;
		listProjects(): Promise<Row[]>;
		listModels(options: { q?: string; limit: number }): Promise<{
			items: { value: string; label: string; provider?: string }[];
			hasMore: boolean;
		}>;
		getRecentMessages(
			id: string,
			limit: number,
			signal?: AbortSignal,
		): Promise<{ items: CanvasMessage[] }>;
		getSessionTaskBoard(id: string): Promise<OutlineTaskBoardResponse>;
		readSpecTasks(id: string): Promise<{ document: { tasks: { text: string; status: string }[] } }>;
	};
	ws: Pick<
		typeof narratorWSManager,
		| "subscribe"
		| "updateSubscription"
		| "unsubscribe"
		| "addListener"
		| "removeListener"
		| "onConnectionChange"
		| "isStatusVersionStale"
	>;
	communication: Pick<CommunicationTopologySubscriptions, "watch" | "getSnapshot">;
	/** Whether this canvas may show the messages of this session to its viewer. */
	mayReadMessages(row: Row): Promise<boolean>;
	/** The same for the short input of a tool call (a path, a command). */
	mayReadToolInputs(row: Row): Promise<boolean>;
}

/** Several changes to one session (a model switch sends three frames) cost one read. */
const REFRESH_MS = 400;
const CONCURRENCY = 4;
/** Status and title come with the row, so only the tool part of the dashboard's activity is new. */
const TOOL_EVENT_TYPES = ACTIVITY_EVENT_TYPES.filter((type) => /^(activity|tool)_/.test(type));
const STATUSES = ["idle", "working", "waiting", "archived"];

const text = (value: unknown) => (typeof value === "string" ? value : null);
function strings(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string").slice(0, 20)
		: [];
}

/** Picked field by field: a detail row also holds prompts, paths and settings. */
export function toCanvasNarrator(row: Row): CanvasNarrator {
	return {
		id: String(row.id),
		title: text(row.title),
		handle: text(row.handle),
		type: text(row.type) ?? "primary",
		status: text(row.status) ?? "idle",
		substatus: strings(row.substatus),
		model: text(row.model),
		reasoningEffort: text(row.reasoningEffort),
		permissionMode: text(row.permissionMode),
		projectId: text(row.contextProjectId),
		parentNarratorId: text(row.parentNarratorId),
		directory: text(row.cwd)?.split(/[\\/]/).filter(Boolean).at(-1) ?? null,
		messageCount: typeof row.messageCount === "number" ? row.messageCount : 0,
		lastMessageAt: text(row.lastMessageAt),
		createdAt: text(row.createdAt) ?? "",
		updatedAt: text(row.updatedAt) ?? "",
	};
}

/** 404 as well as 403: the server answers either for a session the viewer cannot see. */
export const isDenied = (error: unknown) =>
	error instanceof ApiError && [403, 404].includes(error.status);
const failure = (error: unknown): CanvasDataUpdate => ({
	status: "error",
	code: isDenied(error) ? "denied" : "failed",
});

async function eachLimited<T>(items: readonly T[], run: (item: T) => Promise<void>) {
	let next = 0;
	const worker = async () => {
		while (next < items.length) await run(items[next++]);
	};
	await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
}

/** Rows read once, then followed over the socket the page already has. Never polls. */
function watchNarrators(
	{ api, ws, mayReadToolInputs }: CanvasDataDependencies,
	options: {
		load: (
			signal: AbortSignal,
			admit: (row: Row) => Promise<void>,
		) => Promise<{ items: CanvasNarrator[]; nextCursor?: string | null }>;
		live: boolean;
		branch?: boolean;
		recentTools?: boolean;
		/** The set of rows can change (a list), not only their contents. */
		openEnded?: boolean;
	},
	emit: Emit,
): () => void {
	const controller = new AbortController();
	const { signal } = controller;
	let loading: AbortController | undefined;
	let page: { items: CanvasNarrator[]; nextCursor?: string | null } | undefined;
	/** Changes seen while a read is in flight, which may have read the older value. */
	let during = new Map<string, Partial<CanvasNarrator>>();
	const branches = new Map<string, string | null>();
	let activity: ActivityState = new Map();
	/** Sessions whose tool inputs may be shown, decided anew with every read of the row. */
	const readable = new Map<string, boolean>();
	const stale = new Set<string>();
	let reloadDue = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const subscription = ws.subscribe([], { kind: "activity" });
	// Only a snapshot (including an empty one) establishes the initial tool history.
	const snapshots = !options.live && options.recentTools ? new Set<string>() : undefined;
	const deadline =
		!options.live && (options.branch || options.recentTools)
			? setTimeout(() => emit({ status: "error", code: "failed" }), 30_000)
			: undefined;

	const admit = async (row: Row) => {
		if (options.recentTools) readable.set(String(row.id), await mayReadToolInputs(row));
	};
	const recentTools = (id: string) =>
		(activity.get(id)?.tools ?? []).map(({ inputSummary, ...tool }) =>
			inputSummary && readable.get(id) ? { ...tool, inputSummary } : tool,
		);
	const publish = () => {
		if (signal.aborted || !page) return;
		if (
			!options.live &&
			page.items.some(
				({ id }) => (options.branch && !branches.has(id)) || (snapshots && !snapshots.has(id)),
			)
		)
			return;
		const { nextCursor } = page;
		emit({
			status: "live",
			data: {
				items: page.items.map((row) => {
					const branch = branches.get(row.id);
					return {
						...row,
						...(branch === undefined ? {} : { branch }),
						...(options.recentTools ? { recentTools: recentTools(row.id) } : {}),
					};
				}),
				...(nextCursor === undefined ? {} : { nextCursor }),
			},
		});
	};
	const patch = (id: string, change: Partial<CanvasNarrator>) => {
		if (loading) during.set(id, { ...during.get(id), ...change });
		if (!page?.items.some((row) => row.id === id)) return;
		page = {
			...page,
			items: page.items.map((row) => (row.id === id ? { ...row, ...change } : row)),
		};
		publish();
	};
	const loadBranches = (ids: string[]) =>
		eachLimited(ids, async (id) => {
			if (signal.aborted) return;
			const summary = await api.getNarratorGitSummary(id, signal).catch(() => null);
			if (signal.aborted) return;
			branches.set(id, summary?.branch ?? null);
			publish();
		});
	const reload = async () => {
		loading?.abort();
		const current = new AbortController();
		loading = current;
		during = new Map();
		stale.clear();
		try {
			const next = await options.load(AbortSignal.any([signal, current.signal]), admit);
			if (signal.aborted || loading !== current) return;
			loading = undefined;
			page = { ...next, items: next.items.map((row) => ({ ...row, ...during.get(row.id) })) };
			const ids = page.items.map((row) => row.id);
			// Publishing a read can synchronously unsubscribe this handle.
			if (options.live || options.recentTools) ws.updateSubscription(subscription, ids);
			if (options.branch) void loadBranches(ids.filter((id) => !branches.has(id)));
			publish();
		} catch (error) {
			if (signal.aborted || loading !== current) return;
			loading = undefined;
			page = undefined;
			emit(failure(error));
		}
	};
	const refresh = (id?: string) => {
		if (id) stale.add(id);
		else reloadDue = true;
		timer ??= setTimeout(() => {
			timer = undefined;
			if (reloadDue) {
				reloadDue = false;
				void reload();
				return;
			}
			const ids = [...stale];
			stale.clear();
			void eachLimited(ids, async (id) => {
				try {
					const row = (await api.getNarrator(id, signal)) as Row;
					await admit(row);
					if (!signal.aborted) patch(id, toCanvasNarrator(row));
				} catch (error) {
					// Access can end at any time. A session that cannot be read any more leaves.
					if (signal.aborted || !page || !isDenied(error)) return;
					page = { ...page, items: page.items.filter((row) => row.id !== id) };
					publish();
				}
			});
		}, REFRESH_MS);
	};
	const listener = ws.addListener(
		{
			narratorIds: "*",
			types: [
				...RECENT_TABS_LIST_EVENT_TYPES,
				"model_settings_changed",
				"model_switched",
				"workspace_context_changed",
				"narrator_access_changed",
				"project_access_changed",
				"subscribe_denied",
			],
		},
		(frame) => {
			if (frame.type === "list_state_snapshot") {
				dispatchRecentTabsListStateSnapshot(
					frame,
					(id, event) => {
						if (event.type === "title") patch(id, { title: event.title ?? null });
						else if (event.type === "status")
							patch(id, {
								...(event.status ? { status: event.status } : {}),
								...(event.substatus ? { substatus: strings(event.substatus) } : {}),
							});
					},
					(id, state) => !ws.isStatusVersionStale(id, state),
				);
				return;
			}
			if (frame.type === "project_access_changed") return refresh();
			const id = text(frame.narratorId);
			if (!id || !page?.items.some((row) => row.id === id)) return;
			switch (frame.type) {
				case "status_change":
				case "narrator:status_changed":
				case "substatus_change":
					return patch(id, {
						...(typeof frame.status === "string" ? { status: frame.status } : {}),
						...(Array.isArray(frame.substatus) ? { substatus: strings(frame.substatus) } : {}),
					});
				case "title_updated":
				case "narrator:title_updated":
					return patch(id, { title: text(frame.title) });
				case "permission_mode_changed":
					return patch(id, { permissionMode: text(frame.permissionMode) });
				case "workspace_context_changed":
					branches.delete(id);
					refresh(id);
					if (options.branch) void loadBranches([id]);
					return;
				case "model_settings_changed":
				case "model_switched":
				case "narrator_access_changed":
				case "subscribe_denied":
					return refresh(id);
			}
		},
	);
	const tools = options.recentTools
		? ws.addListener(
				{ narratorIds: "*", types: TOOL_EVENT_TYPES, subscriptionId: subscription._id },
				(frame) => {
					const id = text(frame.narratorId);
					if (!id || !page?.items.some((row) => row.id === id)) return;
					if (frame.type === "activity_snapshot") snapshots?.add(id);
					const next = applyActivityEvent(activity, frame);
					if (next === activity) return;
					activity = next;
					publish();
				},
			)
		: undefined;
	// No broadcast says that a session was created. The viewer's own tabs do change then.
	const tabs = options.openEnded
		? ws.addListener({ typePrefixes: ["user:recent_tabs"] }, () => refresh())
		: undefined;
	const offConnection = ws.onConnectionChange((connected) => {
		if (connected) void reload();
		else emit({ status: "reconnecting" });
	});
	void reload();
	return () => {
		controller.abort();
		loading?.abort();
		clearTimeout(timer);
		clearTimeout(deadline);
		offConnection();
		ws.removeListener(listener);
		if (tools) ws.removeListener(tools);
		if (tabs) ws.removeListener(tabs);
		ws.unsubscribe(subscription);
	};
}

const stopped = (error: unknown) => error instanceof DOMException && error.name === "AbortError";

/** One session's detail, read again whenever one of these frames says that it changed. */
function watchSession(
	{ ws }: CanvasDataDependencies,
	id: string,
	types: string[],
	load: (signal: AbortSignal) => Promise<CanvasDataUpdate>,
	emit: Emit,
): () => void {
	let reading: AbortController | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const read = async () => {
		reading?.abort();
		const controller = new AbortController();
		reading = controller;
		try {
			const update = await load(controller.signal);
			if (!controller.signal.aborted) emit(update);
		} catch (error) {
			if (!controller.signal.aborted && !stopped(error)) emit(failure(error));
		}
	};
	const subscription = ws.subscribe([id], { kind: "activity" });
	const listener = ws.addListener({ narratorIds: [id], types }, () => {
		timer ??= setTimeout(() => {
			timer = undefined;
			void read();
		}, REFRESH_MS);
	});
	const offConnection = ws.onConnectionChange((connected) => {
		if (connected) void read();
		else emit({ status: "reconnecting" });
	});
	void read();
	return () => {
		reading?.abort();
		clearTimeout(timer);
		offConnection();
		ws.removeListener(listener);
		ws.unsubscribe(subscription);
	};
}

/** Changes rarely and nothing announces it: read when opened and when shown again. */
function readOnce(load: () => Promise<unknown>, emit: Emit): () => void {
	let ended = false;
	load().then(
		(data) => {
			if (!ended) emit({ status: "live", data });
		},
		(error: unknown) => {
			if (!ended) emit(failure(error));
		},
	);
	return () => {
		ended = true;
	};
}

function boardTasks({ sections, canAdd }: OutlineTaskBoardResponse) {
	const items: CanvasTask[] = sections.flatMap(({ open, finished, canWrite }) =>
		[...open, ...finished].map(({ id, title, status }) => ({
			id: canWrite ? id : null,
			title,
			status,
		})),
	);
	return {
		items,
		canAdd,
		truncated: sections.some((section) => section.openTruncated || section.finishedCursor !== null),
	};
}

export function toCanvasGraph(topology: CommunicationTopology): CanvasNarratorGraph {
	const known = new Set(topology.nodes.map((node) => node.id));
	return {
		nodes: topology.nodes.map((node) => ({
			id: node.id,
			title: node.title,
			handle: node.handle ?? null,
			status: node.status,
			substatus: node.substatus ?? [],
			parentId: node.parentNarratorId,
			team: node.team?.name ?? null,
			canManage: node.canManage,
		})),
		links: [
			...topology.nodes.flatMap((node) =>
				node.parentNarratorId && known.has(node.parentNarratorId)
					? [
							{
								id: `${node.parentNarratorId}:${node.id}`,
								from: node.parentNarratorId,
								to: node.id,
								kind: "parent" as const,
							},
						]
					: [],
			),
			...topology.peers.map((peer) => ({
				id: peer.id,
				from: peer.endpointLo,
				to: peer.endpointHi,
				kind: "peer" as const,
			})),
		],
		truncated: topology.truncated,
	};
}

const source = <T>(
	parse: (input: Row) => T | null,
	watch: (input: T, emit: Emit, live: boolean) => () => void,
): CanvasDataSource => ({ parse, watch: watch as CanvasDataSource["watch"] });

/** Refuse an unknown field: a misspelt filter must not quietly return everything. */
const only = (input: Row, ...fields: string[]) =>
	Object.keys(input).every((key) => fields.includes(key));

export function createCanvasDataSources(deps: CanvasDataDependencies): CanvasDataSources {
	const { api, communication } = deps;
	return {
		"narrators.list": source(
			(input) => {
				const { projectId, status, limit = 50, cursor } = input;
				if (
					!only(input, "projectId", "status", "limit", "cursor") ||
					(projectId !== undefined && !isCanvasNarratorId(projectId)) ||
					(status !== undefined && !STATUSES.includes(status as string)) ||
					!Number.isSafeInteger(limit) ||
					(limit as number) < 1 ||
					(limit as number) > CANVAS_DATA_LIMITS.page ||
					(cursor !== undefined && (typeof cursor !== "string" || cursor.length > 1024))
				)
					return null;
				return { projectId, status, limit, cursor } as {
					projectId?: string;
					status?: string;
					limit: number;
					cursor?: string;
				};
			},
			(input, emit, live) =>
				watchNarrators(
					deps,
					{
						load: async () => {
							const { items, nextCursor } = await api.listNarratorsPaginated(input);
							return { items: items.map(toCanvasNarrator), nextCursor };
						},
						live,
						openEnded: input.cursor === undefined,
					},
					emit,
				),
		),
		"narrators.get": source(
			(input) => {
				const { ids, branch = false, recentTools = false } = input;
				if (
					!only(input, "ids", "branch", "recentTools") ||
					!Array.isArray(ids) ||
					!ids.length ||
					ids.length > CANVAS_DATA_LIMITS.ids ||
					!ids.every(isCanvasNarratorId) ||
					typeof branch !== "boolean" ||
					typeof recentTools !== "boolean"
				)
					return null;
				return { ids: [...new Set(ids as string[])], branch, recentTools };
			},
			({ ids, branch, recentTools }, emit, live) =>
				watchNarrators(
					deps,
					{
						load: async (signal, admit) => {
							const rows = new Map<string, Row>();
							await eachLimited(ids, async (id) => {
								signal.throwIfAborted();
								try {
									rows.set(id, (await api.getNarrator(id, signal)) as Row);
								} catch (error) {
									if (!isDenied(error)) throw error;
								}
							});
							signal.throwIfAborted();
							const items = ids.map((id) => rows.get(id)).filter((row) => row !== undefined);
							if (recentTools) await Promise.all(items.map(admit));
							return { items: items.map(toCanvasNarrator) };
						},
						live,
						branch,
						recentTools,
					},
					emit,
				),
		),
		"narrators.graph": source(
			(input) =>
				only(input, "id") && isCanvasNarratorId(input.id)
					? { kind: "narrator" as const, narratorId: input.id }
					: null,
			(scope, emit) => {
				const read = () => {
					const { topology, status } = communication.getSnapshot(scope);
					if (status === "live" && topology)
						emit({ status: "live", data: toCanvasGraph(topology) });
					else if (status === "denied") emit({ status: "error", code: "denied" });
					else if (status === "unavailable") emit({ status: "error", code: "failed" });
					else if (status === "disconnected") emit({ status: "reconnecting" });
				};
				const stop = communication.watch(scope, read);
				read();
				return stop;
			},
		),
		"narrators.tasks": source(
			(input) => (only(input, "id") && isCanvasNarratorId(input.id) ? input.id : null),
			(id, emit) =>
				watchSession(
					deps,
					id,
					["outline_tasks_changed", "spec_changed", "status_change"],
					async (signal) => {
						const row = (await api.getNarrator(id, signal)) as Row;
						if (row.taskBackend === "outline")
							return { status: "live", data: boardTasks(await api.getSessionTaskBoard(id)) };
						const { tasks } = (await api.readSpecTasks(id)).document;
						const items: CanvasTask[] = tasks.map((task) => ({
							id: null,
							title: task.text,
							status: task.status,
						}));
						return { status: "live", data: { items, canAdd: false, truncated: false } };
					},
					emit,
				),
		),
		"narrators.messages": source(
			(input) => {
				const { id, limit = 20 } = input;
				if (
					!only(input, "id", "limit") ||
					!isCanvasNarratorId(id) ||
					!Number.isSafeInteger(limit) ||
					(limit as number) < 1 ||
					(limit as number) > CANVAS_DATA_LIMITS.messages
				)
					return null;
				return { id, limit: limit as number };
			},
			({ id, limit }, emit) =>
				watchSession(
					deps,
					id,
					["status_change"],
					async (signal) => {
						const row = (await api.getNarrator(id, signal)) as Row;
						if (!(await deps.mayReadMessages(row)))
							return { status: "error", code: "switched_off" };
						return { status: "live", data: await api.getRecentMessages(id, limit, signal) };
					},
					emit,
				),
		),
		"projects.list": source(
			(input) => (only(input) ? {} : null),
			(_input, emit) =>
				readOnce(
					async () => ({
						items: (await api.listProjects()).map((row) => ({
							id: String(row.id),
							name: text(row.name),
							status: text(row.status),
							createdAt: text(row.createdAt),
							updatedAt: text(row.updatedAt),
						})),
					}),
					emit,
				),
		),
		"models.list": source(
			(input) => {
				const { query, limit = 50 } = input;
				if (
					!only(input, "query", "limit") ||
					(query !== undefined && (typeof query !== "string" || query.length > 200)) ||
					!Number.isSafeInteger(limit) ||
					(limit as number) < 1 ||
					(limit as number) > CANVAS_DATA_LIMITS.models
				)
					return null;
				return { q: query as string | undefined, limit: limit as number };
			},
			(input, emit) =>
				readOnce(async () => {
					const { items, hasMore } = await api.listModels(input);
					return {
						items: items.map(({ value, label, provider = null }) => ({ value, label, provider })),
						hasMore,
					};
				}, emit),
		),
	};
}
