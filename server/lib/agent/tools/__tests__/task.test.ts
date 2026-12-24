import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import { z } from "zod/v4";
import { settings } from "../../../settings";
import { delegationRegistration } from "../../../validators/runtime-registration";
import { sanitizeGeminiSchema } from "../../gemini-tool-schema";
import { resolveToolJsonSchema } from "../../tool-registry";
import { flattenTopLevelUnion } from "../../tool-schema-compat";
import type { ToolContext, ToolUpdateExecutionLease } from "../../types";

const runCalls: Array<Record<string, unknown>> = [];
let agentTool: typeof import("../task").agentTool;
let buildSubagentModelContext: typeof import("../task").buildSubagentModelContext;
let realNarratorSubagent: typeof import("@server/services/narrator-subagent");

beforeAll(async () => {
	realNarratorSubagent = await import("@server/services/narrator-subagent");
	mock.module("@server/services/narrator-subagent", () => ({
		...realNarratorSubagent,
		runSubagent: mock(async (input: Record<string, unknown>) => {
			runCalls.push(input);
			(input.onCreated as (id: string) => void)("child-id");
			return "<subagent_id>inspect-lease</subagent_id>\n\n[Inspect](nf-agent://open?id=child-id)";
		}),
	}));
	({ agentTool, buildSubagentModelContext } = await import("../task"));
});

afterAll(() => {
	mock.module("@server/services/narrator-subagent", () => realNarratorSubagent);
	mock.restore();
});

