import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executorPlatform } from "../../scripts/lib/helper-build";
import {
	EXECUTOR_0113_BUILDS,
	verifyExecutor0113Source,
} from "../../scripts/lib/helper-executor-0113";
import {
	assertHelperReleaseGate,
	type HelperReleasePlan,
	planHelperRelease,
	smokeHelperReleasePlatform,
	validateHelperSourceJobs,
} from "../../scripts/lib/helper-release-control";
import { parseHelperReleaseArguments } from "../../scripts/release-helpers";
import { executorPublishedFilename } from "../../shared/executor";
import { HELPER_PLATFORMS, type HelperPlatform } from "../../shared/helper-distribution";

const plan: HelperReleasePlan = {
	schemaVersion: 1,
	repository: "NarraFork/NarraFork",
	defaultBranch: "main",
	kind: "executor",
	tag: "executor-v0.11.3",
	version: "0.11.3",
	commit: "10f671afb3b656415428efbe82cd33995955642e",
	controlCommit: "b".repeat(40),
	protocolVersion: 1,
	sourceRunId: "",
	reuseExecutor0113: true,
	publish: false,
};
const original = {
	id: 52719392222,
	run_attempt: 1,
	status: "completed",
	conclusion: "failure",
	event: "workflow_dispatch",
	repository: { full_name: plan.repository },
	head_repository: { full_name: plan.repository },
	head_branch: "main",
	head_sha: plan.commit,
	path: ".github/workflows/helpers-release.yml",
};
const recheck = {
	...original,
	id: 52720000000,
	head_sha: plan.controlCommit,
	conclusion: "success",
};
const download = "Download executor-v0.11.3 from 52719392222/1";
function jobs(source: typeof original) {
	const reuse = source.id === recheck.id;
	const job = (name: string, conclusion: string, ...steps: string[]) => ({
		name,
		conclusion,
		run_id: source.id,
		head_sha: source.head_sha,
		run_attempt: 1,
		runner_id: conclusion === "cancelled" ? 0 : 1,
		labels: name === "Native smoke (darwin-arm64)" ? [reuse ? "macos-15" : "macos-26"] : [],
		steps: steps.map((name) => ({ name, conclusion: "success" })),
	});
	const jobs = [
		job("Helper preflight", "success", "Freeze exact existing tag and source"),
		job(
			"Assemble exact helper bundle",
			reuse ? "success" : "skipped",
			"Bind smoke receipts, binaries and real license texts",
		),
		...HELPER_PLATFORMS.flatMap((platform) =>
			reuse
				? [
						job(
							`Native smoke (${platform})`,
							"success",
							download,
							"Execute real binaries on their native platform",
						),
					]
				: [
						job(`Build (${platform})`, "success"),
						job(
							`Native smoke (${platform})`,
							platform === "darwin-arm64" ? "cancelled" : "success",
						),
					],
		),
	];
	return { jobs, total_count: jobs.length };
}
function firstAttempt() {
	const source = { ...original };
	const response = jobs(source);
	const artifacts = [
		{
			name: "helper-control-52719392222-1",
			id: 18226484061,
			digest: "sha256:d78ed461ea7122aa8b569a876ead7ac758f623f48c57392975208e250b0720d6",
		},
		...HELPER_PLATFORMS.map((p) => ({ name: `helper-build-${p}`, ...EXECUTOR_0113_BUILDS[p] })),
	].map((asset) => ({ ...asset, expired: false, workflow_run: original }));
	const run = ([verb, path]: string[]) => {
		expect(verb).toBe("api");
		const base = "repos/NarraFork/NarraFork/actions/runs/52719392222";
		if (path === `${base}/attempts/1`) return JSON.stringify(source);
		if (path === `${base}/attempts/1/jobs?per_page=100`) return JSON.stringify(response);
		if (path === `${base}/artifacts?per_page=100`)
			return JSON.stringify({ artifacts, total_count: artifacts.length });
		throw new Error(`Unexpected query: ${path}`);
	};
	return { source, response, artifacts, run };
}

