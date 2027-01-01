import { expect, test } from "bun:test";
import { channel } from "node:diagnostics_channel";
import { startEventLoopMonitor } from "../../event-loop-monitor";
import { hotTimerClear } from "../../hot-safe";
import { OpenAIProvider } from "../openai-provider";
import { RequestUploadTiming, withHttpUploadTiming } from "../request-upload";

const gatewayHeader = "X-NarraFork-Request-Receive-Ms";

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
				headers: { "content-type": "text/event-stream", [gatewayHeader]: "17" },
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
		expect(uploadTiming.gatewayReceiveMs).toBe(17);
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

test("measures only completed local writes, not the wait for response headers", async () => {
	const timing = new RequestUploadTiming();
	const message = { request: {} };
	let beforeResponse: number | undefined;
	await withHttpUploadTiming(timing, async () => {
		channel("undici:client:sendHeaders").publish(message);
		await Bun.sleep(12);
		channel("undici:request:bodySent").publish(message);
		beforeResponse = timing.ms;
		await Bun.sleep(20);
		return new Response(null, { headers: { "Server-Timing": "upload;dur=23" } });
	});
	expect(beforeResponse).toBeGreaterThan(0);
	expect(timing.ms).toBe(beforeResponse);
	expect(timing.gatewayReceiveMs).toBeUndefined();
});

test("gateway-only responses accumulate independently until TTFT, including an explicit zero", async () => {
	const timing = new RequestUploadTiming();
	const send = (ms: number) =>
		withHttpUploadTiming(timing, async () => {
			await Bun.sleep(10);
			return new Response(null, { headers: { [gatewayHeader]: String(ms) } });
		});
	await send(0);
	expect(timing.gatewayReceiveMs).toBe(0);
	await send(3);
	await send(4);
	const late = send(6);
	timing.freeze();
	await late;
	expect(timing.gatewayReceiveMs).toBe(7);
	expect(timing.ms).toBeUndefined();
});

test("gateway receive time requires a single integer within this call and PostgreSQL limits", () => {
	const timing = new RequestUploadTiming();
	const record = (value: string, elapsed: number) =>
		timing.recordGatewayReceive(new Headers({ [gatewayHeader]: value }), elapsed);
	for (const value of ["", "-1", "+1", "1.5", "1e1", "0x1", "2ms", "2, 2", "11"]) {
		record(value, 10.9);
		expect(timing.gatewayReceiveMs).toBeUndefined();
	}
	const duplicate = new Headers({ [gatewayHeader]: "2" });
	duplicate.append(gatewayHeader, "3");
	timing.recordGatewayReceive(duplicate, 10);
	record("2147483648", 2_147_483_648);
	expect(timing.gatewayReceiveMs).toBeUndefined();
	record("2147483647", 2_147_483_647);
	expect(timing.gatewayReceiveMs).toBe(2_147_483_647);
	record("1", 1);
	expect(timing.gatewayReceiveMs).toBeUndefined();
});

test("a monitored stall in any send invalidates all local sends, not gateway measurements", async () => {
	const timing = new RequestUploadTiming();
	const send = (block: boolean) =>
		withHttpUploadTiming(timing, async () => {
			const message = { request: {} };
			channel("undici:client:sendHeaders").publish(message);
			if (block) Bun.sleepSync(80);
			channel("undici:request:bodySent").publish(message);
			return new Response(null, { headers: block ? { [gatewayHeader]: "12" } : {} });
		});
	await send(false);
	expect(timing.ms).toBeDefined();
	startEventLoopMonitor({ intervalMs: 10 });
	try {
		await send(true);
		await Bun.sleep(20); // allow the overdue monitor tick to run before the clean resend
		await send(false);
		expect(timing.ms).toBeUndefined();
		expect(timing.gatewayReceiveMs).toBe(12);
	} finally {
		hotTimerClear("narrafork.eventLoopMonitor.timer");
	}
});
