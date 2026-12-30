import { afterEach, describe, expect, mock, test } from "bun:test";
import type { QuotaSnapshot } from "@shared/quota-snapshot";
import { clearKeyCooldown, reportKeyFault } from "../agent/pooled-provider";
import { ApiError } from "../agent/types";
import type { outboundFetch } from "../net/outbound-fetch";
import { isProviderBalanceCandidate, ProviderBalanceCache } from "../provider-balance-cache";
import { getProviderKeyStore } from "../provider-keys";
import type { CustomApiProviderConfig } from "../settings";
import { QuotaStore } from "../sourcing/quota-store";

function provider(id = "relay-test"): CustomApiProviderConfig {
	return {
		id,
		name: "Relay",
		prefix: id,
		baseUrl: "https://relay.example/v1",
		apiKey: "secret-current-key",
		protocol: "completions-compatible",
		defaultModel: "model",
	};
}
const wallet = (balance = 12) => ({ mode: "unrestricted", isValid: true, balance, unit: "USD" });
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
function fixture(store?: QuotaStore) {
	let providers = [provider()];
	let globalProxy: unknown = { mode: "direct" };
	let now = 100_000;
	let respond = async (_url: string) => Response.json(wallet());
	const fetch = mock(async (input: RequestInfo | URL) => respond(String(input)));
	const cache = new ProviderBalanceCache({
		providers: () => providers,
		globalProxy: () => globalProxy,
		fetch,
		store,
		now: () => now,
	});
	return {
		cache,
		fetch,
		setProviders: (value: CustomApiProviderConfig[]) => {
			providers = value;
		},
		setProxy: (value: unknown) => {
			globalProxy = value;
		},
		advance: (delta: number) => {
			now += delta;
		},
		respond: (value: typeof respond) => {
			respond = value;
		},
	};
}

