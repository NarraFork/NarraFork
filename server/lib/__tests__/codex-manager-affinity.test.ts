import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CallContext, CodexManager } from "../codex-manager";

function createManagerWithCredentials(
	creds: Array<{
		id: string;
		priority: number;
		planType?: string;
		remainingPercent?: number;
		windowType?: "5h" | "weekly" | "monthly" | "unknown";
		limitWindowSeconds?: number;
	}>,
): {
	manager: CodexManager;
	tmpHome: string;
} {
	const tmpHome = mkdtempSync(join(tmpdir(), "narrafork-codex-affinity-"));
	const narraforkDir = join(tmpHome, ".narrafork");
	mkdirSync(narraforkDir, { recursive: true });

	const now = Date.now();
	const payload = creds.map((c, i) => ({
		id: c.id,
		refreshToken: `rt-${c.id}`,
		accessToken: `at-${c.id}`,
		expiresAt: now + 30 * 60_000,
		accountId: `acc-${c.id}`,
		priority: c.priority,
		disabled: false,
		disabledReason: undefined,
		usage:
			c.planType || i % 2 === 0
				? {
						plan_type: c.planType ?? "pro",
						...(c.remainingPercent !== undefined
							? {
									primary_window: {
										used_percent: 100 - c.remainingPercent,
										remaining_percent: c.remainingPercent,
										reset_at: Math.floor((now + 60 * 60_000) / 1000),
										reset_after_seconds: 60 * 60,
										window_type: c.windowType ?? "5h",
										...(c.limitWindowSeconds ? { limit_window_seconds: c.limitWindowSeconds } : {}),
									},
								}
							: {}),
						queriedAt: new Date(now).toISOString(),
					}
				: undefined,
	}));
	writeFileSync(join(narraforkDir, "codex-credentials.json"), JSON.stringify(payload, null, 2));
	writeFileSync(join(narraforkDir, "codex-stats.json"), JSON.stringify({}, null, 2));

	const manager = new CodexManager({ homeDir: tmpHome, registerProcessHooks: false });
	return { manager, tmpHome };
}

const tempHomes: string[] = [];

afterEach(() => {
	for (const p of tempHomes.splice(0)) {
		rmSync(p, { recursive: true, force: true });
	}
});

test.each(["disable", "replace"] as const)(
	"rejects a pinned credential changed by %s during acquisition",
	async (change) => {
		const { manager, tmpHome } = createManagerWithCredentials([{ id: "cred-a", priority: 0 }]);
		tempHomes.push(tmpHome);
		const context = await manager.acquireContext();
		const refresh = Promise.withResolvers<CallContext>();
		const ensure = spyOn(
			manager as unknown as { tryEnsureToken(): Promise<CallContext | null> },
			"tryEnsureToken",
		).mockReturnValue(refresh.promise);
		try {
			const pending = manager.acquirePinnedContext(context.id);
			expect(ensure).toHaveBeenCalledTimes(1);
			if (change === "disable") {
				manager.setDisabled(context.id, true);
			} else {
				expect(
					manager.importFromTransfer(
						[{ ...context.credential, accessToken: "replacement-token" }],
						() => "replace",
					).replaced,
				).toBe(1);
			}
			refresh.resolve(context);
			await expect(pending).rejects.toThrow("The parent Codex credential is unavailable");
		} finally {
			ensure.mockRestore();
			manager.dispose();
		}
	},
);

