/**
 * Penro Loop policy core (ported for NarraFork Live Compact): estimator bounds,
 * expected-value decisions, deletion boundaries and price accounting.
 */
import { describe, expect, test } from "bun:test";
import {
	LOCAL_COMPUTE_RATES,
	POLICY_PRIORS,
	PolicyController,
	SessionEstimators,
	computeBashIngressThreshold,
	computeFixedCompactionCost,
	computeReworkCost,
	deletionBoundaryError,
	inventoryContext,
	policySettings,
	resolveBillingRegime,
	resolveModelConservatism,
	resolvePriceRates,
	type PolicyNode,
} from "./index";

const CLOUD_RATES = [3, 0.3, 15] as const;

function work(id: string, tokens: number): PolicyNode {
	return { id, kind: "work", tokens, complete: true };
}
function user(id: string, tokens = 50): PolicyNode {
	return { id, kind: "user", tokens, complete: true, genuineUser: true };
}
function summary(id: string, tokens: number): PolicyNode {
	return { id, kind: "summary", tokens, complete: true };
}

function controller(overrides: Record<string, unknown> = {}) {
	return new PolicyController({
		usableWindow: 200_000,
		rates: CLOUD_RATES,
		preset: "latest",
		lambda: 1,
		...overrides,
	});
}

describe("Penro estimators", () => {
	test("reuse horizon stays inside its clamps and archive misses nudge it up", () => {
		const est = new SessionEstimators("latest");
		const start = est.getTau();
		for (let i = 0; i < 50; i++) est.observeReuse(60);
		expect(est.getTau()).toBeLessThanOrEqual(POLICY_PRIORS.TAU_MAX);
		est.observeReuse(0, true);
		expect(est.getTau()).toBeGreaterThanOrEqual(start);
		expect(est.archiveMisses).toBe(1);
	});

	test("offload prior starts at the Beta prior and is bounded", () => {
		const est = new SessionEstimators("latest");
		expect(est.getOffloadPrior()).toBeGreaterThan(0);
		expect(est.getOffloadPrior()).toBeLessThanOrEqual(POLICY_PRIORS.OFFLOAD_Q_MAX);
		for (let i = 0; i < 40; i++) est.observeOffload(true);
		expect(est.getOffloadPrior()).toBeLessThanOrEqual(POLICY_PRIORS.OFFLOAD_Q_MAX);
	});

	test("paper-v1 fixes lambda at 1 and ignores rent", () => {
		expect(policySettings({ preset: "paper-v1", lambda: 3 }).lambda).toBe(1);
		expect(policySettings({ preset: "latest", lambda: 2 }).lambda).toBe(2);
		expect(() => policySettings({ preset: "nope" })).toThrow();
	});
});

describe("Penro inventory and decisions", () => {
	test("completed work before the last genuine user turn is separable", () => {
		const inv = inventoryContext([
			user("u1"),
			work("r1", 3000),
			work("r2", 2000),
			user("u2"),
			work("r3", 1500),
		]);
		expect(inv.completedNodes.map((n) => n.id)).toEqual(["r1", "r2"]);
		expect(inv.completedTokens).toBe(5000);
		expect(inv.activeWorkNodes.map((n) => n.id)).toEqual(["r3"]);
		expect(inv.activeTotalTokens).toBe(1500);
	});

	test("rent accrues until the completed-work fold is worth its cost, then grants a bounded notice", () => {
		const policy = controller();
		const nodes = [user("u1"), work("r1", 40_000), work("r2", 30_000), user("u2"), work("r3", 5_000)];
		let decision = policy.decide(nodes, 120_000);
		for (let i = 0; i < 10 && !decision.shouldNotify; i++) decision = policy.decide(nodes, 120_000);
		expect(decision.shouldNotify).toBe(true);
		expect(decision.mode).toBe("done");
		expect(decision.candidateIds).toEqual(["r1", "r2"]);
		expect(decision.allowedUpToId).toBe("r2");
		expect(decision.notice).toContain("[Penro Loop]");
		expect(deletionBoundaryError(decision, ["r1", "r2"])).toBeNull();
		expect(deletionBoundaryError(decision, ["r3"])).toBe("Protected fold range");
	});

	test("an urgent window grants the physical valve without waiting for rent", () => {
		const policy = controller({ usableWindow: 100_000 });
		const nodes = [user("u1"), work("r1", 30_000), work("r2", 30_000), user("u2"), work("r3", 1_000)];
		const decision = policy.decide(nodes, 99_000);
		expect(decision.shouldNotify).toBe(true);
		expect(decision.urgent).toBe(true);
		expect(decision.mode).toBe("urgent");
	});

	test("a quiet or post-compaction step pauses economic notices, not the physical valve", () => {
		const policy = controller({ usableWindow: 200_000 });
		const nodes = [user("u1"), work("r1", 30_000), user("u2"), work("r2", 1_000)];
		// 100K of 200K: above the economic floor, far from the braking margin.
		expect(policy.decide(nodes, 100_000, { quiet: true }).shouldNotify).toBe(false);
		expect(policy.decide(nodes, 100_000, { postCompaction: true }).shouldNotify).toBe(false);
		// 99K of 100K: the physical valve ignores quiet.
		const urgent = controller({ usableWindow: 100_000 });
		expect(urgent.decide(nodes, 99_000, { quiet: true }).urgent).toBe(true);
	});

	test("two summaries become foldable once reuse horizon makes the fold pay back", () => {
		const policy = controller({ usableWindow: 1_000_000 });
		// The model re-reads archived context a few steps later: tau rises.
		for (let i = 0; i < 6; i++) policy.onReuseObserved(30);
		expect(policy.getReuseTau()).toBeGreaterThan(20);
		const nodes = [
			user("u1"),
			summary("x1", 200_000),
			summary("x2", 200_000),
			user("u2"),
			work("r2", 20_000),
		];
		let decision = policy.decide(nodes, 700_000);
		for (let i = 0; i < 80 && decision.mode !== "fold"; i++) decision = policy.decide(nodes, 700_000);
		expect(decision.mode).toBe("fold");
		expect(decision.authorizedSummaryIds).toEqual(["x1", "x2"]);
		expect(deletionBoundaryError(decision, ["x1", "x2"])).toBeNull();
		expect(deletionBoundaryError(decision, ["r2"])).toBe("Protected fold range");
	});

	test("local and flat routes pay zero rent and keep the KV cache", () => {
		const local = controller({ rates: LOCAL_COMPUTE_RATES, rentCost: () => 0 });
		const nodes = [user("u1"), work("r1", 40_000), user("u2"), work("r2", 1_000)];
		for (let i = 0; i < 10; i++) expect(local.decide(nodes, 120_000).shouldNotify).toBe(false);
	});
});

