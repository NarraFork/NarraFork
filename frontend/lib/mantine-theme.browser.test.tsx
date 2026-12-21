import { expect, test } from "bun:test";
import { MantineProvider, NavLink, Paper, TextInput } from "@mantine/core";
import { launch } from "puppeteer-core";
import { renderToStaticMarkup } from "react-dom/server";
import { mantineTheme } from "./mantine-theme";
import { buildPaletteCss } from "./palette-apply";
import { DEFAULT_PALETTE } from "./palette-presets";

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
			<MantineProvider theme={mantineTheme} defaultColorScheme="auto">
				<NavLink id="page" variant="rail" label="Projects" active />
				<NavLink id="recent" className="nf-nav-recent" label="Session" active />
				<Paper id="panel" bg="var(--mantine-color-surface-panel)" withBorder>
					<TextInput id="input" aria-label="Query" />
				</Paper>
				<div role="dialog">Details</div>
			</MantineProvider>,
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
			const initial = await read();
			expect(initial.body).not.toBe(initial.panel);
			expect(initial.rail).toContain("inset");
			expect(initial.recent).toBe("none");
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
