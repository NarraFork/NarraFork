import { expect, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createInstance } from "i18next";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import settings from "../../locales/en/settings.json";
import type { AffectedProvider, ModelRoleSettings } from "./provider-impact";
import { ProviderImpactNotice } from "./ProviderImpactNotice";

const i18n = createInstance();
await i18n.init({
	lng: "en",
	defaultNS: "settings",
	resources: { en: { settings } },
	interpolation: { escapeValue: false },
});

function render(
	affected: AffectedProvider[],
	agent: ModelRoleSettings,
	sessions?: Record<string, number>,
) {
	const client = new QueryClient();
	if (sessions)
		client.setQueryData(["provider-usage", affected.map((provider) => provider.prefix)], {
			sessions,
		});
	try {
		return renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<I18nextProvider i18n={i18n}>
					<MantineProvider>
						<ProviderImpactNotice affected={affected} agent={agent} />
					</MantineProvider>
				</I18nextProvider>
			</QueryClientProvider>,
		);
	} finally {
		client.clear();
	}
}

test("a deleted provider lists its sessions, the settings it clears and the dangling default", () => {
	const html = render(
		[{ prefix: "a", name: "Provider A", change: "removed" }],
		{ defaultModel: "a:gpt", summaryModel: "a:mini" },
		{ a: 12 },
	);
	expect(html).toContain("Provider A");
	expect(html).toContain(i18n.t("providerImpactSessions", { count: 12 }));
	expect(html).toContain(i18n.t("providerImpactRolesReset", { roles: settings.summaryModel }));
	expect(html).toContain(i18n.t("providerImpactDefaultModel", { model: "a:gpt" }));
	expect(html).toContain('href="/settings/models"');
});

test("without a count yet, a disabled provider still explains itself", () => {
	const html = render([{ prefix: "a", name: "Provider A", change: "disabled" }], {
		defaultModel: "b:gpt",
		subagentModels: { plan: "a:mini" },
	});
	expect(html).toContain(settings.providerImpactSessionsCounting);
	expect(html).toContain(
		i18n.t("providerImpactRolesBroken", { roles: settings.subagentPlanModel }),
	);
	expect(html).not.toContain("/settings/models");
});
