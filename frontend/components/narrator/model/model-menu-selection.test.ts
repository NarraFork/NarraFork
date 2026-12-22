import { describe, expect, test } from "bun:test";
import {
	buildAggModelValue,
	FOLLOW_DEFAULT_MODEL,
	FOLLOW_PARENT_MODEL,
	FOLLOW_SUMMARY_MODEL,
	type ModelAggregation,
	type ModelOption,
} from "../../../lib/constants";
import { previewModelSource } from "../../../lib/model-routing";
import {
	applyModelMenuMaxHeight,
	canAssignGlobalModelRole,
	centerModelMenuSelection,
	familyLabel,
	formatReferencePrice,
	groupModelOptions,
	MODEL_MENU_POSITIONING,
	modelMenuOptions,
	modelMenuRuntime,
	modelMenuSelection,
	modelMenuTriggerLabel,
	modelProviderPrefix,
	orderModelGroupEntries,
	revealModelMenuItemBelowHeader,
	shouldAutoFocusModelFilter,
} from "./model-menu-selection";

const aggregations: ModelAggregation[] = [
	{ id: "group", name: "Group", models: ["a:model", "b:model:variant"], routingMode: "priority" },
];

describe("model menu selection", () => {
	test.each([null, undefined, "", FOLLOW_DEFAULT_MODEL])(
		"normalizes default selection %s",
		(value) => {
			expect(modelMenuSelection(value, aggregations).targetValue).toBe(FOLLOW_DEFAULT_MODEL);
		},
	);
	test("keeps ordinary and summary model values", () => {
		for (const value of ["a:model", "__summary__", FOLLOW_PARENT_MODEL, "removed:model"]) {
			expect(modelMenuSelection(value, aggregations).targetValue).toBe(value);
		}
	});
	test("resolves automatic aggregation and exposes members", () => {
		const selection = modelMenuSelection(buildAggModelValue("group"), aggregations);
		expect(selection.targetValue).toBe("__agg__:group");
		expect(selection.members).toEqual(aggregations[0].models);
	});
	test("preserves pinned member including embedded colons", () => {
		const value = buildAggModelValue("group", "b:model:variant");
		expect(modelMenuSelection(value, aggregations).targetValue).toBe(value);
	});
	test("falls back to aggregation for missing members or configuration", () => {
		expect(modelMenuSelection("__agg__:group:missing:model", aggregations).targetValue).toBe(
			"__agg__:group",
		);
		expect(modelMenuSelection("__agg__:group:a:model", []).targetValue).toBe("__agg__:group");
	});
});

describe("model menu runtime source", () => {
	const selection = { value: "auto:one", label: "One" };
	const concrete = "p:one";
	test("only observations of this selection represent actual usage", () => {
		const runtime = {
			selection,
			state: "observed" as const,
			concreteValue: concrete,
			routeReason: "subscription" as const,
		};
		expect(modelMenuRuntime(selection.value, runtime)).toEqual({
			concrete,
			observedModel: concrete,
			observedReason: "subscription",
		});
		expect(modelMenuRuntime(selection.value, { ...runtime, state: "configured" })).toEqual({
			concrete,
		});
		expect(modelMenuRuntime("auto:two", runtime)).toEqual({});
		expect(modelMenuRuntime(selection.value, { ...runtime, state: "not-observed" })).toEqual({});
		expect(modelMenuRuntime(selection.value, { ...runtime, concreteValue: null })).toEqual({});
		expect(
			modelMenuRuntime(selection.value, { ...runtime, concreteValue: selection.value }),
		).toEqual({});
	});
	test("a configured pin can be edited without claiming a previous request", () => {
		expect(
			modelMenuRuntime(null, {
				selection: { value: FOLLOW_DEFAULT_MODEL, label: "Default" },
				state: "configured",
				concreteValue: concrete,
			}),
		).toEqual({ concrete });
		expect(modelMenuRuntime(concrete)).toEqual({});
	});
});

