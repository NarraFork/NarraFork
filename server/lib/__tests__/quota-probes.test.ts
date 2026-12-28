/**
 * Every quota probe produces the shared snapshot, and the legacy interfaces are that
 * snapshot converted back — field for field what the pre-snapshot caches returned.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";

const actualOutbound = { ...(await import("../net/outbound-fetch")) };
let respond: (
	url: string,
	init: RequestInit,
	transport?: { proxyUrl?: string },
) => Promise<Response> = async () => new Response(null, { status: 500 });
mock.module("../net/outbound-fetch", () => ({
	...actualOutbound,
	outboundFetch: (url: URL, init: RequestInit, transport?: { proxyUrl?: string }) =>
		respond(String(url), init, transport),
}));

const { getNarraforkPath } = await import("../narrafork-home");
const { createPersistedCredentialCache } = await import("../persisted-credential-cache");
const { getProviderKeyStore, withProviderKey } = await import("../provider-keys");
const { keyCooldown, resetProviderKeyRuntimeForTests, selectProviderKey } =
	await import("../agent/pooled-provider");
const { keyQuotaBlockedUntil } = await import("../provider-key-quota");
const { saveSettings, settings } = await import("../settings");
const { quotaStore } = await import("../sourcing/quota-store");
const { readQuotaSnapshots, refreshQuotaSnapshots } = await import("../sourcing/quota-snapshots");
const {
	getKimiKeyUsages,
	getKimiCachedUsage,
	kimiQuotaIdentity,
	parseKimiUsagesResponse,
	refreshKimiKeyUsage,
} = await import("../kimi-usage-cache");
const {
	getOpencodeKeyUsages,
	parseOpencodeUsageResponse,
	refreshOpencodeKeyUsage,
	syncOpencodeUsageCache,
} = await import("../opencode-usage-cache");
const {
	getDeepSeekQuotaSnapshot,
	deepSeekQuotaIdentity,
	isDeepSeekQuotaRefreshing,
	refreshDeepSeekBalance,
	syncDeepSeekBalanceCache,
} = await import("../deepseek-balance-cache");
const { probeRelayQuota } = await import("../provider-balance-cache");
const { firstCredential } = await import("../provider-key-subjects");

afterAll(() => {
	mock.module("../net/outbound-fetch", () => actualOutbound);
	mock.restore();
});

const RESET_5H = new Date(Date.now() + 60 * 60_000).toISOString();
const RESET_WEEK = new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString();
const RESET_MONTH = new Date(Date.now() + 12 * 24 * 60 * 60_000).toISOString();

function provider(
	id: string,
	baseUrl: string,
	apiKey = "sk-one",
	protocol: "anthropic-messages" | "completions-compatible" = "anthropic-messages",
) {
	return {
		id,
		name: id,
		prefix: id,
		baseUrl,
		apiKey,
		defaultModel: "model",
		protocol,
	};
}

let ids: string[] = [];
function useProvider(config: ReturnType<typeof provider>) {
	ids.push(config.id);
	saveSettings({ ...settings, customApiProviders: [config] });
	const keys = getProviderKeyStore();
	if (!keys.listGroup(config.id).length)
		keys.add(config.id, { id: config.id, apiKey: config.apiKey });
	return config;
}

/** The entry as settings normalized it: this is what the caches build identities from. */
function saved(id: string) {
	const config = settings.customApiProviders?.find((p) => p.id === id);
	if (!config) throw new Error("provider not saved");
	return config;
}

beforeEach(() => {
	resetProviderKeyRuntimeForTests();
	for (const id of ids) {
		quotaStore.remove(id);
		getProviderKeyStore().removeProvider(id);
	}
	ids = [];
	settings.proxy = { mode: "direct" };
});

