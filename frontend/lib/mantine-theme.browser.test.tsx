import { expect, test } from "bun:test";
import { Button, Card, NavLink, Paper, Text, TextInput } from "@mantine/core";
import { launch } from "puppeteer-core";
import { renderToStaticMarkup } from "react-dom/server";
import { LeftTruncatedPathText } from "../components/common/TruncatedPath";
import { CoreProviders } from "../components/CoreProviders";
import { CategoryChip } from "../components/narrator/vlist/render/category-chip";
import { buildPaletteCss } from "./palette-apply";
import { contrastRatio, DEFAULT_PALETTE, resolvePalette } from "./palette-presets";

const chrome = process.env.NF_TEST_CHROMIUM_PATH ?? process.env.BROWSER_EXECUTABLE;

// Check the resolved cascade rather than comparing token declarations. In particular,
// a wallpaper's translucent body must never be used to derive its own opaque base.
(chrome ? test : test.skip)(
	"Mantine surfaces, sidebar selection and wallpaper follow the live palette",
	async () => {
		const css = await Promise.all([
			Bun.file(new URL(import.meta.resolve("@mantine/core/styles.css"))).text(),
			...["tokens", "background", "oled", "nav-collapsed"].map((name) =>
				Bun.file(new URL(`../styles/${name}.css`, import.meta.url)).text(),
			),
		]);
		const markup = renderToStaticMarkup(
			<CoreProviders notifications={false}>
				<NavLink id="page" variant="rail" label="Projects" active />
				{[true, false].map((active) => (
					<NavLink
						key={String(active)}
						id={active ? "recent" : "inactive"}
						className="nf-nav-recent"
						active={active}
						label={
							<>
								<Text className="nf-nav-title">Session</Text>
								<LeftTruncatedPathText path="/workspace" size="xs" c="dimmed" />
							</>
						}
					/>
				))}
				<main className="nf-app-shell-main" data-dashboard>
					<Card className="nf-session-card">
						<Text c="dimmed">Updated</Text>
					</Card>
				</main>
				{["orange", "lime", "cyan", "violet"].map((color) => (
					<CategoryChip key={color} size={14} color={color} data-testid={color}>
						<svg aria-label={color} stroke="currentColor" />
					</CategoryChip>
				))}
				<Button color="yellow" id="filled">
					Run
				</Button>
				<Paper id="panel" bg="var(--mantine-color-surface-panel)" withBorder>
					<TextInput id="input" aria-label="Query" />
				</Paper>
				<div role="dialog">Details</div>
			</CoreProviders>,
		);
		const browser = await launch({
			executablePath: chrome,
			args: ["--no-sandbox"],
			timeout: 15000,
		});
		try {
			const page = await browser.newPage();
			await page.setViewport({ width: 390, height: 844 });
			await page.setContent(
				`<!doctype html><html data-mantine-color-scheme="dark"><head><style>${css.join("\n")}</style></head><body>${markup}</body></html>`,
			);
			const read = () =>
				page.evaluate(() => {
					const style = (selector: string) =>
						getComputedStyle(document.querySelector(selector) as Element);
					return {
						body: style("body").backgroundColor,
						panel: style("#panel").backgroundColor,
						input: style("#input").backgroundColor,
						rail: style("#page").boxShadow,
						recent: style("#recent").boxShadow,
						canvas: style("html").backgroundColor,
						dialog: style('[role="dialog"]').backgroundColor,
						wallpaperBody: style("html").getPropertyValue("--mantine-color-body"),
					};
				});
			// Normalize OKLCH, color-mix and RGB via the browser and composite translucent
			// chips onto the page before measuring the contrast of the actual glyph.
			const colors = () =>
				page.evaluate(() => {
					const ctx = document
						.createElement("canvas")
						.getContext("2d", { willReadFrequently: true })!;
					const style = (selector: string) => getComputedStyle(document.querySelector(selector)!);
					function pixel(...layers: string[]) {
						ctx.clearRect(0, 0, 1, 1);
						for (const layer of layers) {
							ctx.fillStyle = layer;
							ctx.fillRect(0, 0, 1, 1);
						}
						const [r, g, b, alpha] = ctx.getImageData(0, 0, 1, 1).data;
						return {
							hex: `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`,
							alpha,
						};
					}
					const body = style("body").backgroundColor;
					return {
						canvas: pixel(body).hex,
						panel: pixel(style(".nf-session-card").backgroundColor).hex,
						muted: pixel(style(".nf-session-card p").color).hex,
						tabs: ["#recent", "#inactive"].map((id) => ({
							title: pixel(style(`${id} .nf-nav-title`).color).hex,
							path: pixel(style(`${id} bdo`).color).hex,
							bg: pixel(body, style(id).backgroundColor).hex,
						})),
						chips: Array.from(document.querySelectorAll(".nf-row-chip"), (el) => {
							const tint = getComputedStyle(el).backgroundColor;
							return {
								color: pixel(getComputedStyle(el.querySelector("svg")!).stroke).hex,
								bg: pixel(body, tint).hex,
								alpha: pixel(tint).alpha,
							};
						}),
						filled: pixel(style("#filled").color).hex,
					};
				});
			const initial = await read();
			expect(initial.body).toBe("rgb(36, 36, 36)");
			expect(initial.panel).toBe("rgb(46, 46, 46)");
			expect(initial.rail).toContain("inset");
			expect(initial.recent).toBe("none");
			const checkHierarchy = (current: Awaited<ReturnType<typeof colors>>) => {
				expect(contrastRatio(current.muted, current.panel)).toBeGreaterThanOrEqual(4.5);
				for (const { title, path, bg } of current.tabs) {
					expect(contrastRatio(path, bg)).toBeGreaterThanOrEqual(4.5);
					expect(contrastRatio(path, bg)).toBeLessThan(contrastRatio(title, bg));
				}
				for (const chip of current.chips) {
					expect(contrastRatio(chip.color, chip.bg)).toBeGreaterThanOrEqual(3);
				}
			};
			for (const scheme of ["dark", "light"]) {
				await page.evaluate((mode) => {
					document.documentElement.dataset.mantineColorScheme = mode;
				}, scheme);
				const current = await colors();
				expect(current.filled).toBe("#000000"); // v10 auto-contrast on yellow
				checkHierarchy(current);
				expect(new Set(current.chips.map((chip) => chip.color)).size).toBe(4);
				for (const chip of current.chips) {
					expect(chip.alpha).toBeCloseTo(scheme === "dark" ? 38 : 26, 0);
				}
				if (scheme === "dark") {
					expect(current.chips.map((chip) => chip.color)).toEqual([
						"#ffc078",
						"#c0eb75",
						"#66d9e8",
						"#b197fc",
					]);
				}
				for (const neutralCustom of ["#303442", "#ffffff", "#000000"]) {
					const choice = { ...DEFAULT_PALETTE, neutral: "custom" as const, neutralCustom };
					const custom = await page.addStyleTag({ content: buildPaletteCss(choice) });
					const { ink, paper } = resolvePalette(choice);
					const tinted = await colors();
					expect(tinted.canvas).toBe(scheme === "dark" ? ink["ink-950"] : paper["paper-50"]);
					expect(tinted.panel).toBe(scheme === "dark" ? ink["ink-900"] : paper["paper-0"]);
					checkHierarchy(tinted);
					await custom.evaluate((node) => node.remove());
				}
			}
			await page.evaluate(() => {
				document.documentElement.dataset.mantineColorScheme = "dark";
			});
			const palette = await page.addStyleTag({
				content: buildPaletteCss({ ...DEFAULT_PALETTE, neutral: "slate" }),
			});
			const slate = await read();
			expect(slate.body).toBe("rgb(17, 17, 19)");
			expect(slate.panel).toBe("rgb(33, 34, 37)");
			expect(slate.input).toBe(slate.panel);
			await page.evaluate(() => {
				document.documentElement.dataset.oled = "true";
			});
			expect((await read()).body).toBe("rgb(0, 0, 0)");
			await page.evaluate(() => {
				document.documentElement.dataset.mantineColorScheme = "light";
			});
			expect((await read()).body).toBe("rgb(240, 240, 243)");
			await page.evaluate(() => {
				delete document.documentElement.dataset.oled;
			});
			for (const scheme of ["dark", "light"]) {
				await page.evaluate((mode) => {
					document.documentElement.dataset.mantineColorScheme = mode;
					delete document.documentElement.dataset.nfBg;
				}, scheme);
				const opaque = await read();
				await page.evaluate(() => {
					document.documentElement.dataset.nfBg = "on";
				});
				const wallpaper = await read();
				expect(wallpaper.canvas).toBe(opaque.body);
				expect(wallpaper.dialog).toBe(opaque.panel);
				expect(wallpaper.wallpaperBody).toContain("color-mix");
			}
			await palette.evaluate((node) => node.remove());
			await page.evaluate(() => {
				document.documentElement.dataset.mantineColorScheme = "dark";
				delete document.documentElement.dataset.nfBg;
			});
			expect(await read()).toEqual(initial);
		} finally {
			await browser.close();
		}
	},
	30000,
);
