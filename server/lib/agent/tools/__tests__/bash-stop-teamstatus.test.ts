import { afterAll, describe, expect, mock, spyOn, test } from "bun:test";
import { delegationRegistration } from "@server/lib/validators/runtime-registration";
import {
	compileDelegationPolicy,
	resolveRuntimePolicy,
	UNRESTRICTED_RUNTIME_POLICY,
} from "@server/services/agent-runtime/policy";
import { BackgroundBashLifecycle } from "@server/services/background-bash-lifecycle";
import * as oauthRuntime from "@server/services/oauth-narrator-runtime-policy";
import * as traitLayers from "@server/services/trait-layer-service";
import {
	getUpdateCoordinationStatus,
	resetUpdateCoordinationForTests,
	scheduleUpdate,
	tryAcquireFinalUpdateExecution,
	waitForBackgroundBashDrain,
} from "@server/services/update-coordinator";
import type { ExecHandle, ExecutionBackend } from "../../execution/backend";
import { localBackend } from "../../execution/local-backend";
import { toolRegistry } from "../../tool-registry";
import { PLAN_MODE_ALLOWED_TOOLS, type ToolContext } from "../../types";
import "../index";
import {
	bashTool,
	detachBashProcess,
	resolveBashTimeoutMs,
	setBashKillSettleGraceMsForTests,
	updateBashTimeout,
} from "../bash";
import { stopTool } from "../stop";
import { teamStatusTool } from "../team-status";

// --- Background task service stub (drives list/cancel behaviour) ---

type FakeTask = {
	id: string;
	parentNarratorId: string;
	type: "bash" | "agent";
	subagentNarratorId?: string;
	backgroundKind?: "task" | "service";
	error?: string;
	status: string;
	effectiveStatus?: string;
	command: string | null;
	alias: string | null;
	title: string | null;
	canCancelActiveWork: boolean;
};

const tasks = new Map<string, FakeTask>();
const cancelled: string[] = [];
const cancelledAgents: string[] = [];
const taskOutput = new Map<string, string>();
const abortControllers = new Map<string, AbortController>();
const killHandlers = new Map<string, () => void>();
let bashLifecycle = new BackgroundBashLifecycle();

const realBackgroundTaskServiceModule = {
	...(await import("@server/services/background-task-service")),
};
const realNarratorServiceModule = {
	...(await import("@server/services/narrator-service")),
};
const realNarratorSubagentModule = {
	...(await import("@server/services/narrator-subagent")),
};
const realAgentRuntimeRunModule = {
	...(await import("@server/services/agent-runtime/run")),
};

const fakeBackgroundTaskService = {
	runBashStartup<T>(start: () => Promise<T>): Promise<T> {
		bashLifecycle.assertAdmission();
		return bashLifecycle.trackTerminal(start());
	},
	trackBashCollector<T>(
		id: string,
		_controller: AbortController,
		work: Promise<T>,
		processStarted = true,
	): Promise<T> {
		return bashLifecycle.trackCollector(id, work, processStarted);
	},
	markBashCollectorStarted(id: string): void {
		bashLifecycle.markCollectorStarted(id);
	},
	async getById(id: string) {
		return tasks.get(id) ?? null;
	},
	async getByAlias(alias: string, parentNarratorId: string) {
		for (const task of tasks.values()) {
			if (task.alias === alias && task.parentNarratorId === parentNarratorId) return task;
		}
		return null;
	},
	async listSummariesByParent(parentNarratorId: string) {
		return [...tasks.values()].filter((t) => t.parentNarratorId === parentNarratorId);
	},
	async listSummariesByParents(parentNarratorIds: string[]) {
		const parentIds = new Set(parentNarratorIds);
		return [...tasks.values()].filter((t) => parentIds.has(t.parentNarratorId));
	},
	// Mirrors the real bounded view: bash rows only, running first, then a short
	// terminal tail, with the remainder reported rather than dropped silently.
	async listTeamBashTasks(input: {
		parentNarratorIds: string[];
		teamRootId?: string;
		limit: number;
		recentTerminalLimit: number;
		query?: string;
	}) {
		const parentIds = new Set(input.parentNarratorIds);
		if (input.teamRootId) {
			for (const n of narrators.values()) {
				if (n.parentNarratorId === input.teamRootId) parentIds.add(n.id);
			}
		}
		const needle = input.query?.trim().toLowerCase();
		const matching = [...tasks.values()]
			.filter((t) => t.type === "bash" && parentIds.has(t.parentNarratorId))
			.filter((t) => {
				if (!needle) return true;
				return [t.alias, t.title, t.command].some((field) =>
					(field ?? "").toLowerCase().includes(needle),
				);
			})
			.reverse();
		const running = matching.filter((t) => t.status === "running");
		const terminal = matching.filter((t) => t.status !== "running");
		const terminalLimit = needle ? input.limit : input.recentTerminalLimit;
		const shownRunning = running.slice(0, input.limit);
		const shownTerminal = terminal.slice(
			0,
			Math.min(Math.max(input.limit - shownRunning.length, 0), terminalLimit),
		);
		const shown = [...shownRunning, ...shownTerminal];
		return {
			tasks: shown,
			omitted: Math.max(matching.length - shown.length, 0),
			omittedCapped: false,
		};
	},
	async cancel(id: string) {
		const task = tasks.get(id);
		if (!task || task.status !== "running") return false;
		abortControllers.get(id)?.abort();
		killHandlers.get(id)?.();
		// Let process-exit callbacks race the durable cancellation update.
		await Promise.resolve();
		task.status = "cancelled";
		cancelled.push(id);
		return true;
	},
	async createBashTask(input: {
		id: string;
		parentNarratorId: string;
		command: string;
		backgroundKind?: "task" | "service";
		alias?: string;
		title?: string;
	}) {
		tasks.set(input.id, {
			id: input.id,
			parentNarratorId: input.parentNarratorId,
			type: "bash",
			status: "running",
			command: input.command,
			backgroundKind: input.backgroundKind ?? "task",
			alias: input.alias ?? null,
			title: input.title ?? null,
			canCancelActiveWork: true,
		});
		return tasks.get(input.id);
	},
	registerAbortController(id: string, controller: AbortController) {
		abortControllers.set(id, controller);
	},
	registerKillHandler(id: string, kill: () => void) {
		killHandlers.set(id, kill);
	},
	isCancellationRequested(id: string) {
		return abortControllers.get(id)?.signal.aborted ?? false;
	},
	async markCancelled(id: string) {
		if (!bashLifecycle.canStartTerminal(id)) return;
		const task = tasks.get(id);
		if (task) task.status = "cancelled";
	},
	appendOutput(id: string, output: string) {
		taskOutput.set(id, (taskOutput.get(id) ?? "") + output);
	},
	getOutputBuffer(id: string) {
		return taskOutput.get(id) ?? "";
	},
	async markCompleted(id: string) {
		if (!bashLifecycle.canStartTerminal(id)) return;
		const task = tasks.get(id);
		if (task) task.status = "completed";
	},
	async markFailed(id: string, error: string) {
		if (!bashLifecycle.canStartTerminal(id)) return;
		const task = tasks.get(id);
		if (task) {
			task.status = "failed";
			task.error = error;
		}
	},
	async markTimedOut(id: string) {
		if (!bashLifecycle.canStartTerminal(id)) return;
		const task = tasks.get(id);
		if (task) task.status = "failed";
	},
};

mock.module("@server/services/background-task-service", () => ({
	backgroundTaskService: fakeBackgroundTaskService,
	getBackgroundTaskTerminalVersion: () => null,
	resolveBackgroundTaskEffectiveStatus: (input: { taskStatus: string }) => input.taskStatus,
}));

// --- narrator service stub (drives sibling subagent listing) ---

type FakeNarrator = {
	id: string;
	parentNarratorId: string | null;
	variant: string;
	status: string;
	title: string | null;
	lastActivityAt?: string;
	traits?: string[];
	runtimeRegistrationJson?: unknown;
};

/** Delegated rows are stored registered: their creator holds the control grant. */
class NarratorFixtures extends Map<string, FakeNarrator> {
	override set(id: string, narrator: FakeNarrator) {
		const delegated = narrator.parentNarratorId && narrator.variant.startsWith("subagent");
		return super.set(
			id,
			delegated && narrator.runtimeRegistrationJson === undefined
				? {
						...narrator,
						runtimeRegistrationJson: delegationRegistration(
							narrator.parentNarratorId as string,
							narrator.variant.slice("subagent:".length) || "general",
						),
					}
				: narrator,
		);
	}
}

const narrators = new NarratorFixtures();