describe("model menu trigger labels", () => {
	test.each([
		["any:gpt-6.1-sol", "GPT 6.1 Sol", "GPT 6.1 Sol"],
		["any:gpt-6.1-sol", "any:gpt-6.1-sol", "gpt-6.1-sol"],
		["a:model:variant", "Model: Variant", "Model: Variant"],
		["a:channel:model", "a:channel:model", "channel:model"],
		["auto:gpt-6.1-sol", "GPT 6.1 Sol", "GPT 6.1 Sol"],
		["auto:gpt-6.1-sol", "auto:gpt-6.1-sol", "gpt-6.1-sol"],
		["__agg__:group", "Group", "\u26A1 Group"],
		["__agg__:group:any:gpt-6.1-sol", "Group", "\u26A1 Group"],
		["__agg__:group:any:gpt-6.1-sol", "__agg__:group:any:gpt-6.1-sol", "\u26A1 group"],
		["model", "Friendly model", "Friendly model"],
	])("formats %s using %s", (value, label, expected) => {
		expect(modelMenuTriggerLabel(value, label)).toBe(expected);
	});

	test("keeps the model id separate from its source even without a catalog", () => {
		expect(modelMenuTriggerLabel("any:gpt-6.1-sol")).toBe("gpt-6.1-sol");
	});
});

describe("model menu group ordering", () => {
	const labelOf = (provider: string) =>
		({ a: "Provider A", codex: "Codex", zeta: "Zeta Gateway", xiaomi: "Xiaomi" })[provider] ??
		provider;

	test("keeps default and summary pinned above the sorted providers", () => {
		const entries = [
			["zeta", 1],
			["__summary__", 2],
			["codex", 3],
			["__default__", 4],
			["a", 5],
		] as const;
		expect(orderModelGroupEntries(entries, labelOf).map(([provider]) => provider)).toEqual([
			"__default__",
			"__summary__",
			"codex",
			"a",
			"zeta",
		]);
	});

	test("pins aggregations after summary even when its label would sort last", () => {
		const labelOfAggLast = (provider: string) =>
			provider === "__agg__" ? "Zzz Aggregations" : labelOf(provider);
		const entries = [
			["zeta", 1],
			["__agg__", 2],
			["__summary__", 3],
			["a", 4],
			["__default__", 5],
		] as const;
		// "Zzz Aggregations" sorts after every provider label below. Pinning is
		// what keeps the group next to Summary.
		expect(orderModelGroupEntries(entries, labelOfAggLast).map(([provider]) => provider)).toEqual([
			"__default__",
			"__summary__",
			"__agg__",
			"a",
			"zeta",
		]);
	});

	test("sorts remaining groups by display label, not by raw provider prefix", () => {
		const entries = [
			["zeta", 1],
			["codex", 2],
			["a", 3],
		] as const;
		// Labels: Codex < Provider A < Zeta Gateway — prefix order would differ.
		expect(orderModelGroupEntries(entries, labelOf).map(([provider]) => provider)).toEqual([
			"codex",
			"a",
			"zeta",
		]);
	});

	test("sorts a list without role groups and leaves the input untouched", () => {
		const entries = [
			["zeta", 1],
			["a", 2],
		] as const;
		const ordered = orderModelGroupEntries(entries, labelOf);
		expect(ordered.map(([provider]) => provider)).toEqual(["a", "zeta"]);
		expect(entries.map(([provider]) => provider)).toEqual(["zeta", "a"]);
	});

	test("falls back to the provider prefix when no label is known", () => {
		const entries = [
			["unknown-b", 1],
			["unknown-a", 2],
		] as const;
		expect(orderModelGroupEntries(entries, labelOf).map(([provider]) => provider)).toEqual([
			"unknown-a",
			"unknown-b",
		]);
	});
});

