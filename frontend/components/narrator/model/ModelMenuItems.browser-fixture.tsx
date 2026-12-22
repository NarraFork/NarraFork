import "@mantine/core/styles.css";
import { MantineProvider, Menu } from "@mantine/core";
import i18next from "i18next";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import type { ModelOption } from "../../../lib/constants";
import narrator from "../../../locales/zh-CN/narrator.json";
import { MODEL_MENU_POSITIONING } from "./model-menu-selection";
import { ModelMenuItems } from "./ModelMenuItems";

const models: ModelOption[] = [
	{ value: "__default__", provider: "__default__", label: "GPT 6 Astra" },
	{ value: "__summary__", provider: "__summary__", label: "GPT 6 Astra" },
	{
		value: "other:mixed-fixed",
		label: "Mixed fixed",
		provider: "other",
		family: "mixed",
	},
	{
		value: "auto:mixed-logical",
		label: "Mixed logical",
		provider: "__auto__",
		family: "mixed",
		autoSources: [
			{ value: "other:mixed-logical", provider: "other", available: true, subscription: false },
		],
	},
	{
		value: "auto:gpt-unavailable",
		label: "GPT offline",
		provider: "__auto__",
		family: "gpt",
		autoSources: [
			{ value: "other:gpt-unavailable", provider: "other", available: false, subscription: false },
		],
	},
	{
		value: "auto:gpt-6-astra",
		label: "GPT 6 Astra",
		provider: "__auto__",
		family: "gpt",
		autoSources: [
			{ value: "other:gpt-6-astra", provider: "other", available: true, subscription: false },
			{ value: "Geek:gpt-6-astra", provider: "Geek", available: true, subscription: true },
		],
		routingRule: { mode: "ordered", sources: ["Geek:gpt-6-astra"] },
	},
	{
		value: "auto:claude-opus-5-5",
		label: "Claude Opus 5.5",
		provider: "__auto__",
		family: "claude",
		autoSources: [
			{ value: "Geek:claude-opus-5-5", provider: "Geek", available: true, subscription: true },
			{
				value: "nug2:kiro:claude-opus-5-5",
				provider: "nug2",
				available: true,
				subscription: false,
			},
		],
	},
	{
		value: "nug2:kiro:claude-opus-5-5",
		label: "kiro · Claude Opus 5.5",
		provider: "nug2",
		channel: "kiro",
	},
	...Array.from({ length: 32 }, (_, i) => {
		const id = `model-${i}`;
		const label = `Model ${i}`;
		const autoSources = ["one", "two"].map((provider) => ({
			provider,
			value: `${provider}:${id}`,
			available: true,
			subscription: provider === "two",
		}));
		return [
			{
				value: `auto:${id}`,
				provider: "__auto__",
				label,
				autoSources,
				manualSources: [`three:${id}`],
			},
			...autoSources.map((source) => ({ ...source, label })),
			{ value: `three:${id}`, provider: "three", label },
		];
	}).flat(),
];

function Fixture() {
	const [opened, setOpened] = useState(false);
	const [result, record] = useState("");
	return (
		<>
			<output>{result}</output>
			<div style={{ position: "fixed", bottom: 8, right: 8 }}>
				<Menu
					opened={opened}
					onChange={setOpened}
					position="top-end"
					{...MODEL_MENU_POSITIONING}
					transitionProps={{ duration: 0 }}
				>
					<Menu.Target>
						<button type="button" data-trigger>
							Pick
						</button>
					</Menu.Target>
					<Menu.Dropdown data-model-menu-scroll style={{ maxHeight: "60vh", overflowY: "auto" }}>
						<ModelMenuItems
							allModels={models}
							currentModel="one:model-16"
							opened={opened}
							totalCostUsd={null}
							canManageModels
							defaultModelValue="auto:gpt-6-astra"
							summaryModelValue="auto:gpt-6-astra"
							canFollowParent
							observedModel="other:gpt-6-astra"
							observedReason="sticky"
							onSelect={(value) => record(`use ${value}`)}
							onShowPrice={(option, field) => record(`${field} ${option.value}`)}
							onSetAsDefaultModel={(value) => record(`default ${value}`)}
							onSetAsSummaryModel={(value) => record(`summary ${value}`)}
						/>
					</Menu.Dropdown>
				</Menu>
			</div>
		</>
	);
}

await i18next.init({
	lng: "zh-CN",
	resources: { "zh-CN": { narrator } },
	react: { useSuspense: false },
});
createRoot(document.getElementById("root")!).render(
	<MantineProvider>
		<I18nextProvider i18n={i18next}>
			<Fixture />
		</I18nextProvider>
	</MantineProvider>,
);
