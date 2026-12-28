import { afterEach, describe, expect, test } from "bun:test";
import { buildModelMenuProviderBadges } from "@frontend/components/narrator/model/use-model-menu-provider-badges";
import { resolveCredentialDisplayName } from "@server/lib/credential-display-name";
import { HOST_RESERVED_PREFIXES } from "@server/services/plugin-provider-registry";
import type { QuotaSnapshotEntry } from "@shared/quota-snapshot";
import { AgyTransportError } from "../agy/acp-transport";
import {
	type AgyAccountIndex,
	AgyAccounts,
	type AgyAccountStorage,
	identifyCredential,
	isAgyAuthError,
	isQuotaExhaustedError,
} from "../agy/agy-accounts";
import { renderInputItemsToPromptBlocks } from "../agy/agy-history";
import {
	type AgyKeyringCredential,
	decodeMacKeyringValue,
	macKeyringWriteCommand,
} from "../agy/agy-keyring";
import {
	AGY_NETWORK_ERROR,
	cancelAgyLogin,
	findAgyAuthUrl,
	getAgyLogin,
	openAgyLogin,
	resetAgyLoginFlowForTest,
	submitAgyLogin,
} from "../agy/agy-login";
import { parseAgyCatalogFromConfigOptions } from "../agy/agy-models";
import { agyGroupToQuotaSnapshot, parseAgyUsageJson } from "../agy/agy-quota";
import { AgySessionPool } from "../agy/agy-session-pool";
import { mapReasoningEffortToAgyThoughtLevel } from "../agy/agy-thought-level";

function makeMemoryStorage(supported = true): {
	storage: AgyAccountStorage;
	keyring: Map<string, AgyKeyringCredential>;
	getIndex: () => AgyAccountIndex;
} {
	let index: AgyAccountIndex = { accounts: [] };
	const keyring = new Map<string, AgyKeyringCredential>();
	const keyOf = (id?: string) => (id ? `backup:${id}` : "live");
	const storage: AgyAccountStorage = {
		isSupported: async () => supported,
		load: async () => structuredClone(index),
		save: async (state) => {
			index = structuredClone(state);
		},
		readCredential: async (id) => {
			const hit = keyring.get(keyOf(id));
			return hit ? { ...hit } : null;
		},
		writeCredential: async (cred, id) => {
			keyring.set(keyOf(id), { ...cred });
		},
		deleteCredential: async (id) => {
			keyring.delete(keyOf(id));
		},
	};
	return { storage, keyring, getIndex: () => index };
}

function makeCred(email: string, refresh: string, sub?: string): AgyKeyringCredential {
	const payload = sub
		? Buffer.from(JSON.stringify({ sub, email }), "utf8").toString("base64url")
		: undefined;
	return {
		userName: "antigravity",
		value: JSON.stringify({
			id_token_email: email,
			token: {
				access_token: `access-${refresh}`,
				refresh_token: refresh,
				...(payload ? { id_token: `hdr.${payload}.sig` } : {}),
			},
		}),
	};
}