describe("legacy cache files", () => {
	test("an OpenCode legacy file moves into the snapshot store and is deleted", async () => {
		useProvider(provider("oc-legacy", "https://opencode.ai/zen/go/v1"));
		const config = saved("oc-legacy");
		const identity = JSON.stringify([
			config.baseUrl,
			config.apiKey,
			config.proxy,
			config.tlsRejectUnauthorized,
			settings.proxy,
		]);
		const legacy = createPersistedCredentialCache<unknown>("opencode-usages.json", (raw) => raw);
		const usage = {
			rolling: { status: "ok" as const, percent: 37, resetsAt: RESET_5H },
			weekly: null,
			monthly: null,
			fetchedAt: Date.now(),
			error: null,
		};
		legacy.save(config.id, identity, usage);
		await legacy.flush();
		syncOpencodeUsageCache();
		await quotaStore.flush();
		expect(quotaStore.peek(config.id)?.windows[0]?.usedRatio).toBe(0.37);
		expect(getOpencodeKeyUsages()[config.id]?.rolling?.percent).toBe(37);
		expect(existsSync(getNarraforkPath("opencode-usages.json"))).toBe(false);
	});

	test("a DeepSeek legacy file moves to the first credential and is deleted", async () => {
		useProvider(provider("ds-legacy", "https://api.deepseek.com/v1"));
		const config = saved("ds-legacy");
		const identity = JSON.stringify([
			config.baseUrl,
			config.protocol,
			config.apiKey,
			config.proxy,
			config.tlsRejectUnauthorized,
			settings.proxy,
		]);
		const legacy = createPersistedCredentialCache<unknown>("deepseek-balances.json", (raw) => raw);
		legacy.save(config.id, identity, {
			isAvailable: true,
			balanceInfos: [
				{
					currency: "USD",
					totalBalance: "3.25",
					grantedBalance: "0",
					toppedUpBalance: "3.25",
				},
			],
			fetchedAt: Date.now(),
			error: null,
		});
		await legacy.flush();
		syncDeepSeekBalanceCache();
		await quotaStore.flush();
		expect(quotaStore.peek(config.id)?.balances[0]?.remaining).toBe(3.25);
		expect(getDeepSeekQuotaSnapshot(config.id, config.id)?.balances[0]?.remaining).toBe(3.25);
		expect(existsSync(getNarraforkPath("deepseek-balances.json"))).toBe(false);
	});
});

