import "@mantine/core/styles.css";
import { ActionIcon, MantineProvider, Menu } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import i18next from "i18next";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { setToken } from "../../../lib/api/client";
import common from "../../../locales/zh-CN/common.json";
import narrator from "../../../locales/zh-CN/narrator.json";
import settings from "../../../locales/zh-CN/settings.json";
import { NarratorInteractionStatusBar } from "./NarratorInteractionStatusBar";

export interface StatusBarFixtureOptions {
	/** Panel width in px; undefined fills the viewport. */
	width?: number;
	/** Split-pane flag. The narrow controls then show on a wide viewport too. */
	compact: boolean;
	/** Concrete binding behind "follow the default model". */
	target: string;
}

declare global {
	interface Window {
		__statusBarFixture?: { setOptions: (options: Partial<StatusBarFixtureOptions>) => void };
	}
}

const router = createRouter({
	history: createMemoryHistory({ initialEntries: ["/"] }),
	routeTree: createRootRoute(),
});
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
setToken("status-bar-test");
await i18next.init({
	lng: "zh-CN",
	resources: { "zh-CN": { common, narrator, settings } },
	react: { useSuspense: false },
});

const reflection = {
	supported: false,
	override: "inherit",
	effective: false,
	global: false,
	onChange() {},
	onFollowDefault() {},
	onSetAsDefault() {},
};

/** A turn that shows as 1:23:45, wide enough to compete for room. */
const TURN_STARTED_AT = new Date(Date.now() - 5_025_000).toISOString();

function Fixture() {
	const [options, setOptions] = useState<StatusBarFixtureOptions>({
		compact: false,
		target: "relay:gpt-5.5",
	});
	window.__statusBarFixture = {
		setOptions: (next) => setOptions((previous) => ({ ...previous, ...next })),
	};
	const { compact, target, width } = options;
	const props = {
		narratorId: "session",
		narrator: { model: "__default__", permissionMode: "bypassPermissions" },
		currentUser: { role: "admin" },
		compact,
		isWorkspacePreview: false,
		isMobileViewport: innerWidth < 768,
		t: i18next.getFixedT("zh-CN", "narrator"),
		tt: (key: string) => key,
		workIndicator: {
			show: true,
			color: "blue",
			plan: { primary: "thinking" },
			statusBarDisplay: { color: "blue", labelKey: "status_idle" },
			turnStartedAt: TURN_STARTED_AT,
			substatus: [],
		},
		queue: {},
		tasks: {},
		viewers: [],
		quota: { entries: [] },
		codexControls: {
			supportsCodexControls: true,
			renderFastModeControl: () => (
				<ActionIcon variant="subtle" color="gray" size="sm" aria-label="fast">
					F
				</ActionIcon>
			),
		},
		reasoning: {
			supported: true,
			displayed: "high",
			options: ["low", "medium", "high"],
			followsDefault: true,
			mutation: { mutate() {}, isPending: false },
		},
		relaxedPlan: { mutation: {} },
		terminal: {},
		promote: {},
		permission: {
			availableModes: ["default", "bypassPermissions"],
			mutation: { mutate() {} },
			planReflection: reflection,
			questionReflection: reflection,
			dangerReflection: reflection,
		},
		mobile: {
			measurementKey: "fixture",
			actions: ["path", "terminal"].map((key, index) => ({
				key,
				collapsePriority: index,
				render: (mode: "inline" | "menu") =>
					mode === "menu" ? (
						<Menu.Item>{key}</Menu.Item>
					) : (
						<ActionIcon variant="subtle" color="gray" size="sm" aria-label={key}>
							{key[0]}
						</ActionIcon>
					),
			})),
		},
		contextIndicator: (
			<button
				type="button"
				data-context-ring
				style={{ width: 24, height: 24, padding: 0, border: 0, flexShrink: 0 }}
			/>
		),
		model: {
			allModels: [],
			providerLabels: { relay: "nugjp1-long-relay-name" },
			refreshProps: {},
			defaultModelValue: target,
			mutation: { mutate() {} },
			onEditDefaultModel() {},
			onEditSummaryModel() {},
			summary: {
				selection: { value: "__default__", label: "__default__", target },
				state: "configured",
				concreteValue: target,
			},
		},
	} as unknown as Parameters<typeof NarratorInteractionStatusBar>[0];
	return (
		<div id="panel" data-target={target} data-compact={compact} style={{ width }}>
			<NarratorInteractionStatusBar {...props} />
		</div>
	);
}

createRoot(document.getElementById("root")!).render(
	<MantineProvider>
		<I18nextProvider i18n={i18next}>
			<QueryClientProvider client={client}>
				<RouterContextProvider router={router}>
					<Fixture />
				</RouterContextProvider>
			</QueryClientProvider>
		</I18nextProvider>
	</MantineProvider>,
);
