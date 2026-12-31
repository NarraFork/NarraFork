import { expect, test } from "bun:test";
import { channel } from "node:diagnostics_channel";
import { OpenAIProvider } from "../openai-provider";
import { RequestUploadTiming, withHttpUploadTiming } from "../request-upload";

test("native model POST finishes upload before response headers, without altering the body", async () => {
	const uploadTiming = new RequestUploadTiming();
	let beforeResponse: number | undefined;
	let received = "";
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			received = await request.text();
			// Keep the response pending while Bun delivers the send events to the JS thread.
			await Bun.sleep(60);
			beforeResponse = uploadTiming.ms;
			return new Response('data: {"type":"response.completed","response":{"output":[]}}\n\n', {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	try {
		const provider = new OpenAIProvider({
			id: "upload",
			name: "upload",
			prefix: "upload",
			apiKey: "test",
			baseUrl: `http://127.0.0.1:${server.port}/v1`,
			defaultModel: "test",
			apiMode: "responses",
		});
		for await (const _event of provider.chat({
			conversationId: "test-upload",
			content: "upload probe",
			model: "upload:test",
			cwd: process.cwd(),
			history: [],
			tools: [],
			toolResults: [],
			uploadTiming,
			signal: AbortSignal.timeout(2500),
		})) {
			/* drain */
		}
		expect(received).toContain("upload probe");
		expect(beforeResponse).toBeGreaterThanOrEqual(0);
		expect(uploadTiming.ms).toBe(beforeResponse);
	} finally {
		await server.stop(true);
	}
});

test("interleaved sends match by request identity; unmatched or missing signals stay unknown", async () => {
	const start = channel("undici:client:sendHeaders");
	const end = channel("undici:request:bodySent");
	const a = new RequestUploadTiming();
	const b = new RequestUploadTiming();
	const first = { request: {} };
	const second = { request: {} };
	await withHttpUploadTiming(a, async () => {
		start.publish(first);
		return withHttpUploadTiming(b, async () => {
			start.publish(second);
			end.publish({ request: {} });
			end.publish(first);
			return new Response();
		});
	});
	expect(a.ms).toBeGreaterThanOrEqual(0);
	expect(b.ms).toBeUndefined();
	b.freeze();
	end.publish(second);
	expect(b.ms).toBeUndefined();
});