describe("provider balance discovery lifecycle", () => {
	test("excludes disabled, empty and already dedicated balance sources", () => {
		for (const baseUrl of [
			"https://api.deepseek.com/v1",
			"https://api.kimi.com/coding/v1",
			"https://opencode.ai/zen/go/v1",
		])
			expect(isProviderBalanceCandidate({ ...provider(), baseUrl })).toBe(false);
		expect(isProviderBalanceCandidate({ ...provider(), disabled: true })).toBe(false);
		expect(isProviderBalanceCandidate({ ...provider(), apiKey: "" })).toBe(false);
		expect(isProviderBalanceCandidate(provider())).toBe(true);
	});

	test("a successful discovery is coalesced and reads use only the detected endpoint", async () => {
		const f = fixture();
		const pending = deferred<Response>();
		f.respond(() => pending.promise);
		const generation = f.cache.generations()["relay-test"];
		const first = f.cache.request("relay-test");
		expect(f.cache.request("relay-test")).toBe(first);
		expect(f.cache.read()["relay-test"]?.status).toBe("probing");
		expect(f.fetch).toHaveBeenCalledTimes(1);
		pending.resolve(Response.json(wallet(0)));
		const result = await first;
		expect(result).toMatchObject({ status: "supported", generation, adapter: "sub2api" });
		expect(result?.balance?.amounts[0]?.remaining).toBe(0);
		f.cache.read();
		f.cache.discoverPending();
		expect(f.fetch).toHaveBeenCalledTimes(1);
		f.advance(60_000);
		f.respond(async () => Response.json(wallet(-2)));
		f.cache.read();
		await f.cache.request("relay-test", "refresh");
		expect(f.fetch.mock.calls.map(([url]) => String(url))).toEqual([
			"https://relay.example/v1/usage",
			"https://relay.example/v1/usage",
		]);
		expect(f.cache.peek("relay-test")?.balance?.amounts[0]?.remaining).toBe(-2);
	});

	test("unsupported is discovered once, not on reads, and explicit probe is throttled", async () => {
		const f = fixture();
		f.respond(async () => new Response("not found", { status: 404 }));
		await f.cache.request("relay-test");
		const calls = f.fetch.mock.calls.length;
		expect(calls).toBeLessThanOrEqual(4);
		expect(f.cache.peek("relay-test")?.status).toBe("unsupported");
		f.advance(3_600_000);
		for (let i = 0; i < 5; i++) {
			f.cache.read();
			f.cache.discoverPending();
		}
		expect(f.fetch).toHaveBeenCalledTimes(calls);
		f.respond(async () => Response.json(wallet()));
		await f.cache.request("relay-test");
		expect(f.cache.peek("relay-test")?.status).toBe("supported");
		await f.cache.request("relay-test");
		expect(f.fetch).toHaveBeenCalledTimes(calls + 1);
	});

	test("subscription metadata stays with its generation, not a new key or wallet mode", async () => {
		const f = fixture();
		f.respond(async () =>
			Response.json({
				mode: "unrestricted",
				isValid: true,
				unit: "USD",
				planName: "Pro subscription",
				subscription: {
					weekly_limit_usd: 50,
					weekly_usage_usd: 4,
					weekly_window_start: "2026-10-19T00:00:00Z",
					expires_at: "2026-11-19T00:00:00Z",
				},
			}),
		);
		await f.cache.request("relay-test");
		const first = f.cache.peek("relay-test");
		expect(first?.balance).toMatchObject({
			scope: "subscription",
			planName: "Pro subscription",
			expiresAt: "2026-11-19T00:00:00.000Z",
		});
		f.advance(60_000);
		f.respond(async () => new Response(null, { status: 503 }));
		await f.cache.request("relay-test", "refresh");
		expect(f.cache.peek("relay-test")).toMatchObject({
			status: "supported",
			error: "request_failed",
			balance: first?.balance,
		});
		f.setProviders([{ ...provider(), apiKey: "another-account" }]);
		expect(f.cache.peek("relay-test")?.generation).not.toBe(first?.generation);
		expect(f.cache.peek("relay-test")?.balance).toBeNull();
		f.respond(async () => Response.json(wallet()));
		await f.cache.request("relay-test");
		const next = f.cache.peek("relay-test")?.balance;
		expect(next?.scope).toBe("wallet");
		expect(next).not.toHaveProperty("planName");
		expect(next).not.toHaveProperty("expiresAt");
	});

	test("subscription periods become labelled windows and plan expiry survives snapshot restoration", async () => {
		let stored: QuotaSnapshot | undefined;
		const persistence = {
			restore: () => stored,
			save: (_id: string, _identity: string, snapshot: QuotaSnapshot) => {
				stored = structuredClone(snapshot);
			},
			remove: () => {},
			flush: async () => {},
		};
		const f = fixture(new QuotaStore(persistence));
		f.respond(async () =>
			Response.json({
				mode: "unrestricted",
				isValid: true,
				unit: "USD",
				planName: "Period plan",
				subscription: {
					daily_limit_usd: 10,
					daily_usage_usd: 2,
					weekly_limit_usd: 50,
					weekly_usage_usd: 50,
					monthly_limit_usd: 0,
					monthly_usage_usd: 0,
					weekly_window_start: "2026-10-19T00:00:00Z",
					expires_at: "2026-11-19T00:00:00Z",
				},
			}),
		);
		await f.cache.request("relay-test");
		const expected = {
			plan: "Period plan",
			expiresAt: Date.parse("2026-11-19T00:00:00Z"),
			balances: [],
			windows: [
				{
					kind: "other",
					label: "daily",
					usedRatio: 0.2,
					resetsAt: null,
					used: 2,
					total: 10,
					remaining: 8,
					unit: "USD",
				},
				{
					kind: "weekly",
					label: "weekly",
					usedRatio: 1,
					resetsAt: null,
					used: 50,
					total: 50,
					remaining: 0,
					unit: "USD",
				},
			],
		};
		expect(f.cache.quotaSnapshot("relay-test")?.snapshot).toMatchObject(expected);
		// Older cache/plugin versions retained unconfigured periods in raw detail.
		const detail = stored?.detail as { balance: { amounts: unknown[] } };
		detail.balance.amounts.push({
			unit: "USD",
			remaining: 0,
			total: 0,
			used: 0,
			window: "monthly",
		});
		const restarted = fixture(new QuotaStore(persistence));
		expect(restarted.cache.quotaSnapshot("relay-test")?.snapshot).toMatchObject(expected);
		const restoredDetail = restarted.cache.quotaSnapshot("relay-test")?.snapshot?.detail as {
			balance: { amounts: unknown[] };
		};
		expect(restoredDetail.balance.amounts.at(-1)).toEqual({
			unit: "USD",
			remaining: 0,
			total: 0,
			used: 0,
			window: "monthly",
		});
		expect(restarted.cache.peek("relay-test")?.balance?.expiresAt).toBe("2026-11-19T00:00:00.000Z");
		expect(restarted.fetch).not.toHaveBeenCalled();
	});
	test("period ratios fall back to remaining/total without fabricating missing limits", async () => {
		const f = new ProviderBalanceCache({
			providers: () => [provider()],
			globalProxy: () => undefined,
			engine: () => ({
				id: "period-test",
				probe: async () => ({
					adapter: "sub2api",
					root: "https://relay.example",
					balance: {
						scope: "subscription",
						unlimited: false,
						amounts: [
							{ unit: "USD", remaining: 6, total: 10, window: "weekly" },
							{ unit: "USD", remaining: 6, window: "monthly" },
						],
					},
				}),
				refresh: async () => {
					throw new Error("not used");
				},
			}),
		});
		await f.request("relay-test");
		expect(f.quotaSnapshot("relay-test")?.snapshot?.windows).toEqual([
			{
				kind: "weekly",
				label: "weekly",
				usedRatio: 0.4,
				resetsAt: null,
				total: 10,
				remaining: 6,
				unit: "USD",
			},
			{
				kind: "monthly",
				label: "monthly",
				usedRatio: null,
				resetsAt: null,
				remaining: 6,
				unit: "USD",
			},
		]);
		expect(f.quotaSnapshot("relay-test")?.snapshot).not.toHaveProperty("expiresAt");
		expect(f.quotaSnapshot("relay-test")?.snapshot?.balances).toEqual([]);
	});
	test("unlimited plans without finite periods retain their unlimited balance", async () => {
		const f = fixture();
		f.respond(async () =>
			Response.json({
				mode: "unrestricted",
				isValid: true,
				unit: "USD",
				planName: "Unlimited",
				remaining: -1,
			}),
		);
		await f.cache.request("relay-test");
		expect(f.cache.quotaSnapshot("relay-test")?.snapshot).toMatchObject({
			windows: [],
			balances: [{ unit: "", remaining: null, unlimited: true }],
		});
	});
	test("transient discovery failures are safe and do not poll automatically", async () => {
		const f = fixture();
		f.respond(async () => {
			throw new Error("secret-current-key private upstream body");
		});
		await f.cache.request("relay-test");
		expect(f.cache.peek("relay-test")).toMatchObject({
			status: "error",
			error: "request_failed",
			balance: null,
		});
		const calls = f.fetch.mock.calls.length;
		f.advance(100_000);
		f.cache.read();
		expect(f.fetch).toHaveBeenCalledTimes(calls);
		expect(JSON.stringify(f.cache.read())).not.toMatch(/secret-current-key|private upstream/);
	});

	test("failed refresh retains last success and throttles retry by attempt, not success", async () => {
		const f = fixture();
		await f.cache.request("relay-test");
		const before = f.cache.peek("relay-test");
		f.advance(60_000);
		f.respond(async () => new Response("private", { status: 500 }));
		await f.cache.request("relay-test", "refresh");
		const failed = f.cache.peek("relay-test");
		expect(failed).toMatchObject({
			status: "supported",
			error: "request_failed",
			fetchedAt: before?.fetchedAt,
			balance: before?.balance,
		});
		f.cache.read();
		f.advance(59_999);
		f.cache.read();
		expect(f.fetch).toHaveBeenCalledTimes(2);
	});

	for (const change of [
		"apiKey",
		"baseUrl",
		"protocol",
		"proxy",
		"tls",
		"headers",
		"globalProxy",
		"disable",
		"remove",
	] as const) {
		test(`${change} replaces generation and rejects late old-account data`, async () => {
			const f = fixture();
			const pending = deferred<Response>();
			f.respond(() => pending.promise);
			const original = f.cache.generations()["relay-test"];
			const first = f.cache.request("relay-test");
			const next = provider();
			if (change === "apiKey") next.apiKey = "other-secret";
			if (change === "baseUrl") next.baseUrl = "https://other.example/v1";
			if (change === "protocol") next.protocol = "anthropic-messages";
			if (change === "proxy") next.proxy = { mode: "direct" };
			if (change === "tls") next.tlsRejectUnauthorized = false;
			if (change === "headers") next.extraHeaders = { "X-Token": "another-credential" };
			if (change === "globalProxy") f.setProxy({ mode: "system" });
			if (change === "disable") next.disabled = true;
			f.setProviders(change === "remove" ? [] : [next]);
			expect(f.cache.generations()["relay-test"]).not.toBe(original);
			pending.resolve(Response.json(wallet(999)));
			expect(await first).toBeNull();
			expect(f.cache.peek("relay-test")?.balance ?? null).toBeNull();
		});
	}

	test("name, prefix, model edits and header ordering keep generation and discovery result", async () => {
		const f = fixture();
		f.setProviders([{ ...provider(), extraHeaders: { a: "1", b: "2" } }]);
		await f.cache.request("relay-test");
		const generation = f.cache.generations()["relay-test"];
		f.setProviders([
			{
				...provider(),
				name: "renamed",
				prefix: "new-prefix",
				defaultModel: "other",
				extraHeaders: { b: "2", a: "1" },
			},
		]);
		f.cache.discoverPending();
		expect(f.cache.generations()["relay-test"]).toBe(generation);
		expect(f.fetch).toHaveBeenCalledTimes(1);
		f.setProviders([]);
		f.cache.sync();
		f.setProviders([provider()]);
		expect(f.cache.generations()["relay-test"]).not.toBe(generation);
	});

	test("a selected active provider never refreshes another supported provider", async () => {
		const f = fixture();
		f.setProviders([provider(), provider("other")]);
		f.cache.discoverPending();
		await Promise.all([f.cache.request("relay-test"), f.cache.request("other")]);
		expect(f.fetch).toHaveBeenCalledTimes(2);
		f.advance(60_000);
		expect(Object.keys(f.cache.read("relay-test"))).toEqual(["relay-test"]);
		await f.cache.request("relay-test", "refresh");
		expect(f.fetch).toHaveBeenCalledTimes(3);
		expect(f.cache.peek("other")?.attemptedAt).toBe(100_000);
	});

	test("invalid URLs never send keys and snapshot has no credential-derived identity", async () => {
		const f = fixture();
		f.setProviders([
			{ ...provider(), baseUrl: "https://user:password@relay.example/v1?key=secret" },
		]);
		f.cache.discoverPending();
		await f.cache.request("relay-test");
		expect(f.cache.peek("relay-test")).toMatchObject({
			status: "error",
			error: "invalid_configuration",
		});
		expect(f.fetch).not.toHaveBeenCalled();
		expect(JSON.stringify(f.cache.read())).not.toMatch(/password|secret|relay\.example/);
	});

	test("only four active probes and bounded backlog eventually discovers every entry", async () => {
		const pending = deferred<Response>();
		const providers = Array.from({ length: 12 }, (_, i) => provider(`relay-${i}`));
		let active = 0;
		let maxActive = 0;
		const fetch = mock(async () => {
			active++;
			maxActive = Math.max(active, maxActive);
			const response = await pending.promise;
			active--;
			return response.clone();
		});
		const cache = new ProviderBalanceCache({
			providers: () => providers,
			globalProxy: () => undefined,
			fetch,
			maxQueued: 2,
		});
		cache.discoverPending();
		expect(fetch).toHaveBeenCalledTimes(4);
		pending.resolve(Response.json(wallet()));
		// Await every originally scheduled job; refill also progresses entries outside the backlog.
		await Promise.all(providers.map((p) => cache.request(p.id)));
		await new Promise<void>((resolve) => setTimeout(resolve, 10));
		expect(maxActive).toBe(4);
		expect(fetch).toHaveBeenCalledTimes(12);
		expect(Object.values(cache.read()).every((s) => s.status === "supported")).toBe(true);
	});

	test("optional metadata hitting the round deadline keeps confirmed raw new-api quota", async () => {
		const fetch = mock(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/status")) return new Promise<Response>(() => {});
			if (url.endsWith("/v1/usage")) return new Response(null, { status: 404 });
			return Response.json({
				code: true,
				data: {
					object: "token_usage",
					total_available: 500,
					total_used: 100,
					total_granted: 600,
					unlimited_quota: false,
				},
			});
		});
		const cache = new ProviderBalanceCache({
			providers: () => [provider()],
			globalProxy: () => undefined,
			fetch,
			requestTimeoutMs: 100,
			roundTimeoutMs: 10,
		});
		const result = await cache.request("relay-test");
		expect(result).toMatchObject({ status: "supported", adapter: "new-api", error: null });
		expect(result?.balance?.amounts[0]).toMatchObject({ unit: "QUOTA", remaining: 500 });
	});

	test("request and whole-round timeouts release slots even when transport ignores abort", async () => {
		const fetch = mock(async () => new Promise<Response>(() => {}));
		const cache = new ProviderBalanceCache({
			providers: () => [provider()],
			globalProxy: () => undefined,
			fetch,
			requestTimeoutMs: 5,
			roundTimeoutMs: 10,
		});
		const result = await cache.request("relay-test");
		expect(result).toMatchObject({ status: "error", error: "request_failed" });
		expect(fetch.mock.calls.length).toBeLessThanOrEqual(2);
	});
});