describe("model provider prefix for role rows", () => {
	test("extracts the provider prefix from a concrete model value", () => {
		expect(modelProviderPrefix("codex:gpt-6-astra")).toBe("codex");
		expect(modelProviderPrefix("xiaomi:codex:gpt-6-astra")).toBe("xiaomi");
		expect(modelProviderPrefix("a:model:variant")).toBe("a");
	});
	test("returns null for empty values and meta sentinels", () => {
		expect(modelProviderPrefix(null)).toBeNull();
		expect(modelProviderPrefix(undefined)).toBeNull();
		expect(modelProviderPrefix("")).toBeNull();
		expect(modelProviderPrefix("no-colon")).toBeNull();
		expect(modelProviderPrefix(FOLLOW_DEFAULT_MODEL)).toBeNull();
		expect(modelProviderPrefix(FOLLOW_SUMMARY_MODEL)).toBeNull();
		expect(modelProviderPrefix(FOLLOW_PARENT_MODEL)).toBeNull();
		expect(modelProviderPrefix(buildAggModelValue("group"))).toBeNull();
		expect(modelProviderPrefix(buildAggModelValue("group", "a:model"))).toBeNull();
	});
});

describe("global model role assignment", () => {
	test("rejects empty values and meta sentinels", () => {
		expect(canAssignGlobalModelRole(null)).toBe(false);
		expect(canAssignGlobalModelRole(undefined)).toBe(false);
		expect(canAssignGlobalModelRole("")).toBe(false);
		expect(canAssignGlobalModelRole(FOLLOW_DEFAULT_MODEL)).toBe(false);
		expect(canAssignGlobalModelRole(FOLLOW_SUMMARY_MODEL)).toBe(false);
		expect(canAssignGlobalModelRole(FOLLOW_PARENT_MODEL)).toBe(false);
	});
	test("allows concrete models and aggregation roots", () => {
		expect(canAssignGlobalModelRole("xiaomi:mimo-x-pro-preview")).toBe(true);
		expect(canAssignGlobalModelRole(buildAggModelValue("group"))).toBe(true);
	});
});

describe("dropdown-only centering", () => {
	function center(rowTop: number, scrollTop = 0, scrollHeight = 2000) {
		const container = {
			scrollTop,
			scrollHeight,
			clientHeight: 400,
			clientTop: 1,
			getBoundingClientRect: () => ({ top: 100 }),
		} as HTMLElement;
		const item = { getBoundingClientRect: () => ({ top: rowTop, height: 32 }) } as HTMLElement;
		centerModelMenuSelection(container, item, 48);
		return container.scrollTop;
	}
	test("centers in the viewport below the sticky search header", () => {
		expect(center(1000)).toBe(691);
		expect(center(700, 300)).toBe(691);
	});
	test("clamps to both scroll boundaries and handles short lists", () => {
		expect(center(101)).toBe(0);
		expect(center(3000)).toBe(1600);
		expect(center(200, 0, 200)).toBe(0);
	});
});

describe("keyboard focus below sticky header", () => {
	function reveal(rowTop: number, scrollTop: number, headerHeight = 48) {
		const container = {
			scrollTop,
			clientTop: 1,
			getBoundingClientRect: () => ({ top: 100 }),
		} as HTMLElement;
		const item = { getBoundingClientRect: () => ({ top: rowTop }) } as HTMLElement;
		revealModelMenuItemBelowHeader(container, item, headerHeight);
		return container.scrollTop;
	}

	test("scrolls up to uncover a focused row hidden behind the sticky header", () => {
		// visibleTop = 100 + 1 + 48 = 149; rowTop = 120 is 29px under the header.
		expect(reveal(120, 300)).toBe(271);
		// Clamps at 0 when the offset exceeds current scrollTop.
		expect(reveal(101, 20)).toBe(0);
	});

	test("leaves scrollTop alone when the focused row is already below the header", () => {
		expect(reveal(149, 300)).toBe(300);
		expect(reveal(220, 300)).toBe(300);
		expect(reveal(120, 300, 0)).toBe(300);
	});
});