describe("CodexManager session affinity", () => {
	test("consecutive failures reset on success and evict affinity at the threshold", async () => {
		const { manager, tmpHome } = createManagerWithCredentials([
			{ id: "cred-a", priority: 0 },
			{ id: "cred-b", priority: 1 },
		]);
		tempHomes.push(tmpHome);
		manager.setLoadBalancingMode("balanced");
		const first = await manager.acquireContext("session-1");
		manager.reportFailure(first.id);
		manager.reportFailure(first.id);
		expect(manager.snapshot().entries.find((entry) => entry.id === first.id)?.disabled).toBe(false);
		manager.reportSuccess(first.id);
		expect(manager.snapshot().entries.find((entry) => entry.id === first.id)?.failureCount).toBe(0);
		manager.reportFailure(first.id);
		manager.reportFailure(first.id);
		manager.reportFailure(first.id);
		expect(manager.snapshot().entries.find((entry) => entry.id === first.id)?.disabledReason).toBe(
			"too_many_failures",
		);
		expect(manager.snapshot().stickySessionCount).toBe(0);
		expect((await manager.acquireContext("session-1")).id).not.toBe(first.id);
		manager.dispose();
	});

	test("self-healing only revives failure-disabled credentials, not manual or banned ones", async () => {
		const { manager, tmpHome } = createManagerWithCredentials([
			{ id: "failed", priority: 0 },
			{ id: "manual", priority: 1 },
			{ id: "banned", priority: 2 },
		]);
		tempHomes.push(tmpHome);
		manager.setDisabled("manual", true);
		manager.markBanned("banned");
		manager.reportFailure("failed");
		manager.reportFailure("failed");
		expect(manager.reportFailure("failed")).toBe(false);
		expect((await manager.acquireContext("session-1")).id).toBe("failed");
		const snapshot = manager.snapshot();
		expect(snapshot.availableEntries.map((entry) => entry.id)).toEqual(["failed"]);
		expect(snapshot.entries.find((entry) => entry.id === "failed")?.failureCount).toBe(0);
		expect(snapshot.entries.find((entry) => entry.id === "manual")?.disabledReason).toBe("manual");
		expect(snapshot.entries.find((entry) => entry.id === "banned")?.disabledReason).toBe("banned");
		manager.dispose();
	});

	test("balanced 模式下同一 session 复用同一 credential", async () => {
		const { manager, tmpHome } = createManagerWithCredentials([
			{ id: "cred-a", priority: 0 },
			{ id: "cred-b", priority: 1 },
		]);
		tempHomes.push(tmpHome);

		manager.setLoadBalancingMode("balanced");

		const first = await manager.acquireContext("session-1");
		const second = await manager.acquireContext("session-1");

		expect(second.id).toBe(first.id);
		expect(manager.snapshot().stickySessionCount).toBe(1);
	});

	test("balanced 模式不同 session 随机分配（不考虑 priority）", async () => {
		const { manager, tmpHome } = createManagerWithCredentials([
			{ id: "cred-a", priority: 0 },
			{ id: "cred-b", priority: 1 },
		]);
		tempHomes.push(tmpHome);

		manager.setLoadBalancingMode("balanced");

		const originalRandom = Math.random;
		const randomValues = [0.1, 0.9];
		let randomIndex = 0;
		Math.random = () => randomValues[randomIndex++] ?? 0;

		try {
			const s1 = await manager.acquireContext("session-a");
			const s2 = await manager.acquireContext("session-b");

			expect(s1.id).toBe("cred-a");
			expect(s2.id).toBe("cred-b");
			expect(manager.snapshot().stickySessionCount).toBe(2);
		} finally {
			Math.random = originalRandom;
		}
	});

	test("balanced 模式下顺便提问首次沿用主会话的账号，且不改主会话的绑定", async () => {
		const { manager, tmpHome } = createManagerWithCredentials([
			{ id: "cred-a", priority: 0 },
			{ id: "cred-b", priority: 1 },
		]);
		tempHomes.push(tmpHome);
		manager.setLoadBalancingMode("balanced");

		const originalRandom = Math.random;
		// Unseeded, the host would land on cred-b and a new session on cred-a.
		const randomValues = [0.9, 0.1, 0.1];
		let randomIndex = 0;
		Math.random = () => randomValues[randomIndex++] ?? 0;
		try {
			const host = await manager.acquireContext("host");
			expect(host.id).toBe("cred-b");
			const aside = await manager.acquireContext("aside", "host");
			expect(aside.id).toBe("cred-b");
			expect(manager.snapshot().stickySessionCount).toBe(2);
			expect((await manager.acquireContext("aside")).id).toBe("cred-b");
			expect((await manager.acquireContext("other")).id).toBe("cred-a");
			expect((await manager.acquireContext("host")).id).toBe("cred-b");
		} finally {
			Math.random = originalRandom;
		}
	});

	test("顺便提问沿用的账号不可用时照常另选", async () => {
		const { manager, tmpHome } = createManagerWithCredentials([
			{ id: "cred-a", priority: 0 },
			{ id: "cred-b", priority: 1 },
		]);
		tempHomes.push(tmpHome);
		manager.setLoadBalancingMode("balanced");

		const host = await manager.acquireContext("host");
		manager.setDisabled(host.id, true);
		const aside = await manager.acquireContext("aside", "host");
		expect(aside.id).not.toBe(host.id);
	});

	test("粘性绑定凭据被禁用后自动切换并重绑", async () => {
		const { manager, tmpHome } = createManagerWithCredentials([
			{ id: "cred-a", priority: 0 },
			{ id: "cred-b", priority: 1 },
		]);
		tempHomes.push(tmpHome);

		manager.setLoadBalancingMode("balanced");

		const first = await manager.acquireContext("session-1");
		manager.setDisabled(first.id, true);

		const second = await manager.acquireContext("session-1");
		expect(second.id).not.toBe(first.id);
		expect(manager.snapshot().stickySessionCount).toBe(1);
	});

	test("priority 模式不受会话粘性影响", async () => {
		const { manager, tmpHome } = createManagerWithCredentials([
			{ id: "cred-a", priority: 0 },
			{ id: "cred-b", priority: 1 },
		]);
		tempHomes.push(tmpHome);

		const originalRandom = Math.random;
		const randomValues = [0.8, 0.1];
		let randomIndex = 0;
		Math.random = () => randomValues[randomIndex++] ?? 0;

		try {
			manager.setLoadBalancingMode("balanced");
			const first = await manager.acquireContext("session-1");
			manager.reportSuccess(first.id);
			const second = await manager.acquireContext("session-2");
			expect(second.id).not.toBe(first.id);
			expect(manager.snapshot().stickySessionCount).toBe(2);

			manager.setLoadBalancingMode("priority");
			expect(manager.snapshot().stickySessionCount).toBe(0);

			const p1 = await manager.acquireContext("session-1");
			const p2 = await manager.acquireContext("session-2");
			expect(p1.id).toBe("cred-a");
			expect(p2.id).toBe("cred-a");
			expect(manager.snapshot().stickySessionCount).toBe(0);
		} finally {
			Math.random = originalRandom;
		}
	});

	test("balanced 无 sessionKey 时保持旧行为且不创建粘性绑定", async () => {
		const { manager, tmpHome } = createManagerWithCredentials([
			{ id: "cred-a", priority: 0 },
			{ id: "cred-b", priority: 1 },
		]);
		tempHomes.push(tmpHome);

		const originalRandom = Math.random;
		const randomValues = [0.1, 0.9];
		let randomIndex = 0;
		Math.random = () => randomValues[randomIndex++] ?? 0;

		try {
			manager.setLoadBalancingMode("balanced");
			const first = await manager.acquireContext();
			manager.reportSuccess(first.id);
			const second = await manager.acquireContext();

			expect(second.id).not.toBe(first.id);
			expect(manager.snapshot().stickySessionCount).toBe(0);
		} finally {
			Math.random = originalRandom;
		}
	});

	test("tier-balanced 默认 effectiveTierOrder 包含 K12 的完整顺序", () => {
		const { manager, tmpHome } = createManagerWithCredentials([]);
		tempHomes.push(tmpHome);

		expect(manager.snapshot().effectiveTierOrder).toEqual([
			"pro",
			"prolite",
			"plus",
			"team",
			"k12",
			"free",
			"other",
		]);
	});

	test("tier-balanced 默认按 pro/prolite/plus/team/k12/free 选择最高等级", async () => {
		const { manager, tmpHome } = createManagerWithCredentials([
			{ id: "cred-plus", priority: 0, planType: "plus" },
			{ id: "cred-pro", priority: 10, planType: "pro" },
			{ id: "cred-team", priority: 1, planType: "team" },
		]);
		tempHomes.push(tmpHome);

		manager.setLoadBalancingMode("tier-balanced");

		const ctx = await manager.acquireContext("session-tier");
		expect(ctx.id).toBe("cred-pro");
		expect(manager.snapshot().stickySessionCount).toBe(1);
	});

	test("tier-balanced 在 Team/K12/Free 中优先 Team，Team 不可用后优先 K12", async () => {
		const { manager, tmpHome } = createManagerWithCredentials([
			{ id: "cred-free", priority: 0, planType: "free" },
			{ id: "cred-k12", priority: 1, planType: "k12" },
			{ id: "cred-team", priority: 2, planType: "team" },
		]);
		tempHomes.push(tmpHome);

		manager.setLoadBalancingMode("tier-balanced");

		const withTeam = await manager.acquireContext("session-with-team");
		expect(withTeam.id).toBe("cred-team");

		manager.setDisabled("cred-team", true);
		const withoutTeam = await manager.acquireContext("session-without-team");
		expect(withoutTeam.id).toBe("cred-k12");
	});

	test("K12 凭据出现在公共额度 segments 和 trend 中", () => {
		const { manager, tmpHome } = createManagerWithCredentials([
			{ id: "cred-k12", priority: 0, planType: "k12", remainingPercent: 65 },
		]);
		tempHomes.push(tmpHome);

		const overview = manager.getPublicQuotaOverview();

		expect(overview.segments).toContainEqual(
			expect.objectContaining({
				type: "k12",
				remainingAccountEquivalents: 0.65,
				totalAccountEquivalents: 1,
			}),
		);
		expect(overview.trend.types).toContain("k12");
		expect(overview.trend.points.length).toBeGreaterThan(0);
		expect(overview.trend.points[0]?.byType.k12).toBe(0.65);
	});

	test("公共额度 overview 按 effective tier order 仅展示有效账号 tier", () => {
		const { manager, tmpHome } = createManagerWithCredentials([
			{ id: "cred-free", priority: 0, planType: "free", remainingPercent: 60 },
			{ id: "cred-k12", priority: 1, planType: "k12", remainingPercent: 70 },
			{ id: "cred-pro", priority: 2, planType: "pro", remainingPercent: 80 },
			{ id: "cred-other", priority: 3, planType: "enterprise", remainingPercent: 90 },
		]);
		tempHomes.push(tmpHome);

		manager.setTierOrder(["k12", "free", "pro"]);
		const overview = manager.getPublicQuotaOverview();

		expect(overview.segments.map((segment) => segment.type)).toEqual(["k12", "free", "pro"]);
		expect(overview.trend.types).toEqual(["k12", "free", "pro"]);
	});

	test("tier-balanced 同等级内均衡随机选择", async () => {
		const { manager, tmpHome } = createManagerWithCredentials([
			{ id: "cred-pro-a", priority: 0, planType: "pro" },
			{ id: "cred-pro-b", priority: 1, planType: "pro" },
			{ id: "cred-plus", priority: 2, planType: "plus" },
		]);
		tempHomes.push(tmpHome);

		manager.setLoadBalancingMode("tier-balanced");

		const originalRandom = Math.random;
		const randomValues = [0.1, 0.9];
		let randomIndex = 0;
		Math.random = () => randomValues[randomIndex++] ?? 0;

		try {
			const first = await manager.acquireContext("session-a");
			const second = await manager.acquireContext("session-b");

			expect(first.id).toBe("cred-pro-a");
			expect(second.id).toBe("cred-pro-b");
		} finally {
			Math.random = originalRandom;
		}
	});

	test("tier-balanced 支持自定义等级顺序", async () => {
		const { manager, tmpHome } = createManagerWithCredentials([
			{ id: "cred-pro", priority: 0, planType: "pro" },
			{ id: "cred-plus", priority: 1, planType: "plus" },
			{ id: "cred-free", priority: 2, planType: "free" },
		]);
		tempHomes.push(tmpHome);

		manager.setLoadBalancingMode("tier-balanced");
		manager.setTierOrder(["plus", "pro", "free"]);

		const ctx = await manager.acquireContext("session-custom-tier");
		expect(ctx.id).toBe("cred-plus");
		expect(manager.snapshot().effectiveTierOrder.slice(0, 3)).toEqual(["plus", "pro", "free"]);
	});

	test("tier-balanced 将未知等级排在已配置等级之后", async () => {
		const { manager, tmpHome } = createManagerWithCredentials([
			{ id: "cred-unknown", priority: 0, planType: "unknown-plan" },
			{ id: "cred-team", priority: 1, planType: "team" },
		]);
		tempHomes.push(tmpHome);

		manager.setLoadBalancingMode("tier-balanced");

		const ctx = await manager.acquireContext("session-known-tier");
		expect(ctx.id).toBe("cred-team");
	});

	test("公共 overview 暴露 monthly Team modeled/unmodeled coverage", () => {
		const monthlySeconds = 30 * 24 * 60 * 60;
		const { manager, tmpHome } = createManagerWithCredentials([
			{
				id: "team-55",
				priority: 0,
				planType: "team",
				remainingPercent: 55,
				windowType: "monthly",
				limitWindowSeconds: monthlySeconds,
			},
			{
				id: "team-83",
				priority: 1,
				planType: "team",
				remainingPercent: 83,
				windowType: "monthly",
				limitWindowSeconds: monthlySeconds,
			},
			{ id: "team-unknown", priority: 2, planType: "team" },
		]);
		tempHomes.push(tmpHome);

		const overview = manager.getPublicQuotaOverview();
		const team = overview.segments.find((segment) => segment.type === "team");

		expect(overview.totalRemainingAccountEquivalents).toBe(1.38);
		expect(overview.trackedAccountCount).toBe(3);
		expect(overview.modeledAccountCount).toBe(2);
		expect(overview.unmodeledAccountCount).toBe(1);
		expect(team).toMatchObject({
			remainingAccountEquivalents: 1.38,
			totalAccountEquivalents: 3,
			trackedAccountCount: 3,
			modeledAccountCount: 2,
			unmodeledAccountCount: 1,
			averageRemainingPercent: 69,
		});
		expect(overview.trend.points[0]?.byType.team).toBe(1.38);
	});

	test("公共 trend 不为 unmodeled-only tier 补零", () => {
		const { manager, tmpHome } = createManagerWithCredentials([
			{ id: "plus-modeled", priority: 0, planType: "plus", remainingPercent: 60 },
			{ id: "team-unmodeled", priority: 1, planType: "team" },
		]);
		tempHomes.push(tmpHome);

		const overview = manager.getPublicQuotaOverview();
		const team = overview.segments.find((segment) => segment.type === "team");

		expect(overview.trackedAccountCount).toBe(2);
		expect(overview.modeledAccountCount).toBe(1);
		expect(overview.unmodeledAccountCount).toBe(1);
		expect(team?.modeledAccountCount).toBe(0);
		expect(team?.unmodeledAccountCount).toBe(1);
		expect(overview.trend.types).toEqual(["plus"]);
		expect(overview.trend.points[0]?.byType).toEqual({ plus: 0.6 });
		expect("team" in (overview.trend.points[0]?.byType ?? {})).toBe(false);
	});

	test("公共顶层 coverage 计入 missing 且不污染具体 tier segment", () => {
		const { manager, tmpHome } = createManagerWithCredentials([
			{ id: "plus-modeled", priority: 0, planType: "plus", remainingPercent: 60 },
			{ id: "usage-missing", priority: 1 },
		]);
		tempHomes.push(tmpHome);

		const overview = manager.getPublicQuotaOverview();
		const plus = overview.segments.find((segment) => segment.type === "plus");

		expect(overview.segments).toHaveLength(1);
		expect(plus).toMatchObject({
			trackedAccountCount: 1,
			modeledAccountCount: 1,
			unmodeledAccountCount: 0,
		});
		expect(overview.trackedAccountCount).toBe(2);
		expect(overview.modeledAccountCount).toBe(1);
		expect(overview.unmodeledAccountCount).toBe(1);
	});

	test("公共 overview 顶层 coverage 与 segments 一致排除 other tier", () => {
		const { manager, tmpHome } = createManagerWithCredentials([
			{ id: "plus-public", priority: 0, planType: "plus", remainingPercent: 60 },
			{ id: "other-hidden", priority: 1, planType: "enterprise", remainingPercent: 90 },
		]);
		tempHomes.push(tmpHome);

		const overview = manager.getPublicQuotaOverview();

		expect(overview.segments.map((segment) => segment.type)).toEqual(["plus"]);
		expect(overview.totalAccountEquivalents).toBe(1);
		expect(overview.totalRemainingAccountEquivalents).toBe(0.6);
		expect(overview.trackedAccountCount).toBe(1);
		expect(overview.modeledAccountCount).toBe(1);
		expect(overview.unmodeledAccountCount).toBe(0);
		expect(overview.trend.types).toEqual(["plus"]);
		expect(overview.trend.points[0]?.byType).toEqual({ plus: 0.6 });
	});
});
