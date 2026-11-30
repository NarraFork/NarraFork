import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { renderToString } from "react-dom/server";
import * as models from "../../../hooks/useModels";
import type { ModelOption } from "../../../lib/constants";
import { SetGlobalModelModal } from "../interaction/SetGlobalModelModal";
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