describe("Kimi Code quota probe", () => {
	const body = {
		usage: { used: 100, limit: 100, resetTime: RESET_WEEK },
		usages: {
			limit_5h: { used_ratio: 1, reset_time: RESET_5H },
			limit_month_total: { used_ratio: 0.1, reset_time: RESET_MONTH },
			limit_month_code: { used_ratio: 0.08, reset_time: RESET_MONTH },
		},
	};

	test("windows, scope and detail; the legacy cache is the same payload back", async () => {
		const config = useProvider(provider("kimi-probe", "https://api.kimi.com/coding/v1"));
		respond = async () => Response.json(body);
		await refreshKimiKeyUsage(config.id);
		const snapshot = quotaStore.peek(config.id);
		expect(snapshot?.scope).toBe("subscription");
		expect(snapshot?.error).toBeUndefined();
		expect(snapshot?.windows).toEqual([
			{ kind: "5h", usedRatio: 1, resetsAt: Date.parse(RESET_5H) },
			{ kind: "monthly", usedRatio: 0.1, resetsAt: Date.parse(RESET_MONTH) },
		]);
		expect(snapshot?.balances).toEqual([]);
		expect(snapshot?.detail).toEqual(parseKimiUsagesResponse(body));
		// Field for field what the old cache served.
		expect(getKimiKeyUsages()[config.id]).toEqual({
			...parseKimiUsagesResponse(body),
			fetchedAt: snapshot?.fetchedAt ?? 0,
			error: null,
		});
		// The unified probe blocks the used-up 5h window until it resets.
		expect(keyQuotaBlockedUntil(config.id)).toBe(Date.parse(RESET_5H));
	});

	test("restoring an older Kimi snapshot drops retired limits before key selection", async () => {
		const config = useProvider(provider("kimi-restore", "https://api.kimi.com/coding/v1"));
		respond = async () => Response.json(body);
		await refreshKimiKeyUsage(config.id);
		const snapshot = quotaStore.peek(config.id);
		if (!snapshot) throw new Error("missing probe snapshot");
		const weekly = { used: 100, limit: 100, resetTime: RESET_WEEK };
		quotaStore.set(config.id, kimiQuotaIdentity(saved(config.id)), {
			...snapshot,
			windows: [
				...snapshot.windows,
				{ kind: "weekly", usedRatio: 1, resetsAt: Date.parse(RESET_WEEK) },
			],
			detail: {
				...parseKimiUsagesResponse(body),
				weekly,
				extraWindows: [{ label: "1w", ...weekly }],
			},
		});
		quotaStore.forget(config.id);
		expect(getKimiCachedUsage(config.id)?.monthly?.usedRatio).toBe(0.1);
		expect(quotaStore.peek(config.id)?.windows).toEqual(snapshot.windows);
		expect(keyQuotaBlockedUntil(config.id)).toBe(Date.parse(RESET_5H));
	});

	test("a window reporting nothing left is used up even without a used/limit pair", async () => {
		const config = useProvider(provider("kimi-remaining", "https://api.kimi.ai/coding/v1"));
		respond = async () =>
			Response.json({
				limits: [
					{
						window: { duration: 1, timeUnit: "TIME_UNIT_MONTH" },
						detail: { remaining: 0, limit: 100, resetTime: RESET_MONTH },
					},
				],
			});
		await refreshKimiKeyUsage(config.id);
		expect(quotaStore.peek(config.id)?.windows[0]?.usedRatio).toBe(1);
		expect(keyQuotaBlockedUntil(config.id)).toBe(Date.parse(RESET_MONTH));
	});

	test("changing the key or the endpoint withdraws the cached numbers", async () => {
		useProvider(provider("kimi-identity", "https://api.kimi.com/coding/v1"));
		const config = saved("kimi-identity");
		respond = async () => Response.json(body);
		await refreshKimiKeyUsage(config.id);
		expect(getKimiCachedUsage(config.id)).toBeDefined();
		// The first key carries the provider's id, so this is the credential the probe used.
		getProviderKeyStore().update(config.id, { apiKey: "sk-other-account" });
		expect(getKimiCachedUsage(config.id)).toBeUndefined();
		getProviderKeyStore().update(config.id, { apiKey: "sk-one" });
		expect(getKimiCachedUsage(config.id)).toBeDefined();
		saved("kimi-identity").baseUrl = "https://api.kimi.ai/coding/v1";
		expect(getKimiCachedUsage(config.id)).toBeUndefined();
	});

	test("a late answer for a replaced credential is not published", async () => {
		useProvider(provider("kimi-late", "https://api.kimi.com/coding/v1"));
		const config = saved("kimi-late");
		let settle!: (response: Response) => void;
		respond = () =>
			new Promise<Response>((done) => {
				settle = done;
			});
		const refresh = refreshKimiKeyUsage(config.id);
		getProviderKeyStore().update(config.id, { apiKey: "sk-replacement" });
		settle(Response.json(body));
		await refresh;
		expect(getKimiCachedUsage(config.id)).toBeUndefined();
		expect(quotaStore.peek(config.id)).toBeUndefined();
	});

	test("a network-only key edit withdraws the cached allowance", async () => {
		useProvider(provider("kimi-network", "https://api.kimi.com/coding/v1"));
		const config = saved("kimi-network");
		respond = async () => Response.json(body);
		await refreshKimiKeyUsage(config.id);
		expect(getKimiCachedUsage(config.id)).toBeDefined();
		getProviderKeyStore().update(config.id, {
			network: { extraHeaders: { "X-Account": "network-two" } },
		});
		expect(getKimiCachedUsage(config.id)).toBeUndefined();
	});

	test("a late answer from the old global proxy is not relabeled as the new network", async () => {
		useProvider(provider("kimi-late-network", "https://api.kimi.com/coding/v1"));
		const config = saved("kimi-late-network");
		let settle!: (response: Response) => void;
		respond = () =>
			new Promise<Response>((done) => {
				settle = done;
			});
		const refresh = refreshKimiKeyUsage(config.id);
		settings.proxy = { mode: "custom", url: "http://replacement-proxy.example:8080" };
		settle(Response.json(body));
		await refresh;
		expect(getKimiCachedUsage(config.id)).toBeUndefined();
		expect(quotaStore.peek(config.id)).toBeUndefined();
	});

	test("the production template refresh returns a standard snapshot from its source owner", async () => {
		const config = useProvider(provider("kimi-template", "https://api.kimi.com/coding/v1"));
		respond = async () => Response.json(body);
		const [snapshot] = await refreshQuotaSnapshots({ groupId: config.id, credentialId: config.id });
		expect(snapshot).toMatchObject({
			scope: "subscription",
			balances: [],
			windows: [
				{ kind: "5h", usedRatio: 1, resetsAt: Date.parse(RESET_5H) },
				{ kind: "monthly", usedRatio: 0.1, resetsAt: Date.parse(RESET_MONTH) },
			],
		});
		expect(Number.isFinite(snapshot?.fetchedAt)).toBe(true);
		expect(snapshot).not.toHaveProperty("fiveHour");
		expect(quotaStore.peek(config.id)?.windows[0]?.usedRatio).toBe(1);
		expect(keyQuotaBlockedUntil(config.id)).toBe(Date.parse(RESET_5H));
	});
});

