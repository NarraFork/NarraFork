import { afterAll, afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import * as configModule from "../config";
import { gateway } from "../gateway";
import type {
	GatewayConfig,
	GatewayPlatform,
	InboundMessage,
	PlatformAdapter,
	PlatformConfigUnion,
} from "../types";

/** One platform connection per adapter; what the gateway does with it is recorded. */
class FakeAdapter implements PlatformAdapter {
	readonly maxMessageLength = 1000;
	readonly supportsEdit = false;
	lastError?: string;
	connects = 0;
	disconnects = 0;
	private handler: ((msg: InboundMessage) => void | Promise<void>) | null = null;

	constructor(
		readonly platform: GatewayPlatform,
		private readonly result: { ok: boolean; error?: string },
	) {}

	async connect() {
		this.connects++;
		this.lastError = this.result.error;
		return this.result.ok;
	}
	async disconnect() {
		this.disconnects++;
	}
	async send() {}
	async sendAndGetId() {
		return { success: true };
	}
	async editMessage() {
		return { success: true };
	}
	async sendTyping() {}
	onMessage(handler: (msg: InboundMessage) => void | Promise<void>) {
		this.handler = handler;
	}
	async receive(text = "hello") {
		await this.handler?.({
			platform: this.platform,
			chatId: "chat",
			userId: "sender",
			username: "sender",
			text,
		});
	}
}

interface GatewayTestAccess {
	createAdapter(config: PlatformConfigUnion): Promise<PlatformAdapter | null>;
	forwardToNarrator(msg: InboundMessage): Promise<void>;
}
const internals = gateway as unknown as GatewayTestAccess;

const TOKEN = "123456:abcdefghijklmnop";
const telegram = { platform: "telegram", enabled: true, token: TOKEN } as const;
const discord = { platform: "discord", enabled: true, token: "discord-token" } as const;

let config: GatewayConfig;
let created: FakeAdapter[];
let forwarded: string[];
let results: Partial<Record<GatewayPlatform, { ok: boolean; error?: string }>>;

const loadConfig = spyOn(configModule, "loadGatewayConfig").mockImplementation(async () =>
	structuredClone(config),
);
const createAdapter = spyOn(internals, "createAdapter").mockImplementation(async (platform) => {
	const adapter = new FakeAdapter(platform.platform, results[platform.platform] ?? { ok: true });
	created.push(adapter);
	return adapter;
});
const forward = spyOn(internals, "forwardToNarrator").mockImplementation(async (msg) => {
	forwarded.push(msg.text);
});

const live = () => created.filter((adapter) => adapter.connects > adapter.disconnects);

beforeEach(() => {
	config = { enabled: true, rateLimitPerMinute: 20, streaming: true, platforms: [telegram] };
	created = [];
	forwarded = [];
	results = {};
});
afterEach(() => gateway.stop());
afterAll(() => {
	loadConfig.mockRestore();
	createAdapter.mockRestore();
	forward.mockRestore();
});

test("the first enable connects each platform once", async () => {
	config.enabled = false;
	await gateway.start();
	expect(gateway.getStatus()).toEqual({ started: false, platforms: [] });

	config.enabled = true;
	config.platforms = [telegram, discord];
	const status = await gateway.reload(["telegram"]);

	expect(created.map((adapter) => adapter.platform).sort()).toEqual(["discord", "telegram"]);
	expect(created.every((adapter) => adapter.connects === 1)).toBe(true);
	expect(status).toEqual({
		started: true,
		platforms: [
			{ platform: "telegram", connected: true },
			{ platform: "discord", connected: true },
		],
	});
});

test("adding the first platform to a running installation connects it once", async () => {
	config.platforms = [];
	await gateway.start();
	expect(gateway.getStatus().started).toBe(false);

	config.platforms = [discord];
	await gateway.reload(["discord"]);
	expect(created).toHaveLength(1);
	expect(live()).toHaveLength(1);
});

test("turning the switch off stops every platform, whatever the request lists", async () => {
	config.platforms = [telegram, discord];
	await gateway.start();

	config.enabled = false;
	config.platforms = [{ ...telegram, token: "changed" }, discord];
	const status = await gateway.reload(["telegram"]);

	expect(created).toHaveLength(2);
	expect(live()).toHaveLength(0);
	expect(status).toEqual({ started: false, platforms: [] });
});

test("only changed platforms reconnect, including ones the request does not list", async () => {
	config.platforms = [telegram, discord];
	await gateway.start();

	config.platforms = [telegram, { ...discord, token: "rotated" }];
	await gateway.reload(["discord"]);
	expect(created.map((adapter) => adapter.platform)).toEqual(["telegram", "discord", "discord"]);

	config.platforms = [discord];
	await gateway.reload(["discord"]);
	expect(live().map((adapter) => adapter.platform)).toEqual(["discord"]);
});

test("a changed rate limit applies, and 0 removes the limit", async () => {
	config.rateLimitPerMinute = 1;
	await gateway.start();
	await created[0].receive("one");
	await created[0].receive("two");
	expect(forwarded).toEqual(["one"]);

	// A platform change in the same save must not hide the change of a global option.
	config.rateLimitPerMinute = 0;
	config.platforms = [{ ...telegram, token: "rotated" }];
	await gateway.reload(["telegram"]);
	forwarded = [];
	for (const text of ["one", "two", "three"]) await live()[0].receive(text);
	expect(forwarded).toEqual(["one", "two", "three"]);
});

test("messages from a replaced connection are dropped", async () => {
	await gateway.start();
	await gateway.reload(["telegram"]);
	expect(created).toHaveLength(2);
	await created[0].receive("late");
	await created[1].receive("current");
	expect(forwarded).toEqual(["current"]);
});

test("a failed connection is closed and reported without its credentials", async () => {
	results.telegram = { ok: false, error: `GET https://api.telegram.org/bot${TOKEN}/getMe: 401` };
	config.platforms = [telegram, { ...discord, token: "" }];
	const status = await gateway.reload();

	expect(created).toHaveLength(1);
	expect(created[0].disconnects).toBe(1);
	expect(status.platforms).toEqual([
		{
			platform: "telegram",
			connected: false,
			error: "GET https://api.telegram.org 401",
		},
		{ platform: "discord", connected: false, reason: "missing_credentials" },
	]);
});

test("a failed connection is retried until it works, and stopping ends the retries", async () => {
	jest.useFakeTimers();
	try {
		results.telegram = { ok: false, error: "network is unreachable" };
		await gateway.start();
		// The first retry comes after 5 s, give or take a quarter.
		jest.advanceTimersByTime(3_000);
		expect(created).toHaveLength(1);

		results.telegram = { ok: true };
		jest.advanceTimersByTime(4_000);
		for (let i = 0; i < 20; i++) await Promise.resolve();
		expect(created).toHaveLength(2);
		expect(gateway.getStatus().platforms).toEqual([{ platform: "telegram", connected: true }]);

		results.telegram = { ok: false };
		await gateway.reload();
		await gateway.stop();
		jest.advanceTimersByTime(120_000);
		expect(created).toHaveLength(3);
		expect(live()).toHaveLength(0);
	} finally {
		jest.useRealTimers();
	}
});

test("simultaneous reloads run one after another", async () => {
	await Promise.all([gateway.start(), gateway.reload(["telegram"]), gateway.reload()]);
	expect(live()).toHaveLength(1);
	expect(gateway.getStatus().started).toBe(true);
});

test("a configuration that cannot be read leaves the running gateway alone", async () => {
	await gateway.start();
	loadConfig.mockRejectedValueOnce(new Error("database is busy"));
	await expect(gateway.reload()).rejects.toThrow("database is busy");
	expect(live()).toHaveLength(1);
	expect(gateway.getStatus().started).toBe(true);
});
