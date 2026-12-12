import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FOLLOW_PARENT_MODEL } from "@shared/model-inheritance";
import { ValidationError } from "../../lib/errors";
import {
	type EffectiveSubagentModelPolicy,
	resolveSubagentModelSelectionFromPolicy,
} from "../../lib/narrator-custom-traits";
import { deleteNugCachedModels, setNugCachedModels } from "../../lib/nug-model-cache";
import { resolveAggregation, settings } from "../../lib/settings";
import type { ModelAggregation, NUGProviderConfig } from "../../lib/settings/types";
import { startSubagentModelUnavailableNotification } from "../agent-runtime/subagent-model-unavailable-notify";
import {
	type ActiveNarrator,
	activeNarrators,
	clearNarratorRuntimeModel,
} from "../narrator-session-state";
import { assertSubagentModelAvailable, selectSubagentModel } from "../subagent-model";

const NUG_PROVIDER_ID = "nug-test-unavail";
const NUG_PREFIX = "nugtest";

function makeNugConfig(): NUGProviderConfig {
	return {
		id: NUG_PROVIDER_ID,
		name: "Test NUG",
		prefix: NUG_PREFIX,
		baseUrl: "https://nug.example.invalid",
		apiKey: "test-key",
		defaultModel: "kiro:claude-opus-4-6",
		disabled: false,
	};
}