describe("site-account credit failures", () => {
	// The base URL keeps /v1 (Codex-style preset), so the site root must be separate.
	const siteProvider = (): CustomApiProviderConfig => ({
		...provider(),
		baseUrl: "https://relay.example/v1",
		quotaSiteUrl: "https://relay.example",
		quotaAccessToken: "site-token",
		quotaUserId: "42",
	});
	const siteBody = {
		success: true,
		data: { quota: 5_000_000, used_quota: 1_000_000, group: "vip" },
	};

	function siteFixture() {
		let providers = [siteProvider()];
		let now = 100_000;
		let respond: (url: string) => Promise<Response> = async () => Response.json(siteBody);
		const fetch = mock(async (input: RequestInfo | URL) => respond(String(input)));
		const persistence = {
			restore: mock(() => undefined as never),
			save: mock(() => {}),
			remove: mock(() => {}),
			flush: mock(async () => {}),
		};
		const cache = new ProviderBalanceCache({
			providers: () => providers,
			globalProxy: () => undefined,
			fetch,
			now: () => now,
			store: new QuotaStore(persistence),
		});
		return {
			cache,
			fetch,
			persistence,
			advance: (delta: number) => {
				now += delta;
			},
			respond: (value: typeof respond) => {
				respond = value;
			},
			setProviders: (value: CustomApiProviderConfig[]) => {
				providers = value;
			},
		};
	}

	test("probes /api/user/self on the site root and reports USD credit", async () => {
		const f = siteFixture();
		const requested: string[] = [];
		f.respond(async (url) => {
			requested.push(url);
			return Response.json(siteBody);
		});
		const snapshot = await f.cache.request("relay-test");
		expect(requested).toEqual(["https://relay.example/api/user/self"]);
		expect(snapshot).toMatchObject({ status: "supported", adapter: "new-api-user" });
		expect(snapshot?.balance).toMatchObject({
			scope: "wallet",
			planName: "vip",
			amounts: [{ unit: "USD", remaining: 10, used: 2, total: 12 }],
		});
	});

	test("a transient failure keeps the last good value inside the 10 minute window", async () => {
		const f = siteFixture();
		const fresh = await f.cache.request("relay-test");
		f.advance(60_000);
		f.respond(async () => new Response(null, { status: 503 }));
		const failed = await f.cache.request("relay-test", "refresh");
		expect(failed).toMatchObject({
			status: "supported",
			error: "request_failed",
			balance: fresh?.balance,
			fetchedAt: fresh?.fetchedAt,
		});
	});

	test("the last good value is withdrawn once the window closes", async () => {
		const f = siteFixture();
		await f.cache.request("relay-test");
		f.advance(10 * 60_000 + 1);
		f.respond(async () => new Response(null, { status: 500 }));
		const failed = await f.cache.request("relay-test", "refresh");
		expect(failed).toMatchObject({ status: "error", error: "request_failed", balance: null });
	});

	test("a rejected token clears the value instead of retrying it", async () => {
		const f = siteFixture();
		await f.cache.request("relay-test");
		f.advance(60_000);
		f.respond(async () => new Response(null, { status: 401 }));
		const failed = await f.cache.request("relay-test", "refresh");
		expect(failed).toMatchObject({ status: "error", error: "auth_failed", balance: null });
		// The persisted copy must go too, or a restart would restore retired credit.
		expect(f.persistence.remove).toHaveBeenCalledWith("relay-test");
		// Deterministic failures are not polled again without a manual rediscovery.
		const calls = f.fetch.mock.calls.length;
		f.advance(120_000);
		f.cache.read();
		expect(f.fetch).toHaveBeenCalledTimes(calls);
	});

	test("an unparsable answer is deterministic, not a network blip", async () => {
		const f = siteFixture();
		await f.cache.request("relay-test");
		f.advance(60_000);
		f.respond(async () => Response.json({ success: true, data: { nothing: 1 } }));
		const failed = await f.cache.request("relay-test", "refresh");
		expect(failed).toMatchObject({ status: "error", error: "invalid_response", balance: null });
	});

	test("a half-filled site configuration reports invalid_configuration immediately", async () => {
		const f = siteFixture();
		f.setProviders([{ ...siteProvider(), quotaUserId: "" }]);
		const snapshot = await f.cache.request("relay-test");
		expect(snapshot).toMatchObject({ status: "error", error: "invalid_configuration" });
		expect(f.fetch).not.toHaveBeenCalled();
	});

	test("rotating the access token discards the previous account's value", async () => {
		const f = siteFixture();
		const before = await f.cache.request("relay-test");
		f.setProviders([{ ...siteProvider(), quotaAccessToken: "rotated-token" }]);
		const after = f.cache.peek("relay-test");
		expect(after?.generation).not.toBe(before?.generation);
		expect(after?.balance).toBeNull();
	});
});

