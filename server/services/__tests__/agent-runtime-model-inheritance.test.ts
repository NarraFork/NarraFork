import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { FOLLOW_PARENT_MODEL } from "@shared/model-inheritance";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { narrators } from "../../db/schema";
import type { ProviderAdapter } from "../../lib/agent/provider";
import { delegationRegistration } from "../../lib/validators/runtime-registration";
import type { ExecuteLoopOptions, ExecuteLoopResult } from "../narrator-executor";
import type { ActiveNarrator } from "../narrator-session-state";

// Share the preload-isolated file-backed DB with the real prefix/history workers.
const { db, sqlite } = await import("../../db");
const { closePrefixSnapshotStore } = await import("../narrator-prefix-snapshots");
const executor = await import("../narrator-executor");
const { PASS_NARRATOR_COLUMNS, runAgentLoopUnlocked } =
	await import("../agent-runtime/orchestrator");
const { narratorService } = await import("../narrator-service");
const { getExecutionOwner, tryClaimExecution } = await import("../agent-runtime/ownership");
const {
	activeNarrators,
	clearNarratorRuntimeModel,
	getNarratorRuntimeModel,
	resetActiveUpstreamSession,
} = await import("../narrator-session-state");
const { updateNarratorModel, updateNarratorReasoningEffort, settleNarratorRuntimeModel } =
	await import("../narrator-session");
const { settings, saveSettings, normalizeCustomApiProviderSettings, registerAutoSourceProbe } =
	await import("../../lib/settings");
const websocket = await import("../../websocket/narrator-ws");
const { setNugCachedModels } = await import("../../lib/nug-model-cache");
const { nugAvailabilityPoller } = await import("../../lib/nug-availability-poller");
const { registerExternalProviderResolver } = await import("../../lib/agent/provider");
const providerBuilds: string[] = [];
const adapter: ProviderAdapter = {
	formatTools: () => [],
	buildHistory: async (_messages, model) => {
		providerBuilds.push(model);
		return {
			history: [{ protocol: "inheritfixture", source: "rebuilt" }],
		};
	},
	injectSystemPrompt: () => {},
	chat() {
		throw new Error("This runtime test must not contact a provider");
	},
	generate: async () => {
		throw new Error("This runtime test must not generate titles");
	},
	generateWithMeta: async () => {
		throw new Error("This runtime test must not generate summaries");
	},
	generateWithHistory: async () => {
		throw new Error("This runtime test must not generate history");
	},
};
const otherAdapter: ProviderAdapter = {
	...adapter,
	buildHistory: async (_messages, model) => {
		providerBuilds.push(`otherfixture:${model}`);
		return { history: [{ protocol: "otherfixture", source: "rebuilt" }] };
	},
};
const unregister = registerExternalProviderResolver({
	resolve: (name) =>
		name === "inheritfixture" ? adapter : name === "otherfixture" ? otherAdapter : null,
	listReadiness: () => [],
});
const PARENT = "inherit-parent";
const CHILD = "inherit-child";
const A = "inheritfixture:a";
const B = "inheritfixture:b";
const finished: ExecuteLoopResult = {
	finalText: "finished",
	hasError: false,
	shouldUpdateTitle: false,
	completedAssistantTurn: true,
	completedNaturally: true,
};
let broadcasts: Array<Record<string, unknown>> = [];
beforeEach(async () => {
	await closePrefixSnapshotStore();
	cleanDb(sqlite);
	settings.agent.autoContinuationMode = "off";
	settings.agent.defaultModel = A;
	settings.agent.subagentAllowedModels = { explore: [], plan: [], general: [A, B] };
	settings.agent.subagentModelReasoningEfforts = {};
	providerBuilds.length = 0;
	broadcasts = [];
	spyOn(websocket, "broadcastToNarrator").mockImplementation((_id, event) => {
		broadcasts.push(event as unknown as Record<string, unknown>);
	});
	const now = new Date().toISOString();
	for (const id of [PARENT, CHILD]) {
		db.insert(narrators)
			.values({
				id,
				type: id === CHILD ? "subagent" : "primary",
				variant: id === CHILD ? "subagent:general" : "primary",
				parentNarratorId: id === CHILD ? PARENT : null,
				...(id === CHILD && {
					policySourceNarratorId: PARENT,
					runtimeRegistrationJson: delegationRegistration(PARENT, "general"),
				}),
				subagentType: id === CHILD ? "general" : null,
				model: id === CHILD ? FOLLOW_PARENT_MODEL : A,
				cwd: process.env.HOME,
				autoContinuationOverride: "off",
				createdAt: now,
				updatedAt: now,
			})
			.run();
	}
});
afterEach(async () => {
	const active = activeNarrators.get(CHILD);
	if (active) await active._modelRefreshPending;
	// The run service (not the loop) releases a run's owner; these tests drive the loop.
	getExecutionOwner(CHILD)?.release();
	activeNarrators.delete(CHILD);
	mock.restore();
});
afterAll(async () => {
	await closePrefixSnapshotStore();
	unregister();
});