describe("OpenCode Go quota probe", () => {
	const body = {
		usage: {
			rolling: { status: "ok", percent: 37, resetsAt: RESET_5H },
			weekly: { status: "rate-limited", percent: 100, resetsAt: RESET_WEEK },
			monthly: { status: "ok", percent: 12, resetsAt: RESET_MONTH },
			balance: 4.5,
		},
	};

	test("windows, balance and detail; rate-limited counts as used up", async () => {
		const config = useProvider(provider("oc-probe", "https://opencode.ai/zen/go/v1"));
		respond = async () => Response.json(body);
		await refreshOpencodeKeyUsage(config.id);
		const snapshot = quotaStore.peek(config.id);
		expect(snapshot?.scope).toBe("subscription");
		expect(snapshot?.windows).toEqual([
			{ kind: "5h", usedRatio: 0.37, resetsAt: Date.parse(RESET_5H) },
			{ kind: "weekly", usedRatio: 1, resetsAt: Date.parse(RESET_WEEK) },
			{ kind: "monthly", usedRatio: 0.12, resetsAt: Date.parse(RESET_MONTH) },
		]);
		expect(snapshot?.balances).toEqual([{ unit: "USD", remaining: 4.5 }]);
		expect(snapshot?.detail).toEqual(parseOpencodeUsageResponse(body));
		expect(getOpencodeKeyUsages()[config.id]).toEqual({
			...parseOpencodeUsageResponse(body),
			fetchedAt: snapshot?.fetchedAt ?? 0,
			error: null,
		});
		expect(keyQuotaBlockedUntil(config.id)).toBe(Date.parse(RESET_WEEK));
		expect(getOpencodeKeyUsages()[config.id]?.balance).toBe(4.5);
	});

	test("the pool skips a key whose window is used up and serves from the next one", async () => {
		const config = useProvider(provider("oc-pool", "https://opencode.ai/zen/go/v1"));
		const second = getProviderKeyStore().add(config.id, { apiKey: "sk-two" });
		respond = async (_url, init) => {
			const limited = new Headers(init.headers).get("Authorization") === "Bearer sk-one";
			return Response.json({
				usage: {
					rolling: limited
						? { status: "rate-limited", percent: 100, resetsAt: RESET_5H }
						: { status: "ok", percent: 10, resetsAt: RESET_5H },
				},
			});
		};
		await Promise.all([refreshOpencodeKeyUsage(config.id), refreshOpencodeKeyUsage(second.id)]);
		expect(keyCooldown(config.id)).toEqual({ until: Date.parse(RESET_5H), reason: "quota" });
		expect(keyCooldown(second.id)).toBeUndefined();
		expect(selectProviderKey(config.id, "new-session")?.id).toBe(second.id);
	});

	test("replacing a credential drops its exhaustion at once, reverting restores it from disk", async () => {
		const config = useProvider(provider("oc-restore", "https://opencode.ai/zen/go/v1"));
		respond = async () =>
			Response.json({
				usage: { rolling: { status: "rate-limited", percent: 100, resetsAt: RESET_5H } },
			});
		await refreshOpencodeKeyUsage(config.id);
		expect(keyQuotaBlockedUntil(config.id)).toBe(Date.parse(RESET_5H));
		await quotaStore.flush();

		// The pool must not steer around a key that no longer belongs to this account…
		getProviderKeyStore().update(config.id, { apiKey: "sk-other" });
		syncOpencodeUsageCache();
		expect(keyQuotaBlockedUntil(config.id)).toBeUndefined();
		// …and reverting brings the persisted snapshot back without any upstream call.
		getProviderKeyStore().update(config.id, { apiKey: "sk-one" });
		syncOpencodeUsageCache();
		expect(keyQuotaBlockedUntil(config.id)).toBe(Date.parse(RESET_5H));
	});

	test("a rate-limited window with no percent still blocks the key", async () => {
		const config = useProvider(provider("oc-status", "https://opencode.ai/zen/go/v1"));
		respond = async () =>
			Response.json({ usage: { rolling: { status: "rate-limited", resetsAt: RESET_5H } } });
		await refreshOpencodeKeyUsage(config.id);
		expect(quotaStore.peek(config.id)?.windows[0]?.usedRatio).toBe(1);
		expect(keyQuotaBlockedUntil(config.id)).toBe(Date.parse(RESET_5H));
	});
});