/**
 * A provider can hold several keys and settings only ever exposes the first one. Probing
 * that field would report a balance and cache a discovery root belonging to a key requests
 * no longer use — a disabled or cooling-down key would keep a stale number on screen while
 * another key actually serves.
 */
describe("provider balance probes the credential a request would use", () => {
	const cleanups: Array<() => void> = [];
	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup();
	});

	function credentialFixture(otherProviders: CustomApiProviderConfig[] = []) {
		const config: CustomApiProviderConfig = {
			...provider(`balance-selected-key-${crypto.randomUUID()}`),
			proxy: { mode: "custom", url: "http://provider.proxy.invalid:8080" },
			userAgentMode: "custom",
			customUserAgent: "provider-agent",
			extraHeaders: { "X-Provider": "keep", "X-Identity": "provider" },
			tlsRejectUnauthorized: false,
		};
		const store = getProviderKeyStore();
		let providers = [...otherProviders, config];
		let respond = async (_url: string) => Response.json(wallet());
		const fetch = mock(async (...args: Parameters<typeof outboundFetch>) =>
			respond(String(args[0])),
		);
		const cache = new ProviderBalanceCache({
			providers: () => providers,
			globalProxy: () => ({ mode: "direct" }),
			fetch,
			now: () => 100_000,
		});
		cleanups.push(() => {
			providers = [];
			cache.sync();
			for (const key of store.list(config.id)) clearKeyCooldown(key.id);
			store.removeProvider(config.id);
		});
		return {
			config,
			store,
			cache,
			fetch,
			request: (index = -1) => {
				const call = fetch.mock.calls.at(index);
				return {
					url: String(call?.[0]),
					headers: new Headers(call?.[1]?.headers),
					init: call?.[1],
					transport: call?.[2],
				};
			},
			respond: (value: typeof respond) => {
				respond = value;
			},
		};
	}

	for (const change of ["disabled", "deleted", "rotated"] as const) {
		test(`a queued probe never sends a key ${change} while all four slots are busy`, async () => {
			const busy = Array.from({ length: 4 }, (_, i) => provider(`busy-${i}`));
			const f = credentialFixture(busy);
			const key = f.store.add(f.config.id, { apiKey: "queued-key" });
			if (change !== "rotated") f.store.add(f.config.id, { apiKey: "new-key" });
			const release = deferred<void>();
			f.respond(async () => {
				await release.promise;
				return Response.json(wallet());
			});
			const active = busy.map(({ id }) => f.cache.request(id));
			const queued = f.cache.request(f.config.id);
			expect(f.fetch).toHaveBeenCalledTimes(4);

			if (change === "disabled") f.store.update(key.id, { disabled: true });
			else if (change === "deleted") f.store.remove(key.id);
			else f.store.update(key.id, { apiKey: "new-key" });
			release.resolve();
			await Promise.all(active);
			expect(await queued).toBeNull();
			expect(await f.cache.request(f.config.id)).toMatchObject({ status: "supported" });
			expect(f.request(4).headers.get("authorization")).toBe("Bearer new-key");
			expect(f.fetch).toHaveBeenCalledTimes(5);
		});
	}

	test("the first selected key applies its network even when settings exposes the same secret", async () => {
		const f = credentialFixture();
		const original = structuredClone(f.config);
		f.store.add(f.config.id, {
			apiKey: f.config.apiKey,
			network: {
				proxy: { mode: "custom", url: "http://first.proxy.invalid:8080" },
				userAgentMode: "custom",
				customUserAgent: "first-key-agent",
				extraHeaders: { "X-Identity": "first-key", Host: "must-not-leave" },
			},
		});

		expect(await f.cache.request(f.config.id)).toMatchObject({ status: "supported" });
		const sent = f.request();
		expect(sent.headers.get("authorization")).toBe(`Bearer ${f.config.apiKey}`);
		expect(sent.headers.get("user-agent")).toBe("first-key-agent");
		expect(sent.headers.get("x-provider")).toBe("keep");
		expect(sent.headers.get("x-identity")).toBe("first-key");
		expect(sent.headers.has("host")).toBe(false);
		expect(sent.init).toMatchObject({ method: "GET", redirect: "error" });
		expect(sent.transport).toEqual({
			proxyUrl: "http://first.proxy.invalid:8080",
			tlsRejectUnauthorized: false,
			retryPolicy: "never",
		});
		expect(f.config).toEqual(original);
	});

	for (const unavailable of ["disabled", "cooling-down"] as const) {
		test(`a ${unavailable} first key switches credential, network, generation and discovered root`, async () => {
			const f = credentialFixture();
			const first = f.store.add(f.config.id, { apiKey: f.config.apiKey });
			f.store.add(f.config.id, {
				apiKey: "second-key",
				network: {
					proxy: { mode: "direct" },
					userAgentMode: "custom",
					customUserAgent: "second-key-agent",
					extraHeaders: { "X-Identity": "second-key" },
				},
			});
			// Discover the non-canonical root, making a stale-root refresh observable.
			f.respond(async (url) =>
				url.endsWith("/v1/v1/usage")
					? Response.json(wallet())
					: new Response(null, { status: 404 }),
			);
			await f.cache.request(f.config.id);
			const previous = f.cache.peek(f.config.id);
			expect(previous?.status).toBe("supported");
			expect(f.request().url).toBe("https://relay.example/v1/v1/usage");

			if (unavailable === "disabled") f.store.update(first.id, { disabled: true });
			else reportKeyFault(first, new ApiError(429, "rate limited"));
			expect(f.cache.peek(f.config.id)).toMatchObject({ status: "pending", balance: null });
			expect(f.cache.peek(f.config.id)?.generation).not.toBe(previous?.generation);
			f.respond(async () => Response.json(wallet(23)));
			const result = await f.cache.request(f.config.id, "refresh");

			expect(result?.balance?.amounts[0]?.remaining).toBe(23);
			const sent = f.request();
			expect(sent.url).toBe("https://relay.example/v1/usage");
			expect(sent.headers.get("authorization")).toBe("Bearer second-key");
			expect(sent.headers.get("user-agent")).toBe("second-key-agent");
			expect(sent.headers.get("x-identity")).toBe("second-key");
			expect(sent.headers.get("x-provider")).toBe("keep");
			expect(sent.transport).toMatchObject({ proxyUrl: undefined });
		});
	}

	for (const field of ["proxy", "userAgent", "headers"] as const) {
		test(`editing only the selected key's ${field} withdraws the balance and root`, async () => {
			const f = credentialFixture();
			const key = f.store.add(f.config.id, { apiKey: f.config.apiKey });
			f.respond(async (url) =>
				url.endsWith("/v1/v1/usage")
					? Response.json(wallet())
					: new Response(null, { status: 404 }),
			);
			await f.cache.request(f.config.id);
			const previous = f.cache.peek(f.config.id);
			f.store.update(key.id, {
				network:
					field === "proxy"
						? { proxy: { mode: "direct" } }
						: field === "userAgent"
							? { userAgentMode: "custom", customUserAgent: "updated-agent" }
							: { extraHeaders: { "X-Identity": "updated-device" } },
			});

			expect(f.cache.peek(f.config.id)).toMatchObject({ status: "pending", balance: null });
			expect(f.cache.peek(f.config.id)?.generation).not.toBe(previous?.generation);
			f.respond(async () => Response.json(wallet(25)));
			expect((await f.cache.request(f.config.id, "refresh"))?.balance?.amounts[0]?.remaining).toBe(
				25,
			);
			const sent = f.request();
			expect(sent.url).toBe("https://relay.example/v1/usage");
			expect(sent.headers.get("authorization")).toBe(`Bearer ${f.config.apiKey}`);
			if (field === "proxy") expect(sent.transport).toMatchObject({ proxyUrl: undefined });
			if (field === "userAgent") expect(sent.headers.get("user-agent")).toBe("updated-agent");
			if (field === "headers") expect(sent.headers.get("x-identity")).toBe("updated-device");
		});
	}

	test("a network-only edit aborts the old round and discards its late response", async () => {
		const f = credentialFixture();
		const key = f.store.add(f.config.id, { apiKey: f.config.apiKey });
		const pending = deferred<Response>();
		f.respond(() => pending.promise);
		const original = f.cache.generations()[f.config.id];
		const old = f.cache.request(f.config.id);
		const oldSignal = f.request().init?.signal;

		f.store.update(key.id, { network: { extraHeaders: { "X-Identity": "new-device" } } });
		const generation = f.cache.generations()[f.config.id];
		expect(generation).not.toBe(original);
		expect(oldSignal?.aborted).toBe(true);
		f.respond(async () => Response.json(wallet(26)));
		const current = await f.cache.request(f.config.id);
		expect(await old).toBeNull();
		pending.resolve(Response.json(wallet(999)));
		await pending.promise;

		expect(f.cache.peek(f.config.id)).toEqual(current);
		expect(current).toMatchObject({ generation, status: "supported" });
		expect(current?.balance?.amounts[0]?.remaining).toBe(26);
		expect(f.request().headers.get("x-identity")).toBe("new-device");
	});

	test("all disabled keys withdraw the cached balance instead of using the projected first key", async () => {
		const f = credentialFixture();
		const first = f.store.add(f.config.id, { apiKey: f.config.apiKey });
		const second = f.store.add(f.config.id, { apiKey: "second-key" });
		await f.cache.request(f.config.id);
		f.store.update(first.id, { disabled: true });
		f.store.update(second.id, { disabled: true, disabledReason: "invalid" });

		expect(f.cache.peek(f.config.id)).toBeNull();
		expect(f.cache.generations()).not.toHaveProperty(f.config.id);
		expect(await f.cache.request(f.config.id)).toBeNull();
		f.cache.read();
		f.cache.discoverPending();
		expect(f.fetch).toHaveBeenCalledTimes(1);
	});

	test("all cooling-down keys keep the selector's earliest-recovery semantics", async () => {
		const f = credentialFixture();
		const first = f.store.add(f.config.id, { apiKey: f.config.apiKey });
		const second = f.store.add(f.config.id, { apiKey: "second-key" });
		const now = Date.now();
		reportKeyFault(first, new ApiError(402, "quota exhausted"), now);
		reportKeyFault(second, new ApiError(429, "rate limited"), now);

		expect(await f.cache.request(f.config.id)).toMatchObject({ status: "supported" });
		expect(f.request().headers.get("authorization")).toBe("Bearer second-key");
	});

	test("no stored keys preserves the configured single-key credential and network", async () => {
		const f = credentialFixture();
		expect(await f.cache.request(f.config.id)).toMatchObject({ status: "supported" });
		expect(f.request().headers.get("authorization")).toBe(`Bearer ${f.config.apiKey}`);
		expect(f.request().headers.get("user-agent")).toBe("provider-agent");
		expect(f.request().transport?.proxyUrl).toBe("http://provider.proxy.invalid:8080");
	});

	test("an unreadable key store preserves the configured single-key behaviour", async () => {
		const f = credentialFixture();
		f.store.add(f.config.id, {
			apiKey: "stored-key",
			network: { proxy: { mode: "direct" } },
		});
		// Shadow the getter on this instance only; Bun cannot spy on accessors.
		const ownReadable = Object.getOwnPropertyDescriptor(f.store, "readable");
		Object.defineProperty(f.store, "readable", { value: false, configurable: true });
		try {
			expect(await f.cache.request(f.config.id)).toMatchObject({ status: "supported" });
			expect(f.request().headers.get("authorization")).toBe(`Bearer ${f.config.apiKey}`);
			expect(f.request().transport?.proxyUrl).toBe("http://provider.proxy.invalid:8080");
		} finally {
			if (ownReadable) Object.defineProperty(f.store, "readable", ownReadable);
			else Reflect.deleteProperty(f.store, "readable");
		}
	});
});

