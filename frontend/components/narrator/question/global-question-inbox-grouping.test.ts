import { describe, expect, it } from "bun:test";
import type { HumanAttentionItem } from "@shared/human-attention";
import { loadedHumanAttentionItems } from "../../../hooks/useHumanAttention";
import { attentionProjects, projectKey } from "../../notifications/attention-round";

const question = (id: string, overrides: Partial<HumanAttentionItem> = {}): HumanAttentionItem => ({
	id: `question:${id}`,
	kind: "async_question",
	source: "question",
	requestId: id,
	toolCallId: `call-${id}`,
	toolName: "AskUserQuestion",
	narratorId: `session-${id}`,
	narratorTitle: "Planning",
	parentNarratorId: null,
	rootNarratorId: null,
	projectId: "p1",
	projectName: "Atlas",
	createdAt: "2026-01-01T00:00:00.000Z",
	blocking: false,
	canAct: true,
	summary: "Choose a color",
	...overrides,
});

describe("pending question projects", () => {
	it("groups sessions by project id, not display name, and combines unscoped rows", () => {
		const a = question("a");
		const b = question("b", { projectId: "p2" });
		const c = question("c");
		const d = question("d", { projectName: null });
		const e = question("e", { projectId: null });
		expect(attentionProjects([a, b, c, d, e], "all", "", "Other")).toEqual([
			{ key: "p1", name: "Atlas", items: [a, c] },
			{ key: "p2", name: "Atlas", items: [b] },
			{ key: "", name: "Other", items: [d, e] },
		]);
	});

	it("searches visible labels but never a hidden session or its project", () => {
		const visible = question("a");
		const hidden = question("b", {
			kind: "outline_decision",
			source: "outline",
			outline: {
				what: "questions",
				spaceId: null,
				pageId: null,
				blockId: null,
				pendingId: null,
				count: 1,
				sessionHidden: true,
			},
		});
		const search = (term: string) =>
			attentionProjects([visible, hidden], "questions", term, "Other");
		expect(projectKey(hidden)).toBe("");
		for (const term of ["  ATLAS ", "planning"]) {
			expect(search(term)).toEqual([{ key: "p1", name: "Atlas", items: [visible] }]);
		}
		expect(search("other")).toEqual([{ key: "", name: "Other", items: [hidden] }]);
		expect(search("COLOR").flatMap((project) => project.items)).toEqual([visible, hidden]);
	});

	it("keeps the project filter distinct from the status and hides unscoped owners", () => {
		const readOnly = question("r", { canAct: false, blocking: true });
		const input = question("i");
		const unscoped = question("u", { projectId: null, projectName: null });
		const rows = [readOnly, input, unscoped];
		expect(attentionProjects(rows, "all", "", "Other", "p1")[0].items).toEqual([input, readOnly]);
		expect(attentionProjects(rows, "readOnly", "", "Other", "p1")[0].items).toEqual([readOnly]);
		expect(attentionProjects(rows, "questions", "", "Other", "p1")[0].items).toEqual([input]);
		expect(attentionProjects(rows, "questions", "", "Other", "")[0].items).toEqual([unscoped]);
		expect(attentionProjects(rows, "waiting", "", "Other")).toEqual([]);
	});

	it("uses the last copy across pages, then orders by blocking, oldest first and id", () => {
		const a = question("a", { blocking: true, createdAt: "2026-03-01T00:00:00.000Z" });
		const b = question("b", { createdAt: "2026-02-01T00:00:00.000Z" });
		const c = question("c");
		const d = question("d");
		const items = loadedHumanAttentionItems([
			{ items: [b, d, question("a", { projectId: "stale" })], nextCursor: "next" },
			{ items: [c, a], nextCursor: null },
		]);
		expect(attentionProjects(items, "all", "", "Other")).toEqual([
			{ key: "p1", name: "Atlas", items: [a, c, d, b] },
		]);
	});
});
