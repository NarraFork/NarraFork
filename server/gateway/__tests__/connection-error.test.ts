import { expect, test } from "bun:test";
import { describeConnectionError } from "../connection-error";

test("connection errors keep the cause and drop configured values", () => {
	const config = {
		platform: "slack",
		enabled: true,
		botToken: "xoxb-1234567890",
		appToken: "xapp-1234567890",
		proxy: { mode: "custom", url: "http://user:pass@proxy.example:3128" },
	} as const;
	expect(describeConnectionError("An API error occurred: invalid_auth", config)).toBe(
		"An API error occurred: invalid_auth",
	);
	expect(
		describeConnectionError(
			"xapp-1234567890 failed via http://user:pass@proxy.example:3128\n  at connect",
			config,
		),
	).toBe("*** failed via *** at connect");
	expect(describeConnectionError("connect https://slack.com/api/x?token=abc", config)).toBe(
		"connect https://slack.com",
	);
	expect(describeConnectionError("x".repeat(500), config)).toHaveLength(201);
	expect(describeConnectionError(undefined, config)).toBeUndefined();
});
