import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { once } from "node:events";
import { constants, createSecureServer } from "node:http2";
import { createServer as createHttpsServer } from "node:https";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import { generate } from "selfsigned";
import { outboundFetch } from "../outbound-fetch";

const host = "127.0.0.1";
const sockets = new Set<Socket>();
const servers: Server[] = [];
const wire: string[] = [];
const previousFlag = process.env.NARRAFORK_OUTBOUND_HTTP2;
let dual: string;
let h1: string;
let noAlpn: ReturnType<typeof Bun.serve>;
let tls: { ca: string };

function own(socket: Socket) {
	sockets.add(socket);
	socket.on("error", () => {});
	socket.once("close", () => sockets.delete(socket));
	return socket;
}

async function listen(server: Server, scheme = "https") {
	servers.push(server);
	server.on("connection", own);
	server.listen(0, host);
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected TCP listener");
	return `${scheme}://${host}:${address.port}`;
}

function init(redirect?: RequestRedirect): BunFetchRequestInit {
	return { tls, signal: AbortSignal.timeout(2500), ...(redirect && { redirect }) };
}

beforeAll(async () => {
	process.env.NARRAFORK_OUTBOUND_HTTP2 = "1";
	const { cert, private: key } = await generate([{ name: "commonName", value: "localhost" }], {
		keySize: 2048,
		algorithm: "sha256",
		extensions: [{ name: "subjectAltName", altNames: [{ type: 7, ip: host }] }],
	});
	tls = { ca: cert };
	noAlpn = Bun.serve({
		hostname: host,
		port: 0,
		tls: { cert, key },
		fetch() {
			wire.push("no ALPN");
			return new Response("legacy");
		},
	});
	dual = await listen(
		createSecureServer({ cert, key, allowHTTP1: true }, (req, res) => {
			const alpn = (req.socket as TLSSocket).alpnProtocol;
			req.stream?.on("error", () => {});
			req.on("error", () => {});
			res.on("error", () => {});
			let bytes = 0;
			req.on("data", (chunk) => {
				bytes += chunk.length;
			});
			req.on("end", () => {
				wire.push(`${req.method} ${req.url} ${req.httpVersion}/${alpn} ${bytes}`);
				if (req.stream && req.url === "/required") {
					req.stream.close(constants.NGHTTP2_HTTP_1_1_REQUIRED);
				} else if (req.stream && req.url === "/cancel") {
					req.stream.close(constants.NGHTTP2_CANCEL);
				} else if (req.url === "/redirect") {
					res.writeHead(302, { location: `${h1}/destination` });
					res.end();
				} else if (req.url === "/events") {
					res.writeHead(200, { "Content-Type": "text/event-stream" });
					res.write("data: hello\n\n");
				} else {
					res.end("ok");
				}
			});
		}),
	);
	h1 = await listen(
		createHttpsServer({ cert, key }, (req, res) => {
			wire.push(
				`${req.method} ${req.url} ${req.httpVersion}/${(req.socket as TLSSocket).alpnProtocol}`,
			);
			res.end("one");
		}),
	);
});

afterAll(() => {
	if (previousFlag === undefined) delete process.env.NARRAFORK_OUTBOUND_HTTP2;
	else process.env.NARRAFORK_OUTBOUND_HTTP2 = previousFlag;
	for (const server of servers) server.close();
	for (const socket of sockets) socket.destroy();
	return noAlpn?.stop(true);
});

test("bodyless HTTPS reads prefer H2 on the wire; H1-only TLS receives one request", async () => {
	const start = wire.length;
	expect(await (await outboundFetch(new URL(`${dual}/read`), init("manual"))).text()).toBe("ok");
	const head = new Request(`${dual}/head`, { method: "HEAD", redirect: "error" });
	expect((await outboundFetch(head, init())).status).toBe(200);
	const target = new URL(`${h1}/one`);
	const request = outboundFetch(target, init("error"));
	target.pathname = "/changed";
	expect(await (await request).text()).toBe("one");
	expect(await (await outboundFetch(noAlpn.url, init("manual"))).text()).toBe("legacy");
	expect(wire.slice(start)).toEqual([
		"GET /read 2.0/h2 0",
		"HEAD /head 2.0/h2 0",
		"GET /one 1.1/http/1.1",
		"no ALPN",
	]);
});