function writeModel(id: string, model: string) {
	db.update(narrators).set({ model }).where(eq(narrators.id, id)).run();
	updateNarratorModel(id, model);
}

function fixture(
	script: (options: ExecuteLoopOptions, active: ActiveNarrator) => Promise<ExecuteLoopResult>,
) {
	const active: ActiveNarrator = {
		narratorId: CHILD,
		conversationId: "inherit-conversation",
		cwd: process.env.HOME as string,
		model: B,
		provider: "inheritfixture",
		systemPrompt: null,
		events: new EventEmitter(),
		alive: true,
		locale: "en",
		abortController: new AbortController(),
		_enabledOptionalTools: new Set(),
		_disabledTools: new Set(),
		_blockedSkills: { all: false, names: new Set() },
		_substatus: new Set(),
	};
	const owner = tryClaimExecution(CHILD, "run");
	if (!owner) throw new Error("Missing test execution owner");
	activeNarrators.set(CHILD, active);
	spyOn(executor, "executeAgentLoop").mockImplementation((options) => script(options, active));
	return {
		active,
		run: () => runAgentLoopUnlocked(active, owner, "fixture input"),
	};
}

describe("shared orchestrator inherited runtime model", () => {
	test("DB inheritance beats initial snapshot; inactive parent changes apply at next request", async () => {
		let checked = false;
		const f = fixture(async ({ config }, active) => {
			expect(active.model).toBe(A);
			expect(config.model).not.toBe(FOLLOW_PARENT_MODEL);
			expect(activeNarrators.has(PARENT)).toBe(false);
			writeModel(PARENT, B);
			const next = await config.getRuntimeSettingsOverride?.();
			expect(next?.model).toBe(B);
			expect(active._modelSelectionRef).toBe(FOLLOW_PARENT_MODEL);
			expect(active.abortController.signal.aborted).toBe(false);
			expect(
				db.select({ model: narrators.model }).from(narrators).where(eq(narrators.id, CHILD)).get()
					?.model,
			).toBe(FOLLOW_PARENT_MODEL);
			checked = true;
			return finished;
		});
		await f.run();
		expect(checked).toBe(true);
		expect(providerBuilds.length).toBeGreaterThan(0);
		expect(providerBuilds).not.toContain(FOLLOW_PARENT_MODEL);
		expect(
			broadcasts.some(
				(event) => event.type === "model_changed" && event.model === FOLLOW_PARENT_MODEL,
			),
		).toBe(true);
		expect(
			broadcasts.some((event) => event.type === "model_settings_changed" && event.model === B),
		).toBe(true);
	});

	test("a DB pin overrides an older executor model and history is rebuilt for it", async () => {
		db.update(narrators).set({ model: B }).where(eq(narrators.id, CHILD)).run();
		let checked = false;
		const f = fixture(async ({ history }, active) => {
			expect(active.model).toBe(B);
			expect(history.built).toEqual([{ protocol: "inheritfixture", source: "rebuilt" }]);
			checked = true;
			return finished;
		});
		// The session still carries an older executor model.
		f.active.model = A;
		await f.run();
		expect(checked).toBe(true);
	});

	test("first-pass followers rebuild history even if an upstream refresh relabelled the old snapshot", async () => {
		const otherModel = "otherfixture:b";
		db.update(narrators).set({ model: otherModel }).where(eq(narrators.id, PARENT)).run();
		settings.agent.subagentAllowedModels.general = [otherModel];
		let checked = false;
		const f = fixture(async ({ history, config }, active) => {
			expect(active.model).toBe(otherModel);
			expect(config.provider).toBe("otherfixture");
			expect(history.built).toEqual([{ protocol: "otherfixture", source: "rebuilt" }]);
			checked = true;
			return finished;
		});
		await f.run();
		expect(checked).toBe(true);
	});

	test("a manual selection during pass snapshot loading cannot be overwritten by the stale row", async () => {
		const original = narratorService.getColumns;
		let written = false;
		// The pass snapshot is its column read; land the manual selection right after it.
		spyOn(narratorService, "getColumns").mockImplementation((async (
			...args: Parameters<typeof original>
		) => {
			const row = await original(...args);
			if (args[0] === CHILD && args[1] === PASS_NARRATOR_COLUMNS && !written) {
				written = true;
				writeModel(CHILD, B);
			}
			return row;
		}) as typeof original);
		let checked = false;
		const f = fixture(async (_options, active) => {
			expect(active.model).toBe(B);
			expect(active._modelSelectionRef).toBe(B);
			checked = true;
			return finished;
		});
		await f.run();
		expect(checked).toBe(true);
	});

	test("a parent's disallowed model cannot bypass the child's allowed pool", async () => {
		settings.agent.subagentAllowedModels.general = [A];
		let checked = false;
		const f = fixture(async ({ config }, active) => {
			writeModel(PARENT, B);
			await config.getRuntimeSettingsOverride?.();
			expect(active.model).toBe(A);
			checked = true;
			return finished;
		});
		await f.run();
		expect(checked).toBe(true);
	});

	test("manual API selection of __parent__ resolves before supplying an override", async () => {
		db.update(narrators).set({ model: B }).where(eq(narrators.id, CHILD)).run();
		let checked = false;
		const f = fixture(async ({ config }, active) => {
			expect(active.model).toBe(B);
			writeModel(CHILD, FOLLOW_PARENT_MODEL);
			const next = await config.getRuntimeSettingsOverride?.();
			expect(next?.model).toBe(A);
			expect(active._modelRef).toBe(A);
			checked = true;
			return finished;
		});
		await f.run();
		expect(checked).toBe(true);
	});

	test("default changes are rechecked against pool authorization", async () => {
		db.update(narrators).set({ model: "__default__" }).where(eq(narrators.id, PARENT)).run();
		settings.agent.subagentAllowedModels.general = [A];
		let checked = false;
		const f = fixture(async ({ config }, active) => {
			expect(active.model).toBe(A);
			settings.agent.defaultModel = B;
			saveSettings(settings);
			await config.getRuntimeSettingsOverride?.();
			expect(active.model).toBe(A);
			checked = true;
			return finished;
		});
		await f.run();
		expect(checked).toBe(true);
	});

	test("only real starts publish auto decisions; the next attempt honors the new rule and pins", async () => {
		const id = "claude-opus-4-6";
		const selection = `auto:${id}`;
		const first = `source-a:${id}`;
		const second = `source-b:${id}`;
		const saved = structuredClone(settings);
		let checked = false;
		try {
			settings.customApiProviders = ["source-a", "source-b"].map((prefix) => ({
				id: prefix,
				prefix,
				name: prefix,
				baseUrl: "https://example.invalid/v1",
				apiKey: "fixture-key",
				protocol: "completions-compatible",
				defaultModel: id,
			}));
			normalizeCustomApiProviderSettings(settings);
			settings.agent.customModels = [first, second].map((value) => ({
				value,
				label: value,
				provider: value.split(":")[0],
			}));
			registerAutoSourceProbe((provider) => ({
				available: true,
				subscription: provider === "source-b",
			}));
			const read = () => getNarratorRuntimeModel(CHILD, selection);
			const f = fixture(async ({ config }, active) => {
				expect(config.model).toBe(second);
				await config.getRuntimeSettingsOverride?.();
				expect(read()).toBeNull();
				config.onProviderRequestStart?.({ provider: "source-b", model: second });
				expect(read()).toMatchObject({ concreteValue: second, routeReason: "subscription" });
				await config.getRuntimeSettingsOverride?.();
				config.onProviderRequestStart?.({ provider: "source-b", model: second });
				expect(read()?.routeReason).toBe("sticky");

				// This rule changed after the last request, while the same pass is still active.
				settings.agent.modelRouting = {
					revision: "manual-first",
					overrides: { [id]: { mode: "ordered", sources: [first, second] } },
				};
				saveSettings(settings);
				expect((await config.getRuntimeSettingsOverride?.())?.model).toBe(first);
				expect(read()).toMatchObject({ concreteValue: second, routeReason: "sticky" });
				expect(config.onProviderRequestStart?.({ provider: "source-a", model: first })).toEqual({
					selection,
					routeReason: "order",
				});
				expect(read()).toMatchObject({ concreteValue: first, routeReason: "order" });

				settings.agent.modelRouting = undefined;
				saveSettings(settings);
				await config.getRuntimeSettingsOverride?.();
				expect(active.model).toBe(first);
				resetActiveUpstreamSession(CHILD);
				expect(read()).toBeNull();
				await config.getRuntimeSettingsOverride?.();
				expect(active.model).toBe(second);
				writeModel(CHILD, first);
				await config.getRuntimeSettingsOverride?.();
				config.onProviderRequestStart?.({ provider: "source-a", model: first });
				expect(getNarratorRuntimeModel(CHILD, first)).not.toHaveProperty("routeReason");
				expect(getNarratorRuntimeModel(CHILD, first)?.concreteValue).toBe(first);

				// Following a source must retain the pool's effort through a reroute.
				settings.agent.subagentAllowedModels.general = [selection];
				settings.agent.subagentModelReasoningEfforts = { general: { [selection]: "low" } };
				writeModel(PARENT, selection);
				writeModel(CHILD, FOLLOW_PARENT_MODEL);
				await config.getRuntimeSettingsOverride?.();
				expect(active.model).toBe(first);
				config.onProviderRequestStart?.({ provider: "source-a", model: first });
				expect(getNarratorRuntimeModel(CHILD, FOLLOW_PARENT_MODEL)?.routeReason).toBe("sticky");
				registerAutoSourceProbe((provider) => ({
					available: provider === "source-b",
					subscription: false,
				}));
				await config.getRuntimeSettingsOverride?.();
				expect(active.model).toBe(second);
				expect(active.reasoningEffort).toBe("low");
				config.onProviderRequestStart?.({ provider: "source-b", model: second });
				expect(getNarratorRuntimeModel(CHILD, FOLLOW_PARENT_MODEL)?.routeReason).toBe(
					"availability",
				);
				checked = true;
				return finished;
			});
			writeModel(CHILD, selection);
			await f.run();
			expect(checked).toBe(true);
		} finally {
			clearNarratorRuntimeModel(CHILD);
			registerAutoSourceProbe(null);
			saveSettings(saved);
		}
	});

	test("an allowed default change reaches a following child's next request", async () => {
		db.update(narrators).set({ model: "__default__" }).where(eq(narrators.id, PARENT)).run();
		let checked = false;
		const f = fixture(async ({ config }, active) => {
			expect(active.model).toBe(A);
			settings.agent.defaultModel = B;
			saveSettings(settings);
			const next = await config.getRuntimeSettingsOverride?.();
			expect(next?.model).toBe(B);
			expect(active._modelSelectionRef).toBe(FOLLOW_PARENT_MODEL);
			checked = true;
			return finished;
		});
		await f.run();
		expect(checked).toBe(true);
	});

	test("parent changes cancel model-unavailable waiting but do not abort the turn", async () => {
		let passes = 0;
		const f = fixture(async (_options, active) => {
			passes++;
			if (passes === 1) {
				return {
					...finished,
					hasError: true,
					completedNaturally: false,
					modelUnavailable: {
						message: "fixture unavailable",
						provider: "inheritfixture",
						model: A,
						providerId: "fixture-provider",
						nugModelId: "fixture-model",
					},
				};
			}
			expect(active.model).toBe(B);
			expect(active.abortController.signal.aborted).toBe(false);
			return finished;
		});
		const waiting = spyOn(nugAvailabilityPoller, "waitForModelAvailable").mockImplementation(
			async ({ signal }) => {
				const result = new Promise<"aborted">((resolve) => {
					if (signal.aborted) resolve("aborted");
					else signal.addEventListener("abort", () => resolve("aborted"), { once: true });
				});
				writeModel(PARENT, B);
				return result;
			},
		);
		await f.run();
		expect(waiting).toHaveBeenCalledTimes(1);
		expect(passes).toBe(2);
	});

	test("fixed pool reasoning wins over a follower's DB and live manual effort", async () => {
		settings.agent.subagentModelReasoningEfforts = { general: { [A]: "low", [B]: "medium" } };
		db.update(narrators).set({ reasoningEffort: "high" }).where(eq(narrators.id, CHILD)).run();
		let checked = false;
		const f = fixture(async ({ config }, active) => {
			expect(config.reasoningEffort).toBe("low");
			updateNarratorReasoningEffort(CHILD, "high");
			expect(active.reasoningEffort).toBe("low");
			writeModel(PARENT, B);
			const next = await config.getRuntimeSettingsOverride?.();
			expect(next?.reasoningEffort).toBe("medium");
			expect(active._reasoningEffortRef).toBe("high");
			checked = true;
			return finished;
		});
		await f.run();
		expect(checked).toBe(true);
	});

	test("legacy pins keep their own effort and do not acquire the inherited pool effort", async () => {
		settings.agent.subagentModelReasoningEfforts = { general: { [B]: "low" } };
		db.update(narrators)
			.set({ model: B, reasoningEffort: "high" })
			.where(eq(narrators.id, CHILD))
			.run();
		let checked = false;
		const f = fixture(async ({ config }, active) => {
			expect(config.reasoningEffort).toBe("high");
			updateNarratorReasoningEffort(CHILD, "medium");
			expect(active.reasoningEffort).toBe("medium");
			checked = true;
			return finished;
		});
		await f.run();
		expect(checked).toBe(true);
	});

	test("temporary overrides restore the original follower reference in the database", async () => {
		db.update(narrators)
			.set({ model: B, pendingModelRestore: FOLLOW_PARENT_MODEL })
			.where(eq(narrators.id, CHILD))
			.run();
		const f = fixture(async () => finished);
		await f.run();
		await settleNarratorRuntimeModel(f.active);
		const row = db.select().from(narrators).where(eq(narrators.id, CHILD)).get();
		expect(row?.model).toBe(FOLLOW_PARENT_MODEL);
		expect(row?.pendingModelRestore).toBeNull();
	});
});