describe("DeepSeek quota probe", () => {
	const body = {
		is_available: true,
		balance_infos: [
			{
				currency: "CNY",
				total_balance: "12.50",
				granted_balance: "2.50",
				topped_up_balance: "10.00",
			},
		],
	};

	test("balances by currency; the legacy cache keeps the exact balance strings", async () => {
		const config = useProvider(provider("ds-probe", "https://api.deepseek.com/v1"));
		respond = async () => Response.json(body);
		const cache = await refreshDeepSeekBalance(config.id);
		const snapshot = quotaStore.peek(config.id);
		expect(snapshot?.scope).toBe("wallet");
		expect(snapshot?.windows).toEqual([]);
		expect(snapshot?.balances).toEqual([
			{ unit: "CNY", remaining: 12.5, granted: 2.5, toppedUp: 10 },
		]);
		const entry = readQuotaSnapshots(false, false).entries.find((e) => e.groupId === config.id);
		expect(entry?.snapshot?.balances).toEqual(snapshot?.balances);
		expect(entry?.snapshot).not.toHaveProperty("available");
		expect(entry?.snapshot).not.toHaveProperty("detail");
		expect(cache).toEqual({
			isAvailable: true,
			balanceInfos: body.balance_infos.map((info) => ({
				currency: info.currency,
				totalBalance: info.total_balance,
				grantedBalance: info.granted_balance,
				toppedUpBalance: info.topped_up_balance,
			})),
			fetchedAt: snapshot?.fetchedAt ?? 0,
			error: null,
		});
	});

	test("the balance is stored under the group's first credential", async () => {
		const config = useProvider(provider("ds-first", "https://api.deepseek.com/v1"));
		const second = getProviderKeyStore().add(config.id, { apiKey: "sk-two" });
		getProviderKeyStore().reorder(config.id, [second.id]);
		expect(firstCredential(saved(config.id)).id).toBe(second.id);
		respond = async () => Response.json(body);
		await refreshQuotaSnapshots({ groupId: config.id, credentialId: second.id });
		expect(quotaStore.peek(second.id)?.balances[0]?.remaining).toBe(12.5);
		expect(quotaStore.peek(config.id)).toBeUndefined();
		expect(getDeepSeekQuotaSnapshot(config.id, second.id)?.balances).toHaveLength(1);
	});

	test("second-key DeepSeek probes use the selected key and route without replacing the first view", async () => {
		const config = useProvider(provider("ds-per-key", "https://api.deepseek.com/v1"));
		const store = getProviderKeyStore();
		const second = store.add(config.id, {
			apiKey: "sk-two",
			network: { proxy: { mode: "custom", url: "http://second.proxy:8080" } },
		});
		const balance = (amount: string) =>
			Response.json({
				is_available: true,
				balance_infos: [
					{
						currency: "USD",
						total_balance: amount,
						granted_balance: "0",
						topped_up_balance: amount,
					},
				],
			});
		respond = async () => balance("9");
		await refreshDeepSeekBalance(config.id);
		const gate = Promise.withResolvers<Response>();
		respond = async (_url, init, transport) => {
			expect(new Headers(init.headers).get("Authorization")).toBe("Bearer sk-two");
			expect(transport?.proxyUrl).toBe("http://second.proxy:8080");
			return gate.promise;
		};
		const probing = refreshQuotaSnapshots({ groupId: config.id, credentialId: second.id });
		expect(isDeepSeekQuotaRefreshing(config.id, second.id)).toBe(true);
		expect(isDeepSeekQuotaRefreshing(config.id)).toBe(false);
		expect(
			readQuotaSnapshots(true, false).entries.find((entry) => entry.credentialId === second.id)
				?.refreshing,
		).toBe(true);
		gate.resolve(balance("20"));
		await probing;
		expect(getDeepSeekQuotaSnapshot(config.id)?.balances[0]?.remaining).toBe(9);
		// Match the canonical fingerprint used by the template's Auto routing reader.
		expect(
			quotaStore.peekForIdentity(
				second.id,
				deepSeekQuotaIdentity(withProviderKey(saved(config.id), second)),
			)?.balances[0]?.remaining,
		).toBe(20);
		expect(
			readQuotaSnapshots(true, false).entries.find((entry) => entry.credentialId === second.id)
				?.snapshot?.balances[0]?.remaining,
		).toBe(20);
		for (const change of ["network", "headers", "key"] as const) {
			const late = Promise.withResolvers<Response>();
			respond = async () => late.promise;
			const stale = refreshQuotaSnapshots({ groupId: config.id, credentialId: second.id });
			if (change === "network") store.update(second.id, { network: { proxy: { mode: "direct" } } });
			else if (change === "headers")
				store.update(second.id, {
					network: { proxy: { mode: "direct" }, extraHeaders: { "X-Key-Route": "new" } },
				});
			else store.update(second.id, { apiKey: "sk-replaced" });
			expect(getDeepSeekQuotaSnapshot(config.id, second.id)).toBeUndefined();
			respond = async () => balance("30");
			await refreshQuotaSnapshots({ groupId: config.id, credentialId: second.id });
			late.resolve(balance("99"));
			await stale;
			expect(getDeepSeekQuotaSnapshot(config.id, second.id)?.balances[0]?.remaining).toBe(30);
			expect(getDeepSeekQuotaSnapshot(config.id)?.balances[0]?.remaining).toBe(9);
		}
	});

	test("requests skip a key DeepSeek reports as unavailable, until every key is", async () => {
		const config = useProvider(provider("ds-unavailable", "https://api.deepseek.com/v1"));
		const second = getProviderKeyStore().add(config.id, { apiKey: "sk-two" });
		let unavailable = ["Bearer sk-one"];
		// The balance itself is not zero: only the reported availability rules the key out.
		respond = async (_url, init) =>
			Response.json({
				...body,
				is_available: !unavailable.includes(new Headers(init.headers).get("Authorization") ?? ""),
			});
		await refreshQuotaSnapshots({ groupId: config.id });
		expect(selectProviderKey(config.id)?.id).toBe(second.id);
		expect(keyCooldown(config.id)?.reason).toBe("quota");
		unavailable = ["Bearer sk-one", "Bearer sk-two"];
		await refreshQuotaSnapshots({ groupId: config.id });
		// As with used-up windows, a request still goes out so the upstream error is reported.
		expect(selectProviderKey(config.id)).toBeDefined();
		respond = async () => new Response(null, { status: 500 });
		await refreshQuotaSnapshots({ groupId: config.id });
		expect(selectProviderKey(config.id)?.id).toBe(config.id);
		expect(keyCooldown(config.id)).toBeUndefined();
	});

	test("the balance request uses the first key's own proxy", async () => {
		const config = useProvider(provider("ds-proxy", "https://api.deepseek.com/v1"));
		getProviderKeyStore().update(config.id, {
			network: { proxy: { mode: "custom", url: "http://key.proxy.invalid:8080" } },
		});
		let proxyUrl: string | undefined;
		respond = async (_url, _init, transport) => {
			proxyUrl = transport?.proxyUrl;
			return Response.json(body);
		};
		await refreshDeepSeekBalance(config.id);
		expect(proxyUrl).toBe("http://key.proxy.invalid:8080");
		expect(quotaStore.peek(config.id)?.balances[0]?.remaining).toBe(12.5);
	});

	test("the Anthropic preset endpoint is a DeepSeek balance source too", async () => {
		const config = useProvider(provider("ds-anthropic", "https://api.deepseek.com/anthropic/v1"));
		let requested = "";
		respond = async (url) => {
			requested = url;
			return Response.json(body);
		};
		syncDeepSeekBalanceCache();
		await refreshDeepSeekBalance(config.id);
		expect(requested).toBe("https://api.deepseek.com/user/balance");
		expect(quotaStore.peek(config.id)?.balances[0]?.unit).toBe("CNY");
	});
});

