import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import i18next from "i18next";
import { parseHTML } from "linkedom";
import { renderToString } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import * as runtimeModels from "../../../hooks/useModelCatalog";
import * as models from "../../../hooks/useModels";
import type { ModelOption } from "../../../lib/constants";
import narratorLocale from "../../../locales/en/narrator.json";
import { SetGlobalModelModal } from "../interaction/SetGlobalModelModal";
import { ModelPickerMenu } from "./ModelPickerMenu";
import { useModelMenuCatalog } from "./use-model-menu-catalog";
import * as badges from "./use-model-menu-provider-badges";
import * as refresh from "./use-model-menu-refresh-props";

const catalogRows: ModelOption[] = [
	{ value: "__default__", label: "Follow default", provider: "__default__" },
	{ value: "auto:gpt-5", label: "gpt-5", provider: "__auto__" },
	{ value: "a:one", label: "One", provider: "a" },
];
const fallbackRows: ModelOption[] = [{ value: "a:one", label: "One", provider: "a" }];

let enabledCalls: boolean[];
let badgeCalls: Array<{ settings: unknown; enabled: boolean }>;
let settingsLoaded: boolean;
const restore: Array<() => void> = [];

beforeEach(() => {
	enabledCalls = [];
	badgeCalls = [];
	settingsLoaded = true;
	const all = spyOn(models, "useAllModels").mockImplementation(((enabled = true) => {
		enabledCalls.push(enabled);
		return {
			settingsData: settingsLoaded ? { agent: {} } : undefined,
			visibleWithDefault: catalogRows,
			aggregations: [{ id: "g", name: "G", routingMode: "priority", models: ["a:one"] }],
			providerLabels: { a: "Provider A" },
			nugProviderIdByPrefix: {},
			defaultModelValue: "a:one",
			summaryModelValue: undefined,
			groupedModels: [
				{ group: "Default", items: [{ value: "__default__", label: "Follow default" }] },
				{ group: "Provider A", items: [{ value: "a:one", label: "One" }] },
			],
			modelOptionsFilter: ({ options }: { options: unknown }) => options,
		};
	}) as unknown as typeof models.useAllModels);
	const badge = spyOn(badges, "useModelMenuProviderBadges").mockImplementation(((
		settings: unknown,
		enabled: boolean,
	) => {
		badgeCalls.push({ settings, enabled });
		return { providerBadges: { a: { text: "50%", color: "green" } }, providerBalances: {} };
	}) as unknown as typeof badges.useModelMenuProviderBadges);
	const refreshSpy = spyOn(refresh, "useModelMenuRefreshProps").mockReturnValue({
		providerActions: {},
	} as ReturnType<typeof refresh.useModelMenuRefreshProps>);
	restore.push(
		() => all.mockRestore(),
		() => badge.mockRestore(),
		() => refreshSpy.mockRestore(),
	);
});

afterEach(() => {
	for (const fn of restore.splice(0)) fn();
});

function renderCatalog(opened: boolean, withFallback = true) {
	let result: ReturnType<typeof useModelMenuCatalog> | undefined;
	function Probe() {
		result = useModelMenuCatalog(
			opened,
			withFallback
				? { allModels: fallbackRows, aggregations: [], providerLabels: { a: "Summary A" } }
				: undefined,
		);
		return null;
	}
	renderToString(<Probe />);
	if (!result) throw new Error("hook did not render");
	return result;
}

describe("useModelMenuCatalog", () => {
	test("a closed menu reads no catalog or quota", () => {
		renderCatalog(false);
		expect(enabledCalls).toEqual([false]);
		expect(badgeCalls.map((c) => c.enabled)).toEqual([false]);
	});

	test("an open menu feeds ModelMenuItems the full catalog with auto rows and badges", () => {
		const catalog = renderCatalog(true);
		expect(enabledCalls).toEqual([true]);
		expect(catalog.allModels.map((m) => m.value)).toContain("auto:gpt-5");
		expect(catalog.aggregations).toHaveLength(1);
		expect(catalog.providerLabels).toEqual({ a: "Provider A" });
		expect(catalog.providerBadges?.a?.text).toBe("50%");
		expect(badgeCalls[0]).toEqual({ settings: { agent: {} }, enabled: true });
	});

	test("the runtime summary rows stand in until the catalog has loaded", () => {
		settingsLoaded = false;
		const catalog = renderCatalog(true);
		expect(catalog.loaded).toBe(false);
		expect(catalog.allModels).toBe(fallbackRows);
		expect(catalog.providerLabels).toEqual({ a: "Summary A" });
	});
});

