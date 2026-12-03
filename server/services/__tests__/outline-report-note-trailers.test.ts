/**
 * The Agent card reads a delegated result's outline note from the text when the call carries no
 * metadata. Historical results may have a file-change block and model/alias notices after the
 * report. Keep fixtures for that persisted format independent of the current launch receipt.
 */
import { describe, expect, test } from "bun:test";
import { readOutlineReportNote, readSubagentDelegation } from "@shared/outline-report-note";
import { formatSubagentModelFallbackNote } from "../subagent-model";

const NOTE = [
	'<outline_report task="Kx81mPqa/Ab3dEf9Q" report="Kx81mPqa/Rp1Rp1Rp" generation="1" status="late" reason="taken_over">',
	"Late result: since this agent was sent, the task was taken over by someone (claim generation 2).",
	"</outline_report>",
].join("\n");
const FILES = "\n\n<subagent_file_changes>\n- src/auth.ts +12 -3\n</subagent_file_changes>";

describe("historical trailers on delegated results", () => {
	test("the note is still read, so the card still marks the result late", () => {
		const fallback = formatSubagentModelFallbackNote({
			source: "pool-fallback",
			parentModel: "provider/large-model",
			poolKey: "general",
			model: "provider/small-model",
		});
		expect(fallback).not.toBe("");
		// Frozen examples from persisted tool results, not part of today's Agent receipt.
		const alias =
			'\n\nNote: The requested alias "fixer" was already taken. This agent was assigned "fixer-2" instead.';
		for (const suffix of ["", " Use this alias with Watch or Send to reference this agent."]) {
			const text = `Report.\n\n${NOTE}${FILES}${fallback}${alias}${suffix}`;
			expect(readOutlineReportNote(text)?.reason).toBe("taken_over");
			expect(readSubagentDelegation("Kx81mPqa/Ab3dEf9Q", text)?.late).toBe("taken_over");
		}
	});
});
