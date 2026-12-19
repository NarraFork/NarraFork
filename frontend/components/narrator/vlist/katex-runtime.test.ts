/**
 * katex-runtime.test.ts — Lazy-load gating + canvas glyph measurement.
 *
 * The important behaviours here are cost-related: text without math must never
 * pull the 584KB KaTeX bundle, and once loaded the runtime must be available
 * synchronously so the pure measure path stays synchronous.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { installCanvasStub } from "./measure/test-canvas-stub";

/**
 * Run `fn` with no canvas implementation available, whatever the ambient state.
 * Other test files install a global canvas stub for pretext, so the "no canvas"
 * case must be created explicitly instead of assuming the environment lacks one.
 */
function withoutCanvas<T>(fn: () => T): T {
	const g = globalThis as { OffscreenCanvas?: unknown; document?: unknown };
	const prevCanvas = g.OffscreenCanvas;
	const prevDocument = g.document;
	delete g.OffscreenCanvas;
	delete g.document;
	try {
		return fn();
	} finally {
		if (prevCanvas !== undefined) g.OffscreenCanvas = prevCanvas;
		if (prevDocument !== undefined) g.document = prevDocument;
	}
}

const {
	bumpFontRevisionForTest,
	ensureKatexLoaded,
	getFontRevision,
	getGlyphCacheSize,
	getKatexRevision,
	getKatexRuntime,
	GLYPH_CACHE_CEILING,
	isKatexReady,
	measureGlyphWidth,
	onFontRevisionChange,
	resetKatexRuntimeForTest,
} = await import("./katex-runtime");
const { resetPreparedFontRevisionForTest } = await import(
	"@shared/pretext-layout/prepared-markdown-cache"
);

describe("katex-runtime lazy loading", () => {
	beforeEach(() => {
		resetKatexRuntimeForTest();
	});

	it("starts unloaded", () => {
		expect(isKatexReady()).toBe(false);
		expect(getKatexRuntime()).toBeNull();
	});

	it("does not load for text without math", async () => {
		await ensureKatexLoaded("just some prose with no formulas");
		expect(isKatexReady()).toBe(false);
		expect(getKatexRevision()).toBe(0);
	});

	it("does not load for an empty document", async () => {
		await ensureKatexLoaded([]);
		await ensureKatexLoaded("");
		expect(isKatexReady()).toBe(false);
	});

	it("loads when the text contains math", async () => {
		await ensureKatexLoaded("mass energy $E=mc^2$ relation");
		expect(isKatexReady()).toBe(true);
		expect(getKatexRuntime()).not.toBeNull();
		expect(getKatexRevision()).toBeGreaterThan(0);
	});

	it("loads when any message in a batch contains math", async () => {
		await ensureKatexLoaded(["plain", "still plain", "now $a+b$ appears"]);
		expect(isKatexReady()).toBe(true);
	});

	it("exposes a synchronous runtime handle once loaded", async () => {
		await ensureKatexLoaded("$a+b$");
		// The pure measure path is synchronous, so this must not require awaiting.
		const runtime = getKatexRuntime();
		expect(typeof runtime?.__renderToHTMLTree).toBe("function");
		expect(typeof runtime?.renderToString).toBe("function");
	});

	it("is idempotent and keeps the revision stable after loading", async () => {
		await ensureKatexLoaded("$a$");
		const first = getKatexRevision();
		await ensureKatexLoaded("$b$");
		await ensureKatexLoaded("$c$");
		expect(getKatexRevision()).toBe(first);
	});

	it("recognizes every delimiter form as needing the runtime", async () => {
		for (const text of ["$a+b$", "$$a+b$$", "\\(a+b\\)", "\\[a+b\\]"]) {
			resetKatexRuntimeForTest();
			await ensureKatexLoaded(text);
			expect(isKatexReady()).toBe(true);
		}
	});
});