test("a second origin requiring H1 cannot cause an unauthorised replay of the 302 issuer", async () => {
	const url = `${dual}/redirect`;
	const manual = new Request(url, { redirect: "manual" });
	for (const [input, options] of [
		[url, init()],
		[manual, init("follow")],
	] as const) {
		const start = wire.length;
		const response = await outboundFetch(input, options);
		expect(await response.text()).toBe("one");
		expect(response.url).toBe(`${h1}/destination`);
		expect(response.redirected).toBe(true);
		expect(wire.slice(start)).toEqual([
			expect.stringMatching(/^GET \/redirect /),
			"GET /destination 1.1/http/1.1",
		]);
	}
});

test("Request.redirect and init overrides keep manual/error reads single-hop on H2", async () => {
	const url = `${dual}/redirect`;
	const start = wire.length;
	const manual = new Request(url, { redirect: "manual" });
	const response = await outboundFetch(manual, init());
	expect(response.status).toBe(302);
	expect(response.redirected).toBe(false);
	await response.body?.cancel();
	await expect(outboundFetch(new Request(url), init("error"))).rejects.toMatchObject({
		code: "UnexpectedRedirect",
	});
	expect(wire.slice(start)).toEqual(["GET /redirect 2.0/h2 0", "GET /redirect 2.0/h2 0"]);
});

test("TLS validation still rejects an untrusted H1-only server before any request", async () => {
	const start = wire.length;
	await expect(
		outboundFetch(`${h1}/untrusted`, { signal: AbortSignal.timeout(2500), redirect: "error" }),
	).rejects.toMatchObject({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
	expect(wire.slice(start)).toEqual([]);
});

test("a replayable GET can downgrade after HTTP_1_1_REQUIRED, a generic reset is not proof", async () => {
	const start = wire.length;
	const response = await outboundFetch(`${dual}/required`, init(), {
		retryPolicy: "idempotent-only",
	});
	expect(await response.text()).toBe("ok");
	await expect(outboundFetch(`${dual}/cancel`, init("manual"))).rejects.toMatchObject({
		code: "HTTP2StreamReset",
	});
	expect(wire.slice(start)).toEqual([
		"GET /required 2.0/h2 0",
		"GET /required 1.1/http/1.1 0",
		"GET /cancel 2.0/h2 0",
	]);
});

test("single-attempt reads, model POSTs and stream uploads stay on H1", async () => {
	const start = wire.length;
	await (await outboundFetch(`${dual}/required`, init("manual"), { retryPolicy: "never" })).text();
	const post = new Request(`${dual}/required`, { method: "POST", body: "test-body" });
	await (await outboundFetch(post, init(), { retryPolicy: "idempotent-only" })).text();
	const body = new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode("upload"));
			controller.close();
		},
	});
	await (
		await outboundFetch(
			`${dual}/required`,
			{ ...init(), method: "PUT", body },
			{ retryPolicy: "always" },
		)
	).text();
	expect(wire.slice(start)).toEqual([
		"GET /required 1.1/http/1.1 0",
		"POST /required 1.1/http/1.1 9",
		"PUT /required 1.1/http/1.1 6",
	]);
});

test("H2 SSE remains cancellable after headers and first data, with no replay", async () => {
	const start = wire.length;
	const controller = new AbortController();
	const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(2500)]);
	const response = await outboundFetch(
		`${dual}/events`,
		{ ...init(), signal },
		{ retryPolicy: "idempotent-only" },
	);
	const reader = response.body!.getReader();
	expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: hello\n\n");
	controller.abort();
	await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });
	expect(await (await outboundFetch(`${dual}/after`, init("manual"))).text()).toBe("ok");
	expect(wire.slice(start)).toEqual(["GET /events 2.0/h2 0", "GET /after 2.0/h2 0"]);
});