describe("relay balance after the endpoint changed families", () => {
	test("another source's snapshot under the same credential id is not served as a balance", async () => {
		const { providerBalanceCache } = await import("../provider-balance-cache");
		const config = useProvider(
			provider("relay-switch", "https://relay.example/v1", "sk-one", "completions-compatible"),
		);
		respond = async () =>
			Response.json({ mode: "unrestricted", isValid: true, balance: 12, unit: "USD" });
		expect((await providerBalanceCache.request(config.id))?.status).toBe("supported");
		// A late Kimi refresh writes the same credential id under its own identity.
		quotaStore.set(config.id, '["https://api.kimi.com/coding/v1","sk-one"]', {
			fetchedAt: Date.now(),
			scope: "subscription",
			windows: [{ kind: "5h", usedRatio: 0.4, resetsAt: null }],
			balances: [],
			detail: { fiveHour: null, weekly: null, monthly: null, extraWindows: [] },
		});
		expect(providerBalanceCache.peek(config.id)?.balance).toBeNull();
		// The next read recovers by probing again instead of serving the foreign snapshot.
		providerBalanceCache.read(config.id);
		await providerBalanceCache.request(config.id);
		expect(providerBalanceCache.peek(config.id)?.balance?.amounts[0]?.remaining).toBe(12);
		providerBalanceCache.sync();
	});
});