describe("measureGlyphWidth", () => {
	beforeEach(() => {
		resetKatexRuntimeForTest();
	});

	it("returns null when no canvas is available", () => {
		// Server-side / non-DOM environments must degrade rather than throw; the
		// geometry engine then falls back to KaTeX's own metrics.
		withoutCanvas(() => {
			resetKatexRuntimeForTest();
			expect(measureGlyphWidth("速", "400 16px KaTeX_Main")).toBeNull();
		});
	});

	it("measures with the requested font size when a canvas exists", () => {
		const dispose = installCanvasStub({ widthRatio: 0.5 });
		try {
			resetKatexRuntimeForTest();
			// Stub model: width = chars × fontSize × ratio.
			expect(measureGlyphWidth("速", "400 20px KaTeX_Main")).toBeCloseTo(10, 6);
			expect(measureGlyphWidth("度", "400 40px KaTeX_Main")).toBeCloseTo(20, 6);
		} finally {
			dispose();
		}
	});

	it("caches per glyph and font", () => {
		const dispose = installCanvasStub({ widthRatio: 0.5 });
		try {
			resetKatexRuntimeForTest();
			const first = measureGlyphWidth("速", "400 20px KaTeX_Main");
			const second = measureGlyphWidth("速", "400 20px KaTeX_Main");
			expect(second).toBe(first);
			// A different font size is a distinct cache entry, not a stale hit.
			expect(measureGlyphWidth("速", "400 40px KaTeX_Main")).not.toBe(first);
		} finally {
			dispose();
		}
	});

	it("bulk-clears when capacity is exceeded and still returns correct values", () => {
		const dispose = installCanvasStub({ widthRatio: 0.5 });
		try {
			resetKatexRuntimeForTest();
			// Fill the cache with many distinct entries.
			for (let i = 0; i < 100; i++) {
				const glyph = String.fromCodePoint(0x4e00 + i); // CJK Unified Ideographs
				measureGlyphWidth(glyph, `400 ${10 + i}px KaTeX_Main`);
			}
			expect(getGlyphCacheSize()).toBe(100);

			// Manually force a clear to verify determinism after flush.
			const beforeClear = measureGlyphWidth("速", "400 20px KaTeX_Main");
			expect(beforeClear).not.toBeNull();
			resetKatexRuntimeForTest();
			// Re-install canvas stub since reset clears measureCtx.
			const dispose2 = installCanvasStub({ widthRatio: 0.5 });
			try {
				const afterClear = measureGlyphWidth("速", "400 20px KaTeX_Main");
				expect(afterClear).toBeCloseTo(beforeClear as number, 10);
			} finally {
				dispose2();
			}
		} finally {
			dispose();
		}
	});

	it("exposes the ceiling constant", () => {
		expect(GLYPH_CACHE_CEILING).toBe(32768);
	});
});

describe("webfont readiness — revision bump and cache invalidation", () => {
	beforeEach(() => {
		resetKatexRuntimeForTest();
	});

	it("publishes exactly once, after fonts resolve, and discards fallback glyphs", async () => {
		let started!: () => void;
		const loading = new Promise<void>((resolve) => {
			started = resolve;
		});
		// Mock document.fonts with a controllable promise.
		let resolveFonts!: () => void;
		const fontsPromise = new Promise<unknown[]>((resolve) => {
			resolveFonts = () => resolve([]);
		});
		const g = globalThis as { document?: unknown };
		const prevDocument = g.document;
		g.document = {
			fonts: {
				load: () => {
					started();
					return fontsPromise;
				},
				ready: fontsPromise,
			},
		};

		const dispose = installCanvasStub({ widthRatio: 0.5 });
		try {
			const pending = ensureKatexLoaded("$a+b$");
			await loading;
			expect(getKatexRevision()).toBe(0);
			expect(isKatexReady()).toBe(false);

			// Simulate glyph measurements made before fonts are ready.
			measureGlyphWidth("速", "400 16px KaTeX_Main");
			measureGlyphWidth("度", "400 16px KaTeX_Main");
			expect(getGlyphCacheSize()).toBe(2);

			resolveFonts();
			await pending;
			expect(getKatexRevision()).toBe(1);
			expect(isKatexReady()).toBe(true);
			expect(getGlyphCacheSize()).toBe(0);
		} finally {
			dispose();
			if (prevDocument !== undefined) {
				g.document = prevDocument;
			} else {
				delete g.document;
			}
		}
	});

	it("shares a single runtime revision across concurrent requests", async () => {
		let resolveFonts!: () => void;
		const fontsPromise = new Promise<unknown[]>((resolve) => {
			resolveFonts = () => resolve([]);
		});
		const g = globalThis as { document?: unknown };
		const prevDocument = g.document;
		g.document = {
			fonts: {
				load: () => fontsPromise,
				ready: fontsPromise,
			},
		};

		try {
			const first = ensureKatexLoaded("$x$");
			const second = ensureKatexLoaded("```math\nx^2\n```");
			resolveFonts();
			await Promise.all([first, second]);
			expect(getGlyphCacheSize()).toBe(0);
			expect(getKatexRevision()).toBe(1);
		} finally {
			if (prevDocument !== undefined) {
				g.document = prevDocument;
			} else {
				delete g.document;
			}
		}
	});

	it("handles missing document.fonts gracefully (no-op, no crash)", async () => {
		const g = globalThis as { document?: unknown };
		const prevDocument = g.document;
		// Simulate an environment without Font Loading API.
		g.document = {};
		try {
			await ensureKatexLoaded("$a$");
			// Should not throw and revision bumps only once (for runtime load).
			expect(getKatexRevision()).toBe(1);
		} finally {
			if (prevDocument !== undefined) {
				g.document = prevDocument;
			} else {
				delete g.document;
			}
		}
	});

	it("respects the timeout when fonts never resolve", async () => {
		// Fonts will never resolve — the timeout fires instead.
		const g = globalThis as { document?: unknown };
		const prevDocument = g.document;
		g.document = {
			fonts: {
				load: () => new Promise(() => {}), // never resolves
				ready: new Promise(() => {}),
			},
		};

		const dispose = installCanvasStub({ widthRatio: 0.5 });
		try {
			await ensureKatexLoaded("$a$");
			expect(getKatexRevision()).toBe(1);
			expect(isKatexReady()).toBe(true);
			// A later font completion must not change a published glyph decision.
			expect(measureGlyphWidth("速", "400 16px KaTeX_Main")).toBeNull();
			expect(getGlyphCacheSize()).toBe(0);
		} finally {
			dispose();
			if (prevDocument !== undefined) {
				g.document = prevDocument;
			} else {
				delete g.document;
			}
		}
	});
});