describe("ModelPickerMenu trigger", () => {
	test.each([
		["any:gpt-6.1-sol", "GPT 6.1 Sol", "GPT 6.1 Sol", "any"],
		["any:gpt-6.1-sol", "any:gpt-6.1-sol", "gpt-6.1-sol", "any"],
		["a:one", "Runtime name", "One", "Provider A"],
		["auto:gpt-5", "Runtime name", "gpt-5", "Expected: Preview A"],
		["auto:gpt-6.1-sol", "auto:gpt-6.1-sol", "gpt-6.1-sol", "Expected: Preview A"],
		["__agg__:g:a:one", "G", "\u26A1 G", "Provider A"],
		["__agg__:g", "Group", "\u26A1 Group", undefined],
		[
			"__default__",
			"__default__",
			narratorLocale.followDefault.replace("{{model}}", "One"),
			"Provider A",
		],
		["__parent__", "__parent__", narratorLocale.followParent, undefined],
		[
			"__summary__",
			"__summary__",
			`${narratorLocale.modelGroupSummary} · gpt-5`,
			"Expected: Preview A",
		],
	] as const)(
		"retains %s and displays the model separately from its source",
		async (value, label, name, source) => {
			const translations = i18next.createInstance();
			await translations.init({
				lng: "en",
				resources: { en: { narrator: narratorLocale } },
				react: { useSuspense: false },
			});
			const runtime = spyOn(runtimeModels, "useRuntimeModel").mockReturnValue({
				data: { selection: { value, label } },
			} as ReturnType<typeof runtimeModels.useRuntimeModel>);
			const settings = spyOn(models, "useModelRuntimeSettings").mockReturnValue({
				defaultModelValue: "a:one",
				summaryModelValue: "auto:gpt-5",
				settingsData: { revision: 1 },
			} as ReturnType<typeof models.useModelRuntimeSettings>);
			const preview = spyOn(runtimeModels, "useAutoSourcePreview").mockReturnValue({
				data: { value: "a:one", provider: "a", name: "Preview A", reason: "only" },
			} as ReturnType<typeof runtimeModels.useAutoSourcePreview>);
			restore.push(
				() => runtime.mockRestore(),
				() => preview.mockRestore(),
				() => settings.mockRestore(),
			);
			const html = renderToString(
				<MantineProvider env="test">
					<I18nextProvider i18n={translations}>
						<ModelPickerMenu value={value} onChange={() => {}} />
					</I18nextProvider>
				</MantineProvider>,
			);
			const { document } = parseHTML(html);
			const trigger = document.querySelectorAll("button[data-draft-model]");
			expect(trigger).toHaveLength(1);
			expect(trigger[0].getAttribute("data-draft-model")).toBe(value);
			expect(trigger[0].querySelector("[data-draft-name]")?.textContent).toBe(name);
			expect(trigger[0].querySelector("[data-draft-source]")?.textContent).toBe(source);
			const target = value === "__summary__" ? "auto:gpt-5" : value;
			const auto = target.startsWith("auto:");
			expect(preview).toHaveBeenCalledWith(auto ? target : undefined, auto);
			expect(enabledCalls).toEqual([false]);
			expect(badgeCalls.map((call) => call.enabled)).toEqual([false]);
		},
	);
});

describe("SetGlobalModelModal catalog reads", () => {
	const render = (
		opened: boolean,
		groupedModels: Parameters<typeof SetGlobalModelModal>[0]["groupedModels"] = [],
	) =>
		renderToString(
			<MantineProvider env="test">
				<SetGlobalModelModal
					opened={opened}
					mode="default"
					groupedModels={groupedModels}
					currentValue="a:one"
					saving={false}
					onClose={() => {}}
					onConfirm={() => {}}
				/>
			</MantineProvider>,
		);

	test("reads the grouped catalog only while open", () => {
		render(false);
		render(true);
		expect(enabledCalls).toEqual([false, true]);
	});

	test("caller-provided groups skip the catalog read", () => {
		render(true, [{ group: "X", items: [{ value: "x:1", label: "1" }] }]);
		expect(enabledCalls).toEqual([false]);
	});
});