const fakeNarratorService = {
	async listSubagentsForBroadcast(parentNarratorId: string, senderId: string, now = Date.now()) {
		const team = [...narrators.values()].filter(
			(n) =>
				n.parentNarratorId === parentNarratorId &&
				n.id !== senderId &&
				n.variant.startsWith("subagent:"),
		);
		const idle = team.filter(
			(n) =>
				n.status === "idle" &&
				n.lastActivityAt &&
				Date.parse(n.lastActivityAt) >= now - 3_600_000 &&
				Date.parse(n.lastActivityAt) <= now,
		);
		return {
			targets: team.filter((n) => n.status === "working" || n.status === "waiting").slice(0, 101),
			recentIdle: idle
				.slice(0, 100)
				.map((n) => ({ ...n, lastActivityAt: n.lastActivityAt as string })),
			recentIdleTruncated: idle.length > 100,
		};
	},
	async listTeamMembers(parentNarratorId: string) {
		return [...narrators.values()].filter((n) => n.parentNarratorId === parentNarratorId);
	},
	// Mirrors the real bounded view: active members first, then newest, with the
	// remainder reported. Insertion order stands in for `createdAt`.
	async listSubagentsForTeamView(input: {
		parentNarratorId: string;
		limit: number;
		query?: string;
	}) {
		const needle = input.query?.trim().toLowerCase();
		const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-");
		const matching = [...narrators.values()]
			.filter((n) => n.parentNarratorId === input.parentNarratorId)
			.filter((n) => {
				if (!needle) return true;
				return (
					n.id.toLowerCase().startsWith(needle) ||
					(n.title ?? "").toLowerCase().includes(needle) ||
					(n.title ? slug(n.title).includes(needle) : false)
				);
			})
			.reverse()
			.sort((a, b) => {
				const rank = (s: string) => (s === "working" || s === "waiting" ? 0 : 1);
				return rank(a.status) - rank(b.status);
			});
		const shown = matching.slice(0, input.limit);
		return {
			subagents: shown,
			omitted: Math.max(matching.length - shown.length, 0),
			omittedCapped: false,
		};
	},
	// Mirrors the real nested view: each listed member's own helpers, capped per member.
	async listNestedSubagentsForTeamView(parentIds: readonly string[], perParent: number) {
		const result = new Map<string, { subagents: FakeNarrator[]; total: number }>();
		for (const parentId of parentIds) {
			const children = [...narrators.values()].filter((n) => n.parentNarratorId === parentId);
			if (children.length > 0)
				result.set(parentId, { subagents: children.slice(0, perParent), total: children.length });
		}
		return result;
	},
	async getById(id: string) {
		const n = narrators.get(id);
		if (!n) throw new Error("narrator not found");
		return n;
	},
};

mock.module("@server/services/narrator-service", () => ({
	...realNarratorServiceModule,
	narratorService: fakeNarratorService,
}));

// --- Team collaboration stub (drives file-change and message assertions) ---

type DeliveredMessage = {
	targetId: string;
	parentNarratorId?: string;
	message: {
		fromId: string;
		fromTitle: string | null;
		fromType: string;
		text: string;
		isBroadcast: boolean;
	};
};

const teamFileChanges = new Map<string, Map<string, Set<string>>>();
const deliveredMessages: DeliveredMessage[] = [];
let deliveryHook: ((targetId: string) => Promise<string | undefined>) | undefined;

// Stop(agent) validates the controller and cancels the session's live run directly.
// Historical task handles never own that cancellation; observe both paths separately.
const liveRuns = new Set<string>();
mock.module("@server/services/agent-runtime/run", () => ({
	...realAgentRuntimeRunModule,
	async controlRun(narratorId: string, action: { kind: string }) {
		cancelledAgents.push(`${action.kind}:${narratorId}`);
		return action.kind === "cancel" && liveRuns.delete(narratorId);
	},
}));

mock.module("@server/services/narrator-subagent", () => ({
	registerTaskAlias(_parentNarratorId: string, _taskId: string, title?: string) {
		return { alias: title || "background-bash", conflicted: false };
	},
	getTeamFileChanges(parentNarratorId: string) {
		return teamFileChanges.get(parentNarratorId) ?? new Map();
	},
	deliverTeamMessage(
		targetId: string,
		message: DeliveredMessage["message"],
		parentNarratorId?: string,
	) {
		deliveredMessages.push({ targetId, message, parentNarratorId });
		return deliveryHook ? deliveryHook(targetId) : `delivery-${targetId}`;
	},
}));

// --- Selector resolution stub ---
// TeamStatus prints each member's ALIAS, so `target_id` is very likely an alias.
// `file_changes`/`send` index by real narrator id, so the tool resolves selectors
// through the same resolver Send/Await use. Mirror its selector grammar here
// (exact id, id prefix, title, title slug) so these tests exercise the real
// alias→id hop rather than a pass-through.
const realAgentCommunicationModule = {
	...(await import("@server/services/agent-communication")),
};

mock.module("@server/services/agent-communication", () => ({
	...realAgentCommunicationModule,
	async resolveSubagentTargets({ callerNarratorId, id }: { callerNarratorId: string; id: string }) {
		const caller = narrators.get(callerNarratorId);
		const teamParentId = caller?.parentNarratorId ?? callerNarratorId;
		const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-");
		const matches = [...narrators.values()].filter(
			(n) =>
				n.parentNarratorId === teamParentId &&
				(n.id === id ||
					n.id.startsWith(id) ||
					n.title === id ||
					(n.title ? slug(n.title) === id : false)),
		);
		if (matches.length !== 1) throw new Error(`No accessible subagent found for "${id}"`);
		return matches;
	},
}));

// These in-memory narrator fixtures are ordinary (non-OAuth) sessions with no stored
// ceiling; the real ceiling path is covered by narrator-unified-runtime-contract.test.ts.
spyOn(oauthRuntime, "assertOAuthNarratorRuntimeActive").mockResolvedValue(null);
const ceilingSpy = spyOn(traitLayers, "resolveNarratorRuntimePolicy").mockResolvedValue(
	UNRESTRICTED_RUNTIME_POLICY,
);

afterAll(() => {
	mock.module("@server/services/background-task-service", () => realBackgroundTaskServiceModule);
	mock.module("@server/services/narrator-service", () => realNarratorServiceModule);
	mock.module("@server/services/narrator-subagent", () => realNarratorSubagentModule);
	mock.module("@server/services/agent-runtime/run", () => realAgentRuntimeRunModule);
	mock.module("@server/services/agent-communication", () => realAgentCommunicationModule);
	mock.restore();
});

function makeCtx(narratorId: string, parentNarratorId?: string): ToolContext {
	return {
		narratorId,
		cwd: ".",
		signal: new AbortController().signal,
		locale: "en",
		parentNarratorId,
		requestPermission: async () => ({ behavior: "allow" as const }),
	};
}

function seed() {
	bashLifecycle = new BackgroundBashLifecycle();
	tasks.clear();
	taskOutput.clear();
	abortControllers.clear();
	killHandlers.clear();
	cancelled.length = 0;
	cancelledAgents.length = 0;
	liveRuns.clear();
	narrators.clear();
	// Team roots are read from their own rows; nobody controls these primaries.
	for (const id of ["primary", "parent"])
		narrators.set(id, {
			id,
			parentNarratorId: null,
			variant: "primary",
			status: "idle",
			title: null,
		});
	teamFileChanges.clear();
	deliveredMessages.length = 0;
	deliveryHook = undefined;
}

