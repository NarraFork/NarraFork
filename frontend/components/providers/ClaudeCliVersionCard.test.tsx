import { expect, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createInstance } from "i18next";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import en from "../../locales/en/settings.json";
import { ClaudeCliVersionCard } from "./ClaudeCliVersionCard";

const i18n = createInstance();
await i18n.init({ lng: "en", resources: { en: { settings: en } }, defaultNS: "settings" });

function renderCard(props: { configured?: unknown; builtinDefault?: string }) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	try {
		return renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<I18nextProvider i18n={i18n}>
					<MantineProvider>
						<ClaudeCliVersionCard
							// The server normalizes this; the cast reproduces a stale or hand-edited value.
							configured={props.configured as string | undefined}
							builtinDefault={props.builtinDefault}
						/>
					</MantineProvider>
				</I18nextProvider>
			</QueryClientProvider>,
		);
	} finally {
		client.clear();
	}
}

test("renders a stored override trimmed, as the version in effect", () => {
	const html = renderCard({ configured: " 2.1.300 ", builtinDefault: "2.1.280" });

	expect(html).toContain('value="2.1.300"');
	expect(html).toContain("2.1.300");
	expect(html).toContain(en.claudeCliVersionSourceCustom);
	expect(html).toContain(en.claudeCliVersionReset);
});

test("an absent override shows the built-in default as the version in effect", () => {
	const html = renderCard({ builtinDefault: "2.1.280" });

	expect(html).toContain('placeholder="2.1.280"');
	expect(html).toContain("2.1.280");
	expect(html).toContain(en.claudeCliVersionSourceDefault);
});

test("a non-string override from a hand-edited settings file does not break rendering", () => {
	for (const malformed of [2.1, { nested: "2.1.280" }, ["2.1.280"]]) {
		const html = renderCard({ configured: malformed, builtinDefault: "2.1.280" });

		expect(html).toContain(en.claudeCliVersionTitle);
		expect(html).toContain("2.1.280");
		expect(html).toContain(en.claudeCliVersionSourceDefault);
	}
});