describe("Agent task tool", () => {
	test("prompt context advertises fixed tiers while the schema remains static", () => {
		// Pool entries must also be *visible* models, or filterSubagentModels drops them
		// from the schema description (which is the behaviour under test, not a bug).
		settings.agent.customModels = [
			{ value: "p:legacy", label: "p:legacy" },
			{ value: "p:review", label: "p:review" },
			{ value: "p:search", label: "p:search" },
			{ value: "p:global", label: "p:global" },
			{ value: "p:not-in-pool", label: "p:not-in-pool" },
		];
		settings.agent.subagentAllowedModels = {
			explore: ["p:legacy"],
			plan: [],
			general: [],
			review: ["p:review"],
			search: ["p:search"],
		};
		settings.agent.subagentModelReasoningEfforts = {
			review: { "p:review": "high" },
			search: { "p:search": "none" },
			explore: { "p:not-in-pool": "max" },
		};
		const schema = agentTool.rawJsonSchema as {
			properties: Record<string, { description: string }>;
		};
		const context = buildSubagentModelContext();
		expect(context).not.toContain("general when omitted");
		expect(context).toContain("p:review [fixed reasoning_effort=high]");
		expect(context).toContain("p:search [fixed reasoning_effort=none]");
		expect(context).not.toContain("p:legacy [fixed");
		expect(schema.properties.model.description).not.toContain("p:review");
		// A fixed effort for a model outside its type pool must not be advertised as a
		// pool tier. The id may still appear in the unrestricted-types dump below.
		expect(schema.properties.model.description).not.toContain("p:not-in-pool [fixed");
		expect(schema.properties.reasoning_effort.description).toContain("overrides this parameter");
		expect(agentTool.parameters.safeParse({ title: "x", reasoning_effort: "none" }).success).toBe(
			true,
		);
		expect(
			agentTool.parameters.safeParse({ title: "x", reasoning_effort: "invalid" }).success,
		).toBe(false);
	});

	test("custom effective pool description takes precedence over global metadata", () => {
		settings.agent.customModels = [
			{ value: "p:global", label: "p:global" },
			{ value: "p:custom", label: "p:custom" },
		];
		settings.agent.subagentAllowedModels = { explore: ["p:global"], plan: [], general: [] };
		settings.agent.subagentModelReasoningEfforts = { explore: { "p:global": "high" } };
		const custom = "explore: p:custom [fixed reasoning_effort=medium]";
		const context = buildSubagentModelContext({ subagentModelRestrictionDescription: custom });
		expect(context).toContain(custom);
		expect(context).toContain("worker for a new or queued team work item and general otherwise");
		expect(context).not.toContain("p:global");
	});

	test("passes the caller's ordinary creation lease without transferring ownership", async () => {
		const updateExecutionLease: ToolUpdateExecutionLease = {
			kind: "ordinary",
			setNarratorId: mock(() => {}),
			transfer: mock(() => true),
			release: mock(() => {}),
		};
		const ctx: ToolContext = {
			narratorId: "parent-narrator",
			cwd: "/worktree",
			signal: new AbortController().signal,
			locale: "en",
			currentToolUseId: "agent-tool-use",
			toolCallBinding: { toolCallId: "agent-row-1", attempt: 1 },
			turnId: "parent-turn",
			rootTurnId: "root-turn",
			updateExecutionLease,
			requestPermission: async () => ({ behavior: "allow" }),
		};

		const result = await agentTool.execute(
			{
				prompt: "inspect the lease path",
				title: "Inspect lease",
				subagent_type: "general",
			},
			ctx,
		);

		expect(result.isError).toBeFalsy();
		expect(runCalls).toHaveLength(1);
		expect(runCalls[0]).toMatchObject({
			parentNarratorId: "parent-narrator",
			title: "Inspect lease",
			// Without an alias of its own the session is addressed by its title.
			alias: "Inspect lease",
			subagentType: "general",
			inheritCapabilities: false,
			parentTurnId: "parent-turn",
			rootTurnId: "root-turn",
			toolUseId: "agent-tool-use",
			toolCallBinding: ctx.toolCallBinding,
			updateExecutionLease,
		});
		expect(updateExecutionLease.transfer).not.toHaveBeenCalled();
	});

	// The subagent acts for whoever triggered this parent turn. Dropping the id
	// made the child anonymous, so "inherit" preferences (fast mode) fell back to
	// the disabled default no matter what the user had configured.
	test("forwards the triggering user so inherited preferences resolve", async () => {
		runCalls.length = 0;
		const ctx: ToolContext = {
			narratorId: "parent-narrator",
			cwd: "/worktree",
			signal: new AbortController().signal,
			locale: "en",
			currentToolUseId: "agent-tool-use-2",
			toolCallBinding: { toolCallId: "agent-row-2", attempt: 1 },
			userId: "user-42",
			updateExecutionLease: {
				kind: "ordinary",
				setNarratorId: mock(() => {}),
				transfer: mock(() => true),
				release: mock(() => {}),
			},
			requestPermission: async () => ({ behavior: "allow" }),
		};

		await agentTool.execute(
			{ title: "Check plumbing", prompt: "check preference plumbing", subagent_type: "general" },
			ctx,
		);

		expect(runCalls[0]).toMatchObject({ userId: "user-42" });
	});

	// An empty optional task is a plain initial message, not an assignment.
	test("empty-string task falls through to prompt-mode launch", async () => {
		runCalls.length = 0;
		const ctx: ToolContext = {
			narratorId: "parent-narrator",
			cwd: "/worktree",
			signal: new AbortController().signal,
			locale: "en",
			currentToolUseId: "agent-tool-use-3",
			toolCallBinding: { toolCallId: "agent-row-3", attempt: 1 },
			userId: "user-42",
			updateExecutionLease: {
				kind: "ordinary",
				setNarratorId: mock(() => {}),
				transfer: mock(() => true),
				release: mock(() => {}),
			},
			requestPermission: async () => ({ behavior: "allow" }),
		};

		const result = await agentTool.execute(
			{
				title: "Inspect empty params",
				prompt: "inspect with empty optional params",
				subagent_type: "general",
				task: "",
				archive: "",
				unarchive: "",
				model: "",
			},
			ctx,
		);

		expect(result.isError).toBeFalsy();
		expect(String(result.output)).not.toContain("Agent task error");
		expect(runCalls).toHaveLength(1);
	});

	// The tool used to re-write the runner's `<subagent_id>` tag to swap in an
	// alias. The runner now emits the alias itself, so a second rewrite here would
	// only be able to corrupt it — the output must pass through verbatim.
	test("passes the runner's aliased result tag through unchanged", async () => {
		const ctx: ToolContext = {
			narratorId: "parent-narrator",
			cwd: "/worktree",
			signal: new AbortController().signal,
			locale: "en",
			currentToolUseId: "agent-tool-use-3",
			toolCallBinding: { toolCallId: "agent-row-3", attempt: 1 },
			updateExecutionLease: {
				kind: "ordinary",
				setNarratorId: mock(() => {}),
				transfer: mock(() => true),
				release: mock(() => {}),
			},
			requestPermission: async () => ({ behavior: "allow" }),
		};

		const result = await agentTool.execute(
			{ prompt: "check the tag", title: "inspect lease", subagent_type: "general" },
			ctx,
		);

		expect(result.output).toBe(
			"<subagent_id>inspect-lease</subagent_id>\n\n[Inspect](nf-agent://open?id=child-id)",
		);
		expect(result.metadata).toEqual({ subagentLaunch: true, subagentNarratorId: "child-id" });
	});

	// A Windows server driving a Linux device: the subagent must run in the parent's
	// directory on the device, in POSIX grammar, and keep the server directory apart.
	test("a remote session's subagent records the device directory", async () => {
		runCalls.length = 0;
		const { posixPathSemantics } = await import("../../execution/path-semantics");
		const remote = {
			kind: "remote",
			deviceId: "linux-box",
			paths: posixPathSemantics,
			pathFlavor: "posix",
			defaultCwd: "/home/me/project",
		} as unknown as import("../../execution/backend").ExecutionBackend;
		const ctx: ToolContext = {
			narratorId: "parent-narrator",
			cwd: "C:/Users/me/work",
			defaultDeviceId: "linux-box",
			resolveBackend: () => remote,
			signal: new AbortController().signal,
			locale: "en",
			currentToolUseId: "agent-tool-use-remote",
			toolCallBinding: { toolCallId: "agent-row-remote", attempt: 1 },
			updateExecutionLease: {
				kind: "ordinary",
				setNarratorId: mock(() => {}),
				transfer: mock(() => true),
				release: mock(() => {}),
			},
			requestPermission: async () => ({ behavior: "allow" }),
		};

		const result = await agentTool.execute(
			{ prompt: "work on the device", title: "remote child", subagent_type: "general" },
			ctx,
		);

		expect(result.isError).toBeFalsy();
		expect(runCalls[0]).toMatchObject({
			cwd: "/home/me/project",
			device: {
				deviceId: "linux-box",
				cwd: "/home/me/project",
				pathFlavor: "posix",
				localCwd: "C:/Users/me/work",
			},
		});
	});

	// A team work item's worktree lives on the server: under a coordinator whose session runs
	// on a remote device, its worker runs on the server in that worktree, not on the device.
	test("a remote coordinator's team worker runs on the server", async () => {
		runCalls.length = 0;
		const membership = "@server/services/teams/team-membership";
		const items = "@server/services/teams/work-items";
		const briefing = "@server/services/teams/team-work-briefing";
		const real = {
			membership: { ...(await import(membership)) },
			items: { ...(await import(items)) },
			briefing: { ...(await import(briefing)) },
		};
		const worktree = "/srv/narrafork/teams/item-1";
		mock.module(membership, () => ({ ...real.membership, coordinatedTeamId: () => "team-1" }));
		mock.module(items, () => ({
			...real.items,
			workItemAtWorktree: async () => ({
				id: "item-1",
				branchName: "work/item-1",
				workerNarratorId: null,
			}),
			worktreePathOf: () => worktree,
			attachWorker: () => {},
		}));
		mock.module(briefing, () => ({ ...real.briefing, teamWorkBriefing: async () => null }));
		try {
			const { posixPathSemantics } = await import("../../execution/path-semantics");
			const remote = {
				kind: "remote",
				deviceId: "linux-box",
				paths: posixPathSemantics,
				pathFlavor: "posix",
				defaultCwd: "/home/me/project",
			} as unknown as import("../../execution/backend").ExecutionBackend;
			const ctx = (toolUseId: string, allowLocalExecution?: boolean): ToolContext => ({
				narratorId: "coordinator",
				cwd: "/srv/narrafork/sessions/coordinator",
				defaultDeviceId: "linux-box",
				allowLocalExecution,
				resolveBackend: () => remote,
				signal: new AbortController().signal,
				locale: "en",
				currentToolUseId: toolUseId,
				toolCallBinding: { toolCallId: `${toolUseId}-row`, attempt: 1 },
				updateExecutionLease: {
					kind: "ordinary",
					setNarratorId: mock(() => {}),
					transfer: mock(() => true),
					release: mock(() => {}),
				},
				requestPermission: async () => ({ behavior: "allow" }),
			});
			const input = { prompt: "do the item", title: "worker", workdir: worktree };

			const result = await agentTool.execute(input, ctx("agent-team-worker"));
			expect(result.isError).toBeFalsy();
			expect(runCalls[0]).toMatchObject({
				cwd: worktree,
				device: { deviceId: "local", cwd: worktree, localCwd: worktree },
			});

			// A session that may not run on the server gets no worker there.
			runCalls.length = 0;
			const refused = await agentTool.execute(input, ctx("agent-team-refused", false));
			expect(refused.isError).toBe(true);
			expect(runCalls).toHaveLength(0);
		} finally {
			mock.module(membership, () => real.membership);
			mock.module(items, () => real.items);
			mock.module(briefing, () => real.briefing);
		}
	});

	test("a local session's subagent records no device directory", async () => {
		runCalls.length = 0;
		const ctx: ToolContext = {
			narratorId: "parent-narrator",
			cwd: "/worktree",
			signal: new AbortController().signal,
			locale: "en",
			currentToolUseId: "agent-tool-use-local",
			toolCallBinding: { toolCallId: "agent-row-local", attempt: 1 },
			updateExecutionLease: {
				kind: "ordinary",
				setNarratorId: mock(() => {}),
				transfer: mock(() => true),
				release: mock(() => {}),
			},
			requestPermission: async () => ({ behavior: "allow" }),
		};

		await agentTool.execute(
			{ prompt: "work here", title: "local child", subagent_type: "general" },
			ctx,
		);

		expect(runCalls[0]).toMatchObject({ cwd: "/worktree" });
		expect(runCalls[0]).not.toHaveProperty("device");
	});
});