test("both statusbar variants wire aggregation controls inside the model dropdown", async () => {
	// The model dropdown lives in the interaction status bar (both desktop and
	// mobile variants), not NarratorPanel.
	const statusBar = await Bun.file(
		new URL("../interaction/NarratorInteractionStatusBar.tsx", import.meta.url),
	).text();
	expect(statusBar).not.toContain("AggProviderSwitcher");
	expect(statusBar.match(/\{editEfforts\}/g)).toHaveLength(2);
	expect(statusBar).toContain('renderModelPicker("desktop")');
	expect(statusBar).toContain('renderModelPicker("mobile")');
	expect(statusBar).toMatch(/modelMenuRuntime\(\s*narrator\.model,\s*model\.summary,?\s*\)/);
	expect(statusBar).toContain('!REMOTE_BUILD && currentUser?.role === "admin"');
	expect(statusBar).toContain('showDetails(effortTarget, "reasoningLevels")');
	expect(statusBar).toContain("initialEditField={modelDialog.initialEditField}");
	expect(statusBar).toContain("observedModel={modelDialog.observedModel}");
	expect(statusBar).toContain("onUseModel={selectModel}");
	expect(statusBar).toMatch(
		/<ModelMenuItems\s+\{\.\.\.modelActions\}\s+opened=\{opened\}\s+aggregations=\{menuCatalog\.aggregations\}/,
	);
	expect(statusBar).toMatch(/<ModelQuickActions\s+\{\.\.\.modelActions\}\s+model=\{currentModel\}/);
	expect(statusBar).toContain("useModelMenuCatalog(!!openMenu,");
});

describe("model menu viewport fitting", () => {
	test("clamps the dropdown to the visible height left above the keyboard", () => {
		const floating = { style: {} as { maxHeight?: string } } as HTMLElement;
		applyModelMenuMaxHeight(floating, 173.6);
		expect(floating.style.maxHeight).toBe("min(60vh, 173px)");
		applyModelMenuMaxHeight(floating, 10);
		expect(floating.style.maxHeight).toBe("min(60vh, 96px)");
	});

	test("lets the dropdown flip while open and sizes it through floating-ui", () => {
		expect(MODEL_MENU_POSITIONING.preventPositionChangeWhenVisible).toBe(false);
		const floating = { style: {} as { maxHeight?: string } } as HTMLElement;
		MODEL_MENU_POSITIONING.middlewares.size.apply({
			elements: { floating },
			availableHeight: 240,
		} as unknown as Parameters<typeof MODEL_MENU_POSITIONING.middlewares.size.apply>[0]);
		expect(floating.style.maxHeight).toBe("min(60vh, 240px)");
	});

	test("does not auto-focus the search field on touch devices", () => {
		const win = (matches: boolean) => ({ matchMedia: () => ({ matches }) }) as unknown as Window;
		expect(shouldAutoFocusModelFilter(win(true))).toBe(false);
		expect(shouldAutoFocusModelFilter(win(false))).toBe(true);
	});
});

test("every model dropdown uses the viewport-aware positioning", async () => {
	for (const file of [
		"../interaction/NarratorInteractionStatusBar.tsx",
		"../compact/compact-summary-modal.tsx",
	]) {
		const source = await Bun.file(new URL(file, import.meta.url)).text();
		expect(source.match(/data-model-menu-scroll/g)?.length).toBe(
			source.match(/\{\.\.\.MODEL_MENU_POSITIONING\}/g)?.length,
		);
	}
});

