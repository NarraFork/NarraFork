import { beforeAll, expect, test } from "bun:test";
import { launch } from "puppeteer-core";
import { renderToStaticMarkup } from "react-dom/server";
import { buildPaletteCss } from "../../../../lib/palette-apply";
import { DEFAULT_PALETTE } from "../../../../lib/palette-presets";
import { CoreProviders } from "../../../CoreProviders";
import { measureSystemSimpleCard } from "../measure/measure-system-simple";
import {
	measureSystemTextCard,
	type SystemTextData,
	type SystemTextKind,
} from "../measure/measure-system-text";
import { installCanvasStub } from "../measure/test-canvas-stub";
import { RenderSystemSimple } from "./RenderSystemSimple";
import { RenderSystemText } from "./RenderSystemText";

const chrome = process.env.NF_TEST_CHROMIUM_PATH ?? process.env.BROWSER_EXECUTABLE;

beforeAll(() => {
	installCanvasStub();
});

function systemText(kind: SystemTextKind, data: SystemTextData) {
	return (
		<div data-notice={kind}>
			<RenderSystemText
				kind={kind}
				data={data}
				measured={measureSystemTextCard(kind, data, 600)}
				errorActions={{ onMarkRetryable() {}, onDismiss() {} }}
				actions={{ onViewTasks() {}, onClearTasks() {}, onResetSpec() {} }}
			/>
		</div>
	);
}

// A tinted notice carries its message in its own hue, so a step that suits one scheme can
// vanish in the other. Measure what the browser actually paints, tint included.
(chrome ? test : test.skip)(
	"tinted notices stay readable in every scheme and on custom surfaces",
	async () => {
		const css = await Promise.all([
			Bun.file(new URL(import.meta.resolve("@mantine/core/styles.css"))).text(),
			...["tokens", "oled"].map((name) =>
				Bun.file(new URL(`../../../../styles/${name}.css`, import.meta.url)).text(),
			),
		]);
		const merge = { text: "Merged feature into main", color: "indigo" };
		const markup = renderToStaticMarkup(
			<CoreProviders notifications={false}>
				{systemText("error", { text: "connect ECONNRESET 10.0.0.1:443" })}
				{systemText("segment_compact_failed", { text: "The model timed out", title: "Failed" })}
				{systemText("spec_goal_added", { text: "Ship it", badges: ["Protected", "Added"] })}
				{systemText("spec_fork_carryover", { text: "Tasks came along", badges: ["Forked"] })}
				<div data-notice="merge_summary">
					<RenderSystemSimple measured={measureSystemSimpleCard("merge_summary", merge, 600)} />
				</div>
			</CoreProviders>,
		);
		const browser = await launch({
			executablePath: chrome,
			args: ["--no-sandbox"],
			timeout: 15000,
		});
		try {
			const page = await browser.newPage();
			await page.setContent(
				`<!doctype html><html><head><style>${css.join("\n")}</style></head><body>${markup}</body></html>`,
			);
			const contrasts = (textMin: number) =>
				page.evaluate((textMin) => {
					const ctx = document
						.createElement("canvas")
						.getContext("2d", { willReadFrequently: true })!;
					function luminance(...layers: string[]) {
						for (const layer of layers) {
							ctx.fillStyle = layer;
							ctx.fillRect(0, 0, 1, 1);
						}
						const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, (value) => {
							const v = value / 255;
							return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
						});
						return 0.2126 * r + 0.7152 * g + 0.0722 * b;
					}
					return Array.from(document.querySelectorAll("[data-notice] *"), (el) => {
						// A badge puts its own tint on top of the card's.
						if (el.closest(".mantine-Badge-root")) return null;
						const icon = el.tagName === "svg";
						const text = Array.from(el.childNodes)
							.filter((node) => node.nodeType === Node.TEXT_NODE)
							.map((node) => node.textContent?.trim())
							.join("");
						if (!icon && !text) return null;
						const backgrounds: string[] = [];
						for (let node: Element | null = el; node; node = node.parentElement)
							backgrounds.unshift(getComputedStyle(node).backgroundColor);
						const style = getComputedStyle(el);
						const bg = luminance(...backgrounds);
						const fg = luminance(...backgrounds, icon ? style.stroke : style.color);
						const notice = el.closest("[data-notice]")?.getAttribute("data-notice");
						return {
							notice,
							what: `${notice} ${icon ? "icon" : text}`,
							min: icon ? 3 : textMin,
							// The close button draws a filled glyph with no stroke of its own.
							skip: icon && style.stroke === "none",
							ratio: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05),
						};
					}).filter((entry) => entry !== null && !entry.skip);
				}, textMin);
			const surfaces: Array<{ name: string; css: string; oled?: boolean }> = [
				{ name: "default", css: "" },
				{ name: "oled", css: "", oled: true },
				...["#8a8f99", "#ffffff", "#303442"].map((neutralCustom) => ({
					name: neutralCustom,
					css: buildPaletteCss({ ...DEFAULT_PALETTE, neutral: "custom" as const, neutralCustom }),
				})),
			];
			const low: string[] = [];
			for (const scheme of ["dark", "light"]) {
				for (const surface of surfaces) {
					await page.evaluate(
						(mode, oled) => {
							document.documentElement.dataset.mantineColorScheme = mode;
							document.documentElement.dataset.oled = String(oled);
						},
						scheme,
						surface.oled === true,
					);
					const sheet = await page.addStyleTag({ content: surface.css || "/**/" });
					const entries = await contrasts(surface.css ? 4 : 4.5);
					expect(new Set(entries.map((entry) => entry?.notice)).size).toBe(5);
					for (const entry of entries) {
						if (entry && entry.ratio < entry.min)
							low.push(`${scheme} ${surface.name}: ${entry.what} ${entry.ratio.toFixed(2)}`);
					}
					await sheet.evaluate((node) => node.remove());
				}
			}
			expect(low).toEqual([]);
		} finally {
			await browser.close();
		}
	},
	30000,
);