describe("Bash background kinds", () => {
	test("public and normal-session raw schemas expose background_kind", () => {
		for (const schema of [bashTool.rawJsonSchema]) {
			expect(schema?.additionalProperties).toBe(false);
			const properties = schema?.properties as Record<string, unknown>;
			expect(properties.background_kind).toMatchObject({
				type: "string",
				enum: ["task", "service"],
				default: "task",
			});
			expect(properties.background_kind).toHaveProperty(
				"description",
				expect.stringContaining("service needs run_in_background"),
			);
		}
	});

	test("static raw schema retains background metadata regardless of runtime restrictions", () => {
		const schema = bashTool.rawJsonSchema;
		const properties = schema?.properties as Record<string, { description: string }>;
		expect(properties.background_kind).toMatchObject({
			type: "string",
			enum: ["task", "service"],
			default: "task",
		});
		expect(properties.background_kind.description).toContain("service");
		expect(properties.run_in_background.description).not.toContain("Forbidden");
		expect(properties).not.toHaveProperty("stop");
	});
	test("services do not implicitly opt out of the background timeout", () => {
		const args = bashTool.parameters.parse({
			command: "dev-server",
			run_in_background: true,
			background_kind: "service",
		}) as { run_in_background: boolean; timeout?: number };
		expect(resolveBashTimeoutMs(args.run_in_background, args.timeout)).toBe(5 * 60 * 60 * 1_000);
		expect(resolveBashTimeoutMs(true, 0)).toBeUndefined();
	});

	test("aborted service admission is cancelled rather than failed", async () => {
		seed();
		const controller = new AbortController();
		const ctx = makeCtx("parent");
		ctx.signal = controller.signal;
		const release = mock(() => {});
		ctx.updateExecutionLease = {
			kind: "background_bash",
			setNarratorId() {},
			transfer() {
				controller.abort();
				return true;
			},
			release,
		};
		await bashTool.execute(
			{ command: "true", run_in_background: true, background_kind: "service" },
			ctx,
		);
		const task = [...tasks.values()][0];
		expect(task.status).toBe("cancelled");
		expect(task.error).toBeUndefined();
		expect(release).toHaveBeenCalledTimes(1);
	});
	test("remote service uses shared metadata and cancellation beats an exit-zero callback", async () => {
		seed();
		let finish!: (code: number) => void;
		const exited = new Promise<number>((resolve) => {
			finish = resolve;
		});
		const handle: ExecHandle = {
			exited,
			onData() {},
			isExited: () => false,
			kill: async () => {
				finish(0);
			},
		};
		const execCommand = mock(async () => handle);
		const backend: ExecutionBackend = Object.assign(Object.create(localBackend), {
			kind: "remote",
			deviceId: "remote-fixture",
			defaultCwd: "/workspace",
			execCommand,
		});
		const ctx = makeCtx("parent");
		ctx.resolveBackend = () => backend;
		ctx.executionTarget = {
			deviceId: "remote-fixture",
			backendKind: "remote",
			cwd: "/workspace",
			pathFlavor: backend.pathFlavor,
			runtimeGeneration: backend.runtimeGeneration,
			selectionSource: "explicit",
		};
		await bashTool.execute(
			{ command: "dev-server", run_in_background: true, background_kind: "service" },
			ctx,
		);
		const task = [...tasks.values()][0];
		expect(task.backgroundKind).toBe("service");
		const deadline = Date.now() + 2_000;
		while (!killHandlers.has(task.id) && Date.now() < deadline) await Bun.sleep(1);
		expect(execCommand).toHaveBeenCalledTimes(1);
		expect(execCommand.mock.calls[0]).not.toContainEqual(
			expect.objectContaining({ backgroundKind: "service" }),
		);
		const listing = await teamStatusTool.execute({ action: "list_bash" }, ctx);
		expect(listing.output).toContain("kind=bash | background_kind=service");
		// Simulate a cancel controller owned by another generation/runtime: only
		// the synchronous service signal is available to the exit callback.
		abortControllers.set(task.id, new AbortController());
		abortControllers.get(task.id)?.abort();
		finish(0);
		while (task.status === "running" && Date.now() < deadline) await Bun.sleep(1);
		expect(task.status).toBe("cancelled");
		expect(task.error).toBeUndefined();
	});

	test.each(["task", "service"] as const)(
		"maintenance drains %s startup but only waits for finite task completion",
		async (backgroundKind) => {
			seed();
			resetUpdateCoordinationForTests();
			const startup = Promise.withResolvers<ExecHandle>();
			const spawnRequested = Promise.withResolvers<void>();
			const monitored = Promise.withResolvers<void>();
			const exit = Promise.withResolvers<number>();
			const released = Promise.withResolvers<void>();
			const completionEntered = Promise.withResolvers<void>();
			const persistCompletion = Promise.withResolvers<void>();
			const markCompleted = fakeBackgroundTaskService.markCompleted;
			const completionSpy =
				backgroundKind === "task"
					? spyOn(fakeBackgroundTaskService, "markCompleted").mockImplementation(async (id) => {
							completionEntered.resolve();
							await persistCompletion.promise;
							await markCompleted(id);
						})
					: undefined;
			const handle: ExecHandle = {
				exited: exit.promise,
				onData() {
					monitored.resolve();
				},
				isExited: () => false,
				kill: mock(async () => exit.resolve(0)),
			};
			const backend: ExecutionBackend = Object.assign(Object.create(localBackend), {
				kind: "remote",
				deviceId: "remote-fixture",
				defaultCwd: "/workspace",
				execCommand: async () => {
					spawnRequested.resolve();
					return startup.promise;
				},
			});
			const ctx = makeCtx("parent");
			ctx.resolveBackend = () => backend;
			ctx.executionTarget = {
				deviceId: "remote-fixture",
				backendKind: "remote",
				cwd: "/workspace",
				pathFlavor: backend.pathFlavor,
				runtimeGeneration: backend.runtimeGeneration,
				selectionSource: "explicit",
			};
			const lease = tryAcquireFinalUpdateExecution("background_bash", "parent");
			expect(lease).not.toBeNull();
			const release = mock(() => {
				lease?.release();
				released.resolve();
			});
			ctx.updateExecutionLease = {
				kind: "background_bash",
				setNarratorId() {},
				transfer: () => true,
				release,
			};
			try {
				await bashTool.execute(
					{ command: "fixture", run_in_background: true, background_kind: backgroundKind },
					ctx,
				);
				await spawnRequested.promise;
				const task = [...tasks.values()][0];
				scheduleUpdate(undefined, "system_shutdown");
				let drained = false;
				const drain = waitForBackgroundBashDrain().then(() => {
					drained = true;
				});
				await Promise.resolve();
				expect(drained).toBe(false);
				expect(getUpdateCoordinationStatus().pendingBackgroundBashCount).toBe(1);
				expect(release).not.toHaveBeenCalled();

				startup.resolve(handle);
				await monitored.promise;
				expect(killHandlers.has(task.id)).toBe(true);
				if (backgroundKind === "service") {
					await drain;
					expect(getUpdateCoordinationStatus().pendingBackgroundBashCount).toBe(0);
					expect(release).toHaveBeenCalledTimes(1);
				} else {
					expect(drained).toBe(false);
					expect(getUpdateCoordinationStatus().pendingBackgroundBashCount).toBe(1);
					expect(release).not.toHaveBeenCalled();
				}
				expect(task.status).toBe("running");
				expect(handle.kill).not.toHaveBeenCalled();

				exit.resolve(0);
				if (backgroundKind === "task") {
					await completionEntered.promise;
					expect(drained).toBe(false);
					expect(getUpdateCoordinationStatus().pendingBackgroundBashCount).toBe(1);
					expect(release).not.toHaveBeenCalled();
					persistCompletion.resolve();
				}
				await drain;
				await released.promise;
				// Service release precedes exit, so allow the durable terminal callback to settle.
				const deadline = Date.now() + 2_000;
				while (task.status === "running" && Date.now() < deadline) await Bun.sleep(1);
				expect(task.status).toBe(backgroundKind === "service" ? "failed" : "completed");
				expect(release).toHaveBeenCalledTimes(1);
			} finally {
				startup.resolve(handle);
				exit.resolve(0);
				persistCompletion.resolve();
				await released.promise;
				completionSpy?.mockRestore();
				resetUpdateCoordinationForTests();
			}
		},
	);

	test.each([false, true])(
		"collector shutdown owns delayed exit and cancellation persistence, reject=%s",
		async (rejectPersistence) => {
			seed();
			const exit = Promise.withResolvers<number>();
			const monitored = Promise.withResolvers<void>();
			const terminalEntered = Promise.withResolvers<void>();
			const persisted = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			const kill = mock(async () => {});
			const handle: ExecHandle = {
				exited: exit.promise,
				onData: () => monitored.resolve(),
				isExited: () => false,
				kill,
			};
			const backend: ExecutionBackend = Object.assign(Object.create(localBackend), {
				kind: "remote",
				deviceId: "remote-fixture",
				defaultCwd: "/workspace",
				execCommand: async () => handle,
			});
			const ctx = makeCtx("parent");
			ctx.resolveBackend = () => backend;
			const release = mock(() => released.resolve());
			ctx.updateExecutionLease = {
				kind: "background_bash",
				setNarratorId() {},
				transfer: () => true,
				release,
			};
			const markCancelled = fakeBackgroundTaskService.markCancelled;
			const cancellation = spyOn(fakeBackgroundTaskService, "markCancelled").mockImplementation(
				async (id) => {
					terminalEntered.resolve();
					await persisted.promise;
					await markCancelled(id);
				},
			);
			let drain: Promise<void> | undefined;
			try {
				await bashTool.execute({ command: "fixture", run_in_background: true }, ctx);
				await monitored.promise;
				const task = [...tasks.values()][0];
				abortControllers.get(task.id)?.abort();
				killHandlers.get(task.id)?.();
				expect(kill).toHaveBeenCalledTimes(1);
				bashLifecycle.stop();
				drain = bashLifecycle.drain();
				// A rejected drain also has an immediate receiver, independently of the assertion below.
				void drain.catch(() => {});
				expect(bashLifecycle.getSnapshot().collectors).toBe(1);
				expect(release).not.toHaveBeenCalled();
				exit.resolve(0);
				await terminalEntered.promise;
				expect(bashLifecycle.getSnapshot().pending).toBeGreaterThan(0);
				expect(release).not.toHaveBeenCalled();
				if (rejectPersistence) {
					persisted.reject(new Error("fixture cancellation persistence failed"));
					await expect(drain).rejects.toThrow("lifecycle failed");
					expect(bashLifecycle.getSnapshot().failed).toBeGreaterThan(0);
					await expect(bashLifecycle.drain()).rejects.toThrow("lifecycle failed");
				} else {
					persisted.resolve();
					await drain;
					expect(task.status).toBe("cancelled");
				}
				await released.promise;
				expect(cancellation).toHaveBeenCalledTimes(1);
				expect(release).toHaveBeenCalledTimes(1);
				expect(bashLifecycle.getSnapshot().pending).toBe(0);
			} finally {
				exit.resolve(0);
				persisted.resolve();
				await drain?.catch(() => {});
				cancellation.mockRestore();
			}
		},
	);

	test("preserve drains admitted task creation and settles an undispatched task", async () => {
		seed();
		const created = Promise.withResolvers<void>();
		const releaseCreation = Promise.withResolvers<void>();
		const execCommand = mock(async () => {
			throw new Error("Undispatched Bash must not start after preserve");
		});
		const backend: ExecutionBackend = Object.assign(Object.create(localBackend), {
			kind: "remote",
			deviceId: "remote-fixture",
			defaultCwd: "/workspace",
			execCommand,
		});
		const ctx = makeCtx("parent");
		ctx.resolveBackend = () => backend;
		const createTask = fakeBackgroundTaskService.createBashTask;
		const creation = spyOn(fakeBackgroundTaskService, "createBashTask").mockImplementation(
			async (input) => {
				const task = await createTask(input);
				created.resolve();
				await releaseCreation.promise;
				return task;
			},
		);
		const tool = bashTool.execute({ command: "fixture", run_in_background: true }, ctx);
		let drain: Promise<void> | undefined;
		try {
			await created.promise;
			bashLifecycle.stop({ preserveProcesses: true });
			drain = bashLifecycle.drain();
			expect(bashLifecycle.getSnapshot().pending).toBeGreaterThan(0);
			releaseCreation.resolve();
			await tool;
			await drain;
			expect(execCommand).not.toHaveBeenCalled();
			expect([...tasks.values()][0]).toMatchObject({
				status: "failed",
				error: expect.stringContaining("admission is stopped"),
			});
			expect(bashLifecycle.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
		} finally {
			releaseCreation.resolve();
			await Promise.allSettled([tool, drain].filter(Boolean));
			creation.mockRestore();
		}
	});

	test("failed service startup persists failure and releases the drain lease once", async () => {
		seed();
		resetUpdateCoordinationForTests();
		const startup = Promise.withResolvers<ExecHandle>();
		const released = Promise.withResolvers<void>();
		const backend: ExecutionBackend = Object.assign(Object.create(localBackend), {
			kind: "remote",
			deviceId: "remote-fixture",
			defaultCwd: "/workspace",
			execCommand: () => startup.promise,
		});
		const ctx = makeCtx("parent");
		ctx.resolveBackend = () => backend;
		const lease = tryAcquireFinalUpdateExecution("background_bash", "parent");
		const release = mock(() => {
			lease?.release();
			released.resolve();
		});
		ctx.updateExecutionLease = {
			kind: "background_bash",
			setNarratorId() {},
			transfer: () => true,
			release,
		};
		try {
			await bashTool.execute(
				{ command: "fixture", run_in_background: true, background_kind: "service" },
				ctx,
			);
			scheduleUpdate(undefined, "system_shutdown");
			expect(getUpdateCoordinationStatus().pendingBackgroundBashCount).toBe(1);
			startup.reject(new Error("fixture spawn failure"));
			await released.promise;
			await waitForBackgroundBashDrain();
			expect([...tasks.values()][0]).toMatchObject({
				status: "failed",
				error: expect.stringContaining("fixture spawn failure"),
			});
			expect(release).toHaveBeenCalledTimes(1);
		} finally {
			resetUpdateCoordinationForTests();
		}
	});

	test("schema defaults commands to task and rejects legacy stop", () => {
		expect(bashTool.parameters.parse({ command: "true" })).toMatchObject({
			background_kind: "task",
		});
		expect(bashTool.parameters.safeParse({ stop: "id" }).success).toBe(false);
		expect(
			bashTool.parameters.safeParse({ command: "true", background_kind: "service" }).success,
		).toBe(false);
		expect(bashTool.parameters.safeParse({ stop: "id", background_kind: "task" }).success).toBe(
			false,
		);
		expect(
			bashTool.parameters.safeParse({
				command: "true",
				run_in_background: true,
				background_kind: "service",
			}).success,
		).toBe(true);
	});

	test("direct execution rejects invalid kind combinations before permissions", async () => {
		const ctx = makeCtx("parent");
		let permissions = 0;
		ctx.requestPermission = async () => {
			permissions++;
			return { behavior: "allow" };
		};
		for (const args of [
			{ command: "true", background_kind: "other" },
			{ command: "true", background_kind: "service" },
			{ stop: "id", background_kind: "task" },
		])
			expect((await bashTool.execute(args, ctx)).isError).toBe(true);
		expect(permissions).toBe(0);
	});

	for (const backgroundKind of ["task", "service"] as const) {
		test(`${backgroundKind} exit zero has the correct terminal outcome`, async () => {
			seed();
			const result = await bashTool.execute(
				{ command: "true", run_in_background: true, background_kind: backgroundKind },
				makeCtx("parent"),
			);
			expect(result.isError).toBeFalsy();
			expect(result.output).toContain(`Background bash ${backgroundKind} started`);
			const task = [...tasks.values()][0];
			expect(task.backgroundKind).toBe(backgroundKind);
			const deadline = Date.now() + 2_000;
			while (task.status === "running" && Date.now() < deadline) await Bun.sleep(1);
			expect(task.status).toBe(backgroundKind === "service" ? "failed" : "completed");
			if (backgroundKind === "service")
				expect(task.error).toContain("exited unexpectedly (exit code: 0)");
		});
	}

	test("explicit service stop cancels rather than reporting an unexpected exit", async () => {
		seed();
		await bashTool.execute(
			{ command: "sleep 20", run_in_background: true, background_kind: "service" },
			makeCtx("parent"),
		);
		const task = [...tasks.values()][0];
		const deadline = Date.now() + 2_000;
		while (!killHandlers.has(task.id) && Date.now() < deadline) await Bun.sleep(1);
		expect(
			(await stopTool.execute({ type: "bash", id: task.id }, makeCtx("parent"))).isError,
		).toBeFalsy();
		await Bun.sleep(20);
		expect(task.status).toBe("cancelled");
		expect(task.error).toBeUndefined();
	});
});

describe("Stop tool", () => {
	test("Bash requires a nonblank command and does not expose legacy stop", () => {
		for (const args of [{}, { stop: "task-1" }, { command: "" }, { command: " \t\n" }])
			expect(bashTool.parameters.safeParse(args).success).toBe(false);
		expect(bashTool.parameters.safeParse({ command: "echo hi" }).success).toBe(true);
		const raw = bashTool.rawJsonSchema as {
			properties?: Record<string, unknown>;
			required?: string[];
		};
		expect(raw.required).toContain("command");
		expect(raw.properties).not.toHaveProperty("stop");
	});

	test("Stop schema requires an explicit type and nonblank trimmed id", () => {
		for (const args of [
			{},
			{ id: "task-1" },
			{ type: "bash" },
			{ type: "other", id: "task-1" },
			{ type: "bash", id: "" },
			{ type: "agent", id: " \t\n" },
		])
			expect(stopTool.parameters.safeParse(args).success).toBe(false);
		expect(stopTool.parameters.parse({ type: "bash", id: " task-1 " })).toEqual({
			type: "bash",
			id: "task-1",
		});
		expect(stopTool.rawJsonSchema?.required).toEqual(expect.arrayContaining(["type", "id"]));
	});

	test("stop without command cancels a running background bash task", async () => {
		seed();
		tasks.set("bash_1", {
			id: "bash_1",
			parentNarratorId: "parent",
			type: "bash",
			status: "running",
			command: "sleep 999",
			alias: "my-task",
			title: "Long task",
			canCancelActiveWork: true,
		});
		const result = await stopTool.execute({ type: "bash", id: "my-task" }, makeCtx("parent"));
		expect(result.isError).toBeFalsy();
		expect(result.output).toContain("cancelled");
		expect(cancelled).toEqual(["bash_1"]);
	});

	test("stop resolves by id and reports a non-running task", async () => {
		seed();
		tasks.set("bash_2", {
			id: "bash_2",
			parentNarratorId: "parent",
			type: "bash",
			status: "completed",
			command: "true",
			alias: null,
			title: null,
			canCancelActiveWork: false,
		});
		const result = await stopTool.execute({ type: "bash", id: "bash_2" }, makeCtx("parent"));
		expect(result.isError).toBe(true);
		expect(result.output).toContain("not running");
	});

	test("stop rejects tasks owned by another narrator", async () => {
		seed();
		tasks.set("bash_3", {
			id: "bash_3",
			parentNarratorId: "other-parent",
			type: "bash",
			status: "running",
			command: "sleep 1",
			alias: null,
			title: null,
			canCancelActiveWork: true,
		});
		const result = await stopTool.execute({ type: "bash", id: "bash_3" }, makeCtx("parent"));
		expect(result.isError).toBe(true);
		expect(result.output).toContain("does not belong");
	});

	test("bash stop rejects agent tasks before cancellation", async () => {
		seed();
		tasks.set("agent_1", {
			id: "agent_1",
			parentNarratorId: "parent",
			type: "agent",
			status: "running",
			command: null,
			alias: null,
			title: null,
			canCancelActiveWork: true,
		});
		const result = await stopTool.execute({ type: "bash", id: "agent_1" }, makeCtx("parent"));
		expect(result.isError).toBe(true);
		expect(result.output).toContain("agent");
		expect(cancelled).toEqual([]);
	});

	for (const selector of ["agent-task", "agent-alias"]) {
		test(`agent stop resolves historical ${selector} but cancels only the controlled live session`, async () => {
			seedAgentTask();
			liveRuns.add("child-agent");
			// A historical task controller is not the independent session's run controller.
			const runCancel = new AbortController();
			abortControllers.set("agent-task", runCancel);
			const result = await stopTool.execute(
				{ type: "agent", id: ` ${selector} ` },
				makeCtx("parent"),
			);
			expect(result.isError).toBeFalsy();
			expect(result.output).toContain("cancelled");
			expect(cancelled).toEqual([]);
			expect(runCancel.signal.aborted).toBe(false);
			expect(cancelledAgents).toEqual(["cancel:child-agent"]);
			expect(liveRuns.has("child-agent")).toBe(false);
			expect(tasks.get("agent-task")?.status).toBe("running");
		});
	}

	test("agent stop cancels a live run directly when its task handle is no longer running", async () => {
		seedAgentTask();
		const task = tasks.get("agent-task") as FakeTask;
		task.status = "completed";
		liveRuns.add("child-agent");
		const result = await stopTool.execute({ type: "agent", id: "agent-task" }, makeCtx("parent"));
		expect(result.isError).toBeFalsy();
		expect(result.output).toContain("cancelled");
		expect(cancelled).toEqual([]);
		expect(cancelledAgents).toEqual(["cancel:child-agent"]);
		expect(task.status).toBe("completed");
	});

	function seedAgentTask() {
		seed();
		tasks.set("agent-task", {
			id: "agent-task",
			parentNarratorId: "parent",
			type: "agent",
			subagentNarratorId: "child-agent",
			status: "running",
			command: null,
			alias: "agent-alias",
			title: "Agent task",
			canCancelActiveWork: true,
		});
		narrators.set("child-agent", {
			id: "child-agent",
			parentNarratorId: "parent",
			variant: "subagent:general",
			status: "working",
			title: "Child agent",
		});
	}

	test("a ceiling without orchestration cannot stop agents, even ones it controls", async () => {
		seedAgentTask();
		// Same rule for any caller: the delegation template's ceiling denies spawnAgent.
		ceilingSpy.mockResolvedValueOnce(
			resolveRuntimePolicy([compileDelegationPolicy({ template: "general" })]),
		);
		const result = await stopTool.execute(
			{ type: "agent", id: "agent-task" },
			makeCtx("parent", "grandparent"),
		);
		expect(result.isError).toBe(true);
		expect(result.output).toContain("capability ceiling");
		expect(cancelledAgents).toEqual([]);
		expect(cancelled).toEqual([]);
	});

	test("subagents can stop only their own Bash tasks", async () => {
		seedAgentTask();
		const task = tasks.get("agent-task") as FakeTask;
		task.type = "bash";
		const sibling = await stopTool.execute(
			{ type: "bash", id: task.id },
			makeCtx("sibling", "grandparent"),
		);
		expect(sibling.isError).toBe(true);
		expect(cancelled).toEqual([]);
		const own = await stopTool.execute(
			{ type: "bash", id: task.id },
			makeCtx("parent", "grandparent"),
		);
		expect(own.isError).toBeFalsy();
		expect(cancelled).toEqual([task.id]);
		expect(cancelledAgents).toEqual([]);
	});

	test("agent stop rejects a Bash task before calling either canceller", async () => {
		seedAgentTask();
		const task = tasks.get("agent-task") as FakeTask;
		task.type = "bash";
		const result = await stopTool.execute({ type: "agent", id: task.id }, makeCtx("parent"));
		expect(result.isError).toBe(true);
		expect(result.output).toContain("type bash");
		expect(cancelled).toEqual([]);
		expect(cancelledAgents).toEqual([]);
	});

	for (const invalid of ["foreign-task", "foreign-child", "primary-child", "missing-child"]) {
		test(`agent stop rejects ${invalid} without cancellation`, async () => {
			seedAgentTask();
			const task = tasks.get("agent-task") as FakeTask;
			const child = narrators.get("child-agent") as FakeNarrator;
			if (invalid === "foreign-task") {
				task.parentNarratorId = "other-parent";
				task.type = "bash";
			}
			if (invalid === "foreign-child") {
				child.parentNarratorId = "other-parent";
				child.runtimeRegistrationJson = delegationRegistration("other-parent", "general");
			}
			if (invalid === "primary-child") {
				child.variant = "primary";
				child.runtimeRegistrationJson = null;
			}
			if (invalid === "missing-child") narrators.clear();
			const result = await stopTool.execute({ type: "agent", id: task.id }, makeCtx("parent"));
			expect(result.isError).toBe(true);
			expect(result.output).toContain(
				invalid === "foreign-task" ? "does not belong" : "not a direct child",
			);
			expect(cancelled).toEqual([]);
			expect(cancelledAgents).toEqual([]);
			expect(task.status).toBe("running");
		});
	}

	test("agent stop reports a completed task without changing its terminal status", async () => {
		seedAgentTask();
		const task = tasks.get("agent-task") as FakeTask;
		task.status = "completed";
		const result = await stopTool.execute({ type: "agent", id: task.id }, makeCtx("parent"));
		expect(result.isError).toBe(true);
		expect(result.output).toContain("not running");
		expect(task.status).toBe("completed");
		expect(cancelled).toEqual([]);
	});

	test("invalid direct Stop calls cannot cancel or infer a target", async () => {
		seedAgentTask();
		for (const args of [
			{},
			{ id: "agent-task" },
			{ type: "agent" },
			{ type: "other", id: "agent-task" },
			{ type: "agent", id: "" },
			{ type: "bash", id: " \t\n" },
		]) {
			const result = await stopTool.execute(args, makeCtx("parent"));
			expect(result.isError).toBe(true);
			expect(result.output).toContain("Invalid Stop parameters");
		}
		expect(cancelled).toEqual([]);
		expect(cancelledAgents).toEqual([]);
	});

	test("stop rejects unknown task ids", async () => {
		seed();
		const result = await stopTool.execute({ type: "bash", id: "missing" }, makeCtx("parent"));
		expect(result.isError).toBe(true);
		expect(result.output).toContain("does not exist");
	});

	test("legacy Bash stop is explicitly rejected before command execution", async () => {
		seed();
		const ctx = makeCtx("parent");
		const requestPermission = mock(async () => ({ behavior: "allow" as const }));
		ctx.requestPermission = requestPermission;
		for (const args of [{ stop: "x" }, { command: "echo hi", stop: "x" }]) {
			const result = await bashTool.execute(args, ctx);
			expect(result.isError).toBe(true);
			expect(result.output).toContain("Stop");
		}
		expect(requestPermission).not.toHaveBeenCalled();
		expect(cancelled).toEqual([]);
	});

	test("neither command nor stop is an error", async () => {
		seed();
		const result = await bashTool.execute({}, makeCtx("parent"));
		expect(result.isError).toBe(true);
		expect(result.output).toContain("command");
	});

	test("background execution transfers and asynchronously releases the update lease", async () => {
		seed();
		let transferCalls = 0;
		let releaseCalls = 0;
		const ctx = makeCtx("parent");
		ctx.currentToolUseId = "background-lease-tool";
		ctx.updateExecutionLease = {
			kind: "background_bash",
			setNarratorId() {},
			transfer() {
				transferCalls++;
				return true;
			},
			release() {
				releaseCalls++;
			},
		};

		const result = await bashTool.execute(
			{ command: "true", run_in_background: true, description: "Background lease test" },
			ctx,
		);
		expect(result.isError).toBeFalsy();
		expect(result.output).toContain("Background bash task started");
		expect(transferCalls).toBe(1);

		const deadline = Date.now() + 2_000;
		while (releaseCalls === 0 && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 1));
		}
		expect(releaseCalls).toBe(1);
	});
});