describe("agy accounts, login, quota & thought level", () => {
	afterEach(() => {
		resetAgyLoginFlowForTest();
	});

	test("identifyCredential prioritizes JWT sub, then email, then refresh_token", () => {
		const withSub = identifyCredential(makeCred("Alice@Example.com", "ref1", "sub-123").value);
		const sameSubDifferentEmail = identifyCredential(
			makeCred("other@example.com", "ref2", "sub-123").value,
		);
		expect(withSub?.id).toBeTruthy();
		expect(withSub?.id).toBe(sameSubDifferentEmail?.id);
		expect(withSub?.email).toBe("Alice@Example.com");

		const emailOnlyA = identifyCredential(makeCred("Bob@Example.com", "r1").value);
		const emailOnlyB = identifyCredential(makeCred("bob@example.com", "r2").value);
		expect(emailOnlyA?.id).toBe(emailOnlyB?.id);

		const refreshOnly = identifyCredential(
			JSON.stringify({ token: { refresh_token: "only-refresh" } }),
		);
		expect(refreshOnly?.id).toBeTruthy();
		expect(identifyCredential("not-json")).toBeNull();
	});

	test("AgyAccounts supports sync, switch, note, enable/disable, failover rotation, and remove", async () => {
		const { storage, keyring } = makeMemoryStorage(true);
		const accounts = new AgyAccounts(storage);

		const credA = makeCred("a@example.com", "ref-a");
		const credB = makeCred("b@example.com", "ref-b");
		const credC = makeCred("c@example.com", "ref-c");

		keyring.set("live", credA);
		const syncedA = await accounts.syncCurrent();
		expect(syncedA.accounts).toHaveLength(1);
		const idA = syncedA.accounts[0]?.id as string;
		expect(syncedA.activeId).toBe(idA);

		// Simulate logging into B and C.
		keyring.set("live", credB);
		const accB = await accounts.captureCurrent();
		expect(accB?.email).toBe("b@example.com");
		const idB = accB?.id as string;

		keyring.set("live", credC);
		const accC = await accounts.captureCurrent();
		const idC = accC?.id as string;

		// Add note & disable B for auto-failover.
		await accounts.setNote(idA, "  Primary Work  ");
		await accounts.setEnabled(idB, false);
		const afterMeta = await accounts.state();
		expect(afterMeta.accounts.find((a) => a.id === idA)?.note).toBe("Primary Work");
		expect(afterMeta.accounts.find((a) => a.id === idB)?.disabled).toBe(true);

		// Failover from C skips disabled B and chooses A.
		const next = await accounts.nextFailoverAccount(new Set([idC]));
		expect(next?.id).toBe(idA);

		// Switch from C to A updates live keyring and activeId cleanly.
		await accounts.switchTo(idA);
		expect((await accounts.state()).activeId).toBe(idA);
		expect(keyring.get("live")?.value).toBe(credA.value);

		// Removing active account A also clears live keyring so syncCurrent does not revive it.
		await accounts.remove(idA);
		expect(keyring.get("live")).toBeUndefined();
		expect((await accounts.state()).activeId).toBeUndefined();
		expect((await accounts.state()).accounts.map((a) => a.id).sort()).toEqual([idB, idC].sort());
	});

	test("AgyAccounts degrades gracefully when OS keyring is unsupported", async () => {
		const { storage } = makeMemoryStorage(false);
		const accounts = new AgyAccounts(storage);
		expect(await accounts.isKeyringAvailable()).toBe(false);
		expect(await accounts.syncCurrent()).toEqual({ accounts: [] });
		expect(await accounts.captureCurrent()).toBeNull();
		expect(await accounts.nextFailoverAccount(new Set())).toBeNull();
	});

	test("isQuotaExhaustedError and isAgyAuthError classify errors accurately", () => {
		expect(
			isQuotaExhaustedError(
				new AgyTransportError("limit hit", { data: { reason: "QUOTA_EXCEEDED" } }),
			),
		).toBe(true);
		expect(isQuotaExhaustedError(new Error("Your quota has been exhausted"))).toBe(true);
		expect(isQuotaExhaustedError(new Error("RESOURCE_EXHAUSTED"))).toBe(true);
		expect(isQuotaExhaustedError(new Error("配额已耗尽"))).toBe(true);
		expect(isQuotaExhaustedError(new Error("syntax error"))).toBe(false);

		expect(isAgyAuthError(new Error("Login required to continue"))).toBe(true);
		expect(isAgyAuthError(new AgyTransportError("unauthenticated", { code: -32000 }))).toBe(true);
		expect(isAgyAuthError(new Error("network timeout"))).toBe(false);
	});

	test("findAgyAuthUrl only accepts Google OAuth URLs with client_id", () => {
		const valid =
			"Please open https://accounts.google.com/o/oauth2/v2/auth?client_id=123&redirect_uri=http%3A%2F%2F127.0.0.1%3A9999%2Fcb&state=abc to sign in";
		expect(findAgyAuthUrl(valid)).toBe(
			"https://accounts.google.com/o/oauth2/v2/auth?client_id=123&redirect_uri=http%3A%2F%2F127.0.0.1%3A9999%2Fcb&state=abc",
		);
		expect(findAgyAuthUrl("https://evil.example.com/o/oauth2/auth?client_id=123")).toBeUndefined();
		expect(findAgyAuthUrl("https://accounts.google.com/o/oauth2/auth")).toBeUndefined();
	});

	test("login flow validates callback URL, captures credential, and handles network failures", async () => {
		let fp = "before";
		let submitFn: ((code: string) => void) | undefined;
		const finished = Promise.withResolvers<void>();
		const coordinator = {
			resolveExecutable: () => "/fake/agy",
			withAccountLock: async <T>(work: () => Promise<T>) => work(),
			changeAccount: async <T>(work: () => Promise<T>) => work(),
		};

		const started = openAgyLogin("admin-1", coordinator, {
			accounts: {
				isKeyringAvailable: async () => true,
				captureCurrent: async () => null,
				currentFingerprint: async () => fp,
			},
			start: (_exe, onUrl) => {
				queueMicrotask(() =>
					onUrl(
						"https://accounts.google.com/o/oauth2/v2/auth?client_id=cid&redirect_uri=http%3A%2F%2F127.0.0.1%3A8080%2Fcb&state=xyz",
					),
				);
				return {
					submit: async (code) => {
						submitFn?.(code);
						fp = "after";
						finished.resolve();
					},
					finished: finished.promise,
				};
			},
		});

		await new Promise((r) => setTimeout(r, 20));
		expect(getAgyLogin("admin-1", started.id).state).toBe("waiting");

		// Mismatched state must be rejected.
		await expect(
			submitAgyLogin("admin-1", started.id, "http://127.0.0.1:8080/cb?code=ok&state=wrong"),
		).rejects.toThrow("回调地址不匹配");

		let received = "";
		submitFn = (code) => {
			received = code;
		};
		await submitAgyLogin("admin-1", started.id, "http://127.0.0.1:8080/cb?code=authcode&state=xyz");
		expect(received).toBe("http://127.0.0.1:8080/cb?code=authcode&state=xyz");
		await new Promise((r) => setTimeout(r, 20));
		expect(getAgyLogin("admin-1", started.id).state).toBe("success");

		// Network error redacts raw diagnostics.
		resetAgyLoginFlowForTest();
		const netFlow = openAgyLogin("admin-1", coordinator, {
			accounts: {
				isKeyringAvailable: async () => true,
				captureCurrent: async () => null,
				currentFingerprint: async () => "same",
			},
			start: (_exe, _onUrl, _signal, onOutput) => {
				onOutput?.("dial tcp 142.250.1.1:443: connectex: connection attempt failed");
				return {
					submit: async () => undefined,
					finished: Promise.resolve(),
				};
			},
		});
		await new Promise((r) => setTimeout(r, 25));
		const failedStatus = getAgyLogin("admin-1", netFlow.id);
		expect(failedStatus.state).toBe("failed");
		expect(failedStatus.error).toBe(AGY_NETWORK_ERROR);
		expect(failedStatus.diagnostics).toBeUndefined();

		// Cancel test.
		resetAgyLoginFlowForTest();
		const neverFinishes = Promise.withResolvers<void>();
		const cancelFlow = openAgyLogin("admin-1", coordinator, {
			accounts: {
				isKeyringAvailable: async () => true,
				captureCurrent: async () => null,
				currentFingerprint: async () => "same",
			},
			start: (_exe, _onUrl, signal) => {
				signal.addEventListener("abort", () => neverFinishes.resolve(), { once: true });
				return { submit: async () => undefined, finished: neverFinishes.promise };
			},
		});
		cancelAgyLogin("admin-1", cancelFlow.id);
		await new Promise((r) => setTimeout(r, 20));
		expect(getAgyLogin("admin-1", cancelFlow.id).state).toBe("cancelled");
	});

	test("waiting for the person in the browser does not hold the account lock", async () => {
		resetAgyLoginFlowForTest();
		const pool = new AgySessionPool();
		const finished = Promise.withResolvers<void>();
		let fingerprint = "before";
		const flow = openAgyLogin(
			"admin-2",
			{
				resolveExecutable: () => "/fake/agy",
				withAccountLock: (work, signal) => pool.withAccountLock(work, signal),
				changeAccount: (work, signal) => pool.changeAccount(work, signal),
			},
			{
				accounts: {
					isKeyringAvailable: async () => true,
					captureCurrent: async () => null,
					currentFingerprint: async () => fingerprint,
				},
				start: (_exe, onUrl) => {
					onUrl("https://accounts.google.com/o/oauth2/v2/auth?client_id=cid");
					return {
						submit: async () => {
							fingerprint = "after";
							finished.resolve();
						},
						finished: finished.promise,
					};
				},
			},
		);
		await Bun.sleep(10);
		expect(getAgyLogin("admin-2", flow.id).state).toBe("waiting");
		// A request and an automatic switch both get through while the login is open.
		(await pool.beginStep(AbortSignal.timeout(1_000)))();
		expect(await pool.changeAccount(async () => "switched", AbortSignal.timeout(1_000))).toBe(
			"switched",
		);
		await submitAgyLogin("admin-2", flow.id, "code");
		await Bun.sleep(10);
		expect(getAgyLogin("admin-2", flow.id).state).toBe("success");
	});

	test("macOS keychain values use go-keyring's encoding", () => {
		const raw = makeCred("one@example.com", "r1").value;
		const base64 = Buffer.from(raw).toString("base64");
		expect(decodeMacKeyringValue(`go-keyring-base64:${base64}`)).toBe(raw);
		expect(decodeMacKeyringValue(`go-keyring-encoded:${Buffer.from(raw).toString("hex")}`)).toBe(
			raw,
		);
		expect(decodeMacKeyringValue(raw)).toBe(raw);
		expect(macKeyringWriteCommand("gemini", "antigravity", raw)).toBe(
			`add-generic-password -U -s "gemini" -a "antigravity" -w "go-keyring-base64:${base64}"\n`,
		);
		// `security -i` would cut the line and store half a credential.
		expect(() => macKeyringWriteCommand("gemini", "antigravity", "x".repeat(3_100))).toThrow(
			"长度超出 macOS 钥匙串限制",
		);
	});

	test("parseAgyUsageJson and agyGroupToQuotaSnapshot convert native agy usage --json output", () => {
		const sample = `Warning: test line\n${JSON.stringify({
			status: "SUCCESS",
			command: {
				name: "usage",
				data: {
					groups: [
						{
							name: "Gemini Models",
							buckets: [
								{
									id: "gemini-weekly",
									name: "Weekly Limit Remaining",
									window: "weekly",
									remaining_fraction: 0.58,
									reset_time: "2026-12-13T06:54:47Z",
								},
								{
									id: "gemini-5h",
									name: "Five Hour Limit Remaining",
									window: "5h",
									remaining_fraction: 0.99,
									reset_time: "2026-12-07T10:59:45Z",
								},
							],
						},
					],
				},
			},
		})}`;

		const parsed = parseAgyUsageJson(sample, "2026-12-07T06:00:00.000Z");
		expect(parsed).not.toBeNull();
		const firstGroup = parsed?.groups[0];
		expect(firstGroup).toBeDefined();
		if (!firstGroup) return;
		const snap = agyGroupToQuotaSnapshot(firstGroup, Date.parse("2026-12-07T06:00:00.000Z"));
		expect(snap.scope).toBe("subscription");
		expect(snap.plan).toBe("Gemini Models");
		expect(snap.windows).toHaveLength(2);
		expect(snap.windows[0]?.kind).toBe("weekly");
		expect(snap.windows[0]?.usedRatio).toBeCloseTo(0.42, 6);
		expect(snap.windows[0]?.resetsAt).toBe(Date.parse("2026-12-13T06:54:47Z"));
		expect(snap.windows[1]?.kind).toBe("5h");
		expect(snap.windows[1]?.usedRatio).toBeCloseTo(0.01, 6);
	});

	test("mapReasoningEffortToAgyThoughtLevel and parseAgyCatalogFromConfigOptions work accurately", () => {
		expect(mapReasoningEffortToAgyThoughtLevel("max")).toBe("xhigh");
		expect(mapReasoningEffortToAgyThoughtLevel("none")).toBe("low");
		expect(mapReasoningEffortToAgyThoughtLevel(undefined, "high")).toBe("high");
		expect(mapReasoningEffortToAgyThoughtLevel("xhigh", undefined, ["low", "medium"])).toBe(
			"medium",
		);

		const catalog = parseAgyCatalogFromConfigOptions([
			{
				id: "model",
				currentValue: "gemini-4-neon",
				options: [
					{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
					{ value: "claude-opus-5-5", name: "Claude Opus 5.5" },
				],
			},
			{
				id: "thought_level",
				currentValue: "high",
				options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
			},
		]);
		expect(catalog.models).toHaveLength(2);
		expect(catalog.defaultModel).toBe("gemini-4-neon");
		expect(catalog.defaultThoughtLevel).toBe("high");
		expect(catalog.thoughtLevels).toEqual(["low", "medium", "high", "xhigh"]);
	});

	test("buildModelMenuProviderBadges shows active Antigravity account with plan labels and hides when disabled", () => {
		const now = Date.parse("2026-12-07T06:00:00.000Z");
		const entries: QuotaSnapshotEntry[] = [
			{
				groupId: "antigravity:acc-active:Gemini Models",
				prefix: "antigravity",
				templateId: "antigravity",
				credentialId: "acc-active",
				source: "probe",
				supported: true,
				primary: true,
				snapshot: {
					fetchedAt: now,
					scope: "subscription",
					plan: "Gemini Models",
					windows: [{ kind: "5h", usedRatio: 0.1, resetsAt: now + 3_600_000 }],
					balances: [],
				},
			},
			{
				groupId: "antigravity:acc-active:Claude and GPT models",
				prefix: "antigravity",
				templateId: "antigravity",
				credentialId: "acc-active",
				source: "probe",
				supported: true,
				primary: true,
				snapshot: {
					fetchedAt: now,
					scope: "subscription",
					plan: "Claude and GPT models",
					windows: [{ kind: "5h", usedRatio: 0.5, resetsAt: now + 3_600_000 }],
					balances: [],
				},
			},
			{
				groupId: "antigravity:acc-inactive:Gemini Models",
				prefix: "antigravity",
				templateId: "antigravity",
				credentialId: "acc-inactive",
				source: "probe",
				supported: true,
				primary: false,
				snapshot: {
					fetchedAt: now,
					scope: "subscription",
					plan: "Gemini Models",
					windows: [{ kind: "5h", usedRatio: 0.95, resetsAt: now + 3_600_000 }],
					balances: [],
				},
			},
		];
		const t = (key: string) => key;
		const result = buildModelMenuProviderBadges(entries, now, t);
		const badge = result.providerBadges?.antigravity;
		expect(badge).toBeDefined();
		expect(badge?.bars?.map((b) => b.label)).toEqual([
			"Gemini · quotaSnapshot.window.5h",
			"Claude/GPT · quotaSnapshot.window.5h",
		]);
		const agentDisabledResult = buildModelMenuProviderBadges(entries, now, t, {
			agent: { disabledProviders: ["antigravity"] },
		});
		expect(agentDisabledResult.providerBadges?.antigravity).toBeUndefined();
	});

	test("reserves antigravity prefix, resolves fallback credential display names, and strips data: base64 prefixes", () => {
		expect(HOST_RESERVED_PREFIXES.has("antigravity")).toBe(true);
		expect(resolveCredentialDisplayName("antigravity", "unindexed-acc-id")).toBe(
			"unindexed-acc-id",
		);
		const blocks = renderInputItemsToPromptBlocks([
			{
				envelopeId: "img-1",
				role: "user",
				text: "Check image",
				images: [
					{
						format: "png",
						mediaType: "image/png",
						base64: "data:image/png;base64,iVBORw0KGgo=",
					},
				],
			},
		]);
		expect(blocks).toEqual([
			{ type: "text", text: "Check image" },
			{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
		]);
	});
});