describe("Agent capability changes", () => {
	const ctx: ToolContext = {
		narratorId: "delegator",
		userId: "user-42",
		cwd: "/worktree",
		signal: new AbortController().signal,
		locale: "en",
		requestPermission: async () => ({ behavior: "allow" }),
	};
	const withLease: ToolContext = {
		...ctx,
		currentToolUseId: "agent-capabilities",
		toolCallBinding: { toolCallId: "agent-row", attempt: 1 },
		updateExecutionLease: {
			kind: "ordinary",
			setNarratorId: () => {},
			transfer: () => true,
			release: () => {},
		},
	};

	test("provider schemas accept ordinary launches, templates and in-place updates", () => {
		const raw = resolveToolJsonSchema(agentTool);
		// Bun's asymmetric matchers can mutate the object; the provider reads the original below.
		expect(structuredClone(raw)).toMatchObject({
			required: [],
			properties: {
				title: { type: "string", description: expect.stringContaining("Required when starting") },
				template: { type: "string", description: expect.stringContaining("inherit") },
				subagent_type: { description: expect.stringContaining("Deprecated") },
				update: { type: "string", description: expect.stringContaining("direct child") },
				readOnly: { type: "boolean" },
				deny: { items: { enum: ["Agent", "Browser", "Terminal", "Write"] } },
				capabilities: { type: "object", additionalProperties: false },
			},
		});
		for (const schema of [raw, flattenTopLevelUnion(raw), sanitizeGeminiSchema(raw)]) {
			const validator = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
			for (const input of [
				{ title: "Go", task: "go" },
				{
					title: "Look",
					task: "look",
					template: "my-template",
					readOnly: true,
					deny: ["Agent", "Browser"],
				},
				{ title: "Look", prompt: "look", subagent_type: "explore" },
				{
					update: "frontend",
					capabilities: { write: true, terminal: false, browser: "inherit", delegate: false },
				},
			]) {
				expect(validator.parse(input)).toEqual(input);
			}
			expect(validator.safeParse({ update: "a", capabilities: { write: "allow" } }).success).toBe(
				false,
			);
		}
	});

	test("creation combines compatible shortcuts and uses the template as the model pool key", async () => {
		for (const template of [undefined, "explore", "my-template"]) {
			const result = await agentTool.execute(
				{
					title: "Look around",
					task: "look around",
					...(template ? { template } : {}),
					readOnly: true,
					deny: ["Agent", "Browser"],
					capabilities: { write: false, terminal: "inherit" },
				},
				withLease,
			);
			expect(result.isError).toBeFalsy();
			expect(runCalls.at(-1)).toMatchObject({
				subagentType: template ?? "general",
				inheritCapabilities: !template,
				capabilities: { write: "deny", terminal: "inherit", delegate: "deny", browser: "deny" },
			});
		}
	});

	test("an update only patches the selected child, without a launch lease or session", async () => {
		const service = await import("@server/services/agent-capabilities");
		const response = {
			id: "child-id",
			readOnly: false,
			capabilities: {
				write: "allow",
				terminal: "deny",
				browser: "inherit",
				delegate: "deny",
			} as const,
			locked: [],
			effective: { write: false, terminal: false, browser: true, delegate: false },
		};
		const update = spyOn(service, "updateChildCapabilities").mockResolvedValue(response);
		const launches = runCalls.length;
		try {
			const result = await agentTool.execute(
				{
					update: " frontend ",
					capabilities: { write: true, terminal: false, browser: "inherit", delegate: false },
				},
				ctx,
			);
			expect(update).toHaveBeenCalledWith({
				callerNarratorId: ctx.narratorId,
				userId: ctx.userId,
				target: "frontend",
				capabilities: response.capabilities,
			});
			expect(JSON.parse(result.output)).toEqual(response);
			expect(result.metadata?.subagentLaunch).toBeUndefined();
			await agentTool.execute({ update: "child-id", readOnly: false, deny: ["Terminal"] }, ctx);
			expect(update.mock.calls.at(-1)?.[0].capabilities).toEqual({
				write: "allow",
				terminal: "deny",
			});
			update.mockRejectedValueOnce(new Error("The user has locked the write capability."));
			const denied = await agentTool.execute({ update: "child-id", deny: ["Write"] }, ctx);
			expect(update.mock.calls.at(-1)?.[0].capabilities).toEqual({ write: "deny" });
			expect(denied.isError).toBe(true);
			expect(denied.output).toContain("locked");
			expect(runCalls).toHaveLength(launches);
		} finally {
			update.mockRestore();
		}
	});

	test("a new session needs a title, and the error says how to retry", async () => {
		const launches = runCalls.length;
		for (const title of [undefined, "", "  "]) {
			const result = await agentTool.execute({ task: "go", title }, withLease);
			expect(result.isError).toBe(true);
			expect(result.output).toContain("needs a title");
			expect(result.output).toContain("nothing was started");
		}
		expect(runCalls).toHaveLength(launches);

		const result = await agentTool.execute(
			{ task: "go", title: " 核对登录改动 ", alias: "login-check" },
			withLease,
		);
		expect(result.isError).toBeFalsy();
		expect(runCalls.at(-1)).toMatchObject({ title: "核对登录改动", alias: "login-check" });
	});

	test("the retired description points to title without launching", async () => {
		const schema = agentTool.rawJsonSchema as { properties: Record<string, unknown> };
		expect(schema.properties).not.toHaveProperty("description");
		const launches = runCalls.length;
		for (const args of [
			{ task: "go", description: "Old name" },
			{ task: "go", description: "Old name", title: "New name" },
		]) {
			const result = await agentTool.execute(args, withLease);
			expect(result.isError).toBe(true);
			expect(result.output).toContain("in title");
		}
		expect(runCalls).toHaveLength(launches);
	});

	test("rejects invalid, contradictory or mixed commands before dispatch", async () => {
		const launches = runCalls.length;
		for (const args of [
			{ update: "a" },
			{ update: "a", capabilities: {} },
			{ update: "a", deny: [] },
			{ update: "  ", task: "not a launch", readOnly: true },
			{ update: "a", capabilities: { write: "false" } },
			{ update: "a", capabilities: { delegate: "allow" } },
			{ update: "a", capabilities: { write: true, extra: false } },
			{ update: "a", deny: ["Bash"] },
			{ update: "a", readOnly: "false" },
			{ update: "a", readOnly: false, deny: ["Write"] },
			{ update: "a", readOnly: true, capabilities: { write: true } },
			{ title: "x", task: "x", deny: ["Agent"], capabilities: { delegate: true } },
			{ title: "x", task: "x", deny: ["Browser"], capabilities: { browser: "inherit" } },
			{ title: "x", task: "x", template: " " },
			{ title: "x", task: "x", template: "plan", subagent_type: "explore" },
			{ archive: "a", readOnly: false },
			{ unarchive: "a", deny: ["Browser"] },
			{ archive: "a", task: "x" },
			...[
				"archive",
				"unarchive",
				"task",
				"prompt",
				"template",
				"subagent_type",
				"model",
				"workdir",
				"alias",
				"title",
				"base",
			].map((key) => ({ update: "a", readOnly: true, [key]: "x" })),
		]) {
			expect(agentTool.parameters.safeParse(args).success).toBe(false);
			const result = await agentTool.execute(args, withLease);
			expect(result.isError).toBe(true);
			expect(result.metadata?.subagentLaunch).toBeUndefined();
		}
		expect(runCalls).toHaveLength(launches);
	});
});

