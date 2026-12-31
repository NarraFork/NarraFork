import { describe, expect, test } from "bun:test";
import {
	buildFileOpenerCommandPreview,
	DEFAULT_FILE_OPEN_CONFIG,
	expandOpenerCommand,
	INTERNAL_FILE_OPENER_ID,
	normalizeFileOpenConfig,
	parseOpenerArgs,
	parseStoredFileOpenConfig,
	resolveDefaultOpener,
	resolveFileOpenCategory,
	SYSTEM_FILE_OPENER_ID,
} from "./file-open";

describe("resolveFileOpenCategory", () => {
	test("classifies common file types across separators and casing", () => {
		expect(resolveFileOpenCategory("/repo/src/index.ts")).toBe("text");
		expect(resolveFileOpenCategory("/repo/README")).toBe("text");
		expect(resolveFileOpenCategory("C:\\repo\\README.MD")).toBe("markdown");
		expect(resolveFileOpenCategory("/repo/photo.PNG")).toBe("image");
		expect(resolveFileOpenCategory("/repo/spec.pdf")).toBe("pdf");
		expect(resolveFileOpenCategory("/repo/spec.docx")).toBe("document");
		expect(resolveFileOpenCategory("/repo/sheet.xlsx")).toBe("document");
		expect(resolveFileOpenCategory("/repo/pkg.zip")).toBe("archive");
		expect(resolveFileOpenCategory("/repo/app.exe")).toBe("other");
		expect(resolveFileOpenCategory("/repo/archive.tar")).toBe("other");
	});

	test("knowledge html files are text unless image/pdf rules apply", () => {
		expect(resolveFileOpenCategory("/repo/knowledge/demo.html")).toBe("text");
		expect(resolveFileOpenCategory("/repo/.gitignore")).toBe("text");
	});
});

describe("parseOpenerArgs & expandOpenerCommand", () => {
	test("handles quotes, escapes and empty tokens", () => {
		expect(parseOpenerArgs('--wait "{path}" -n ""')).toEqual(["--wait", "{path}", "-n", ""]);
		expect(parseOpenerArgs('\'a b\' c\\ d "x\\"y"')).toEqual(["a b", "c d", 'x"y']);
		expect(() => parseOpenerArgs('"unclosed')).toThrow();
	});

	test("expands placeholders and appends path when {path} is absent", () => {
		expect(
			expandOpenerCommand(
				{ command: " idea ", args: "--line {line} --project {dir} {path}" },
				{ path: "/repo/src/a.ts", line: 42 },
			),
		).toEqual({
			command: "idea",
			args: ["--line", "42", "--project", "/repo/src", "/repo/src/a.ts"],
		});
		expect(
			expandOpenerCommand({ command: "code", args: "--reuse-window" }, { path: "/a b/x.ts" }),
		).toEqual({ command: "code", args: ["--reuse-window", "/a b/x.ts"] });
		expect(buildFileOpenerCommandPreview({ command: "code", args: "{path}" }, "/a b/x.ts")).toBe(
			'code "/a b/x.ts"',
		);
	});
});

describe("normalizeFileOpenConfig & resolveDefaultOpener", () => {
	test("drops invalid openers and dangling default references", () => {
		const cfg = normalizeFileOpenConfig({
			openers: [
				{ id: "custom-1", label: "IDEA", command: "idea", args: "{path}" },
				{ id: "custom-bad", label: "Bad", command: "bad; rm", args: "" },
			],
			defaults: { text: "custom-1", image: "custom-missing", bogus: "custom-1" },
		});
		expect(cfg.openers.map((o) => o.id)).toEqual(["custom-1"]);
		expect(cfg.defaults).toEqual({ text: "custom-1" });
		expect(parseStoredFileOpenConfig("not json")).toEqual({ defaults: {}, openers: [] });
	});

	test("resolveDefaultOpener falls back to internal for unset, missing or disallowed external", () => {
		const config = {
			defaults: { text: "custom-1", markdown: SYSTEM_FILE_OPENER_ID },
			openers: [{ id: "custom-1", label: "IDEA", command: "idea", args: "{path}" }],
		};
		expect(resolveDefaultOpener("image", config, { externalAllowed: true })).toBe(
			INTERNAL_FILE_OPENER_ID,
		);
		expect(resolveDefaultOpener("text", config, { externalAllowed: false })).toBe(
			INTERNAL_FILE_OPENER_ID,
		);
		expect(resolveDefaultOpener("text", config, { externalAllowed: true })).toBe("custom-1");
		expect(resolveDefaultOpener("markdown", config, { externalAllowed: true })).toBe(
			SYSTEM_FILE_OPENER_ID,
		);
		expect(resolveDefaultOpener("text", DEFAULT_FILE_OPEN_CONFIG, { externalAllowed: true })).toBe(
			INTERNAL_FILE_OPENER_ID,
		);
	});
});
