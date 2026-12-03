import { describe, expect, mock, test } from "bun:test";

const realWs = await import("../../../websocket/narrator-ws");
const toAll: Record<string, unknown>[] = [];
const toAdmins: Record<string, unknown>[] = [];
mock.module("../../../websocket/narrator-ws", () => ({
	...realWs,
	broadcastToAll: (message: Record<string, unknown>) => toAll.push(message),
	broadcastToAdmins: (message: Record<string, unknown>) => toAdmins.push(message),
}));

const { reportSummaryModelFailure } = await import("../index");

async function flushBroadcast(): Promise<void> {
	for (let i = 0; i < 10 && toAdmins.length + toAll.length === 0; i++) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe("summary-model failure broadcasts", () => {
	test("raw provider errors reach admin connections only", async () => {
		const error = new Error('400 Bad Request: {"input":"private conversation text"}');
		reportSummaryModelFailure("openai:gpt-test", error);
		await flushBroadcast();
		expect(toAll).toEqual([]);
		expect(toAdmins).toEqual([
			{ type: "summary_model_error", model: "openai:gpt-test", error: error.message },
		]);
	});

	test("unavailable summary models are reported to admin connections only", async () => {
		toAdmins.length = 0;
		const error = Object.assign(new Error("No default model is configured."), {
			name: "DefaultModelNotConfiguredError",
		});
		reportSummaryModelFailure("", error);
		await flushBroadcast();
		expect(toAll).toEqual([]);
		expect(toAdmins.map((message) => message.type)).toEqual(["summary_model_unavailable"]);
	});
});
