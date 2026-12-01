import { describe, expect, test } from "bun:test";
import { titlebarMarksFor, titlebarRowFits, WCO_TITLEBAR_ROW_SELECTOR } from "./wco-titlebar";

const root = { top: 0, left: 250, right: 1400 };

describe("WCO title-bar rows", () => {
	test("a header on the page's top edge is in the title bar; one below is not", () => {
		expect(titlebarMarksFor({ top: 0, left: 250, right: 900 }, root)).toEqual({
			row: true,
			end: false,
			start: true,
		});
		expect(titlebarMarksFor({ top: 41, left: 900, right: 1400 }, root).row).toBe(false);
	});

	test("the header reaching the right edge is the one that clears the window buttons", () => {
		expect(titlebarMarksFor({ top: 0.4, left: 900, right: 1399.6 }, root)).toEqual({
			row: true,
			end: true,
			start: false,
		});
		// Not on the top edge: never pads for the buttons, even at the right edge.
		expect(titlebarMarksFor({ top: 300, left: 900, right: 1400 }, root).end).toBe(false);
	});

	describe("whether a row's controls fit beside the window buttons", () => {
		// An 850 px window, 138 px of buttons on the right: they cover x 712–850.
		const right = { side: "right" as const, inset: 138, windowWidth: 850 };
		const row = (left: number, right: number, needed: number) => ({
			left,
			right,
			contentLeft: left + 16,
			contentRight: right - 16,
			padStart: 16,
			padEnd: 16,
			needed,
		});

		test("an edge row pads itself clear: it fits while the room beside the buttons holds it", () => {
			// /messages beside a 250 px sidebar: the room column is 300 px, 136 px of it is free.
			expect(titlebarRowFits(row(550, 850, 130), { end: true, start: false }, right)).toBe(true);
			expect(titlebarRowFits(row(550, 850, 140), { end: true, start: false }, right)).toBe(false);
			// Beside a 420 px sidebar the room column starts at 720, under the buttons already.
			expect(titlebarRowFits(row(720, 850, 0), { end: true, start: false }, right)).toBe(false);
		});

		test("any other row fits only when its contents end before the buttons", () => {
			// The list column's bar (420–720): its padding reaches under them, its icon does not.
			expect(titlebarRowFits(row(420, 720, 0), { end: false, start: false }, right)).toBe(true);
			// Beside a 480 px sidebar the bar is 480–780 and its icon ends at 764.
			expect(titlebarRowFits(row(480, 780, 0), { end: false, start: false }, right)).toBe(false);
		});

		test("buttons on the left: the start row pads past them; others must start after them", () => {
			const left = { side: "left" as const, inset: 80, windowWidth: 850 };
			expect(titlebarRowFits(row(0, 300, 150), { end: false, start: true }, left)).toBe(true);
			expect(titlebarRowFits(row(0, 200, 150), { end: false, start: true }, left)).toBe(false);
			expect(titlebarRowFits(row(60, 300, 0), { end: false, start: false }, left)).toBe(false);
			expect(titlebarRowFits(row(300, 850, 0), { end: true, start: false }, left)).toBe(true);
		});

		test("no buttons, nothing to fit around", () => {
			const none = { side: "right" as const, inset: 0, windowWidth: 850 };
			expect(titlebarRowFits(row(720, 850, 500), { end: true, start: false }, none)).toBe(true);
		});
	});

	test("covers chat and panel headers and dockview tab strips", () => {
		for (const part of [
			"[data-narrator-header-layout]",
			".nf-panel-header",
			".dv-tabs-and-actions-container",
			"[data-nf-titlebar-candidate]",
		]) {
			expect(WCO_TITLEBAR_ROW_SELECTOR).toContain(part);
		}
	});

	test("wco.css drags from title-bar rows, keeps controls clickable, pads the edge row", async () => {
		const css = await Bun.file(new URL("../styles/wco.css", import.meta.url)).text();
		expect(css).toMatch(/\[data-nf-titlebar-row\] \{[^}]*-webkit-app-region: drag/);
		expect(css).toMatch(/\[data-nf-titlebar-row\]\s*:is\([^)]*button[^)]*\) \{[^}]*no-drag/);
		expect(css).toMatch(/\[data-nf-titlebar-end\] \{[^}]*--nf-wco-inset-right/);
		// A tab strip's blank area moves the window, not dockview's group drag.
		const voidRule = css.match(/\[data-nf-titlebar-row\] \.dv-void-container \{[^}]*\}/)?.[0];
		expect(voidRule).toContain("-webkit-app-region: drag");
		expect(voidRule).toContain("-webkit-user-drag: none");
		expect(css).toMatch(/\[data-nf-wco-titlebar-page\] \.nf-wco-main-strip \{[^}]*display: none/);
		const page = await Bun.file(
			new URL("../routes/narrators/$narratorId.tsx", import.meta.url),
		).text();
		expect(page).toMatch(/data-nf-wco-titlebar\s/);
		expect(page).toContain("useWcoTitlebarRows(!narratorLoading && !!narrator)");
		// A ref callback, so the marks follow the root across session switches (the page
		// remounts its root per session); a ref object kept the detached first root.
		expect(page).toContain("useWcoTitlebarRows(");
		expect(page).toContain("titlebarRootRef(el)");
		// The workspace page: its own toolbar row is the title bar.
		const workspace = await Bun.file(
			new URL("../components/narrator/workspace/WorkspacePage.tsx", import.meta.url),
		).text();
		expect(workspace).toContain("data-nf-wco-titlebar=");
		expect(workspace).toContain("data-nf-titlebar-candidate");
		expect(workspace).toContain("useWcoTitlebarRows(");
		expect(workspace).toContain("ref={titlebarRootRef}");
		// The editing entry point must be a semantic button: a plain Group with onClick
		// stays in the drag region and cannot receive the click in a native WCO window.
		expect(workspace).toContain("<UnstyledButton onClick={startEditing}>");
	});
});
