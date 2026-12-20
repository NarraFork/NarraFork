import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexManager } from "../codex-manager";
import { type CodexUsageResult, isUnauthorizedCodexUsageError } from "../codex-usage";
import { readSecretJSON } from "../secret-store";

/** Credential files are encrypted at rest; tests compare their decrypted JSON. */
const secretText = (path: string) => JSON.stringify(readSecretJSON(path));

function createManagerWithOneCredential(
	id: string,
	overrides: Record<string, unknown> = {},
): { manager: CodexManager; tmpHome: string } {
	const tmpHome = mkdtempSync(join(tmpdir(), "narrafork-codex-usage-"));
	const narraforkDir = join(tmpHome, ".narrafork");
	mkdirSync(narraforkDir, { recursive: true });

	const now = Date.now();
	const payload = [
		{
			id,
			refreshToken: `rt-${id}`,
			accessToken: `at-${id}`,
			expiresAt: now + 30 * 60_000,
			accountId: `acc-${id}`,
			priority: 0,
			disabled: false,
			...overrides,
		},
	];
	writeFileSync(join(narraforkDir, "codex-credentials.json"), JSON.stringify(payload, null, 2));
	writeFileSync(join(narraforkDir, "codex-stats.json"), JSON.stringify({}, null, 2));

	const manager = new CodexManager({ homeDir: tmpHome, registerProcessHooks: false });
	return { manager, tmpHome };
}

function createUsageResponse(primaryUsedPercent: number, resetAtSec: number): Response {
	return createUsageResponseWithWeekly(primaryUsedPercent, resetAtSec);
}

function createMonthlyUsageResponse(
	usedPercent: number,
	resetAtSec: number,
	additionalUsedPercent?: number,
): Response {
	return new Response(
		JSON.stringify({
			plan_type: "team",
			rate_limit: {
				allowed: usedPercent < 100,
				limit_reached: usedPercent >= 100,
				primary_window: {
					used_percent: usedPercent,
					limit_window_seconds: 30 * 24 * 60 * 60,
					reset_after_seconds: Math.max(resetAtSec - Math.floor(Date.now() / 1000), 0),
					reset_at: resetAtSec,
				},
				secondary_window: null,
			},
			code_review_rate_limit: {
				allowed: true,
				limit_reached: false,
				primary_window: null,
				secondary_window: null,
			},
			additional_rate_limits:
				additionalUsedPercent === undefined
					? []
					: [
							{
								allowed: additionalUsedPercent < 100,
								limit_reached: additionalUsedPercent >= 100,
								primary_window: {
									used_percent: additionalUsedPercent,
									limit_window_seconds: 18_000,
									reset_after_seconds: 3_600,
									reset_at: Math.floor(Date.now() / 1000) + 3_600,
								},
								secondary_window: null,
							},
						],
		}),
		{ status: 200, headers: { "Content-Type": "application/json" } },
	);
}

function createJwt(payload: Record<string, unknown>): string {
	const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
	const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
	return `${header}.${body}.signature`;
}

function createUsageResponseWithWeekly(
	primaryUsedPercent: number,
	primaryResetAtSec: number,
	weeklyUsedPercent?: number,
	weeklyResetAtSec?: number,
	credits?: CodexUsageResult["credits"],
): Response {
	return new Response(
		JSON.stringify({
			plan_type: "plus",
			...(credits ? { credits } : {}),
			rate_limit: {
				allowed: true,
				limit_reached: primaryUsedPercent >= 100 || (weeklyUsedPercent ?? 0) >= 100,
				primary_window: {
					used_percent: primaryUsedPercent,
					limit_window_seconds: 18_000,
					reset_after_seconds: Math.max(primaryResetAtSec - Math.floor(Date.now() / 1000), 0),
					reset_at: primaryResetAtSec,
				},
				secondary_window:
					weeklyUsedPercent === undefined || weeklyResetAtSec === undefined
						? null
						: {
								used_percent: weeklyUsedPercent,
								limit_window_seconds: 604_800,
								reset_after_seconds: Math.max(weeklyResetAtSec - Math.floor(Date.now() / 1000), 0),
								reset_at: weeklyResetAtSec,
							},
			},
			code_review_rate_limit: {
				allowed: true,
				limit_reached: false,
				primary_window: null,
				secondary_window: null,
			},
			additional_rate_limits: [],
		}),
		{
			status: 200,
			headers: { "Content-Type": "application/json" },
		},
	);
}

