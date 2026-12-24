import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { launch } from "puppeteer-core";

function chromePath() {
	const configured = process.env.NF_TEST_CHROMIUM_PATH ?? process.env.PUPPETEER_EXECUTABLE_PATH;
	if (configured) return configured;
	const home = process.env.NARRAFORK_ORIGINAL_HOME ?? homedir();
	const cache = process.env.PUPPETEER_CACHE_DIR ?? join(home, ".cache", "puppeteer");
	if (existsSync(cache)) {
		for (const path of new Bun.Glob("chrome/*/**/chrome").scanSync({ cwd: cache, absolute: true }))
			return path;
	}
	return Bun.which("chromium") ?? Bun.which("google-chrome");
}

test("Chromium: shared diff, patch and historical Edit agree without Bun", async () => {
	const executablePath = chromePath();
	if (!executablePath) throw new Error("Chromium unavailable; set NF_TEST_CHROMIUM_PATH");
	const build = await Bun.build({
		entrypoints: [
			join(import.meta.dir, "tool-edit-diff.ts"),
			Bun.resolveSync("@shared/pretext-layout/diff-core", import.meta.dir),
			Bun.resolveSync("@shared/pretext-layout/parse-unified-diff", import.meta.dir),
		],
		target: "browser",
		format: "esm",
	});
	if (!build.success) throw new Error(build.logs.join("\n"));
	const urls: Record<string, string> = {};
	for (const output of build.outputs) {
		const bytes = Buffer.from(await output.arrayBuffer());
		urls[basename(output.path, ".js")] = `data:text/javascript;base64,${bytes.toString("base64")}`;
	}
	const browser = await launch({
		executablePath,
		headless: true,
		args: ["--no-sandbox"],
		timeout: 15_000,
	});
	try {
		const page = await browser.newPage();
		const result = await page.evaluate(async (modules) => {
			const core: typeof import("@shared/pretext-layout/diff-core") = await import(
				modules["diff-core"]
			);
			const patch: typeof import("@shared/pretext-layout/parse-unified-diff") = await import(
				modules["parse-unified-diff"]
			);
			const edit: typeof import("./tool-edit-diff") = await import(modules["tool-edit-diff"]);
			const before = "let café_1\t= 值一;";
			const after = "let café_2  = 值二;";
			const oldText = `${"x\r\n".repeat(20_000)}${before}\rend`;
			const newText = `${"x\n".repeat(20_000)}${after}\nend`;
			const history = edit.buildToolEditDiff(oldText, newText);
			const doc = core.createDiffDocument({ oldText, newText, startLine: 1 });
			const rows = core.projectDiffDocument(doc, { startRow: 19_997, limit: 6 }).lines;
			const parsed = patch.parseUnifiedDiff(`@@ -20001,1 +20001,1 @@\n-${before}\n+${after}`);
			return {
				bun: "Bun" in globalThis,
				stats: core.countDiffLineStats(oldText, newText),
				range: history.hunks[0]?.range,
				history: history.lines,
				rows: rows.map(({ type, content, oldLineNo, newLineNo }) => ({
					type,
					content,
					oldLineNo,
					newLineNo,
				})),
				words: rows.slice(3, 5).map((line) => line.wordChanges),
				patchWords: parsed.lines.map((line) => line.wordChanges),
				unavailable: edit.buildToolEditDiff("", "x\n".repeat(10_001)).unavailable,
			};
		}, urls);
		expect(result.bun).toBe(false);
		expect(result.stats).toEqual({ added: 1, removed: 1 });
		expect(result.range).toBe("-19998,5 +19998,5");
		expect(result.history).toEqual(result.rows);
		expect(result.words).toEqual(result.patchWords);
		expect(result.words[0]?.filter((part) => part.removed).map((part) => part.value)).toEqual([
			"café_1\t",
			"一",
		]);
		expect(result.words[1]?.filter((part) => part.added).map((part) => part.value)).toEqual([
			"café_2  ",
			"二",
		]);
		expect(result.unavailable).toBe(true);
	} finally {
		await browser.close();
	}
}, 30_000);