describe("TeamStatus actions", () => {
	test("is registered as a core tool for primary sessions", () => {
		expect(toolRegistry.get("TeamStatus")).toBe(teamStatusTool);
	});

	test("remains enabled in plan mode for coordination", () => {
		expect(PLAN_MODE_ALLOWED_TOOLS.has("TeamStatus")).toBe(true);
	});

	test("list combines sibling agents and background bash tasks", async () => {
		seed();
		narrators.set("sub-1", {
			id: "sub-1",
			parentNarratorId: "parent",
			variant: "subagent:general",
			status: "working",
			title: "Worker",
		});
		tasks.set("bash_9", {
			id: "bash_9",
			parentNarratorId: "parent",
			type: "bash",
			status: "running",
			effectiveStatus: "running",
			command: "bun test",
			alias: "tests",
			title: "Run tests",
			canCancelActiveWork: true,
		});
		const result = await teamStatusTool.execute({ action: "list" }, makeCtx("sub-1", "parent"));
		expect(result.output).toContain("kind=agent");
		expect(result.output).toContain("kind=bash");
		expect(result.output).toContain("background_kind=task");
		expect(result.output).toContain("(you)");
		expect(result.output).toContain("alias=tests");
		expect(result.output).toContain("canCancel=true");
	});

	test("list_bash includes a bash task started by the current subagent", async () => {
		seed();
		narrators.set("sub-1", {
			id: "sub-1",
			parentNarratorId: "parent",
			variant: "subagent:general",
			status: "working",
			title: "Worker",
		});
		tasks.set("bash_self", {
			id: "bash_self",
			parentNarratorId: "sub-1",
			type: "bash",
			status: "running",
			command: "sleep 999",
			alias: "self-task",
			title: "Self task",
			canCancelActiveWork: true,
		});
		const result = await teamStatusTool.execute(
			{ action: "list_bash" },
			makeCtx("sub-1", "parent"),
		);
		expect(result.output).toContain("kind=bash");
		expect(result.output).toContain("background_kind=task");
		expect(result.output).toContain("id=bash_self");
		expect(result.output).toContain("alias=self-task");
	});

	test("list_agents excludes bash tasks", async () => {
		seed();
		narrators.set("sub-1", {
			id: "sub-1",
			parentNarratorId: "parent",
			variant: "subagent:explore",
			status: "idle",
			title: "Explorer",
		});
		tasks.set("bash_9", {
			id: "bash_9",
			parentNarratorId: "parent",
			type: "bash",
			status: "running",
			command: "bun test",
			alias: null,
			title: null,
			canCancelActiveWork: true,
		});
		const result = await teamStatusTool.execute(
			{ action: "list_agents" },
			makeCtx("sub-1", "parent"),
		);
		expect(result.output).toContain("kind=agent");
		expect(result.output).not.toContain("kind=bash");
	});

	test("list_bash excludes agents and shows command fallback label", async () => {
		seed();
		narrators.set("sub-1", {
			id: "sub-1",
			parentNarratorId: "parent",
			variant: "subagent:general",
			status: "working",
			title: "Worker",
		});
		tasks.set("bash_9", {
			id: "bash_9",
			parentNarratorId: "parent",
			type: "bash",
			status: "completed",
			command: "git log --oneline -5",
			alias: null,
			title: null,
			canCancelActiveWork: false,
		});
		const result = await teamStatusTool.execute(
			{ action: "list_bash" },
			makeCtx("sub-1", "parent"),
		);
		expect(result.output).toContain("kind=bash");
		expect(result.output).toContain("background_kind=task");
		expect(result.output).toContain("git log --oneline -5");
		expect(result.output).not.toContain("kind=agent");
	});

	test("list actions also work for a primary narrator scoped to its own tasks", async () => {
		seed();
		tasks.set("bash_1", {
			id: "bash_1",
			parentNarratorId: "primary",
			type: "bash",
			status: "running",
			command: "bun build",
			alias: "build",
			title: null,
			canCancelActiveWork: true,
		});
		const result = await teamStatusTool.execute({ action: "list" }, makeCtx("primary"));
		expect(result.output).toContain("kind=bash");
		expect(result.output).toContain("background_kind=task");
		expect(result.output).toContain("alias=build");
	});

	test("primary narrator can inspect its team's file changes", async () => {
		seed();
		teamFileChanges.set("primary", new Map([["sub-1", new Set(["src/worker.ts"])]]));

		const result = await teamStatusTool.execute({ action: "file_changes" }, makeCtx("primary"));

		expect(result.isError).toBeFalsy();
		expect(result.output).toContain("sub-1");
		expect(result.output).toContain("src/worker.ts");
	});

	test("primary narrator can broadcast to direct subagents", async () => {
		seed();
		narrators.set("primary", {
			id: "primary",
			parentNarratorId: null,
			variant: "primary",
			status: "working",
			title: "Main",
		});
		narrators.set("sub-1", {
			id: "sub-1",
			parentNarratorId: "primary",
			variant: "subagent:general",
			status: "working",
			title: "Worker",
		});
		narrators.set("foreign", {
			id: "foreign",
			parentNarratorId: "other-primary",
			variant: "subagent:general",
			status: "working",
			title: "Foreign worker",
		});

		const result = await teamStatusTool.execute(
			{ action: "broadcast", message: "Please report your progress." },
			makeCtx("primary"),
		);

		expect(result.isError).toBeFalsy();
		// Targets are named by their readable label ("Worker" → `worker`), not by the
		// raw narrator id — that id is what the model would otherwise copy back.
		expect(result.output).toContain("worker");
		expect(result.output).not.toContain("sub-1");
		expect(result.output).not.toContain("foreign");
		expect(result.metadata).toMatchObject({
			kind: "send",
			broadcast: true,
			await: false,
			targetCount: 1,
			// A successful broadcast states the working-only rule by CODE — the bubble
			// translates it — and carries no failure detail.
			warningCodes: ["broadcastWorkingOnly"],
			targetNames: ["Worker"],
			recentIdle: [],
			targets: [{ id: "sub-1", label: "worker", title: "Worker", status: "queued" }],
		});
		expect(result.metadata).not.toHaveProperty("warningDetails");
		expect(deliveredMessages).toHaveLength(1);
		expect(deliveredMessages[0]).toMatchObject({
			targetId: "sub-1",
			parentNarratorId: "primary",
			message: { fromId: "primary", fromType: "primary", isBroadcast: true },
		});
	});

	// Archived members are retired: @all members must not deliver to them or wake them.
	test("broadcast excludes archived subagents", async () => {
		seed();
		narrators.set("primary", {
			id: "primary",
			parentNarratorId: null,
			variant: "primary",
			status: "working",
			title: "Main",
		});
		narrators.set("sub-live", {
			id: "sub-live",
			parentNarratorId: "primary",
			variant: "subagent:general",
			status: "working",
			title: "Live Worker",
		});
		narrators.set("sub-archived", {
			id: "sub-archived",
			parentNarratorId: "primary",
			variant: "subagent:general",
			status: "archived",
			title: "Retired Worker",
		});

		const result = await teamStatusTool.execute(
			{ action: "broadcast", message: "Status check." },
			makeCtx("primary"),
		);

		expect(result.isError).toBeFalsy();
		expect(result.output).toContain("live-worker");
		expect(result.output).toContain("archived");
		expect(result.metadata).toMatchObject({
			broadcast: true,
			targetCount: 1,
			targets: [{ id: "sub-live" }],
		});
		const meta = result.metadata as { targets: Array<{ id: string }> };
		expect(meta.targets.map((t) => t.id)).toEqual(["sub-live"]);
		expect(deliveredMessages).toHaveLength(1);
		expect(deliveredMessages[0].targetId).toBe("sub-live");
	});

	test("broadcast with only archived members reports no targets and explains the exclusion", async () => {
		seed();
		narrators.set("primary", {
			id: "primary",
			parentNarratorId: null,
			variant: "primary",
			status: "working",
			title: "Main",
		});
		narrators.set("sub-archived", {
			id: "sub-archived",
			parentNarratorId: "primary",
			variant: "subagent:general",
			status: "archived",
			title: "Retired Worker",
		});

		const result = await teamStatusTool.execute(
			{ action: "broadcast", message: "Anyone?" },
			makeCtx("primary"),
		);

		expect(result.output).toContain("No child subagents to broadcast to");
		expect(result.output).toContain("archived");
		expect(result.metadata).toMatchObject({ targetCount: 0 });
		expect(deliveredMessages).toHaveLength(0);
	});

	test("primary narrator can send only to a direct subagent", async () => {
		seed();
		narrators.set("primary", {
			id: "primary",
			parentNarratorId: null,
			variant: "primary",
			status: "working",
			title: "Main",
		});
		narrators.set("sub-1", {
			id: "sub-1",
			parentNarratorId: "primary",
			variant: "subagent:explore",
			status: "idle",
			title: "Explorer",
		});
		narrators.set("foreign", {
			id: "foreign",
			parentNarratorId: "other-primary",
			variant: "subagent:general",
			status: "working",
			title: "Foreign worker",
		});

		const sent = await teamStatusTool.execute(
			{ action: "send", target_id: "sub-1", message: "Continue with the narrow scope." },
			makeCtx("primary"),
		);
		expect(sent.isError).toBeFalsy();
		// Confirmation names the target readably ("Explorer" → `explorer`).
		expect(sent.output).toContain("explorer");
		expect(sent.metadata).toEqual({
			kind: "send",
			broadcast: false,
			await: false,
			targetCount: 1,
			// The status is reported as a raw value: the bubble builds the sentence from
			// its own `communicationWarning_*` / `status_*` translations.
			warningCodes: ["sendTargetNotWorking"],
			warningStatus: "idle",
			targets: [
				{
					id: "sub-1",
					deliveryMessageId: "delivery-sub-1",
					label: "explorer",
					title: "Explorer",
					status: "queued",
				},
			],
		});
		expect(deliveredMessages[0]).toMatchObject({
			targetId: "sub-1",
			message: { fromType: "primary", isBroadcast: false },
		});

		const rejected = await teamStatusTool.execute(
			{ action: "send", target_id: "foreign", message: "No cross-team messages." },
			makeCtx("primary"),
		);
		expect(rejected.isError).toBe(true);
		expect(rejected.output).toContain("not a direct subagent");
	});
});