describe("Penro price accounting", () => {
	test("fixed compaction cost grows with the rewritten suffix", () => {
		const small = computeFixedCompactionCost(CLOUD_RATES, 1, 100_000, 1_000, 1_000);
		const large = computeFixedCompactionCost(CLOUD_RATES, 1, 100_000, 1_000, 50_000);
		expect(large).toBeGreaterThan(small);
	});

	test("rework cost grows with the re-read slice", () => {
		expect(computeReworkCost(CLOUD_RATES, 1, 100_000, 12_000)).toBeGreaterThan(
			computeReworkCost(CLOUD_RATES, 1, 100_000, 1_000),
		);
	});

	test("dynamic bash ingress threshold stays within [2*preview, readHardCap]", () => {
		const threshold = computeBashIngressThreshold(CLOUD_RATES, 1, 50_000, 10, 650, 0.1, 12_000);
		expect(threshold).toBeGreaterThanOrEqual(1_300);
		expect(threshold).toBeLessThanOrEqual(12_000);
	});

	test("billing regime and rates resolve local, flat, priced and unlisted routes", () => {
		expect(resolveBillingRegime({ provider: "ollama", model: "qwen" })).toBe("local");
		expect(resolveBillingRegime({ provider: "x", model: "m", baseUrl: "http://127.0.0.1:11434/v1" })).toBe(
			"local",
		);
		expect(resolveBillingRegime({ provider: "x", model: "m", billingMode: "flat" })).toBe("flat");
		expect(resolveBillingRegime({ provider: "x", model: "claude-sonnet-4-6" })).toBe("known_cloud");
		expect(resolveBillingRegime({ provider: "x", model: "totally-unknown-model" })).toBe(
			"unlisted_cloud",
		);
		expect(resolvePriceRates("claude-sonnet-4-6", undefined, undefined)).toEqual([3, 0.3, 15]);
		expect(resolvePriceRates("m", undefined, undefined, { regime: "local" })).toEqual(LOCAL_COMPUTE_RATES);
	});

	test("DeepSeek V4 aliases use the family card and incomplete host rates stay unlisted", () => {
		for (const [model, rates] of [
			["deepseek-v4-flash-vision-exp", [0.15, 0.003, 0.6]],
			["deepseek-v4-pro-vision-exp", [0.66, 0.022, 1.98]],
		] as const) {
			expect(resolveBillingRegime({ model })).toBe("known_cloud");
			expect(resolvePriceRates(model, undefined, undefined)).toEqual([...rates]);
		}
		expect(resolveBillingRegime({ model: "unlisted", cost: { input: 1, output: 5 } })).toBe(
			"unlisted_cloud",
		);
		const local = { provider: "x", model: "m", baseUrl: "http://127.0.0.1:11434/v1" };
		expect(resolveBillingRegime({ ...local, cost: { input: 1 } })).toBe("unlisted_cloud");
		expect(resolveBillingRegime({ ...local, cost: { input: 1, cacheRead: 0.05, output: 5 } })).toBe(
			"known_cloud",
		);
	});

	test("unlisted cloud models start at lambda 2 and rise to 3 after uncached prompts", () => {
		const start = resolveModelConservatism("unknown-model", "auto", "latest", undefined, {
			regime: "unlisted_cloud",
		});
		expect(start.lambda).toBe(2);
		const after = resolveModelConservatism("unknown-model", "auto", "latest", undefined, {
			regime: "unlisted_cloud",
			uncachedObserved: true,
		});
		expect(after.lambda).toBe(3);
		expect(resolveModelConservatism("gpt-6.3-astra", "auto", "latest").lambda).toBe(1);
		expect(resolveModelConservatism("deepseek-v4.1-flash", "auto", "latest").lambda).toBe(2);
	});
});
