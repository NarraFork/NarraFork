import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { generate } from "selfsigned";
import { publicListenerTransport } from "../http-listener-protocol";

test("only an explicit opt-in with a configured TLS listener enables HTTP/2", () => {
	const config = { enabled: true, certFile: "cert.pem", keyFile: "key.pem" };
	for (const flag of [undefined, "", "0", "true", " 1"]) {
		const transport = publicListenerTransport(config, flag);
		expect(transport.tls).toBeDefined();
		expect(transport.http2).toBe(false);
	}
	for (const missing of [
		undefined,
		{ ...config, enabled: false },
		{ ...config, certFile: "" },
		{ ...config, keyFile: "" },
	]) {
		expect(publicListenerTransport(missing, "1")).toEqual({ tls: undefined, http2: false });
	}
});

test("the TLS listener supports HTTP/2 SSE cancellation alongside HTTP/1.1 and WebSockets", async () => {
	const hostname = "127.0.0.1";
	const { cert, private: key } = await generate([{ name: "commonName", value: "localhost" }], {
		keyType: "ec",
		extensions: [{ name: "subjectAltName", altNames: [{ type: 7, ip: hostname }] }],
	});
	const dir = await mkdtemp(join(tmpdir(), "narrafork-http2-"));
	const certFile = join(dir, "cert.pem");
	const keyFile = join(dir, "key.pem");
	const cancelled = Promise.withResolvers<void>();
	const aborted = Promise.withResolvers<void>();
	const app = new Hono();
	app.get("/events", (c) =>
		streamSSE(c, async (stream) => {
			c.req.raw.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
			stream.onAbort(() => cancelled.resolve());
			await stream.writeSSE({ data: "first" });
			await cancelled.promise;
		}),
	);
	app.get("/ping", (c) => c.text("pong"));

	let server: Bun.Server<undefined> | undefined;
	let socket: WebSocket | undefined;
	const controller = new AbortController();
	const deadline = AbortSignal.timeout(3000);
	try {
		await writeFile(certFile, cert);
		await writeFile(keyFile, key, { mode: 0o600 });
		server = Bun.serve<undefined>({
			hostname,
			port: 0,
			...publicListenerTransport({ enabled: true, certFile, keyFile }, "1"),
			fetch(request, listener) {
				if (new URL(request.url).pathname === "/ws" && listener.upgrade(request)) return;
				return app.fetch(request);
			},
			websocket: {
				open(ws) {
					ws.send("ready");
				},
				message() {},
			},
		});
		const base = server.url;
		const tls = { ca: cert };
		// A pinned fetch fails if ALPN doesn't select h2. Never disable certificate checks.
		const sse = await fetch(new URL("/events", base), {
			protocol: "http2",
			tls,
			proxy: false,
			signal: AbortSignal.any([controller.signal, deadline]),
		});
		const first = await sse.body!.getReader().read();
		expect(new TextDecoder().decode(first.value)).toBe("data: first\n\n");
		const timeout = new Promise<never>((_, reject) => {
			deadline.addEventListener("abort", () => reject(deadline.reason), { once: true });
		});
		controller.abort();
		await Promise.race([Promise.all([aborted.promise, cancelled.promise]), timeout]);
		for (const protocol of ["http2", "http1.1"] as const) {
			const response = await fetch(new URL("/ping", base), {
				protocol,
				tls,
				proxy: false,
				signal: deadline,
			});
			expect(await response.text()).toBe("pong");
		}
		// The DOM WebSocket overload does not include Bun's CA option.
		const Socket = WebSocket as typeof WebSocket &
			(new (
				url: string,
				options: Bun.WebSocketOptions,
			) => WebSocket);
		const ws = new Socket(`wss://${base.host}/ws`, { tls });
		socket = ws;
		const ready = new Promise<string>((resolve, reject) => {
			ws.onmessage = (event) => resolve(event.data);
			ws.onerror = () => reject(new Error("TLS WebSocket upgrade failed"));
		});
		expect(await Promise.race([ready, timeout])).toBe("ready");
	} finally {
		controller.abort();
		socket?.close();
		void server?.stop(true);
		await rm(dir, { recursive: true, force: true });
	}
});