/** Like the dedicated services: every usable key has its own allowance, not only the selected one. */
describe("relay balances of every key", () => {
	const cleanups: Array<() => void> = [];
	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup();
	});

	function keysFixture(keys: string[], extra: Partial<CustomApiProviderConfig> = {}) {
		const config = { ...provider(`relay-keys-${crypto.randomUUID()}`), apiKey: keys[0], ...extra };
		const store = getProviderKeyStore();
		const added = keys.map((apiKey) => store.add(config.id, { apiKey }));
		let providers = [config];
		let now = 100_000;
		const calls: Array<{ url: string; key: string }> = [];
		let respond = async (_url: string, key: string) => Response.json(wallet(keys.indexOf(key) + 1));
		const cache = new ProviderBalanceCache({
			providers: () => providers,
			globalProxy: () => undefined,
			now: () => now,
			fetch: mock(async (...args: Parameters<typeof outboundFetch>) => {
				const url = String(args[0]);
				const key = (new Headers(args[1]?.headers).get("authorization") ?? "").slice(7);
				calls.push({ url, key });
				return respond(url, key);
			}),
		});
		cleanups.push(() => {
			providers = [];
			cache.sync();
			for (const key of store.list(config.id)) clearKeyCooldown(key.id);
			store.removeProvider(config.id);
		});
		const settle = async () => {
			for (let i = 0; i < 200; i++) {
				if (!added.some((key) => cache.isRefreshing(config.id, key.id))) return;
				await Bun.sleep(1);
			}
			throw new Error("balance queries did not settle");
		};
		return {
			config,
			store,
			cache,
			calls,
			settle,
			ids: added.map((key) => key.id),
			remaining: () =>
				added.map(
					(key) => cache.quotaSnapshot(config.id, key.id)?.snapshot?.balances[0]?.remaining ?? null,
				),
			advance: (delta: number) => {
				now += delta;
			},
			respond: (value: typeof respond) => {
				respond = value;
			},
		};
	}

	test("each key is asked once, the others reusing the discovered endpoint", async () => {
		const f = keysFixture(["key-a", "key-b", "key-c"]);
		// Only the unstripped root answers, so a repeated discovery would show extra requests.
		f.respond(async (url, key) =>
			url.endsWith("/v1/v1/usage")
				? Response.json(wallet(["", "key-a", "key-b", "key-c"].indexOf(key)))
				: new Response(null, { status: 404 }),
		);
		f.cache.read();
		await f.settle();
		expect(f.remaining()).toEqual([1, 2, 3]);
		expect(f.calls.filter(({ key }) => key !== "key-a")).toEqual([
			{ url: "https://relay.example/v1/v1/usage", key: "key-b" },
			{ url: "https://relay.example/v1/v1/usage", key: "key-c" },
		]);
		// The provider-level view still describes the key a new request uses.
		expect(f.cache.quotaSnapshot(f.config.id)?.credentialId).toBe(f.ids[0]);
		expect(Object.keys(f.cache.read())).toEqual([f.config.id]);
	});

	test("unselected keys are refreshed on a slower interval than the selected one", async () => {
		const f = keysFixture(["key-a", "key-b"]);
		f.cache.read();
		await f.settle();
		f.calls.length = 0;
		for (let minute = 1; minute <= 5; minute++) {
			f.advance(60_000);
			f.cache.read();
			f.cache.read();
			await f.settle();
		}
		expect(f.calls.filter(({ key }) => key === "key-a")).toHaveLength(5);
		expect(f.calls.filter(({ key }) => key === "key-b")).toHaveLength(1);
	});

	test("a relay without an allowance endpoint is not asked again for every key", async () => {
		const f = keysFixture(["key-a", "key-b", "key-c"]);
		f.respond(async () => new Response(null, { status: 404 }));
		f.cache.read();
		await f.settle();
		await Promise.all(f.ids.map((id) => f.cache.request(f.config.id, "refresh", id)));
		expect(new Set(f.calls.map(({ key }) => key))).toEqual(new Set(["key-a"]));
	});

	test("a site account is one allowance, queried once however many keys there are", async () => {
		const f = keysFixture(["key-a", "key-b"], {
			quotaSiteUrl: "https://relay.example",
			quotaAccessToken: "site-token",
			quotaUserId: "42",
		});
		f.respond(async () =>
			Response.json({ success: true, data: { quota: 500_000, used_quota: 0 } }),
		);
		f.cache.read();
		await f.settle();
		await f.cache.request(f.config.id, "refresh", f.ids[1]);
		expect(f.calls).toHaveLength(1);
		expect(f.cache.quotaSnapshot(f.config.id, f.ids[1])).toBeUndefined();
	});

	test("one key's failure, manual cooldown and disabling leave the other key's balance alone", async () => {
		const f = keysFixture(["key-a", "key-b"]);
		f.cache.read();
		await f.settle();
		f.advance(10_000);
		f.respond(async (_url, key) =>
			key === "key-b" ? new Response(null, { status: 500 }) : Response.json(wallet(7)),
		);
		await f.cache.request(f.config.id, "refresh", f.ids[1]);
		expect(f.cache.quotaSnapshot(f.config.id, f.ids[1])?.snapshot?.error).toBe("request_failed");
		expect(f.cache.manualRetryAfterMs(f.config.id, f.ids[1])).toBe(10_000);
		expect(f.cache.manualRetryAfterMs(f.config.id)).toBe(0);
		expect(f.cache.quotaSnapshot(f.config.id)?.snapshot).not.toHaveProperty("error");
		f.store.update(f.ids[1], { disabled: true });
		expect(f.cache.quotaSnapshot(f.config.id, f.ids[1])).toBeUndefined();
		expect(f.remaining()).toEqual([1, null]);
	});
});