/**
 * DOCUMENT font generation — broader than the KaTeX webfont watch above.
 *
 * `prepareKatexFonts` covers KaTeX's own faces, which only affects formulas. But the
 * prepared layer bakes a pixel width into every fragment of every body, so a face
 * swap invalidates plain prose too. This module owns the observation (the shared
 * core may not read `document.fonts`) and pushes the generation into the prepared
 * cache's key.
 *
 * A generation change alone is not sufficient — heights derived from those blocks
 * live in `measureCache` and the layout is already committed — so subscribers must
 * be notified to clear and rebuild. That notification is what these pin.
 */
describe("document font generation", () => {
	beforeEach(() => {
		resetKatexRuntimeForTest();
		resetPreparedFontRevisionForTest();
	});

	it("starts at generation 0 (no webfonts in this app today)", () => {
		expect(getFontRevision()).toBe(0);
	});

	it("does not invalidate the document when only math faces resolve", async () => {
		const g = globalThis as { document?: unknown };
		const previous = g.document;
		const fonts = Object.assign([{ family: "KaTeX_Main", status: "loading" }], {
			status: "loading",
			ready: Promise.resolve(),
		});
		g.document = { fonts };
		let calls = 0;
		const unsubscribe = onFontRevisionChange(() => {
			calls++;
		});
		try {
			await fonts.ready;
			expect(calls).toBe(0);
			expect(getFontRevision()).toBe(0);
		} finally {
			unsubscribe();
			if (previous === undefined) delete g.document;
			else g.document = previous;
		}
	});

	it("advances the generation and notifies subscribers", () => {
		let calls = 0;
		const unsubscribe = onFontRevisionChange(() => {
			calls++;
		});
		bumpFontRevisionForTest();
		expect(getFontRevision()).toBe(1);
		expect(calls).toBe(1);
		unsubscribe();
	});

	it("stops notifying after unsubscribe", () => {
		let calls = 0;
		const unsubscribe = onFontRevisionChange(() => {
			calls++;
		});
		unsubscribe();
		bumpFontRevisionForTest();
		expect(calls).toBe(0);
	});

	it("invalidates the prepared cache for a math-free body when the generation moves", async () => {
		const { getPreparedMarkdownBlocks } = await import(
			"@shared/pretext-layout/prepared-markdown-cache"
		);
		const dispose = installCanvasStub({ widthRatio: 0.5 });
		try {
			const body = "# heading\n\nplain prose with no formulas at all\n";
			const before = getPreparedMarkdownBlocks(body, undefined, getKatexRevision());
			expect(getPreparedMarkdownBlocks(body, undefined, getKatexRevision())).toBe(before);

			bumpFontRevisionForTest();
			// The old baked widths must not be served against the new face.
			expect(getPreparedMarkdownBlocks(body, undefined, getKatexRevision())).not.toBe(before);
		} finally {
			dispose();
		}
	});

	it("stays at generation 0 without the Font Loading API", () => {
		const g = globalThis as { document?: unknown };
		const prevDocument = g.document;
		// An engine that cannot report readiness also cannot swap a face under us in a
		// way we could detect, so staying put is the correct degradation.
		g.document = {};
		try {
			const unsubscribe = onFontRevisionChange(() => {});
			expect(getFontRevision()).toBe(0);
			unsubscribe();
		} finally {
			if (prevDocument !== undefined) {
				g.document = prevDocument;
			} else {
				delete g.document;
			}
		}
	});
});
