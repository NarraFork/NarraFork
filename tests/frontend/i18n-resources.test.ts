import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { namespaces, supportedLanguages } from "@frontend/lib/i18n";
import { localeLoaders } from "@frontend/lib/i18n-locale-loaders";
import {
	checkI18nResources,
	checkLocaleSensitiveFormatting,
} from "../../server/scripts/check-i18n";

describe("frontend i18n resources", () => {
	const resourcePaths = supportedLanguages
		.flatMap((language) => namespaces.map((name) => `../locales/${language}/${name}.json`))
		.sort();

	test("bun test exposes a lazy JSON loader for each language and namespace", async () => {
		expect(Object.keys(localeLoaders).sort()).toEqual(resourcePaths);
		for (const path of resourcePaths) {
			const resource = await localeLoaders[path]();
			expect(resource.default).toBeObject();
		}
	});

	test("the browser bundle registers loaders without a runtime glob function", async () => {
		const { outputs } = await Bun.build({
			entrypoints: [import.meta.resolveSync("@frontend/lib/i18n-locale-loaders")],
			target: "browser",
			splitting: true,
		});
		const entry = outputs.find((output) => output.kind === "entry-point");
		if (!entry) throw new Error("Missing locale loader entry point");
		// Import only the entry. Registration must not need the translation chunks.
		const url = URL.createObjectURL(entry);
		try {
			const bundle = await import(url);
			expect(Object.keys(bundle.localeLoaders).sort()).toEqual(resourcePaths);
		} finally {
			URL.revokeObjectURL(url);
		}
	});

	test("keep locale resources structurally compatible", () => {
		const report = checkI18nResources();
		expect(report.errors).toEqual([]);
		expect(report.stats.length).toBeGreaterThan(0);
	});

	test("rejects formatting that falls back to the system locale", () => {
		const directory = mkdtempSync(join(tmpdir(), "narrafork-i18n-format-"));
		try {
			writeFileSync(join(directory, "bad.ts"), "const value = (1234).toLocaleString();\n");
			writeFileSync(join(directory, "good.ts"), "const value = (1234).toLocaleString('en');\n");
			const errors = checkLocaleSensitiveFormatting(directory);
			expect(errors).toHaveLength(1);
			expect(errors[0]).toContain("bad.ts:1");
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