describe("automatic source selection inside a run", () => {
	const id = "claude-opus-4-6";
	const selection = `auto:${id}`;
	const first = `source-a:${id}`;
	const second = `source-b:${id}`;
	const channelA = "gateway:kiro:claude-opus-4.6";
	const channelB = `gateway:anthropic:${id}`;
	const minutes = (count: number) => Date.now() + count * 60_000;
	type Facts = { available: boolean; subscription: boolean; recoversAt?: number };
	let facts: Record<string, Facts>;
	let saved: typeof settings;

	function setSources(...values: string[]) {
		const prefixes = [...new Set(values.map((value) => value.split(":")[0] as string))];
		settings.customApiProviders = prefixes.map((prefix) => ({
			id: prefix,
			prefix,
			name: prefix,
			baseUrl: "https://example.invalid/v1",
			apiKey: "fixture-key",
			protocol: "completions-compatible" as const,
			defaultModel: id,
		}));
		normalizeCustomApiProviderSettings(settings);
		settings.agent.customModels = values.map((value) => ({
			value,
			label: value,
			provider: value.split(":")[0] as string,
		}));
		settings.agent.modelRouting = undefined;
		facts = Object.fromEntries(
			values.map((value) => [value, { available: true, subscription: false }]),
		);
	}
	/** What the agent loop does at each request boundary: take the override, then dispatch. */
	async function send(config: ExecuteLoopOptions["config"]) {
		const override = await config.getRuntimeSettingsOverride?.();
		if (override?.model) {
			config.model = override.model;
			config.provider = override.model.split(":")[0];
		}
		const observed = config.onProviderRequestStart?.({
			provider: config.provider as string,
			model: config.model,
		});
		return { model: config.model, reason: observed?.routeReason };
	}
	const failed: ExecuteLoopResult = {
		...finished,
		finalText: "fixture failure",
		hasError: true,
		completedNaturally: false,
	};

	beforeEach(() => {
		saved = structuredClone(settings);
		setSources(first, second);
		registerAutoSourceProbe((_provider, value) => {
			const fact = facts[value ?? ""];
			if (!fact) throw new Error(`Missing source facts for ${value}`);
			return fact;
		});
		writeModel(CHILD, selection);
	});
	afterEach(() => {
		clearNarratorRuntimeModel(CHILD);
		registerAutoSourceProbe(null);
		setNugCachedModels("gateway", []);
		saveSettings(saved);
	});

	test("a short known reset is waited out on the same source", async () => {
		const models: string[] = [];
		const f = fixture(async ({ config }) => {
			models.push((await send(config)).model);
			if (models.length > 1) return finished;
			facts[first] = { available: false, subscription: false, recoversAt: minutes(3) };
			// Another step of the same pass: no early move, the refusal takes the wait path.
			models.push((await send(config)).model);
			return {
				...failed,
				modelUnavailable: {
					message: "fixture quota",
					provider: "source-a",
					model: config.model,
					waitKind: "quota",
					quotaProvider: "kimi",
					resumeAt: Date.now() + 5,
				},
			};
		});
		await f.run();
		expect(models).toEqual([first, first, first]);
		expect(broadcasts.some((event) => event.type === "model_unavailable_waiting")).toBe(true);
	});

	test("a long or unknown outage moves before the next request and says why", async () => {
		for (const recoversAt of [minutes(60), undefined]) {
			setSources(first, second);
			const seen: unknown[] = [];
			const f = fixture(async ({ config }) => {
				seen.push(await send(config));
				facts[first] = { available: false, subscription: false, recoversAt };
				seen.push(await send(config));
				// The old source is back, but the epoch now belongs to the new one.
				facts[first] = { available: true, subscription: true };
				seen.push(await send(config));
				return finished;
			});
			await f.run();
			expect(seen).toEqual([
				{ model: first, reason: "fallback" },
				{ model: second, reason: "availability" },
				{ model: second, reason: "sticky" },
			]);
			getExecutionOwner(CHILD)?.release();
		}
	});

	test("moves before a request share the run's switch limit", async () => {
		const models: string[] = [];
		const f = fixture(async ({ config }) => {
			for (let step = 0; step < 7; step++) {
				const { model } = await send(config);
				models.push(model);
				// Each source goes down as soon as it is used, just as the other one returns.
				const other = model === first ? second : first;
				facts[model] = { available: false, subscription: false };
				facts[other] = { available: true, subscription: false };
			}
			return failed;
		});
		await f.run();
		expect(models).toEqual([first, second, first, second, second, second, second]);
	});

	test("two channels of one gateway: stay on the exact one, and move between them when refused", async () => {
		setSources(channelA, channelB);
		settings.customApiProviders = [];
		settings.nugProviders = [
			{
				id: "gateway",
				prefix: "gateway",
				name: "gateway",
				baseUrl: "https://example.invalid",
				apiKey: "fixture-key",
				defaultModel: "kiro:claude-opus-4.6",
			},
		];
		setNugCachedModels(
			"gateway",
			[channelA, channelB].map((value) => ({
				id: value.slice("gateway:".length),
				channelType: "anthropic",
				available: true,
			})),
		);
		facts[channelA] = { available: false, subscription: false };
		const models: string[] = [];
		let passes = 0;
		const f = fixture(async ({ config }) => {
			passes++;
			models.push((await send(config)).model);
			if (passes > 1) return finished;
			facts[channelA] = { available: true, subscription: true };
			models.push((await send(config)).model);
			facts[channelB] = { available: false, subscription: false };
			return failed;
		});
		await f.run();
		expect(models).toEqual([channelB, channelB, channelA]);
	});

	test("the source that failed is the one in use, not the one the pass started on", async () => {
		const seen: unknown[] = [];
		let passes = 0;
		const f = fixture(async ({ config }) => {
			passes++;
			seen.push(await send(config));
			if (passes > 1) return finished;
			facts[first] = { available: false, subscription: false };
			seen.push(await send(config));
			facts[first] = { available: true, subscription: false };
			facts[second] = { available: false, subscription: false };
			return failed;
		});
		await f.run();
		expect(seen).toEqual([
			{ model: first, reason: "fallback" },
			{ model: second, reason: "availability" },
			{ model: first, reason: "availability" },
		]);
		expect(passes).toBe(2);
	});

	test("a rule that ranks subscriptions before affinity still moves back when its choice returns", async () => {
		settings.agent.modelRouting = {
			revision: "subscription-first",
			overrides: { [id]: { mode: "smart", factors: ["subscription", "sticky"] } },
		};
		facts[first] = { available: false, subscription: true };
		const seen: unknown[] = [];
		const f = fixture(async ({ config }) => {
			seen.push(await send(config));
			facts[first] = { available: true, subscription: true };
			seen.push(await send(config));
			return finished;
		});
		await f.run();
		expect(seen).toEqual([
			{ model: second, reason: "availability" },
			{ model: first, reason: "subscription" },
		]);
	});
});