describe("grouping by vendor and by service", () => {
	const source = (value: string) => ({
		value,
		provider: value.slice(0, value.indexOf(":")),
		available: true,
		subscription: false,
	});
	const options: ModelOption[] = [
		{ value: "__default__", label: "Follow default", provider: "__default__" },
		{
			value: "auto:gpt-5.5",
			label: "GPT-5.5",
			provider: "__auto__",
			family: "gpt",
			autoSources: [source("codex:gpt-5.5"), source("relay:gpt-5.5")],
		},
		{
			value: "auto:new-model",
			label: "New",
			provider: "__auto__",
			autoSources: [source("relay:new-model")],
		},
		{ value: "codex:gpt-5.5", label: "GPT-5.5", provider: "codex" },
		{ value: "relay:gpt-5.5", label: "GPT-5.5", provider: "relay" },
		{ value: "relay:new-model", label: "New", provider: "relay" },
		{ value: "relay:private-x", label: "Private", provider: "relay" },
	];

	test("auto rows group by vendor; only uncovered models have standalone rows", () => {
		const groups = groupModelOptions(options);
		expect([...groups.keys()]).toEqual(["__default__", "__auto__:gpt", "__auto__:", "relay"]);
		expect(groups.get("relay")?.map((m) => m.value)).toEqual(["relay:private-x"]);
	});

	test("a family groups independent variants without merging them into a logical model", () => {
		const pin = { value: "relay:variant", label: "GPT-5.5", family: "gpt", provider: "relay" };
		const groups = groupModelOptions([...options, pin]);
		expect(groups.get("__auto__:gpt")?.map((item) => item.value)).toEqual([
			"auto:gpt-5.5",
			pin.value,
		]);
		expect(groups.get("relay")?.map((item) => item.value)).toEqual(["relay:private-x"]);
	});

	test("a service fully covered by auto stays reachable without a duplicate header", () => {
		const groups = groupModelOptions(options);
		expect(groups.has("codex")).toBe(false);
		expect(groups.get("__auto__:gpt")?.[0].autoSources?.map((s) => s.value)).toEqual([
			"codex:gpt-5.5",
			"relay:gpt-5.5",
		]);
	});

	test("vendor groups take the auto slot, by label, with other models last", () => {
		const entries: Array<readonly [string, number]> = [
			["relay", 1],
			["__auto__:", 2],
			["__auto__:gpt", 3],
			["__auto__:claude", 4],
			["__default__", 5],
		];
		const labels: Record<string, string> = {
			relay: "Relay",
			"__auto__:": "Other",
			"__auto__:gpt": "GPT",
			"__auto__:claude": "Claude",
		};
		expect(
			orderModelGroupEntries(entries, (key) => labels[key] ?? key).map(([key]) => key),
		).toEqual(["__default__", "__auto__:claude", "__auto__:gpt", "__auto__:", "relay"]);
		expect(familyLabel("gpt")).toBe("GPT");
		expect(familyLabel("qwen")).toBe("Qwen");
	});
});

describe("auto source rows", () => {
	test("reference prices are shown only when the catalog knows them", () => {
		expect(formatReferencePrice(undefined)).toBeNull();
		expect(formatReferencePrice(Number.NaN)).toBeNull();
		expect(formatReferencePrice(0.42)).toBe("$0.42");
		expect(formatReferencePrice(3.5)).toBe("$3.5");
		expect(formatReferencePrice(30)).toBe("$30");
	});

	test("previews use the configured rule and reconcile unavailable concrete bindings", () => {
		const source = (provider: string, subscription = false, referencePrice?: number) => ({
			provider,
			value: `${provider}:model`,
			available: true,
			subscription,
			referencePrice,
		});
		const model: ModelOption = {
			value: "auto:model",
			label: "Model",
			provider: "__auto__",
			autoSources: [source("other", false, 9), source("relay", false, 3), source("codex", true)],
			manualSources: ["manual:model"],
		};
		expect(previewModelSource(model)).toEqual({ value: "codex:model", reason: "subscription" });
		expect(previewModelSource(model, "relay")).toEqual({ value: "relay:model", reason: "sticky" });
		expect(previewModelSource(model, "manual").value).toBe("codex:model");
		const offline = (provider: string) => ({
			value: `${provider}:model`,
			label: provider,
			provider,
			available: false,
		});
		const options = modelMenuOptions([model, offline("codex")]);
		expect(previewModelSource(options.get(model.value)!, "codex")).toEqual({
			value: "relay:model",
			reason: "price",
		});
		expect(
			previewModelSource(
				{ ...model, routingRule: { mode: "ordered", sources: ["other:model"] } },
				"relay",
			),
		).toEqual({ value: "other:model", reason: "order" });
		const blocked = modelMenuOptions([model, offline("codex"), offline("relay"), offline("other")]);
		expect(blocked.get(model.value)?.available).toBe(false);
		expect(previewModelSource(blocked.get(model.value)!).reason).toBe("unavailable");
	});
});