describe("subagent unavailable model avoidance & auto routing", () => {
	let origNugProviders: NUGProviderConfig[] | undefined;
	let origCustomProviders: typeof settings.customApiProviders;
	let origCustomModels: typeof settings.agent.customModels;
	let origHiddenModels: typeof settings.agent.hiddenModels;
	let origAutoExcluded: typeof settings.agent.autoExcludedProviders;
	let origAggregations: ModelAggregation[] | undefined;
	let origDisabledProviders: string[] | undefined;
	const activeIds: string[] = [];

	beforeEach(() => {
		origNugProviders = settings.nugProviders;
		origCustomProviders = settings.customApiProviders;
		origCustomModels = settings.agent.customModels;
		origHiddenModels = settings.agent.hiddenModels;
		origAutoExcluded = settings.agent.autoExcludedProviders;
		origAggregations = settings.agent.modelAggregations;
		origDisabledProviders = settings.agent.disabledProviders;

		settings.nugProviders = [makeNugConfig()];
		settings.agent.disabledProviders = [];
		settings.agent.hiddenModels = [];
		settings.agent.autoExcludedProviders = [];
		setNugCachedModels(NUG_PROVIDER_ID, [
			{ id: "devin:claude-opus-4-6", available: false },
			{ id: "kiro:claude-opus-4-6", available: true },
			{ id: "kiro:claude-sonnet-4-6", available: true },
		]);
	});

	afterEach(() => {
		deleteNugCachedModels(NUG_PROVIDER_ID);
		for (const id of activeIds.splice(0)) {
			activeNarrators.delete(id);
			clearNarratorRuntimeModel(id);
		}
		settings.nugProviders = origNugProviders;
		settings.customApiProviders = origCustomProviders;
		settings.agent.customModels = origCustomModels;
		settings.agent.hiddenModels = origHiddenModels;
		settings.agent.autoExcludedProviders = origAutoExcluded;
		settings.agent.modelAggregations = origAggregations;
		settings.agent.disabledProviders = origDisabledProviders;
	});

	test("pool selection skips cached-unavailable NUG model on preferred provider and picks available one", () => {
		const policy: EffectiveSubagentModelPolicy = {
			source: "settings",
			poolKey: "general",
			models: [
				{ model: `${NUG_PREFIX}:devin:claude-opus-4-6` },
				{ model: `${NUG_PREFIX}:kiro:claude-opus-4-6`, reasoningEffort: "high" },
			],
			isExplicitEmpty: false,
		};

		const selection = resolveSubagentModelSelectionFromPolicy({
			policy,
			candidates: [`${NUG_PREFIX}:devin:claude-opus-4-6`],
			preferredProvider: NUG_PREFIX,
		});

		expect(selection).toEqual({
			model: `${NUG_PREFIX}:kiro:claude-opus-4-6`,
			poolEntry: policy.models[1],
		});
	});

	test("pool selection skips unavailable preferred-provider entry and falls back to available other-provider entry", () => {
		const policy: EffectiveSubagentModelPolicy = {
			source: "settings",
			poolKey: "explore",
			models: [{ model: `${NUG_PREFIX}:devin:claude-opus-4-6` }, { model: "otherProv:fast-model" }],
			isExplicitEmpty: false,
		};

		const selection = resolveSubagentModelSelectionFromPolicy({
			policy,
			candidates: [],
			preferredProvider: NUG_PREFIX,
		});

		expect(selection).toEqual({
			model: "otherProv:fast-model",
			poolEntry: policy.models[1],
		});
	});

	test("pool selection still returns fallback entry when all pool entries are unavailable so pre-flight reports unavailable", () => {
		const policy: EffectiveSubagentModelPolicy = {
			source: "settings",
			poolKey: "general",
			models: [{ model: `${NUG_PREFIX}:devin:claude-opus-4-6` }],
			isExplicitEmpty: false,
		};

		const selection = resolveSubagentModelSelectionFromPolicy({
			policy,
			candidates: [],
			preferredProvider: NUG_PREFIX,
		});
		expect(selection?.model).toBe(`${NUG_PREFIX}:devin:claude-opus-4-6`);
		expect(() => assertSubagentModelAvailable(selection?.model ?? "", policy)).toThrow(
			ValidationError,
		);
	});

	test("assertSubagentModelAvailable rejects cached-unavailable NUG model with available alternatives and allows unknown/available", () => {
		const policy: EffectiveSubagentModelPolicy = {
			source: "settings",
			poolKey: "general",
			models: [
				{ model: `${NUG_PREFIX}:devin:claude-opus-4-6` },
				{ model: `${NUG_PREFIX}:kiro:claude-opus-4-6` },
			],
			isExplicitEmpty: false,
		};

		expect(() =>
			assertSubagentModelAvailable(`${NUG_PREFIX}:devin:claude-opus-4-6`, policy),
		).toThrow(/temporarily unavailable.*kiro:claude-opus-4-6/);
		expect(() =>
			assertSubagentModelAvailable(`${NUG_PREFIX}:kiro:claude-opus-4-6`, policy),
		).not.toThrow();
		// Unknown (not in NUG cache) must still be allowed for backward compatibility.
		expect(() =>
			assertSubagentModelAvailable(`${NUG_PREFIX}:custom:unlisted-model`, policy),
		).not.toThrow();
	});

	test("selectSubagentModel skips known-unavailable typePreference when no pool is set", () => {
		const nonePolicy: EffectiveSubagentModelPolicy = {
			source: "none",
			poolKey: "explore",
			models: [],
			isExplicitEmpty: false,
		};

		const choice = selectSubagentModel({
			policy: nonePolicy,
			parentModel: `${NUG_PREFIX}:kiro:claude-opus-4-6`,
			typePreference: `${NUG_PREFIX}:devin:claude-opus-4-6`,
		});

		expect(choice).toEqual({ storedModel: FOLLOW_PARENT_MODEL });
	});

	test("resolveSubagentModelInheritance skips unavailable typePreference for default-following parent", async () => {
		const origSubagentModels = settings.agent.subagentModels;
		const origDefaultModel = settings.agent.defaultModel;
		const { narratorService } = await import("../narrator-service");
		const { resolveSubagentModelInheritance } = await import("../subagent-model");
		const parent = await narratorService.create({
			title: "Default parent",
			cwd: process.cwd(),
			model: "__default__",
		});
		try {
			settings.agent.defaultModel = `${NUG_PREFIX}:kiro:claude-opus-4-6`;
			settings.agent.subagentModels = {
				...origSubagentModels,
				explore: `${NUG_PREFIX}:devin:claude-opus-4-6`,
			};
			const child = await narratorService.createSubagent({
				parentNarratorId: parent.id,
				subagentType: "explore",
				title: "Explore child",
				cwd: process.cwd(),
				systemPrompt: "test",
				model: FOLLOW_PARENT_MODEL,
			});
			const result = await resolveSubagentModelInheritance(child);
			expect(result.selection.model).toBe("__default__");
		} finally {
			settings.agent.subagentModels = origSubagentModels;
			settings.agent.defaultModel = origDefaultModel;
		}
	});

	test("resolveAggregation skips cached-unavailable NUG models in priority and balanced modes", () => {
		const priorityId = `agg-prio-${crypto.randomUUID()}`;
		const balancedId = `agg-bal-${crypto.randomUUID()}`;
		settings.agent.modelAggregations = [
			{
				id: priorityId,
				name: "Prio",
				models: [`${NUG_PREFIX}:devin:claude-opus-4-6`, `${NUG_PREFIX}:kiro:claude-opus-4-6`],
				routingMode: "priority",
			},
			{
				id: balancedId,
				name: "Bal",
				models: [`${NUG_PREFIX}:devin:claude-opus-4-6`, `${NUG_PREFIX}:kiro:claude-sonnet-4-6`],
				routingMode: "balanced",
			},
		];

		expect(resolveAggregation(priorityId)).toBe(`${NUG_PREFIX}:kiro:claude-opus-4-6`);
		expect(resolveAggregation(balancedId, NUG_PREFIX)).toBe(`${NUG_PREFIX}:kiro:claude-sonnet-4-6`);
		expect(resolveAggregation(balancedId)).toBe(`${NUG_PREFIX}:kiro:claude-sonnet-4-6`);
	});

	test("selectSubagentModel preserves auto:<model> when pool contains auto:<model>", () => {
		settings.customApiProviders = ["provA", "provB"].map((prefix) => ({
			id: prefix,
			name: prefix,
			prefix,
			apiKey: "",
			baseUrl: "https://example.invalid/v1",
			defaultModel: "claude-opus-4-6",
			protocol: "completions-compatible",
		}));
		settings.agent.customModels = ["provA", "provB"].map((provider) => ({
			value: `${provider}:claude-opus-4-6`,
			label: provider,
			provider,
		}));

		const parentId = `parent-auto-${crypto.randomUUID()}`;
		activeIds.push(parentId);
		activeNarrators.set(parentId, { provider: "provB" } as ActiveNarrator);

		const autoEntry = { model: "auto:claude-opus-4-6", reasoningEffort: "high" as const };
		const policy: EffectiveSubagentModelPolicy = {
			source: "settings",
			poolKey: "general",
			models: [autoEntry],
			isExplicitEmpty: false,
		};

		// Parent on auto:claude-opus-4-6 keeps auto:claude-opus-4-6
		expect(
			selectSubagentModel({
				policy,
				parentId,
				parentModel: "auto:claude-opus-4-6",
			}),
		).toEqual({
			storedModel: "auto:claude-opus-4-6",
			selection: { model: "auto:claude-opus-4-6", poolEntry: autoEntry },
		});

		// Parent on concrete provB:other selecting from pool with auto:claude-opus-4-6 also keeps auto:
		expect(
			selectSubagentModel({
				policy,
				parentId,
				parentModel: "provB:other",
			}),
		).toEqual({
			storedModel: "auto:claude-opus-4-6",
			selection: { model: "auto:claude-opus-4-6", poolEntry: autoEntry },
		});

		// Overlapping pool with an earlier concrete entry still preserves auto: when parent uses auto:
		const overlappingPolicy: EffectiveSubagentModelPolicy = {
			source: "settings",
			poolKey: "general",
			models: [{ model: "provA:claude-opus-4-6" }, autoEntry],
			isExplicitEmpty: false,
		};
		expect(
			selectSubagentModel({
				policy: overlappingPolicy,
				parentId,
				parentModel: "auto:claude-opus-4-6",
			}),
		).toEqual({
			storedModel: "auto:claude-opus-4-6",
			selection: { model: "auto:claude-opus-4-6", poolEntry: autoEntry },
		});
	});
});