/**
 * The list actions are bounded. A narrator that keeps working keeps spawning
 * subagents (never reaped) and background bash tasks, so an unbounded listing grew
 * for the lifetime of the session until it dominated the turn it was meant to
 * inform. What has to hold: the cut is reported rather than silent, active members
 * survive it, and an explicit `query` reaches past the window.
 */
describe("TeamStatus broadcast status scope", () => {
	function member(id: string, status: string, lastActivityAt?: string) {
		narrators.set(id, {
			id,
			parentNarratorId: "primary",
			variant: "subagent:general",
			status,
			title: `Name ${id}`,
			lastActivityAt,
		});
	}
	function setup() {
		seed();
		narrators.set("primary", {
			id: "primary",
			parentNarratorId: null,
			variant: "primary",
			status: "working",
			title: "Main",
		});
	}
	test("4000 historical idle members are not sent to; working/waiting need no runtime owner", async () => {
		setup();
		for (let i = 0; i < 4000; i++)
			member(`old-${i}`, "idle", new Date(Date.now() - 7_200_000).toISOString());
		member("working", "working");
		member("waiting", "waiting");
		member("recent", "idle", new Date(Date.now() - 1000).toISOString());
		member("archived", "archived", new Date().toISOString());
		const recent = narrators.get("recent");
		if (!recent) throw new Error("Missing recent idle fixture");
		recent.traits = ["subagent-alias:recent-slug"];
		const result = await teamStatusTool.execute(
			{ action: "broadcast", message: "New scope" },
			makeCtx("primary"),
		);
		expect(deliveredMessages.map((d) => d.targetId)).toEqual(["working", "waiting"]);
		expect(result.metadata).toMatchObject({
			targetCount: 2,
			targetNames: ["Name working", "Name waiting"],
			recentIdle: [{ name: "Name recent", slug: "recent-slug", id: "recent" }],
		});
		expect(result.output).toContain('name="Name recent" slug=recent-slug id=recent');
		expect(result.output).toContain("NOT sent to or woken");
		expect(result.output).not.toContain("old-3999");
	});
	test("recent idle suggestions remain visible when there are no recipients", async () => {
		setup();
		member("recent", "idle", new Date().toISOString());
		const result = await teamStatusTool.execute(
			{ action: "broadcast", message: "Update" },
			makeCtx("primary"),
		);
		expect(deliveredMessages).toHaveLength(0);
		expect(result.metadata).toMatchObject({
			targetCount: 0,
			targetNames: [],
			recentIdle: [{ id: "recent" }],
		});
		expect(result.output).toContain("separate Send");
	});
	test("more than 100 working/waiting candidates refuses the entire broadcast", async () => {
		setup();
		for (let i = 0; i < 101; i++) member(`live-${i}`, "working");
		const result = await teamStatusTool.execute(
			{ action: "broadcast", message: "Update" },
			makeCtx("primary"),
		);
		expect(result.isError).toBe(true);
		expect(result.output).toContain("Broadcast refused");
		expect(result.metadata).toMatchObject({ targetCount: 0, targets: [] });
		expect(deliveredMessages).toHaveLength(0);
	});
	test("idle suggestions are bounded and truncation is reported", async () => {
		setup();
		for (let i = 0; i < 101; i++) member(`recent-${i}`, "idle", new Date().toISOString());
		const result = await teamStatusTool.execute(
			{ action: "broadcast", message: "Update" },
			makeCtx("primary"),
		);
		expect(result.metadata).toMatchObject({ recentIdleTruncated: true, targetCount: 0 });
		expect((result.metadata as { recentIdle: unknown[] }).recentIdle).toHaveLength(100);
		expect(result.output).toContain("100 most recently active");
		expect(deliveredMessages).toHaveLength(0);
	});
	test("ending candidates and failures do not inflate accepted recipient count", async () => {
		setup();
		member("ending", "working");
		member("failed", "working");
		member("ok", "working");
		deliveryHook = async (id) => {
			if (id === "ending") return undefined;
			if (id === "failed") throw new Error("queue full");
			return `delivery-${id}`;
		};
		const result = await teamStatusTool.execute(
			{ action: "broadcast", message: "Update" },
			makeCtx("primary"),
		);
		expect(result.isError).toBe(true);
		expect(result.metadata).toMatchObject({
			targetCount: 1,
			// Per-target failures stay free text (they name a target and an error, which
			// has no translation), while the rule itself is a code.
			warningCodes: ["broadcastWorkingOnly"],
			warningDetails: ["name-failed: Error: queue full"],
			targets: [{ id: "ok" }],
			targetNames: ["Name ending", "Name failed", "Name ok"],
		});
	});
	test("four-worker concurrency and cancellation prevent further admission", async () => {
		setup();
		for (let i = 0; i < 20; i++) member(`live-${i}`, "working");
		const controller = new AbortController();
		let active = 0;
		let peak = 0;
		deliveryHook = async (id) => {
			active++;
			peak = Math.max(peak, active);
			await Promise.resolve();
			controller.abort();
			active--;
			return `delivery-${id}`;
		};
		const result = await teamStatusTool.execute(
			{ action: "broadcast", message: "Update" },
			{ ...makeCtx("primary"), signal: controller.signal },
		);
		expect(peak).toBe(4);
		expect(deliveredMessages).toHaveLength(4);
		expect(result.metadata).toMatchObject({
			targetCount: 4,
			// Cancellation is a code too: the bubble owns the sentence.
			warningCodes: ["broadcastWorkingOnly", "broadcastCancelled"],
		});
		expect(result.output).toContain("Broadcast cancelled");
	});
});
describe("TeamStatus list actions are bounded", () => {
	function seedAgents(count: number, status: string) {
		for (let i = 0; i < count; i++) {
			narrators.set(`sub-${i}`, {
				id: `sub-${i}`,
				parentNarratorId: "primary",
				variant: "subagent:general",
				status,
				title: `Worker ${i}`,
			});
		}
	}

	test("default listing caps rows and reports what it omitted", async () => {
		seed();
		seedAgents(60, "idle");

		const result = await teamStatusTool.execute({ action: "list_agents" }, makeCtx("primary"));

		const rows = (result.output ?? "").split("\n").filter((l) => l.startsWith("- kind=agent"));
		expect(rows).toHaveLength(20);
		// The omission must be stated: a silent cut reads as "that is the whole team".
		expect(result.output).toContain("40 more agents not shown");
		expect(result.output).toContain("query");
	});

	test("an untruncated listing carries no omission note", async () => {
		seed();
		seedAgents(3, "idle");

		const result = await teamStatusTool.execute({ action: "list_agents" }, makeCtx("primary"));

		expect(result.output).not.toContain("not shown");
	});

	test("limit widens the window and is clamped to the maximum", async () => {
		seed();
		seedAgents(60, "idle");

		const widened = await teamStatusTool.execute(
			{ action: "list_agents", limit: 40 },
			makeCtx("primary"),
		);
		expect(
			(widened.output ?? "").split("\n").filter((l) => l.startsWith("- kind=agent")),
		).toHaveLength(40);
		expect(widened.output).toContain("20 more agents not shown");

		// Above the cap the request is clamped, not honoured — the whole point is a
		// bounded read.
		const overLimit = await teamStatusTool.execute(
			{ action: "list_agents", limit: 5_000 },
			makeCtx("primary"),
		);
		expect(
			(overLimit.output ?? "").split("\n").filter((l) => l.startsWith("- kind=agent")),
		).toHaveLength(60);
	});

	test("active members survive truncation ahead of finished ones", async () => {
		seed();
		// 30 finished agents created FIRST, then one still working. Ordered by age the
		// working one would fall outside a 20-row window.
		seedAgents(30, "idle");
		narrators.set("sub-live", {
			id: "sub-live",
			parentNarratorId: "primary",
			variant: "subagent:general",
			status: "working",
			title: "Still Running",
		});

		const result = await teamStatusTool.execute({ action: "list_agents" }, makeCtx("primary"));

		expect(result.output).toContain("id=sub-live");
	});

	test("query reaches a member past the default window", async () => {
		seed();
		// Created FIRST so 60 newer agents push it out of the newest-first window.
		narrators.set("needle-agent", {
			id: "needle-agent",
			parentNarratorId: "primary",
			variant: "subagent:explore",
			status: "idle",
			title: "Audit The Migrations",
		});
		seedAgents(60, "idle");
		// Confirm it is genuinely outside the default listing before searching for it.
		const unfiltered = await teamStatusTool.execute({ action: "list_agents" }, makeCtx("primary"));
		expect(unfiltered.output).not.toContain("id=needle-agent");

		const found = await teamStatusTool.execute(
			{ action: "list_agents", query: "audit" },
			makeCtx("primary"),
		);
		expect(found.output).toContain("id=needle-agent");
		expect(
			(found.output ?? "").split("\n").filter((l) => l.startsWith("- kind=agent")),
		).toHaveLength(1);
	});

	test("a search with no matches is distinguished from an empty team", async () => {
		seed();
		seedAgents(2, "idle");

		const noMatch = await teamStatusTool.execute(
			{ action: "list_agents", query: "nonexistent" },
			makeCtx("primary"),
		);
		expect(noMatch.output).toContain('match "nonexistent"');

		seed();
		const empty = await teamStatusTool.execute({ action: "list_agents" }, makeCtx("primary"));
		expect(empty.output).toContain("No sibling subagents found.");
	});

	test("bash listing keeps running tasks and trims the finished tail", async () => {
		seed();
		for (let i = 0; i < 30; i++) {
			tasks.set(`done-${i}`, {
				id: `done-${i}`,
				parentNarratorId: "primary",
				type: "bash",
				status: "completed",
				command: `echo ${i}`,
				alias: null,
				title: null,
				canCancelActiveWork: false,
			});
		}
		tasks.set("live-1", {
			id: "live-1",
			parentNarratorId: "primary",
			type: "bash",
			status: "running",
			command: "bun test",
			alias: "tests",
			title: "Run tests",
			canCancelActiveWork: true,
		});

		const result = await teamStatusTool.execute({ action: "list_bash" }, makeCtx("primary"));

		const rows = (result.output ?? "").split("\n").filter((l) => l.startsWith("- kind=bash"));
		// One running row plus the recent-terminal tail, not all 31.
		expect(rows).toHaveLength(6);
		expect(result.output).toContain("id=live-1");
		expect(result.output).toContain("25 more bash tasks not shown");
	});

	test("agents and bash tasks get independent budgets", async () => {
		seed();
		// A crowded agent list must not squeeze out the running bash task.
		seedAgents(40, "idle");
		tasks.set("live-1", {
			id: "live-1",
			parentNarratorId: "primary",
			type: "bash",
			status: "running",
			command: "bun test",
			alias: "tests",
			title: "Run tests",
			canCancelActiveWork: true,
		});

		const result = await teamStatusTool.execute({ action: "list" }, makeCtx("primary"));

		expect(result.output).toContain("id=live-1");
		expect(result.output).toContain("20 more agents not shown");
	});
});