describe("Agent archive / unarchive commands", () => {
	type FakeNarrator = {
		id: string;
		parentNarratorId: string | null;
		variant: string;
		status: string;
		title: string | null;
		traits?: unknown;
		runtimeRegistrationJson?: unknown;
	};

	const narrators = new Map<string, FakeNarrator>();
	const statusUpdates: Array<{ id: string; status: string }> = [];
	const cancelled: string[] = [];
	const hardInterrupts: string[] = [];
	const closed: string[] = [];

	const realModules: Record<string, unknown> = {};

	beforeAll(async () => {
		realModules.narratorService = await import("@server/services/narrator-service");
		realModules.narratorSession = await import("@server/services/narrator-session");
		realModules.subagentRunner = await import("@server/services/subagent-runner");
		realModules.backgroundTaskService = await import("@server/services/background-task-service");
		realModules.agentCommunication = await import("@server/services/agent-communication");
		realModules.narratorSubagent = await import("@server/services/narrator-subagent");
		realModules.subagentLifecycle = await import("@server/services/subagent-lifecycle");

		mock.module("@server/services/narrator-service", () => ({
			narratorService: {
				async getById(id: string) {
					const n = narrators.get(id);
					if (!n) throw new Error("narrator not found");
					return n;
				},
				async updateStatus(id: string, status: string) {
					statusUpdates.push({ id, status });
					const n = narrators.get(id);
					if (n) n.status = status;
				},
			},
		}));
		mock.module("@server/services/narrator-session", () => ({
			closeNarrator: (id: string) => {
				closed.push(id);
			},
			isNarratorActive: (id: string) =>
				closed.includes(id) || narrators.get(id)?.status === "working",
		}));
		mock.module("@server/services/subagent-runner", () => ({
			cancelBackgroundTask: async (id: string) => {
				cancelled.push(id);
				return true;
			},
		}));
		mock.module("@server/services/narrator-subagent", () => ({
			resolveTaskAlias(_parent: string, aliasOrId: string) {
				for (const n of narrators.values()) {
					if (n.title && n.title.toLowerCase().replace(/[^a-z0-9]+/g, "-") === aliasOrId) {
						return n.id;
					}
				}
				return aliasOrId;
			},
			interruptForegroundSubagent(id: string, options?: { hard?: boolean }) {
				if (options?.hard) hardInterrupts.push(id);
				return true;
			},
		}));
		mock.module("@server/services/background-task-service", () => ({
			backgroundTaskService: {
				async getByAlias() {
					return null;
				},
			},
		}));
		mock.module("@server/services/agent-communication", () => ({
			resolveSubagentTargets: async ({ id }: { callerNarratorId: string; id: string }) => {
				const matches = [...narrators.values()].filter(
					(n) =>
						n.id === id ||
						n.id.startsWith(id) ||
						(n.title
							? n.title.toLowerCase().replace(/[^a-z0-9]+/g, "-") === id.toLowerCase()
							: false),
				);
				if (matches.length !== 1) throw new Error(`No accessible subagent found for "${id}"`);
				return matches;
			},
		}));
		// Shared retire path used by Agent archive and history-delete card removal.
		mock.module("@server/services/subagent-lifecycle", () => ({
			interruptAndArchiveSubagent: async (id: string) => {
				const n = narrators.get(id);
				if (!n) return { ok: false, error: "not_found", id };
				const alreadyArchived = n.status === "archived";
				cancelled.push(id);
				hardInterrupts.push(id);
				closed.push(id);
				if (!alreadyArchived) {
					statusUpdates.push({ id, status: "archived" });
					n.status = "archived";
				}
				return { ok: true, alreadyArchived, archived: !alreadyArchived, interrupted: true, id };
			},
			archiveRetiredSubagents: async (ids: readonly string[]) =>
				ids.map((id) => ({ ok: true, id, alreadyArchived: false, archived: true })),
		}));

		// In-memory fixtures carry no stored ceiling; the real ceiling path is covered by
		// narrator-unified-runtime-contract.test.ts.
		const traitLayers = await import("@server/services/trait-layer-service");
		const { UNRESTRICTED_RUNTIME_POLICY } = await import("@server/services/agent-runtime/policy");
		spyOn(traitLayers, "resolveNarratorRuntimePolicy").mockResolvedValue(
			UNRESTRICTED_RUNTIME_POLICY,
		);
		({ agentTool, buildSubagentModelContext } = await import("../task"));
	});

	afterAll(() => {
		mock.module("@server/services/narrator-service", () => realModules.narratorService as never);
		mock.module("@server/services/narrator-session", () => realModules.narratorSession as never);
		mock.module("@server/services/subagent-runner", () => realModules.subagentRunner as never);
		mock.module(
			"@server/services/background-task-service",
			() => realModules.backgroundTaskService as never,
		);
		mock.module(
			"@server/services/agent-communication",
			() => realModules.agentCommunication as never,
		);
		mock.module("@server/services/narrator-subagent", () => realModules.narratorSubagent as never);
		mock.module(
			"@server/services/subagent-lifecycle",
			() => realModules.subagentLifecycle as never,
		);
		mock.restore();
	});

	function seed() {
		narrators.clear();
		statusUpdates.length = 0;
		cancelled.length = 0;
		hardInterrupts.length = 0;
		closed.length = 0;
		narrators.set("parent", {
			id: "parent",
			parentNarratorId: null,
			variant: "primary",
			status: "working",
			title: "Main",
		});
		narrators.set("child-1", {
			id: "child-1",
			parentNarratorId: "parent",
			variant: "subagent:general",
			runtimeRegistrationJson: delegationRegistration("parent", "general"),
			status: "working",
			title: "Run Tests",
		});
		narrators.set("foreign", {
			id: "foreign",
			parentNarratorId: "other-parent",
			variant: "subagent:general",
			runtimeRegistrationJson: delegationRegistration("other-parent", "general"),
			status: "idle",
			title: "Foreign",
		});
	}

	function makeCtx(narratorId = "parent"): ToolContext {
		return {
			narratorId,
			cwd: "/worktree",
			signal: new AbortController().signal,
			locale: "en",
			requestPermission: async () => ({ behavior: "allow" as const }),
		};
	}

	function markChildArchived() {
		const child = narrators.get("child-1");
		if (child) child.status = "archived";
	}

	test("schema exposes archive and unarchive parameters", () => {
		const raw = agentTool.rawJsonSchema as {
			properties: Record<string, { description?: string }>;
		};
		expect(raw.properties.archive?.description).toContain("broadcast");
		expect(raw.properties.unarchive?.description).toContain("Restore");
		expect(agentTool.parameters.safeParse({ archive: "child-1" }).success).toBe(true);
		expect(agentTool.parameters.safeParse({ unarchive: "child-1" }).success).toBe(true);
	});

	test("archive stops running work and marks the subagent archived", async () => {
		seed();
		const result = await agentTool.execute({ archive: "run-tests" }, makeCtx());
		expect(result.isError).toBeFalsy();
		expect(result.output).toContain("archived");
		expect(result.output).toContain("child-1");
		expect(cancelled).toEqual(["child-1"]);
		expect(hardInterrupts).toEqual(["child-1"]);
		expect(statusUpdates).toEqual([{ id: "child-1", status: "archived" }]);
		expect(narrators.get("child-1")?.status).toBe("archived");
		// Archive must not launch a new agent.
		expect(runCalls.filter((c) => c.parentNarratorId === "parent")).toHaveLength(0);
	});

	test("archive rejects non-subagents and foreign subagents", async () => {
		seed();
		// Archiving is a control grant: a session nobody registered as controllable
		// (here the caller itself) is refused the same way as a foreign one.
		const notSub = await agentTool.execute({ archive: "parent" }, makeCtx());
		expect(notSub.isError).toBe(true);
		expect(notSub.output).toContain("not a direct child");
		expect(narrators.get("parent")?.status).toBe("working");

		const foreign = await agentTool.execute({ archive: "foreign" }, makeCtx("parent"));
		expect(foreign.isError).toBe(true);
		expect(foreign.output).toContain("not a direct child");
		expect(narrators.get("foreign")?.status).toBe("idle");
	});

	test("already-archived agents report idempotently without another status write", async () => {
		seed();
		markChildArchived();
		const result = await agentTool.execute({ archive: "child-1" }, makeCtx());
		expect(result.isError).toBeFalsy();
		expect(result.output).toContain("already archived");
		expect(statusUpdates).toEqual([]);
	});

	test("unarchive restores an archived subagent to idle", async () => {
		seed();
		markChildArchived();
		const result = await agentTool.execute({ unarchive: "child-1" }, makeCtx());
		expect(result.isError).toBeFalsy();
		expect(result.output).toContain("unarchived");
		expect(statusUpdates).toEqual([{ id: "child-1", status: "idle" }]);
		expect(narrators.get("child-1")?.status).toBe("idle");
	});

	test("archive and unarchive are mutually exclusive", async () => {
		seed();
		const result = await agentTool.execute({ archive: "a", unarchive: "b" }, makeCtx());
		expect(result.isError).toBe(true);
		expect(result.output).toContain("mutually exclusive");
	});

	test("legacy stop is hidden and explicitly rejected without launching or archiving", async () => {
		seed();
		const schema = agentTool.rawJsonSchema as { properties: Record<string, unknown> };
		expect(schema.properties).not.toHaveProperty("stop");
		for (const args of [{ stop: "child-1" }, { stop: "child-1", archive: "child-1" }]) {
			expect(agentTool.parameters.safeParse(args).success).toBe(false);
			const result = await agentTool.execute(args, makeCtx());
			expect(result.isError).toBe(true);
			expect(result.output).toContain("Stop");
		}
		expect(cancelled).toEqual([]);
		expect(hardInterrupts).toEqual([]);
		expect(statusUpdates).toEqual([]);
		expect(runCalls.filter((c) => c.parentNarratorId === "parent")).toHaveLength(0);
	});
});
