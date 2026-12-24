import { afterEach, beforeEach, expect, test } from "bun:test";
import type { AgentConfig } from "../../agent/types";
import { settings } from "../../settings";
import { computerUseRefusal } from "../access";

const original = settings.agent.computerUse;
beforeEach(() => {
	settings.agent.computerUse = { enabled: true };
});
afterEach(() => {
	settings.agent.computerUse = original;
});

function run(extra: Partial<AgentConfig> = {}): AgentConfig {
	return {
		narratorId: "n",
		userId: "admin",
		getPersonalInputUserId: () => "admin",
		...extra,
	} as AgentConfig;
}

test("a run driven by the person's own message may use ComputerUse", () => {
	expect(computerUseRefusal(run())).toBeNull();
});

test.each([
	["a scheduled task", { scheduledTaskId: "t" }, "scheduled task"],
	["a bot", { bot: true }, "is a bot"],
	["a subagent", { parentNarratorId: "p" }, "is a subagent"],
	[
		"a wake by another session, a notice or IM",
		{ getPersonalInputUserId: () => undefined },
		"IM message",
	],
	["another person's message", { getPersonalInputUserId: () => "someone" }, "IM message"],
	["a restart recovery without provenance", { getPersonalInputUserId: undefined }, "restart"],
	[
		"no signed-in person",
		{ userId: null, getPersonalInputUserId: () => undefined },
		"administrator",
	],
] satisfies Array<[string, Partial<AgentConfig>, string]>)(
	"%s is refused with its reason, although the run carries an administrator's account",
	(_name, extra, reason) => {
		const refusal = computerUseRefusal(run(extra));
		expect(refusal).toContain(reason);
		expect(refusal).toContain("nothing was sent to the desktop");
	},
);

test("the administrator switch comes first and names where to turn it on", () => {
	settings.agent.computerUse = undefined;
	expect(computerUseRefusal(run())).toContain("Settings > AI Agent > Safety guards");
});
