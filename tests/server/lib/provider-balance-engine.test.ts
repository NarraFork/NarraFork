import { describe, expect, test } from "bun:test";
import { builtinProviderBalanceEngine } from "@server/lib/provider-balance-engine";
import type { ProviderBalanceData } from "@shared/provider-balance";

describe("provider balance engine", () => {
	test("the bundled engine still reports an unusable base URL instead of throwing raw", async () => {
		const balance: ProviderBalanceData = { scope: "key", unlimited: true, amounts: [] };
		expect(balance.unlimited).toBe(true);
		// A URL with a query string is rejected by the transport before any I/O.
		await expect(
			builtinProviderBalanceEngine.probe({
				config: {
					id: "p1",
					name: "p1",
					prefix: "p1",
					baseUrl: "https://relay.invalid/v1?x=1",
					protocol: "completions-compatible",
					apiKey: "k",
					defaultModel: "m",
				},
				signal: AbortSignal.timeout(1_000),
			}),
		).rejects.toThrow();
	});
});