/**
 * `list`/`list_agents` name each member by ALIAS, so an alias is what a model
 * naturally passes to `file_changes`/`send`. Both index by real narrator id, so
 * without selector resolution the tool would reject the exact name it printed —
 * reporting "no file changes" or "not a direct subagent" for an agent that exists.
 */
describe("TeamStatus accepts the aliases it printed", () => {
	test("file_changes resolves an alias to the tracked narrator id", async () => {
		seed();
		narrators.set("primary", {
			id: "primary",
			parentNarratorId: null,
			variant: "primary",
			status: "working",
			title: "Main",
		});
		narrators.set("UscgG1vLFnxzyKyaUOIfR", {
			id: "UscgG1vLFnxzyKyaUOIfR",
			parentNarratorId: "primary",
			variant: "subagent:general",
			status: "working",
			title: "Map The Providers",
		});
		// The change map is keyed by the REAL narrator id.
		teamFileChanges.set(
			"primary",
			new Map([["UscgG1vLFnxzyKyaUOIfR", new Set(["src/worker.ts"])]]),
		);

		const result = await teamStatusTool.execute(
			{ action: "file_changes", target_id: "map-the-providers" },
			makeCtx("primary"),
		);

		expect(result.isError).toBeFalsy();
		expect(result.output).toContain("src/worker.ts");
		expect(result.output).not.toContain("No file changes recorded");
	});

	test("send delivers to the real id when addressed by alias", async () => {
		seed();
		deliveredMessages.length = 0;
		narrators.set("primary", {
			id: "primary",
			parentNarratorId: null,
			variant: "primary",
			status: "working",
			title: "Main",
		});
		narrators.set("AbcdEfghIjklMnopQrstU", {
			id: "AbcdEfghIjklMnopQrstU",
			parentNarratorId: "primary",
			variant: "subagent:explore",
			status: "working",
			title: "Trace Providers",
		});

		const sent = await teamStatusTool.execute(
			{ action: "send", target_id: "trace-providers", message: "Narrow the scope." },
			makeCtx("primary"),
		);

		expect(sent.isError).toBeFalsy();
		// Delivery must use the real id — an inbox keyed by alias is drained by nobody.
		expect(deliveredMessages).toHaveLength(1);
		expect(deliveredMessages[0].targetId).toBe("AbcdEfghIjklMnopQrstU");
	});

	test("an untitled member is reachable by the short-id label it was listed under", async () => {
		seed();
		deliveredMessages.length = 0;
		narrators.set("primary", {
			id: "primary",
			parentNarratorId: null,
			variant: "primary",
			status: "working",
			title: "Main",
		});
		narrators.set("ZyxwVutsRqpoNmlkJihgF", {
			id: "ZyxwVutsRqpoNmlkJihgF",
			parentNarratorId: "primary",
			variant: "subagent:general",
			status: "working",
			title: null,
		});

		// `agentLabelFromNarrator` falls back to the first 8 chars for an untitled
		// member, which resolves only because prefix matching is supported.
		const sent = await teamStatusTool.execute(
			{ action: "send", target_id: "ZyxwVuts", message: "Continue." },
			makeCtx("primary"),
		);

		expect(sent.isError).toBeFalsy();
		expect(deliveredMessages[0]?.targetId).toBe("ZyxwVutsRqpoNmlkJihgF");
	});
});