function createManagerWithCachedUsageCredentials(
	creds: Array<{ id: string; priority: number; weeklyUsedPercent: number; weeklyResetAt: number }>,
): { manager: CodexManager; tmpHome: string } {
	const tmpHome = mkdtempSync(join(tmpdir(), "narrafork-codex-usage-"));
	const narraforkDir = join(tmpHome, ".narrafork");
	mkdirSync(narraforkDir, { recursive: true });

	const now = Date.now();
	const payload = creds.map((cred) => ({
		id: cred.id,
		refreshToken: `rt-${cred.id}`,
		accessToken: `at-${cred.id}`,
		expiresAt: now + 30 * 60_000,
		accountId: `acc-${cred.id}`,
		priority: cred.priority,
		disabled: false,
		usage: {
			plan_type: "plus",
			primary_window: {
				used_percent: 50,
				remaining_percent: 50,
				reset_at: Math.floor((now + 60 * 60_000) / 1000),
				reset_after_seconds: 60 * 60,
				window_type: "5h",
			},
			secondary_window: {
				used_percent: cred.weeklyUsedPercent,
				remaining_percent: 100 - cred.weeklyUsedPercent,
				reset_at: cred.weeklyResetAt,
				reset_after_seconds: Math.max(cred.weeklyResetAt - Math.floor(now / 1000), 0),
				window_type: "weekly",
			},
			queriedAt: new Date(now).toISOString(),
		},
	}));
	writeFileSync(join(narraforkDir, "codex-credentials.json"), JSON.stringify(payload, null, 2));
	writeFileSync(join(narraforkDir, "codex-stats.json"), JSON.stringify({}, null, 2));

	const manager = new CodexManager({ homeDir: tmpHome, registerProcessHooks: false });
	return { manager, tmpHome };
}

const tempHomes: string[] = [];
const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
	for (const p of tempHomes.splice(0)) {
		rmSync(p, { recursive: true, force: true });
	}
});

describe("CodexManager credit quota", () => {
	const credits = { has_credits: true, unlimited: false, balance: "1e-9999" };

	function exhaustedUsage(): CodexUsageResult {
		return {
			plan_type: "plus",
			queriedAt: new Date().toISOString(),
			primary_window: {
				used_percent: 100,
				remaining_percent: 0,
				reset_at: Math.floor(Date.now() / 1000) + 3_600,
				reset_after_seconds: 3_600,
				window_type: "5h",
			},
			credits,
		};
	}

	function mockExhaustedUsage() {
		globalThis.fetch = (async () =>
			createUsageResponseWithWeekly(
				100,
				Math.floor(Date.now() / 1000) + 3_600,
				undefined,
				undefined,
				credits,
			)) as unknown as typeof fetch;
	}

	test("defaults legacy snapshots to false and persists updates across reload", () => {
		const { manager, tmpHome } = createManagerWithOneCredential("credit-settings");
		tempHomes.push(tmpHome);
		expect(manager.snapshot().entries[0]?.useCreditQuota).toBe(false);
		manager.updateCredential("credit-settings", { useCreditQuota: true });
		manager.updateCredential("credit-settings", { displayName: "Renamed", priority: 5 });
		expect(manager.snapshot().entries[0]).toMatchObject({
			useCreditQuota: true,
			displayName: "Renamed",
			priority: 5,
		});
		const saved = JSON.parse(secretText(join(tmpHome, ".narrafork", "codex-credentials.json")));
		expect(saved[0].useCreditQuota).toBe(true);
		const reloaded = new CodexManager({ homeDir: tmpHome, registerProcessHooks: false });
		expect(reloaded.snapshot().entries[0]?.useCreditQuota).toBe(true);
		manager.updateCredential("credit-settings", { useCreditQuota: false });
		expect(manager.snapshot().entries[0]?.useCreditQuota).toBe(false);
	});

	test.each([true, false])(
		"cached exhausted windows require opt-in=%s despite positive credits",
		async (useCreditQuota) => {
			const { manager, tmpHome } = createManagerWithOneCredential("cached-credits", {
				useCreditQuota,
				usage: exhaustedUsage(),
			});
			tempHomes.push(tmpHome);
			expect(manager.snapshot().entries[0]?.disabled).toBe(!useCreditQuota);
			if (useCreditQuota) {
				expect((await manager.acquireContext()).id).toBe("cached-credits");
				manager.updateCredential("cached-credits", { useCreditQuota: false });
				expect(manager.snapshot().entries[0]).toMatchObject({
					disabled: true,
					disabledReason: "quota_exhausted",
					useCreditQuota: false,
				});
				expect(manager.snapshot().available).toBe(0);
			}
		},
	);

	test.each([
		{ has_credits: false, unlimited: false, balance: "5" },
		{ has_credits: true, unlimited: false, balance: "0" },
	])("opt-in does not bypass exhausted quota with unspendable credits %j", (credits) => {
		const { manager, tmpHome } = createManagerWithOneCredential("empty-credits", {
			useCreditQuota: true,
			usage: { ...exhaustedUsage(), credits },
		});
		tempHomes.push(tmpHome);
		expect(manager.snapshot().entries[0]).toMatchObject({
			disabled: true,
			disabledReason: "quota_exhausted",
		});
	});

	test.each([undefined, { has_credits: true, unlimited: false, balance: "0" }])(
		"refresh disables a credit-funded credential when credits become %j",
		async (remainingCredits) => {
			const { manager, tmpHome } = createManagerWithOneCredential("drained-credits", {
				useCreditQuota: true,
				usage: { ...exhaustedUsage(), reset_credits_available: 10 },
			});
			tempHomes.push(tmpHome);
			expect(manager.snapshot().available).toBe(1);
			globalThis.fetch = (async () =>
				createUsageResponseWithWeekly(
					100,
					Math.floor(Date.now() / 1000) + 3_600,
					undefined,
					undefined,
					remainingCredits,
				)) as unknown as typeof fetch;
			await manager.getUsage("drained-credits");
			expect(manager.snapshot().entries[0]).toMatchObject({
				disabled: true,
				disabledReason: "quota_exhausted",
			});
		},
	);

	test("enabling does not revive stale quota state; a fresh credit balance does", async () => {
		const { manager, tmpHome } = createManagerWithOneCredential("recover-credits", {
			disabled: true,
			disabledReason: "quota_exhausted",
			quotaResetsAt: Date.now() + 3_600_000,
			usage: exhaustedUsage(),
		});
		tempHomes.push(tmpHome);
		manager.updateCredential("recover-credits", { useCreditQuota: true });
		expect(manager.snapshot().entries[0]?.disabled).toBe(true);
		mockExhaustedUsage();
		await manager.getUsage("recover-credits");
		expect(manager.snapshot().entries[0]).toMatchObject({ disabled: false, useCreditQuota: true });
		expect(manager.snapshot().entries[0]?.disabledReason).toBeUndefined();
		expect(manager.snapshot().entries[0]?.quotaResetsAt).toBeUndefined();
	});

	test.each(["manual", "banned", "too_many_failures"])(
		"fresh credits cannot recover %s disables",
		async (disabledReason) => {
			const { manager, tmpHome } = createManagerWithOneCredential("disabled-credits", {
				disabled: true,
				disabledReason,
			});
			tempHomes.push(tmpHome);
			manager.updateCredential("disabled-credits", { useCreditQuota: true });
			mockExhaustedUsage();
			await manager.getUsage("disabled-credits");
			expect(manager.snapshot().entries[0]).toMatchObject({ disabled: true, disabledReason });
		},
	);

	test("upstream quota exhaustion immediately disables even cached positive credits", () => {
		const { manager, tmpHome } = createManagerWithOneCredential("upstream-credits", {
			useCreditQuota: true,
			usage: exhaustedUsage(),
		});
		tempHomes.push(tmpHome);
		expect(manager.reportQuotaExhausted("upstream-credits", Date.now() + 3_600_000)).toBe(false);
		expect(manager.snapshot().entries[0]).toMatchObject({
			disabled: true,
			disabledReason: "quota_exhausted",
		});
	});

	test("upstream-triggered refresh does not waive exhaustion on a fresh positive balance", async () => {
		const { manager, tmpHome } = createManagerWithOneCredential("upstream-refresh", {
			useCreditQuota: true,
			usage: exhaustedUsage(),
		});
		tempHomes.push(tmpHome);
		mockExhaustedUsage();
		const refresh = manager.reportQuotaExhaustedAndRefreshUsage(
			"upstream-refresh",
			Date.now() + 3_600_000,
		);
		expect(manager.snapshot().entries[0]?.disabled).toBe(true);
		expect(await refresh).toBe(false);
		expect(manager.snapshot().entries[0]).toMatchObject({
			disabled: true,
			disabledReason: "quota_exhausted",
			usage: { credits },
		});
	});
});

