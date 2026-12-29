import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import {
	__resetProviderAddressesForTests,
	ADDRESS_KEEP_MS,
	fetchWithBackupAddresses,
} from "../backup-address";

type Answer = (path: string) => Response;
const servers: ReturnType<typeof Bun.serve>[] = [];
function serve(answer: Answer, port = 0) {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port,
		fetch: (request) => answer(new URL(request.url).pathname),
	});
	servers.push(server);
	return { server, url: `http://127.0.0.1:${server.port}/v1` };
}
/** An address nothing listens on. */
function closed(): string {
	const { server, url } = serve(() => new Response());
	server.stop(true);
	return url;
}

const sent: string[] = [];
async function ask(config: { baseUrl: string; backupBaseUrls?: string[] }, init?: RequestInit) {
	sent.length = 0;
	const response = await fetchWithBackupAddresses(
		config,
		`${config.baseUrl}/messages?beta=true`,
		{ method: "POST", body: "{}", ...init },
		(target, options) => {
			sent.push(String(target));
			return fetch(target, options);
		},
	);
	return response.text();
}

beforeEach(() => __resetProviderAddressesForTests());
afterEach(() => {
	setSystemTime();
	for (const server of servers.splice(0)) server.stop(true);
});

test("an unreachable main address is passed over without sending the request to it", async () => {
	const backup = serve((path) => new Response(`backup ${path}`));
	const config = { baseUrl: closed(), backupBaseUrls: [backup.url] };
	expect(await ask(config)).toBe("backup /v1/messages");
	expect(sent).toEqual([`${backup.url}/messages?beta=true`]);
});

test("the backup is kept for a while, then the main address is tried again", async () => {
	const main = serve(() => new Response("main"));
	const { port } = main.server;
	main.server.stop(true);
	const backup = serve(() => new Response("backup"));
	const config = { baseUrl: main.url, backupBaseUrls: [backup.url] };
	expect(await ask(config)).toBe("backup");
	serve(() => new Response("main again"), port);
	expect(await ask(config)).toBe("backup");
	setSystemTime(Date.now() + ADDRESS_KEEP_MS + 1);
	expect(await ask(config)).toBe("main again");
});

test("a gateway that lost its server moves on; an answer of the service does not", async () => {
	let status = 502;
	const main = serve(() => new Response("main", { status }));
	const backup = serve(() => new Response("backup"));
	const config = { baseUrl: main.url, backupBaseUrls: [backup.url] };
	expect(await ask(config)).toBe("backup");
	__resetProviderAddressesForTests();
	for (status of [401, 429, 500, 503]) {
		expect(await ask(config)).toBe("main");
		expect(sent).toHaveLength(1);
	}
});

test("when no address works, the last failure is reported as it is", async () => {
	const last = closed();
	await expect(ask({ baseUrl: closed(), backupBaseUrls: [last] })).rejects.toThrow();
	expect(sent).toEqual([`${last}/messages?beta=true`]);
});

test("stopping a request does not send it to another address", async () => {
	const main = serve(() => new Response("main"));
	const backup = serve(() => new Response("backup"));
	const signal = AbortSignal.abort();
	await expect(
		ask({ baseUrl: main.url, backupBaseUrls: [backup.url] }, { signal }),
	).rejects.toThrow();
	expect(sent.filter((url) => url.startsWith(backup.url))).toEqual([]);
});

test("without backup addresses the request goes straight through", async () => {
	const main = serve(() => new Response("main", { status: 502 }));
	expect(await ask({ baseUrl: main.url })).toBe("main");
	expect(sent).toHaveLength(1);
});
