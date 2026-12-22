import { expect, test } from "bun:test";
import { REMOTE_MODULE_REPLACEMENTS } from "@frontend/build/remote-boundaries";
import remote from "@frontend/locales/en/remote.json";
import { createInstance } from "i18next";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { KitNoticeBar } from "./plugin-boundary";
import { hasRequestDraft } from "./unsupported-hooks";

test("remote session kit decisions show the unsupported notice without approval controls", async () => {
	expect(REMOTE_MODULE_REPLACEMENTS["components/gen-ui/KitNoticeBar.tsx"]).toBe(
		"remote/plugin-boundary.tsx",
	);
	const i18n = createInstance();
	await i18n.init({ lng: "en", resources: { en: { remote } } });
	const html = renderToStaticMarkup(
		<I18nextProvider i18n={i18n}>
			<KitNoticeBar narratorId="n" requestId="kit-request" />
		</I18nextProvider>,
	);
	expect(html).toContain(remote.unsupported);
	expect(html).not.toMatch(/<(button|form|iframe|a)\b/);
});

test("remote session ordering never prioritizes a GenUI draft", () => {
	expect(REMOTE_MODULE_REPLACEMENTS["components/gen-ui/shared-state.ts"]).toBe(
		"remote/unsupported-hooks.ts",
	);
	expect(
		hasRequestDraft({
			narratorId: "n",
			requestId: "form-request",
			toolCallId: "call",
			toolUseId: "tool",
			assignmentVersion: 1,
		}),
	).toBe(false);
});