describe("executor-v0.11.3 build reuse", () => {
	test("preflight keeps the trusted recipe check and freezes the new workflow, not the failed run", async () => {
		const { run } = firstAttempt();
		const recipes = new Set<string>();
		const minted = await planHelperRelease(".", plan.kind, plan.tag, "", {
			reuseExecutor0113: true,
			environment: {
				GITHUB_REPOSITORY: plan.repository,
				GITHUB_EVENT_NAME: "workflow_dispatch",
				GITHUB_SHA: plan.controlCommit,
				GITHUB_REF: "refs/heads/main",
			},
			run(args) {
				const path = args[1];
				if (path === `repos/${plan.repository}`)
					return JSON.stringify({ full_name: plan.repository, default_branch: "main" });
				if (path.includes("/git/ref/"))
					return JSON.stringify({ object: { type: "commit", sha: plan.commit } });
				if (path.includes("/compare/"))
					return JSON.stringify({ status: "identical", merge_base_commit: { sha: plan.commit } });
				return run(args);
			},
			git(_root, [cmd, ref]) {
				if (cmd === "rev-parse") return plan.commit;
				if (cmd === "merge-base") return "";
				if (cmd === "ls-tree") return "shared/component-versions.json";
				const [sha, path] = ref.split(":");
				if (path === "shared/component-versions.json")
					return JSON.stringify({ executor: { version: "0.11.3", protocolVersion: 1 } });
				if (path.endsWith("protocol.go")) return "const ProtocolVersion = 1";
				if (path === original.path) recipes.add(sha);
				return readFileSync(path, "utf8");
			},
		});
		expect(minted).toEqual(plan);
		expect(recipes).toEqual(new Set([plan.commit, plan.controlCommit]));
	});
	test("no other kind, version, restore source or user-provided artifact ID", () => {
		const parse = (args: string[]) =>
			parseHelperReleaseArguments(["preflight", "--reuse-executor-0113=true", ...args]);
		const correct = ["--kind=executor", "--tag=executor-v0.11.3"];
		expect(() => parse([...correct, "--source-run-id="])).not.toThrow();
		for (const args of [
			[...correct, "--source-run-id=52719392222"],
			[...correct, "--artifact-id=18228086008"],
			["--kind=executor", "--tag=executor-v0.11.4"],
			["--kind=helpers", "--tag=helpers-v1.0.0"],
		])
			expect(() => parse(args)).toThrow();
	});
	test("requires original control, each unexpired build and the exact cancelled unassigned job", async () => {
		const broken: ((f: ReturnType<typeof firstAttempt>) => unknown)[] = [
			(f) => Object.assign(f.source, { head_sha: plan.controlCommit }),
			(f) =>
				Object.assign(
					f.response.jobs.find((j) => j.name === "Build (linux-x64)")!,
					{ conclusion: "failure" },
				),
			(f) =>
				Object.assign(
					f.response.jobs.find((j) => j.name === "Native smoke (darwin-arm64)")!,
					{ runner_id: 1 },
				),
			(f) => Object.assign(f.response.jobs[0], { run_attempt: 2 }),
			(f) => Object.assign(f.artifacts[0], { digest: "sha256:" + "0".repeat(64) }),
			(f) => Object.assign(f.artifacts[1], { id: 18228086008 }),
			(f) => Object.assign(f.artifacts[2], { expired: true }),
			(f) => Object.assign(f.artifacts[3], { digest: f.artifacts[1].digest }),
			(f) => f.artifacts.pop(),
		];
		for (const mutate of broken) {
			const f = firstAttempt();
			mutate(f);
			await expect(verifyExecutor0113Source(f.run)).rejects.toThrow();
		}
	});
	test("wrong binary is rejected before execution", async () => {
		const platform =
			`${process.platform === "win32" ? "windows" : process.platform}-${process.arch}` as HelperPlatform;
		const dir = mkdtempSync(join(tmpdir(), "helper-reuse-"));
		try {
			writeFileSync(
				join(dir, executorPublishedFilename(plan.version, executorPlatform(platform))),
				"not an original binary",
			);
			await expect(smokeHelperReleasePlatform(plan, platform, dir)).rejects.toThrow(
				"SHA-256 mismatch",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("only a complete new attempt can publish or later serve as source_run_id", () => {
		const later = { ...plan, reuseExecutor0113: undefined, sourceRunId: String(recheck.id) };
		expect(() => validateHelperSourceJobs(jobs(original), original, later)).toThrow();
		for (const p of [plan, later]) {
			expect(validateHelperSourceJobs(jobs(recheck), recheck, p)).toEqual({
				attempt: 1,
				reusedExecutor0113: true,
			});
			for (const key of [
				"repository",
				"defaultBranch",
				"commit",
				"protocolVersion",
				"tag",
				"version",
			])
				expect(() =>
					validateHelperSourceJobs(jobs(recheck), recheck, { ...p, [key]: "other" }),
				).toThrow();
			for (const job of jobs(recheck).jobs) {
				const response = jobs(recheck);
				const replace = response.jobs.find((j) => j.name === job.name)!;
				replace.run_attempt = 2;
				expect(() => validateHelperSourceJobs(response, recheck, p)).toThrow();
				replace.run_attempt = 1;
				for (const step of replace.steps) {
					step.conclusion = "skipped";
					expect(() => validateHelperSourceJobs(response, recheck, p)).toThrow();
					step.conclusion = "success";
				}
				replace.conclusion = "cancelled";
				expect(() => validateHelperSourceJobs(response, recheck, p)).toThrow();
			}
		}
	});
	test("only the frozen exception may skip build without restoring an entire bundle", () => {
		const env = {
			PREFLIGHT_RESULT: "success",
			REUSE_EXECUTOR_0113: "true",
			SOURCE_RUN_ID: "",
			BUILD_RESULT: "skipped",
			SMOKE_RESULT: "success",
			ASSEMBLE_RESULT: "success",
			RESTORE_RESULT: "skipped",
			PUBLISH_REQUESTED: "false",
			PUBLISH_RESULT: "skipped",
		};
		expect(() => assertHelperReleaseGate(env, plan)).not.toThrow();
		expect(() => assertHelperReleaseGate(env)).toThrow();
		for (const override of [
			{ REUSE_EXECUTOR_0113: "false" },
			{ SOURCE_RUN_ID: "1" },
			{ BUILD_RESULT: "success" },
			{ SMOKE_RESULT: "skipped" },
			{ ASSEMBLE_RESULT: "skipped" },
			{ PUBLISH_REQUESTED: "true" },
		])
			expect(() => assertHelperReleaseGate({ ...env, ...override }, plan)).toThrow();
	});
	test("workflow routes only the pinned recheck through macos-15 and downloads by ID without nesting or passing a token to smoke", () => {
		const {
			jobs: { build, smoke, assemble },
		} = Bun.YAML.parse(readFileSync(original.path, "utf8")) as {
			jobs: Record<
				string,
				{
					if: string;
					"runs-on": string;
					strategy: { matrix: { include: { platform: string; runner: string }[] } };
					steps: {
						name?: string;
						if?: string;
						with?: Record<string, unknown>;
						env?: Record<string, string>;
					}[];
				}
			>;
		};
		const pinned = smoke.steps.find((step) => step.name === download)!;
		const execute = smoke.steps.find(
			(step) => step.name === "Execute real binaries on their native platform",
		)!;
		expect(pinned.with).toEqual({
			"github-token": "${{ github.token }}",
			"run-id": 52719392222,
			"artifact-ids":
				"${{ fromJSON(needs.preflight.outputs.executor-build-ids)[matrix.platform] }}",
			"merge-multiple": true,
			path: ".helper-release/binaries/",
		});
		expect(smoke.steps.indexOf(pinned)).toBeLessThan(smoke.steps.indexOf(execute));
		expect(execute.env).toEqual({ PLATFORM: "${{ matrix.platform }}" });
		const evaluate = (
			expression: string,
			reuse: boolean,
			result: string,
			source = "",
			matrix = {},
		) =>
			new Function(
				"inputs",
				"needs",
				"cancelled",
				"matrix",
				`return (${expression.slice(3, -2).replace(/outputs\.([\w-]+)/g, 'outputs["$1"]')})`,
			)(
				{ reuse_executor_0113: reuse },
				{
					preflight: {
						result: "success",
						outputs: { "source-run-id": source, "executor-build-ids": reuse ? "{...}" : "" },
					},
					build: { result },
					smoke: { result },
				},
				() => false,
				matrix,
			);
		expect(evaluate(build.if, true, "")).toBe(false);
		expect(evaluate(build.if, false, "")).toBe(true);
		expect(evaluate(smoke.if, true, "skipped")).toBe(true);
		expect(evaluate(smoke.if, false, "skipped")).toBe(false);
		expect(evaluate(smoke.if, false, "success")).toBe(true);
		expect(evaluate(smoke.if, true, "failure")).toBe(false);
		expect(evaluate(smoke.if, false, "skipped", "123")).toBe(false);
		expect(evaluate(assemble.if, true, "success")).toBe(true);
		expect(evaluate(assemble.if, true, "skipped")).toBe(false);
		for (const matrix of smoke.strategy.matrix.include) {
			expect(evaluate(smoke["runs-on"], false, "", "", matrix)).toBe(matrix.runner);
			expect(evaluate(smoke["runs-on"], true, "", "", matrix)).toBe(
				matrix.platform === "darwin-arm64" ? "macos-15" : matrix.runner,
			);
		}
	});
});