describe("subagent runtime model_unavailable parent notification", () => {
	test("startup unavailability broadcasts WS waiting events and wakes parent immediately", () => {
		const broadcasts: Array<{ narratorId: string; event: unknown }> = [];
		const derivedChanges: Array<[string, string]> = [];
		const injections: Array<{ narratorId: string; options: Record<string, unknown> }> = [];
		const notifiedKeys = new Set<string>();

		const handle = startSubagentModelUnavailableNotification(
			{
				parentNarratorId: "parent-1",
				subagentNarratorId: "child-1",
				subagentTitle: "Code explorer",
				model: "nug2:devin:claude-opus-4-6",
				message: "Model unavailable",
				waitKind: "credentials",
				isInitialAttempt: true,
				userId: "user-1",
				locale: "zh-CN",
			},
			{
				isStillWaiting: () => true,
				notifiedKeys,
				deps: {
					broadcast: (narratorId, event) => {
						broadcasts.push({ narratorId, event });
					},
					notifyDerivedStatusChanged: (p, c) => {
						derivedChanges.push([p, c]);
					},
					deliverParentInjection: async (narratorId, options) => {
						injections.push({ narratorId, options: options as unknown as Record<string, unknown> });
						return { messageId: "msg-1", woken: true } as never;
					},
					delayMs: 30_000,
				},
			},
		);

		expect(broadcasts.map((b) => (b.event as { type: string }).type)).toEqual([
			"subagent_model_unavailable_waiting",
			"subagent_status_changed",
		]);
		expect(derivedChanges).toEqual([["parent-1", "child-1"]]);
		expect(injections).toHaveLength(1);
		expect(injections[0]?.narratorId).toBe("parent-1");
		expect(injections[0]?.options.schedule).toBe("wakeIfIdle");
		expect(String(injections[0]?.options.content)).toContain("child-1");
		expect(String(injections[0]?.options.content)).toContain("nug2:devin:claude-opus-4-6");
		expect(String(injections[0]?.options.content)).toContain("Send(");

		// Duplicate notification for the same subagent+model while still unrecovered is suppressed.
		const handle2 = startSubagentModelUnavailableNotification(
			{
				parentNarratorId: "parent-1",
				subagentNarratorId: "child-1",
				subagentTitle: "Code explorer",
				model: "nug2:devin:claude-opus-4-6",
				message: "Model unavailable",
				waitKind: "credentials",
				isInitialAttempt: true,
				userId: "user-1",
				locale: "zh-CN",
			},
			{
				isStillWaiting: () => true,
				notifiedKeys,
				deps: {
					broadcast: () => {},
					notifyDerivedStatusChanged: () => {},
					deliverParentInjection: async (narratorId, options) => {
						injections.push({ narratorId, options: options as unknown as Record<string, unknown> });
						return { messageId: "msg-2", woken: true } as never;
					},
					delayMs: 30_000,
				},
			},
		);
		expect(injections).toHaveLength(1);

		// Recovery clears dedupe key and broadcasts recovered + working status.
		handle.onRecovered();
		handle2.onEnded();
		expect(notifiedKeys.size).toBe(0);
		expect(broadcasts.slice(-2).map((b) => (b.event as { type: string }).type)).toEqual([
			"subagent_model_unavailable_recovered",
			"subagent_status_changed",
		]);
	});

	test("mid-run unavailability debounces parent wakeup and cancels if recovered before grace delay", () => {
		const injections: string[] = [];
		const notifiedKeys = new Set<string>();
		const scheduledFns: Array<() => void> = [];
		let cleared = false;

		const handle = startSubagentModelUnavailableNotification(
			{
				parentNarratorId: "parent-1",
				subagentNarratorId: "child-2",
				model: "nug2:devin:claude-opus-4-6",
				message: "Model unavailable",
				waitKind: "credentials",
				isInitialAttempt: false,
				locale: "en",
			},
			{
				isStillWaiting: () => true,
				notifiedKeys,
				deps: {
					broadcast: () => {},
					notifyDerivedStatusChanged: () => {},
					deliverParentInjection: async (narratorId) => {
						injections.push(narratorId);
						return { messageId: "msg-1", woken: true } as never;
					},
					setTimer: (fn) => {
						scheduledFns.push(fn);
						return 1 as unknown as ReturnType<typeof setTimeout>;
					},
					clearTimer: () => {
						cleared = true;
					},
					delayMs: 30_000,
				},
			},
		);

		expect(injections).toHaveLength(0);
		expect(scheduledFns).toHaveLength(1);

		// Recover before grace period expires: timer cleared, no parent injection.
		handle.onRecovered();
		expect(cleared).toBe(true);
		scheduledFns[0]?.();
		expect(injections).toHaveLength(0);
	});

	test("short timed wait within grace window does not wake parent", () => {
		const injections: string[] = [];
		const notifiedKeys = new Set<string>();
		let timerArmed = false;

		const handle = startSubagentModelUnavailableNotification(
			{
				parentNarratorId: "parent-1",
				subagentNarratorId: "child-3",
				model: "kimi:k2",
				message: "Rate limited",
				waitKind: "rate_limit",
				resumeAt: 1_010_000,
				isInitialAttempt: true,
				locale: "en",
			},
			{
				isStillWaiting: () => true,
				notifiedKeys,
				deps: {
					broadcast: () => {},
					notifyDerivedStatusChanged: () => {},
					deliverParentInjection: async (narratorId) => {
						injections.push(narratorId);
						return { messageId: "msg-1", woken: true } as never;
					},
					now: () => 1_000_000,
					setTimer: () => {
						timerArmed = true;
						return 1 as unknown as ReturnType<typeof setTimeout>;
					},
					delayMs: 30_000,
				},
			},
		);

		handle.onEnded();
		expect(timerArmed).toBe(false);
		expect(injections).toHaveLength(0);
	});
});