describe("CodexManager usage quota state", () => {
	test("支持导入只有 access_token 的凭据并且不会尝试刷新", async () => {
		const tmpHome = mkdtempSync(join(tmpdir(), "narrafork-codex-usage-"));
		tempHomes.push(tmpHome);
		const manager = new CodexManager({ homeDir: tmpHome, registerProcessHooks: false });
		const accessToken = createJwt({
			sub: "user-access-only",
			email: "access-only@example.com",
			chatgpt_account_id: "acc-access-only",
		});
		let fetchCalled = false;
		globalThis.fetch = (async () => {
			fetchCalled = true;
			return new Response("should not refresh", { status: 500 });
		}) as unknown as typeof fetch;

		const result = manager.importCredentials([
			{ refreshToken: "", accessToken, displayName: "Access Only" },
		]);
		const ctx = await manager.acquireContext();
		const entry = manager.snapshot().entries[0];

		expect(result).toEqual({ added: 1, duplicates: 0, skipped: 0 });
		expect(ctx.token).toBe(accessToken);
		expect(fetchCalled).toBe(false);
		expect(entry?.accountId).toBe("acc-access-only");
		expect(entry?.email).toBe("access-only@example.com");
	});

	test("导入 at 标记行时从原始名称提取邮箱且不把 token 作为显示名", () => {
		const tmpHome = mkdtempSync(join(tmpdir(), "narrafork-codex-usage-"));
		tempHomes.push(tmpHome);
		const manager = new CodexManager({ homeDir: tmpHome, registerProcessHooks: false });
		const rawLine = "line-user@example.com----password-----at----opaque-access-token";

		const result = manager.importCredentials([
			{ accessToken: "opaque-access-token", displayName: rawLine },
		]);
		const entry = manager.snapshot().entries[0];

		expect(result).toEqual({ added: 1, duplicates: 0, skipped: 0 });
		expect(entry?.email).toBe("line-user@example.com");
		expect(entry?.displayName).toBe("line-user@example.com");
		expect(entry?.displayName).not.toContain("opaque-access-token");
	});

	test("加载已保存的 at 原始显示名时清理 token", () => {
		const { manager, tmpHome } = createManagerWithOneCredential("stored-raw", {
			accessToken: "stored-access-token",
			displayName: "stored-user@example.com----password----at----stored-access-token",
		});
		tempHomes.push(tmpHome);
		const entry = manager.snapshot().entries[0];

		expect(entry?.email).toBe("stored-user@example.com");
		expect(entry?.displayName).toBe("stored-user@example.com");
		expect(entry?.displayName).not.toContain("stored-access-token");
	});

	test("删除凭据后可重新导入相同 token", () => {
		const tmpHome = mkdtempSync(join(tmpdir(), "narrafork-codex-usage-"));
		tempHomes.push(tmpHome);
		const manager = new CodexManager({ homeDir: tmpHome, registerProcessHooks: false });

		expect(
			manager.importCredentials([{ accessToken: "reimport-token", displayName: "Reimport" }]),
		).toEqual({ added: 1, duplicates: 0, skipped: 0 });
		const entry = manager.snapshot().entries[0];
		if (!entry) throw new Error("Expected imported entry");

		manager.removeCredential(entry.id);

		expect(
			manager.importCredentials([{ accessToken: "reimport-token", displayName: "Reimport" }]),
		).toEqual({ added: 1, duplicates: 0, skipped: 0 });
		const snapshot = manager.snapshot();
		expect(snapshot.entries).toHaveLength(1);
		expect(snapshot.currentId).toBe(snapshot.entries[0]?.id);
	});

	test("批量删除所有凭据会清空 currentId", () => {
		const tmpHome = mkdtempSync(join(tmpdir(), "narrafork-codex-usage-"));
		tempHomes.push(tmpHome);
		const manager = new CodexManager({ homeDir: tmpHome, registerProcessHooks: false });
		manager.importCredentials([
			{ accessToken: "batch-token-1", displayName: "Batch Token 1" },
			{ accessToken: "batch-token-2", displayName: "Batch Token 2" },
		]);
		const ids = manager.snapshot().entries.map((entry) => entry.id);

		expect(manager.removeCredentials(ids).removed).toEqual(ids);
		expect(manager.snapshot().currentId).toBe("");
	});

	test("一键清理只删除错误过多和 banned 凭据", () => {
		const tmpHome = mkdtempSync(join(tmpdir(), "narrafork-codex-usage-"));
		tempHomes.push(tmpHome);
		const narraforkDir = join(tmpHome, ".narrafork");
		mkdirSync(narraforkDir, { recursive: true });
		const credentials = [
			{ id: "ok", accessToken: "at-ok", priority: 0, disabled: false },
			{
				id: "manual",
				accessToken: "at-manual",
				priority: 1,
				disabled: true,
				disabledReason: "manual",
			},
			{
				id: "quota",
				accessToken: "at-quota",
				priority: 2,
				disabled: true,
				disabledReason: "quota_exhausted",
			},
			{
				id: "failed",
				accessToken: "at-failed",
				priority: 3,
				disabled: true,
				disabledReason: "too_many_failures",
			},
			{
				id: "banned",
				accessToken: "at-banned",
				priority: 4,
				disabled: true,
				disabledReason: "banned",
			},
		];
		writeFileSync(
			join(narraforkDir, "codex-credentials.json"),
			JSON.stringify(credentials, null, 2),
		);
		writeFileSync(
			join(narraforkDir, "codex-stats.json"),
			JSON.stringify(
				Object.fromEntries(
					credentials.map((credential) => [
						credential.id,
						{ successCount: 0, failureCount: credential.disabled ? 3 : 0 },
					]),
				),
				null,
				2,
			),
		);

		const manager = new CodexManager({ homeDir: tmpHome, registerProcessHooks: false });
		expect(manager.snapshot().unhealthyTotal).toBe(2);

		expect(manager.removeUnhealthyCredentials()).toEqual({
			removed: ["failed", "banned"],
			reasons: ["too_many_failures", "banned"],
		});

		const snapshot = manager.snapshot();
		expect(snapshot.entries.map((entry) => entry.id)).toEqual(["ok", "manual", "quota"]);
		expect(snapshot.unhealthyTotal).toBe(0);
		const persistedCredentials = JSON.parse(
			secretText(join(narraforkDir, "codex-credentials.json")),
		) as Array<{ id: string }>;
		expect(persistedCredentials.map((entry) => entry.id)).toEqual(["ok", "manual", "quota"]);
		manager.dispose();
		const persistedState = JSON.parse(
			readFileSync(join(narraforkDir, "credential-state.json"), "utf-8"),
		) as Record<string, unknown>;
		expect(Object.keys(persistedState).sort()).toEqual(["manual", "ok", "quota"]);
	});

	test("删除分页末尾凭据后快照页码会回退到有效页", () => {
		const tmpHome = mkdtempSync(join(tmpdir(), "narrafork-codex-usage-"));
		tempHomes.push(tmpHome);
		const manager = new CodexManager({ homeDir: tmpHome, registerProcessHooks: false });

		manager.importCredentials([
			{ accessToken: "page-token-1", displayName: "Page Token 1" },
			{ accessToken: "page-token-2", displayName: "Page Token 2" },
			{ accessToken: "page-token-3", displayName: "Page Token 3" },
		]);
		const lastPageEntry = manager.snapshot({ availablePage: 2, pageSize: 2 }).entries[0];
		expect(lastPageEntry?.displayName).toBe("Page Token 3");
		if (!lastPageEntry) throw new Error("Expected last page entry");

		manager.removeCredential(lastPageEntry.id);
		const snapshot = manager.snapshot({ availablePage: 2, pageSize: 2 });

		expect(snapshot.availableTotal).toBe(2);
		expect(snapshot.entries.map((entry) => entry.displayName)).toEqual([
			"Page Token 1",
			"Page Token 2",
		]);
	});

	test("只有 access_token 且明确过期时跳过该凭据而不是刷新", async () => {
		const tmpHome = mkdtempSync(join(tmpdir(), "narrafork-codex-usage-"));
		tempHomes.push(tmpHome);
		const manager = new CodexManager({ homeDir: tmpHome, registerProcessHooks: false });
		const accessToken = createJwt({ sub: "expired-access-only" });
		let fetchCalled = false;
		globalThis.fetch = (async () => {
			fetchCalled = true;
			return new Response("should not refresh", { status: 500 });
		}) as unknown as typeof fetch;

		manager.importCredentials([
			{ accessToken, expiresAt: Date.now() - 60_000, displayName: "Expired Access Only" },
		]);

		await expect(manager.acquireContext()).rejects.toThrow("All Codex credentials exhausted");
		expect(fetchCalled).toBe(false);
	});

	test("支持导入 sub2api accounts 嵌套凭据", () => {
		const tmpHome = mkdtempSync(join(tmpdir(), "narrafork-codex-usage-"));
		tempHomes.push(tmpHome);
		const manager = new CodexManager({ homeDir: tmpHome, registerProcessHooks: false });
		const accessToken = createJwt({
			sub: "jwt-sub",
			email: "jwt@example.com",
			chatgpt_account_id: "jwt-account",
		});
		const expiresAt = "2026-05-28T14:06:40.000Z";

		const result = manager.importCredentials([
			{
				name: "Sub2Api Plus Account",
				priority: 7,
				credentials: {
					access_token: accessToken,
					chatgpt_account_id: "acc-sub2api",
					chatgpt_user_id: "user-sub2api",
					email: "sub2api@example.com",
					expires_at: expiresAt,
				},
				extra: { email: "fallback@example.com" },
			},
		]);
		const entry = manager.snapshot().entries[0];
		const stored = JSON.parse(secretText(join(tmpHome, ".narrafork", "codex-credentials.json")))[0];

		expect(result).toEqual({ added: 1, duplicates: 0, skipped: 0 });
		expect(entry).toMatchObject({
			displayName: "Sub2Api Plus Account",
			accountId: "acc-sub2api",
			email: "sub2api@example.com",
			priority: 7,
			expiresAt: Date.parse(expiresAt),
		});
		expect(stored.sub).toBe("user-sub2api");
		expect(stored.accessToken).toBe(accessToken);
	});

	test("导入邮箱优先读取 user.email 且顶层 email 仍覆盖", () => {
		const tmpHome = mkdtempSync(join(tmpdir(), "narrafork-codex-usage-"));
		tempHomes.push(tmpHome);
		const manager = new CodexManager({ homeDir: tmpHome, registerProcessHooks: false });

		const result = manager.importCredentials([
			{
				accessToken: createJwt({ email: "jwt-user@example.com" }),
				user: { email: "user@example.com" },
				credentials: { email: "credentials@example.com" },
				extra: { email: "extra@example.com" },
			},
			{
				accessToken: createJwt({ email: "jwt-top@example.com" }),
				email: "top@example.com",
				user: { email: "user-top@example.com" },
				credentials: { email: "credentials-top@example.com" },
				extra: { email: "extra-top@example.com" },
			},
		]);
		const entries = manager.snapshot().entries;

		expect(result).toEqual({ added: 2, duplicates: 0, skipped: 0 });
		expect(entries[0]?.email).toBe("user@example.com");
		expect(entries[1]?.email).toBe("top@example.com");
	});

	test("导入邮箱安全忽略无效 user 并回退后续来源", () => {
		const tmpHome = mkdtempSync(join(tmpdir(), "narrafork-codex-usage-"));
		tempHomes.push(tmpHome);
		const manager = new CodexManager({ homeDir: tmpHome, registerProcessHooks: false });

		const result = manager.importCredentials([
			{
				accessToken: createJwt({ email: "jwt-null@example.com" }),
				user: null as unknown as Record<string, unknown>,
				credentials: { email: "credentials-null@example.com" },
				extra: { email: "extra-null@example.com" },
			},
			{
				accessToken: createJwt({ email: "jwt-string@example.com" }),
				user: "not-an-object" as unknown as Record<string, unknown>,
				credentials: { email: "   " },
				extra: { email: "extra-string@example.com" },
			},
			{
				accessToken: createJwt({ email: "jwt-empty@example.com" }),
				user: { email: "   " },
				credentials: { email: "   " },
				extra: { email: "   " },
			},
		]);
		const entries = manager.snapshot().entries;

		expect(result).toEqual({ added: 3, duplicates: 0, skipped: 0 });
		expect(entries.map((entry) => entry.email)).toEqual([
			"credentials-null@example.com",
			"extra-string@example.com",
			"jwt-empty@example.com",
		]);
	});

	test("查询 usage 剩余为 0% 时直接标记 quota_exhausted", async () => {
		const { manager, tmpHome } = createManagerWithOneCredential("cred-a");
		tempHomes.push(tmpHome);
		const resetAtSec = Math.floor(Date.now() / 1000) + 3600;

		globalThis.fetch = (async () =>
			createUsageResponse(100, resetAtSec)) as unknown as typeof fetch;

		await manager.getUsage("cred-a");
		const entry = manager.snapshot().entries.find((item) => item.id === "cred-a");

		expect(entry).toBeDefined();
		expect(entry?.disabled).toBe(true);
		expect(entry?.disabledReason).toBe("quota_exhausted");
		expect(entry?.quotaResetsAt).toBe(resetAtSec * 1000);
	});

	test("查询 usage 仍有剩余时不标记 quota_exhausted", async () => {
		const { manager, tmpHome } = createManagerWithOneCredential("cred-b");
		tempHomes.push(tmpHome);
		const resetAtSec = Math.floor(Date.now() / 1000) + 3600;

		globalThis.fetch = (async () => createUsageResponse(62, resetAtSec)) as unknown as typeof fetch;

		await manager.getUsage("cred-b");
		const entry = manager.snapshot().entries.find((item) => item.id === "cred-b");

		expect(entry).toBeDefined();
		expect(entry?.disabled).toBe(false);
		expect(entry?.disabledReason).toBeUndefined();
	});

	test("刷新 usage 时记录并循环裁剪额度历史", async () => {
		const now = Date.now();
		const oldHistoryTimestamp = now - 3 * 60 * 60_000;
		const retainedHistoryTimestamp = now - 30 * 60_000;
		const { manager, tmpHome } = createManagerWithOneCredential("cred-history", {
			usageHistory: [
				{ timestamp: oldHistoryTimestamp, tier: "plus", remainingPercent: 10 },
				{ timestamp: retainedHistoryTimestamp, tier: "plus", remainingPercent: 30 },
			],
		});
		tempHomes.push(tmpHome);
		const resetAtSec = Math.floor(Date.now() / 1000) + 3600;

		globalThis.fetch = (async () => createUsageResponse(40, resetAtSec)) as unknown as typeof fetch;

		await manager.getUsage("cred-history");
		manager.dispose();
		const saved = JSON.parse(
			readFileSync(join(tmpHome, ".narrafork", "credential-state.json"), "utf-8"),
		) as Record<string, { usageHistory?: Array<{ timestamp: number; remainingPercent: number }> }>;
		const history = saved["cred-history"]?.usageHistory ?? [];

		expect(history.some((item) => item.timestamp === oldHistoryTimestamp)).toBe(false);
		expect(history.some((item) => item.timestamp === retainedHistoryTimestamp)).toBe(true);
		expect(history.at(-1)?.remainingPercent).toBe(60);
	});

	test("usage 401 可被识别并用于 banned 标记", async () => {
		const { manager, tmpHome } = createManagerWithOneCredential("cred-401");
		tempHomes.push(tmpHome);

		globalThis.fetch = (async () =>
			new Response("Unauthorized", { status: 401 })) as unknown as typeof fetch;

		let caught: unknown;
		try {
			await manager.getUsage("cred-401");
		} catch (error) {
			caught = error;
		}
		expect(isUnauthorizedCodexUsageError(caught)).toBe(true);

		manager.markBanned("cred-401");
		const entry = manager.snapshot().entries.find((item) => item.id === "cred-401");
		expect(entry?.disabled).toBe(true);
		expect(entry?.disabledReason).toBe("banned");
	});

	test("查询 usage 恢复剩余时清理 quota_exhausted 状态", async () => {
		const { manager, tmpHome } = createManagerWithOneCredential("cred-c", {
			disabled: true,
			disabledReason: "quota_exhausted",
			quotaResetsAt: Date.now() - 1_000,
		});
		tempHomes.push(tmpHome);
		const resetAtSec = Math.floor(Date.now() / 1000) + 3600;

		globalThis.fetch = (async () => createUsageResponse(62, resetAtSec)) as unknown as typeof fetch;

		await manager.getUsage("cred-c");
		const entry = manager.snapshot().entries.find((item) => item.id === "cred-c");

		expect(entry).toBeDefined();
		expect(entry?.disabled).toBe(false);
		expect(entry?.disabledReason).toBeUndefined();
		expect(entry?.quotaResetsAt).toBeUndefined();
	});

	test("quota 错误后 usage 已恢复时保持账号 enabled", async () => {
		const { manager, tmpHome } = createManagerWithOneCredential("cred-quota-recovered");
		tempHomes.push(tmpHome);
		const resetAtSec = Math.floor(Date.now() / 1000) + 3_600;
		globalThis.fetch = (async () => createUsageResponse(55, resetAtSec)) as unknown as typeof fetch;

		const hasMore = await manager.reportQuotaExhaustedAndRefreshUsage("cred-quota-recovered");
		const entry = manager.snapshot().entries.find((item) => item.id === "cred-quota-recovered");

		expect(hasMore).toBe(true);
		expect(entry?.usage?.primary_window?.remaining_percent).toBe(45);
		expect(entry?.disabled).toBe(false);
		expect(entry?.disabledReason).toBeUndefined();
		expect(entry?.quotaResetsAt).toBeUndefined();
	});

	test("quota 错误后刷新 usage 以记录周限恢复时间", async () => {
		const { manager, tmpHome } = createManagerWithOneCredential("cred-quota-error");
		tempHomes.push(tmpHome);
		const primaryResetAtSec = Math.floor(Date.now() / 1000) + 1800;
		const weeklyResetAtSec = Math.floor(Date.now() / 1000) + 7200;

		globalThis.fetch = (async () =>
			createUsageResponseWithWeekly(
				50,
				primaryResetAtSec,
				100,
				weeklyResetAtSec,
			)) as unknown as typeof fetch;

		const hasMore = await manager.reportQuotaExhaustedAndRefreshUsage("cred-quota-error");
		const entry = manager.snapshot().entries.find((item) => item.id === "cred-quota-error");

		expect(hasMore).toBe(false);
		expect(entry?.disabled).toBe(true);
		expect(entry?.disabledReason).toBe("quota_exhausted");
		expect(entry?.quotaResetsAt).toBe(weeklyResetAtSec * 1000);
		expect(entry?.usage?.secondary_window?.window_type).toBe("weekly");
	});

	test("quota_exhausted 调度优先使用耗尽窗口的恢复时间", () => {
		const now = Date.now();
		const quotaResetsAt = now + 120_000;
		const { manager, tmpHome } = createManagerWithOneCredential("cred-d", {
			disabled: true,
			disabledReason: "quota_exhausted",
			quotaResetsAt,
			usage: {
				plan_type: "plus",
				primary_window: {
					used_percent: 50,
					remaining_percent: 50,
					reset_at: Math.floor((now + 60_000) / 1000),
					reset_after_seconds: 60,
					window_type: "5h",
				},
				secondary_window: {
					used_percent: 100,
					remaining_percent: 0,
					reset_at: Math.floor(quotaResetsAt / 1000),
					reset_after_seconds: 120,
					window_type: "weekly",
				},
				queriedAt: new Date(now).toISOString(),
			},
		});
		tempHomes.push(tmpHome);

		expect(manager.snapshot().usageScheduler.nextRunAt).toBe(quotaResetsAt);
	});

	test("选择凭据时跳过缓存中周限未恢复的账号", async () => {
		const now = Date.now();
		const weeklyResetAt = Math.floor((now + 2 * 60 * 60_000) / 1000);
		const { manager, tmpHome } = createManagerWithCachedUsageCredentials([
			{ id: "cred-weekly-exhausted", priority: 0, weeklyUsedPercent: 100, weeklyResetAt },
			{ id: "cred-ready", priority: 1, weeklyUsedPercent: 25, weeklyResetAt },
		]);
		tempHomes.push(tmpHome);

		const ctx = await manager.acquireContext();
		const exhausted = manager
			.snapshot()
			.entries.find((item) => item.id === "cred-weekly-exhausted");

		expect(ctx.id).toBe("cred-ready");
		expect(exhausted?.disabled).toBe(true);
		expect(exhausted?.disabledReason).toBe("quota_exhausted");
		expect(exhausted?.quotaResetsAt).toBe(weeklyResetAt * 1000);
	});

	test("月限耗尽会禁用账号并使用月 reset 恢复时间", async () => {
		const { manager, tmpHome } = createManagerWithOneCredential("cred-monthly-exhausted");
		tempHomes.push(tmpHome);
		const resetAtSec = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;
		globalThis.fetch = (async () =>
			createMonthlyUsageResponse(100, resetAtSec)) as unknown as typeof fetch;

		await manager.getUsage("cred-monthly-exhausted");
		const snapshot = manager.snapshot();
		const entry = snapshot.entries.find((item) => item.id === "cred-monthly-exhausted");

		expect(entry?.usage?.primary_window?.window_type).toBe("monthly");
		expect(entry?.disabledReason).toBe("quota_exhausted");
		expect(entry?.quotaResetsAt).toBe(resetAtSec * 1000);
		expect(snapshot.usageScheduler.nextRunAt).toBe(resetAtSec * 1000);
	});

	test("additional_rate_limits 耗尽不会禁用主账号", async () => {
		const { manager, tmpHome } = createManagerWithOneCredential("cred-additional");
		tempHomes.push(tmpHome);
		const resetAtSec = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;
		globalThis.fetch = (async () =>
			createMonthlyUsageResponse(45, resetAtSec, 100)) as unknown as typeof fetch;

		await manager.getUsage("cred-additional");
		const entry = manager.snapshot().entries.find((item) => item.id === "cred-additional");

		expect(entry?.disabled).toBe(false);
		expect(entry?.usage?.primary_window?.remaining_percent).toBe(55);
		expect(manager.getPublicQuotaOverview().totalRemainingAccountEquivalents).toBe(0.55);
	});

	test("monthly-only 已使用账号保留真实月级 nextRunAt", () => {
		const now = Date.now();
		const monthlyResetAt = now + 30 * 24 * 60 * 60_000;
		const { manager, tmpHome } = createManagerWithOneCredential("cred-monthly-scheduled", {
			usage: {
				plan_type: "team",
				primary_window: {
					used_percent: 45,
					remaining_percent: 55,
					reset_at: monthlyResetAt / 1000,
					reset_after_seconds: 30 * 24 * 60 * 60,
					limit_window_seconds: 30 * 24 * 60 * 60,
					window_type: "monthly",
				},
				queriedAt: new Date(now).toISOString(),
			},
		});
		tempHomes.push(tmpHome);

		const originalSetTimeout = globalThis.setTimeout;
		const originalClearTimeout = globalThis.clearTimeout;
		const scheduledTimers: Array<{ callback: () => void; delay: number }> = [];
		globalThis.setTimeout = ((callback: unknown, delay?: number) => {
			scheduledTimers.push({ callback: callback as () => void, delay: delay ?? 0 });
			return { unref: () => {} };
		}) as unknown as typeof setTimeout;
		globalThis.clearTimeout = (() => {}) as typeof clearTimeout;
		try {
			manager.startUsageRefreshScheduler();
			const scheduler = manager.snapshot().usageScheduler;
			const longTimer = scheduledTimers.find((timer) => timer.delay === 2_147_483_647);

			expect(scheduler.nextRunAt).toBe(monthlyResetAt);
			expect(scheduler.dueCredentialCount).toBe(0);
			expect(longTimer).toBeDefined();
			longTimer?.callback();
			expect(manager.snapshot().usageScheduler.nextRunAt).toBe(monthlyResetAt);
			expect(manager.snapshot().usageScheduler.dueCredentialCount).toBe(0);
		} finally {
			manager.stopUsageRefreshScheduler();
			globalThis.setTimeout = originalSetTimeout;
			globalThis.clearTimeout = originalClearTimeout;
		}
	});

	test("本次 quota 错误无 reset 时清除旧 reset 并在刷新失败后短期 retry", async () => {
		const now = Date.now();
		const oldQuotaResetsAt = now + 24 * 60 * 60_000;
		const { manager, tmpHome } = createManagerWithOneCredential("cred-stale-reset", {
			quotaResetsAt: oldQuotaResetsAt,
		});
		tempHomes.push(tmpHome);
		globalThis.fetch = (async () =>
			new Response("failed", { status: 500 })) as unknown as typeof fetch;

		await manager.reportQuotaExhaustedAndRefreshUsage("cred-stale-reset");
		const snapshot = manager.snapshot();
		const entry = snapshot.entries.find((item) => item.id === "cred-stale-reset");

		expect(entry?.disabledReason).toBe("quota_exhausted");
		expect(entry?.quotaResetsAt).toBeUndefined();
		expect(snapshot.usageScheduler.nextRunAt).toBeGreaterThanOrEqual(now + 4 * 60_000);
		expect(snapshot.usageScheduler.nextRunAt).toBeLessThanOrEqual(Date.now() + 6 * 60_000);
		expect(snapshot.usageScheduler.nextRunAt).not.toBe(oldQuotaResetsAt);
	});

	test("quota 错误刷新失败且无 reset 时安排短期 retry", async () => {
		const { manager, tmpHome } = createManagerWithOneCredential("cred-no-reset");
		tempHomes.push(tmpHome);
		globalThis.fetch = (async () =>
			new Response("failed", { status: 500 })) as unknown as typeof fetch;
		const before = Date.now();

		await manager.reportQuotaExhaustedAndRefreshUsage("cred-no-reset");
		const entry = manager.snapshot().entries.find((item) => item.id === "cred-no-reset");
		const nextRunAt = manager.snapshot().usageScheduler.nextRunAt;

		expect(entry?.disabledReason).toBe("quota_exhausted");
		expect(entry?.quotaResetsAt).toBeUndefined();
		expect(nextRunAt).toBeGreaterThanOrEqual(before + 4 * 60_000);
		expect(nextRunAt).toBeLessThanOrEqual(Date.now() + 6 * 60_000);
	});

	test("staleness considers a secondary monthly reset", async () => {
		const now = Date.now();
		const { manager, tmpHome } = createManagerWithOneCredential("cred-secondary-monthly", {
			usage: {
				plan_type: "team",
				secondary_window: {
					used_percent: 45,
					remaining_percent: 55,
					reset_at: (now - 1_000) / 1000,
					reset_after_seconds: 0,
					limit_window_seconds: 30 * 24 * 60 * 60,
					window_type: "monthly",
				},
				queriedAt: new Date(now).toISOString(),
			},
		});
		tempHomes.push(tmpHome);
		let fetchCalls = 0;
		globalThis.fetch = (async () => {
			fetchCalls++;
			return createMonthlyUsageResponse(40, Math.floor(now / 1000) + 30 * 24 * 60 * 60);
		}) as unknown as typeof fetch;

		await manager.refreshUsageOnUseIfNeeded("cred-secondary-monthly");

		expect(fetchCalls).toBe(1);
	});

	test("malformed usage payload does not overwrite a compatible legacy cache", async () => {
		const now = Date.now();
		const legacyUsage: CodexUsageResult = {
			plan_type: "team",
			primary_window: {
				used_percent: 45,
				remaining_percent: 55,
				reset_at: Math.floor((now + 60_000) / 1000),
				reset_after_seconds: 60,
				window_type: "unknown",
			},
			queriedAt: new Date(now).toISOString(),
		};
		const { manager, tmpHome } = createManagerWithOneCredential("cred-malformed", {
			usage: legacyUsage,
		});
		tempHomes.push(tmpHome);
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ plan_type: "team", rate_limit: null }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})) as unknown as typeof fetch;

		await expect(manager.getUsage("cred-malformed")).rejects.toThrow("account rate_limit");

		expect(manager.snapshot().entries.find((item) => item.id === "cred-malformed")?.usage).toEqual(
			legacyUsage,
		);
	});
});
