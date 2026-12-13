import { expect, spyOn, test } from "bun:test";
import { eventBus } from "../../lib/event-bus";
import { waitForSubagentResult } from "../agent-communication";
import { narratorService } from "../narrator-service";

// A stale call must not leave listeners behind that might relay a later session event.
test("a retired agent waiter never subscribes or looks up a child", async () => {
	const subscribe = spyOn(eventBus, "on");
	const lookup = spyOn(narratorService, "getById");
	try {
		await expect(
			waitForSubagentResult({ subagentId: "child", recipientId: "parent" }),
		).rejects.toThrow("Agent observation is no longer available");
		expect(subscribe).not.toHaveBeenCalled();
		expect(lookup).not.toHaveBeenCalled();
	} finally {
		subscribe.mockRestore();
		lookup.mockRestore();
	}
});
