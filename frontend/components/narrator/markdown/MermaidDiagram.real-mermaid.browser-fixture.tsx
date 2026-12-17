/** The real mermaid renderer behind MermaidDiagram, re-rendered chunk by chunk. */
import "@mantine/core/styles.css";
import { MantineProvider } from "@mantine/core";
import { createInstance } from "i18next";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { ensureTypographyCssVars } from "../../../lib/typography-css-vars";
import enCommon from "../../../locales/en/common.json";
import { MermaidDiagram, mermaidStreamingTimings } from "./MermaidDiagram";

ensureTypographyCssVars();
mermaidStreamingTimings.renderIntervalMs = 0;
const i18n = createInstance();
await i18n.init({
	lng: "en",
	ns: ["common"],
	resources: { en: { common: enCommon } },
	react: { useSuspense: false },
});

let root: Root | undefined;

/** Show `code` in the one mounted diagram (mounting it on first use). */
export function show(code: string, provisional: boolean) {
	const host = document.getElementById("root") as HTMLElement;
	root ??= createRoot(host);
	flushSync(() =>
		root?.render(
			<MantineProvider forceColorScheme="dark">
				<I18nextProvider i18n={i18n}>
					<div style={{ width: 800 }}>
						<MermaidDiagram code={code} provisional={provisional} />
					</div>
				</I18nextProvider>
			</MantineProvider>,
		),
	);
}

export function snapshot() {
	const state =
		document.querySelector("[data-nf-mermaid-state]")?.getAttribute("data-nf-mermaid-state") ??
		null;
	const svg = document.querySelector("[data-nf-mermaid-body] svg");
	return {
		state,
		stale: document.querySelector("[data-nf-mermaid-stale]") !== null,
		svgId: svg?.id ?? null,
		/** Node labels mermaid drew; an empty SVG has none. */
		labels: [...(svg?.querySelectorAll(".nodeLabel") ?? [])]
			.map((label) => label.textContent?.trim() ?? "")
			.sort(),
		/** mermaid's own error diagram, if one was painted into the visible SVG. */
		errorText: svg?.querySelector(".error-text")?.textContent ?? null,
		svgInDom: document.querySelectorAll("svg[id^='nf-mermaid-']").length,
	};
}
