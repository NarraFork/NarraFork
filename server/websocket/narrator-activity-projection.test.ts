import { expect, test } from "bun:test";
import { projectNarratorActivityEvent } from "./narrator-activity-projection";
import type { NarratorServerMessage } from "./narrator-ws-types";

test("an activity subscription hears that settings or tasks changed, and never the transcript", () => {
	for (const message of [
		{ type: "outline_tasks_changed", narratorId: "a" },
		{ type: "permission_mode_changed", narratorId: "a", permissionMode: "plan" },
		{ type: "model_settings_changed", narratorId: "a", status: "updated", applyAt: "next_request" },
	] satisfies NarratorServerMessage[])
		expect(projectNarratorActivityEvent(message)).toEqual(message);
	const delta = { type: "text_delta", narratorId: "a", text: "secret" };
	expect(projectNarratorActivityEvent(delta as unknown as NarratorServerMessage)).toBeNull();
});