test("an explicit CONNECT proxy carries H1 even when the TLS origin supports H2", async () => {
	const start = wire.length;
	const target = new URL(dual);
	const proxyUrl = await listen(
		createServer((client) => {
			client.once("data", (chunk) => {
				const request = chunk.toString().split("\r\n")[0];
				wire.push(request);
				if (request !== `CONNECT ${target.host} HTTP/1.1`) return client.destroy();
				const peer = own(
					createConnection(Number(target.port), host, () => {
						client.write("HTTP/1.1 200 Connection established\r\n\r\n");
						client.pipe(peer).pipe(client);
					}),
				);
			});
		}),
		"http",
	);
	// The real server blanks these at startup after capturing its proxy policy.
	const noProxy = { no_proxy: process.env.no_proxy, NO_PROXY: process.env.NO_PROXY };
	try {
		process.env.no_proxy = process.env.NO_PROXY = "";
		const response = await outboundFetch(`${dual}/proxy`, init("manual"), { proxyUrl });
		expect(await response.text()).toBe("ok");
		expect(wire.slice(start)).toEqual([
			`CONNECT ${target.host} HTTP/1.1`,
			"GET /proxy 1.1/http/1.1 0",
		]);
	} finally {
		for (const [key, value] of Object.entries(noProxy)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test("rollback pins H1 while explicit protocol pins are preserved", async () => {
	const start = wire.length;
	process.env.NARRAFORK_OUTBOUND_HTTP2 = "0";
	try {
		await (await outboundFetch(`${dual}/rollback`, init("manual"))).text();
		await (await outboundFetch(`${dual}/pinned`, { ...init(), protocol: "h2" })).text();
	} finally {
		process.env.NARRAFORK_OUTBOUND_HTTP2 = "1";
	}
	await (await outboundFetch(`${dual}/pinned`, { ...init("manual"), protocol: "h1" })).text();
	expect(wire.slice(start)).toEqual([
		"GET /rollback 1.1/http/1.1 0",
		"GET /pinned 2.0/h2 0",
		"GET /pinned 1.1/http/1.1 0",
	]);
});

test("a transport retry cannot start a second protocol retry budget", async () => {
	const reset = Object.assign(new TypeError("connection lost"), { code: "ECONNRESET" });
	const failure = Object.assign(new TypeError("no ALPN"), { code: "HTTP2Unsupported" });
	const spy = spyOn(globalThis, "fetch").mockRejectedValueOnce(reset).mockRejectedValue(failure);
	try {
		await expect(outboundFetch(dual, init(), { retryPolicy: "idempotent-only" })).rejects.toBe(
			failure,
		);
		expect(spy).toHaveBeenCalledTimes(2);
	} finally {
		spy.mockRestore();
	}
});

test("no protocol retry on bare EPROTO, abort, certificate errors or ambiguous disconnect", async () => {
	const spy = spyOn(globalThis, "fetch");
	try {
		for (const code of ["EPROTO", "ECONNRESET", "CERT_HAS_EXPIRED", "HTTP2StreamReset"]) {
			const error = Object.assign(new TypeError("transport failed"), { code });
			spy.mockRejectedValue(error);
			await expect(outboundFetch(dual, init("manual"))).rejects.toBe(error);
			expect(spy).toHaveBeenCalledTimes(1);
			spy.mockClear();
		}
		const controller = new AbortController();
		const error = Object.assign(new TypeError("no ALPN"), { code: "HTTP2Unsupported" });
		spy.mockRejectedValue(error);
		const request = outboundFetch(dual, { redirect: "manual", signal: controller.signal });
		controller.abort();
		await expect(request).rejects.toBe(error);
		expect(spy).toHaveBeenCalledTimes(1);
	} finally {
		spy.mockRestore();
	}
});