describe("Foreground Bash that survives its kill", () => {
	test("a timed-out process that never exits still returns a result", async () => {
		seed();
		const kill = mock(async () => {});
		const handle: ExecHandle = {
			// Never settles: the kill did not take, or its exit event was lost.
			exited: new Promise<number | null>(() => {}),
			onData() {},
			isExited: () => false,
			kill,
		};
		const backend: ExecutionBackend = Object.assign(Object.create(localBackend), {
			kind: "remote",
			deviceId: "remote-fixture",
			defaultCwd: "/workspace",
			execCommand: async () => handle,
		});
		const ctx = makeCtx("parent");
		ctx.resolveBackend = () => backend;
		setBashKillSettleGraceMsForTests(50);
		try {
			const result = await bashTool.execute({ command: "hang", timeout: 20 }, ctx);

			expect(kill).toHaveBeenCalled();
			expect(result.output).toContain("Command timed out after 20ms");
			expect(result.output).toContain("Process did not exit within 50ms after being killed");
			expect(result.output).toContain("[exit code: 1]");
		} finally {
			setBashKillSettleGraceMsForTests(undefined);
		}
	});
});

describe("Foreground Bash that outlives its timeout", () => {
	const alias = (output: string) =>
		output.match(/<background_task_id>(.+)<\/background_task_id>/)?.[1];
	const ended = async (count = 1) => {
		const deadline = Date.now() + 5_000;
		const running = () => [...tasks.values()].filter((task) => task.status === "running");
		while (running().length && Date.now() < deadline) await Bun.sleep(10);
		expect(tasks.size).toBe(count);
		return [...tasks.values()].map((task) => task.status);
	};
	const context = (toolUseId: string): ToolContext => ({
		...makeCtx("parent"),
		currentToolUseId: toolUseId,
	});

	test("goes on in the background, with the output so far", async () => {
		seed();
		const result = await bashTool.execute(
			{ command: "echo first; sleep 0.8; echo last", timeout: 300 },
			context("outlives"),
		);
		expect(result.isError).toBeFalsy();
		expect(result.output).toContain("Still running after 300ms");
		expect(result.output).toEndWith("Output so far:\nfirst\n");
		const id = alias(result.output);
		expect(result.output).toContain(`Stop({ type: "bash", id: "${id}" })`);
		expect(await ended()).toEqual(["completed"]);
		expect([...taskOutput.values()].join("")).toContain("last");
	});

	test("a script gets a value that says so", async () => {
		seed();
		const result = await bashTool.execute(
			{ command: "echo first; sleep 0.8", timeout: 300 },
			{ ...context("outlives-script"), fromScript: true },
		);
		expect(result.scriptValue).toEqual({
			exitCode: null,
			output: "first\n",
			backgroundTask: alias(result.output),
		});
		expect(await ended()).toEqual(["completed"]);
	});

	test("moved by hand, it is not stopped at the timeout it had in the foreground", async () => {
		seed();
		const running = bashTool.execute(
			{ command: "sleep 1.6; echo last", timeout: 1000 },
			context("by-hand"),
		);
		while (!(await detachBashProcess("by-hand", "parent").catch(() => null))) await Bun.sleep(10);
		expect((await running).output).toContain("Bash moved to background");
		expect(await ended()).toEqual(["completed"]);
		expect([...taskOutput.values()].join("")).toContain("last");
	});

	test("in the background a new timeout stops it", async () => {
		seed();
		await bashTool.execute({ command: "sleep 30", timeout: 100 }, context("limited"));
		expect(updateBashTimeout("limited", 1000)).toBe(1000);
		expect(await ended()).toEqual(["failed"]);
	});

	test("it is stopped where nothing can run in the background", async () => {
		seed();
		const review = await bashTool.execute(
			{ command: "sleep 30", timeout: 100 },
			{
				...context("review"),
				runtimePolicy: { ...UNRESTRICTED_RUNTIME_POLICY, readOnlyGitShell: true },
			},
		);
		expect(review.output).toContain("Command timed out after 100ms");
		bashLifecycle.stop();
		const stopping = await bashTool.execute(
			{ command: "sleep 30", timeout: 100 },
			context("stopping"),
		);
		expect(stopping.output).toContain("Command timed out after 100ms");
		expect(tasks.size).toBe(0);
	});
});