describe("relay / site quota probe", () => {
	test("requests skip a relay key whose subscription has expired", async () => {
		const { providerBalanceCache } = await import("../provider-balance-cache");
		const config = useProvider(
			provider("relay-expired", "https://relay.example/v1", "sk-one", "completions-compatible"),
		);
		const second = getProviderKeyStore().add(config.id, { apiKey: "sk-two" });
		const expiry = { "Bearer sk-one": -60_000, "Bearer sk-two": 60_000 };
		respond = async (_url, init) =>
			Response.json({
				mode: "unrestricted",
				isValid: true,
				unit: "USD",
				planName: "Plan",
				subscription: {
					monthly_limit_usd: 10,
					monthly_usage_usd: 1,
					expires_at: new Date(
						Date.now() +
							expiry[new Headers(init.headers).get("Authorization") as keyof typeof expiry],
					).toISOString(),
				},
			});
		expect(selectProviderKey(config.id)?.id).toBe(config.id);
		await providerBalanceCache.request(config.id);
		expect(selectProviderKey(config.id)?.id).toBe(second.id);
		// The summary follows the key requests now use.
		expect(providerBalanceCache.quotaSnapshot(config.id)?.credentialId).toBe(second.id);
	});

	test("key balance: amounts become balances, the endpoint stays in detail", async () => {
		respond = async () =>
			Response.json({ mode: "unrestricted", isValid: true, balance: 12, unit: "USD" });
		const config = provider("relay", "https://relay.example/v1");
		const snapshot = await probeRelayQuota(
			{ id: config.id, providerId: config.id, config },
			AbortSignal.timeout(5_000),
		);
		expect(snapshot.scope).toBe("wallet");
		expect(snapshot.balances).toEqual([{ unit: "USD", remaining: 12 }]);
		expect(snapshot.detail).toMatchObject({
			status: "supported",
			adapter: "sub2api",
			endpoint: { root: "https://relay.example" },
		});
	});

	test("site credit: plan, total and unlimited flags", async () => {
		respond = async () =>
			Response.json({
				success: true,
				data: { quota: 5_000_000, used_quota: 1_000_000, group: "vip" },
			});
		const config = {
			...provider("site", "https://relay.example/v1"),
			quotaSiteUrl: "https://relay.example",
			quotaAccessToken: "site-token",
			quotaUserId: "42",
		};
		const snapshot = await probeRelayQuota(
			{ id: config.id, providerId: config.id, config },
			AbortSignal.timeout(5_000),
		);
		expect(snapshot.scope).toBe("wallet");
		expect(snapshot.plan).toBe("vip");
		expect(snapshot.balances).toEqual([{ unit: "USD", remaining: 10, total: 12 }]);
	});
});
