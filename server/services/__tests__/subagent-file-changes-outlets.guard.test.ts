/** Independent file-change attribution remains available after automatic result outlets retire. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SERVICES_DIR = join(import.meta.dir, "..");

/** Source with comment-only lines and import lines removed. */
function executableSource(fileName: string): string {
	return readFileSync(join(SERVICES_DIR, fileName), "utf-8")
		.split("\n")
		.filter((line) => {
			const trimmed = line.trim();
			if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) {
				return false;
			}
			return !trimmed.startsWith("import ");
		})
		.join("\n");
}

describe("independent subagent file-change attribution", () => {
	test("single-child summaries cannot regress to the whole-team query or load payloads", () => {
		const source = executableSource("subagent-file-changes.ts");
		const append = source.slice(source.indexOf("export async function appendSubagentFileChanges("));
		expect(append).toContain("getChildSubagentFileChanges(options)");
		expect(source).toContain("options.executionBoundary ?? null");
		expect(source).toContain("getCurrentSubagentFileChangeOptions");
		expect(source).toContain("fileChangeEffects.id");
		expect(source).not.toContain("entry.exactKeys.has(key)");
		expect(append).not.toContain("getSubagentFileChanges(");
		expect(append).not.toContain("getTeamSubagentFileChanges(");
		for (const field of [
			"inputJson",
			"outputJson",
			"contentJson",
			"input_json",
			"output_json",
			"content_json",
		])
			expect(source).not.toContain(field);
	});

	test("current attribution uses the child's persisted run segment and exact parent attempt", () => {
		const source = executableSource("subagent-file-changes.ts");
		const current = source.slice(
			source.indexOf("export async function getCurrentSubagentFileChangeOptions("),
		);
		expect(current).toContain("eq(fileChangeExecutionSegments.narratorId, narrators.id)");
		expect(current).toMatch(/'subagent-run:' \|\| \$\{narrators\.logicalRunId\}/);
		expect(current).toContain(
			"eq(narratorToolCalls.executionAttempt, parentSegment.sourceExecutionAttempt)",
		);
		expect(current).toContain("eq(narratorToolCalls.executionSegmentId, parentSegment.id)");
		expect(current).toContain("eq(narratorToolCalls.narratorId, parentSegment.narratorId)");
		expect(current).toContain("row.turnStartedAt ??");
		expect(current).toContain("uniqueReceipt ? row.segmentStartedAt : null");
	});
});
