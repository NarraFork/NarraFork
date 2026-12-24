import { afterEach, expect, mock, spyOn, test } from "bun:test";

mock.module("@frontend/lib/build-target", () => ({ REMOTE_BUILD: true }));
const { api } = await import("@frontend/lib/api");
const { checkQuestionResult } = await import("./question-receipt");

const target = {
	source: "permission",
	narratorId: "n1",
	requestId: "gate",
	toolCallId: "call",
} as const;
const answer = { kind: "answer", answers: { q1: "yes" } } as const;
afterEach(() => mock.restore());

test("a lost receipt of a blocking question is checked through a read that remote access serves", async () => {
	const detail = spyOn(api, "getHumanAttentionDetail").mockRejectedValue(new Error("not served"));
	const waiting = (rows: unknown[]) =>
		spyOn(api, "getPendingPermissions").mockResolvedValue(
			rows as Awaited<ReturnType<typeof api.getPendingPermissions>>,
		);
	const read = waiting([{ id: "gate", toolName: "AskUserQuestion" }]);
	// Still waiting: the answer did not arrive, so its options must unlock.
	expect(await checkQuestionResult(target, answer, "alice")).toBe("failed");
	expect(read).toHaveBeenCalledWith("n1");
	waiting([{ id: "other", toolName: "AskUserQuestion" }]);
	expect(await checkQuestionResult(target, answer, "alice")).toBe("revoked");
	// A reflection hides its own gate while it runs.
	expect(await checkQuestionResult(target, { kind: "reflect" }, "alice")).toBe("unknown");
	spyOn(api, "getPendingPermissions").mockRejectedValue(new Error("offline"));
	expect(await checkQuestionResult(target, answer, "alice")).toBe("unknown");
	expect(detail).not.toHaveBeenCalled();
});
