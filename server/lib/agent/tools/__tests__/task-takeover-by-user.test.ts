import { expect, test } from "bun:test";
import { agentTool } from "../task";

test("the Agent declaration rejects every retired launch mode, even when false", () => {
	const schema = agentTool.rawJsonSchema as { properties: Record<string, unknown> };
	for (const key of ["takeover_by_user", "run_in_background", "background"]) {
		expect(schema.properties).not.toHaveProperty(key);
		for (const value of [false, true]) {
			const args = { title: "Inspect", task: "inspect" };
			expect(agentTool.parameters.safeParse(args).success).toBe(true);
			expect(agentTool.parameters.safeParse({ ...args, [key]: value }).success).toBe(false);
		}
	}
});
