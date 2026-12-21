import { describe, expect, test } from "bun:test";
import {
	ACCENT_PRESETS,
	contrastRatio,
	DEFAULT_PALETTE,
	hexToOklch,
	NEUTRAL_PRESETS,
	oklchToHex,
	parsePaletteChoice,
	relativeLuminance,
	resolvePalette,
} from "./palette-presets";

const HEX = /^#[0-9a-f]{6}$/;

describe("palette presets", () => {
	test("default is the stock Mantine ramp, not slate", () => {
		const { ink, paper, accent } = resolvePalette(DEFAULT_PALETTE);
		expect(ink["ink-950"]).toBe("#161616");
		expect(ink["ink-900"]).toBe("#1f1f1f");
		expect(paper["paper-0"]).toBe("#ffffff");
		expect(paper["paper-600"]).toBe("#808388");
		expect(accent[6]).toBe("#4a64ff");
		expect(ink["ink-950"]).not.toBe("#111113");
	});

	test("slate is the radix ladder and is not the default", () => {
		const { ink, paper } = resolvePalette({ ...DEFAULT_PALETTE, neutral: "slate" });
		expect(ink["ink-950"]).toBe("#111113");
		expect(ink["ink-900"]).toBe("#212225");
		expect(ink["ink-980"]).toBe("#0d0d0f");
		expect(paper["paper-50"]).toBe("#f0f0f3");
	});

	test("every preset keeps the surface hierarchy and the contrast floors", () => {
		for (const preset of NEUTRAL_PRESETS) {
			const { ink, paper } = resolvePalette({
				...DEFAULT_PALETTE,
				neutral: preset.id,
			});
			for (const value of [...Object.values(ink), ...Object.values(paper)]) {
				expect(value).toMatch(HEX);
			}
			if (preset.id === "default") {
				// Stock gray-6 on white is the current light dimmed colour and is below AA.
				// Default must keep that ramp rather than quietly lifting it.
				expect(ink["ink-950"]).toBe("#161616");
				expect(paper["paper-600"]).toBe("#808388");
				continue;
			}
			// Dark: darker step first; the ladder must stay ordered.
			const order = ["ink-950", "ink-900", "ink-850", "ink-800", "ink-700", "ink-600"];
			for (let i = 1; i < order.length; i += 1) {
				expect(relativeLuminance(ink[order[i]])).toBeGreaterThan(
					relativeLuminance(ink[order[i - 1]]),
				);
			}
			expect(contrastRatio(ink["ink-100"], ink["ink-900"])).toBeGreaterThanOrEqual(4.5);
			expect(contrastRatio(ink["ink-300"], ink["ink-900"])).toBeGreaterThanOrEqual(4.5);
			expect(contrastRatio(ink["ink-600"], ink["ink-900"])).toBeGreaterThanOrEqual(3);
			expect(contrastRatio(ink["ink-900"], ink["ink-950"])).toBeGreaterThan(1.1);

			expect(contrastRatio(paper["paper-900"], paper["paper-0"])).toBeGreaterThanOrEqual(4.5);
			expect(contrastRatio(paper["paper-600"], paper["paper-0"])).toBeGreaterThanOrEqual(4.5);
			expect(contrastRatio(paper["paper-500"], paper["paper-0"])).toBeGreaterThanOrEqual(3);
		}
	});

	test("custom neutral survives every hue, including pathological picks", () => {
		for (let hue = 0; hue < 360; hue += 30) {
			const hex = oklchToHex(0.6, 0.2, hue);
			const { ink, paper } = resolvePalette({
				...DEFAULT_PALETTE,
				neutral: "custom",
				neutralCustom: hex,
			});
			expect(contrastRatio(ink["ink-100"], ink["ink-900"])).toBeGreaterThanOrEqual(4.5);
			expect(contrastRatio(ink["ink-300"], ink["ink-900"])).toBeGreaterThanOrEqual(4.5);
			expect(contrastRatio(ink["ink-600"], ink["ink-900"])).toBeGreaterThanOrEqual(3);
			expect(contrastRatio(paper["paper-600"], paper["paper-0"])).toBeGreaterThanOrEqual(4.5);
		}
		for (const extreme of ["#000000", "#ffffff", "#ffff00", "#00ff00"]) {
			const { ink } = resolvePalette({
				...DEFAULT_PALETTE,
				neutral: "custom",
				neutralCustom: extreme,
			});
			expect(contrastRatio(ink["ink-100"], ink["ink-900"])).toBeGreaterThanOrEqual(4.5);
		}
	});

	test("hand-tuned presets are used verbatim, not regenerated", () => {
		// Regression: the literal branch was once missing, so GitHub/Catppuccin/classic were
		// silently regenerated from their hue and came out as three identical near-blacks.
		expect(resolvePalette({ ...DEFAULT_PALETTE, neutral: "classic" }).ink["ink-950"]).toBe(
			"#0b0e14",
		);
		expect(resolvePalette({ ...DEFAULT_PALETTE, neutral: "github" }).ink["ink-950"]).toBe(
			"#0a0d12",
		);
		expect(resolvePalette({ ...DEFAULT_PALETTE, neutral: "catppuccin" }).ink["ink-950"]).toBe(
			"#0a0a12",
		);
	});

	test("presets carry a visible tint in the expected direction", () => {
		const canvas = (id: Parameters<typeof resolvePalette>[0]["neutral"]) =>
			hexToOklch(resolvePalette({ ...DEFAULT_PALETTE, neutral: id }).ink["ink-950"]);
		// Grey preset: no chroma at all.
		expect(canvas("graphite").C).toBeLessThan(0.002);
		// Warm presets sit around hue ~70°, cool ones around ~250–280°.
		expect(canvas("warm").H).toBeGreaterThan(40);
		expect(canvas("warm").H).toBeLessThan(120);
		expect(canvas("tokyo").H).toBeGreaterThan(240);
		expect(canvas("tokyo").H).toBeLessThan(300);
		// ...and the tint has to be strong enough to see, not merely non-zero.
		expect(canvas("tokyo").C).toBeGreaterThan(0.008);
		expect(canvas("forest").C).toBeGreaterThan(0.008);
	});

	test("a grey custom pick stays neutral", () => {
		const grey = resolvePalette({
			...DEFAULT_PALETTE,
			neutral: "custom",
			neutralCustom: "#808080",
		});
		expect(hexToOklch(grey.ink["ink-950"]).C).toBeLessThan(0.002);
	});

	test("custom neutral takes the hue but not the user's brightness", () => {
		// A near-black and a near-white pick must both produce the same surface luminance
		// ladder, otherwise picking a colour would also silently change the contrast design.
		const dark = resolvePalette({
			...DEFAULT_PALETTE,
			neutral: "custom",
			neutralCustom: "#1a0b2e",
		});
		const light = resolvePalette({
			...DEFAULT_PALETTE,
			neutral: "custom",
			neutralCustom: "#e0d4ff",
		});
		const delta = Math.abs(
			relativeLuminance(dark.ink["ink-900"]) - relativeLuminance(light.ink["ink-900"]),
		);
		expect(delta).toBeLessThan(0.01);
	});

	test("accent ramps carry white labels on both filled shades and hover", () => {
		for (const preset of ACCENT_PRESETS) {
			const { accent } = resolvePalette({ ...DEFAULT_PALETTE, accent: preset.id });
			expect(accent).toHaveLength(10);
			for (const value of accent) expect(value).toMatch(HEX);
			for (const step of [6, 7, 8]) {
				expect(contrastRatio("#ffffff", accent[step])).toBeGreaterThanOrEqual(4.5);
			}
		}
		for (let hue = 0; hue < 360; hue += 45) {
			const hex = oklchToHex(0.7, 0.18, hue);
			const { accent } = resolvePalette({
				...DEFAULT_PALETTE,
				accent: "custom",
				accentCustom: hex,
			});
			for (const step of [6, 7, 8]) {
				expect(contrastRatio("#ffffff", accent[step])).toBeGreaterThanOrEqual(4.5);
			}
		}
	});

	test("hexToOklch round-trips within a rounding step", () => {
		for (const hex of ["#0b0e14", "#191d26", "#f6f7f9", "#4c6ef5"]) {
			const { L, C, H } = hexToOklch(hex);
			expect(oklchToHex(L, C, H)).toBe(hex);
		}
	});

	test("parsePaletteChoice repairs junk without throwing", () => {
		expect(parsePaletteChoice(null)).toEqual(DEFAULT_PALETTE);
		expect(parsePaletteChoice({ neutral: "nope", accent: 42 })).toEqual(DEFAULT_PALETTE);
		expect(parsePaletteChoice({ neutral: "custom", neutralCustom: "red", accent: "teal" })).toEqual(
			{
				...DEFAULT_PALETTE,
				neutral: "custom",
				accent: "teal",
			},
		);
	});
});
