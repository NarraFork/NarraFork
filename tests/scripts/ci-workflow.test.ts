import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	buildNativeTestCommand,
	CI_TEST_CHUNK_BYTES,
	CI_TEST_KILL_GRACE_MS,
	CI_TEST_OUTPUT_LIMIT_BYTES,
	CI_TEST_TIMEOUT_MS,
	CI_TEST_TIMINGS_MAX_BYTES,
	CI_TEST_TIMINGS_PATH,
	CI_TEST_TIMINGS_SOURCE,
	type FileStdioOptions,
	type FileStdioResult,
	prepareNativeTestTimings,
	runWithFileStdio,
	validateNativeTestTimings,
} from "../../scripts/run-ci-tests";

type Step = {
	name?: string;
	uses?: string;
	run?: string;
	if?: string;
	with?: Record<string, string | boolean | number>;
	env?: Record<string, string>;
	"continue-on-error"?: boolean;
};
type Job = {
	name: string;
	"runs-on": string;
	"timeout-minutes": number;
	needs?: string[];
	if?: string;
	strategy?: { "fail-fast": boolean; matrix: Record<string, number[] | string[]> };
	steps: Step[];
	"continue-on-error"?: boolean;
	env?: Record<string, string>;
};
type Workflow = {
	on: Record<string, { branches?: string[]; paths?: string[] } | null>;
	permissions: Record<string, string>;
	concurrency: { group: string; "cancel-in-progress": string };
	defaults: { run: { shell: string } };
	jobs: Record<string, Job>;
	env?: Record<string, string>;
};

const repository = resolve(import.meta.dir, "../..");
const workflow = Bun.YAML.parse(
	readFileSync(join(repository, ".github/workflows/ci.yml"), "utf8"),
) as Workflow;
const packageManager = JSON.parse(readFileSync(join(repository, "package.json"), "utf8"))
	.packageManager as string;
// Plain `bun check` would dispatch the repository's unrelated `check` script.
const rootTypecheck = "bun check --no-script";
const pins = {
	checkout: "actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
	bun: "oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6",
	upload: "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
	download: "actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093",
};
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function job(id: string): Job {
	const result = workflow.jobs[id];
	if (!result) throw new Error(`Missing CI job: ${id}`);
	return result;
}

function step(id: string, predicate: (value: Step) => boolean): Step {
	const result = job(id).steps.find(predicate);
	if (!result) throw new Error(`Missing expected step in ${id}`);
	return result;
}

function command(id: string, run: string): Step {
	return step(id, (value) => value.run?.trim() === run);
}

function expression(value: string): string {
	return `\${{ ${value} }}`;
}

function shell(script: string, env: Record<string, string> = {}, cwd?: string) {
	return spawnSync(
		Bun.which("bash") ?? "bash",
		["--noprofile", "--norc", "-eo", "pipefail", "-c", script],
		{
			cwd,
			env: { ...process.env, ...env },
			encoding: "utf8",
			timeout: 5_000,
			maxBuffer: 32_768,
		},
	);
}

function aptMirrorScenario(mode: "update-first" | "install-first" | "all" | "none-missing") {
	const dependencies = step("tests", (value) => value.name === "Install test system dependencies");
	const script = dependencies.run ?? "";
	const root = mkdtempSync(join(tmpdir(), "ci-apt-sources-"));
	roots.push(root);
	const path = join(root, "ubuntu.sources");
	const trace = join(root, "apt-calls");
	const sources = [
		"Types: deb",
		"URIs: mirror+file:/etc/apt/apt-mirrors.txt",
		"Suites: noble noble-updates noble-backports",
		"Components: main universe restricted multiverse",
		"Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg",
		"",
		"Types: deb",
		"URIs: mirror+file:/etc/apt/apt-security-mirrors.txt",
		"Suites: noble-security",
		"Components: main universe restricted multiverse",
		"Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg",
		"",
	].join("\n");
	writeFileSync(path, sources);
	const prepare = script
		.slice(0, script.indexOf("# ripgrep:"))
		.replaceAll("/etc/apt/sources.list.d/ubuntu.sources", path);
	const result = shell(
		`
		sudo() {
			if [[ "$1" == env ]]; then shift; export "$1"; shift; fi
			"$@"
		}
		# The runner image's tools: all missing, or (none-missing) all present.
		command() {
			if [[ "$1" == -v ]]; then [[ "$MODE" == none-missing ]]; return; fi
			builtin command "$@"
		}
		updates=0
		installs=0
		apt-get() {
			[[ " $* " == *" Acquire::ForceIPv4=true "* ]] || return 42
			[[ " $* " == *" Acquire::https::Timeout=15 "* ]] || return 43
			if [[ " $* " == *" update "* ]]; then
				[[ " $* " == *" APT::Update::Error-Mode=any "* ]] || return 44
				((updates+=1))
				printf 'update %s\\n' "$mirror" >> "$TRACE"
				if [[ "$MODE" == all || ( "$MODE" == update-first && "$updates" == 1 ) ]]; then return 100; fi
			else
				[[ " $* " == *" install --yes zstd podman git acl python3 "* ]] || return 45
				((installs+=1))
				printf 'install %s\\n' "$mirror" >> "$TRACE"
				if [[ "$MODE" == install-first && "$installs" == 1 ]]; then return 100; fi
			fi
			return 0
		}
		${prepare}
	`,
		{ MODE: mode, TRACE: trace },
	);
	return {
		result,
		script,
		sources,
		actual: readFileSync(path, "utf8"),
		trace: existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n") : [],
	};
}

describe("generic CI workflow", () => {
	test("runs for every PR, main push and manual dispatch without paths or branch exclusions", () => {
		expect(Object.keys(workflow.on).sort()).toEqual([
			"pull_request",
			"push",
			"workflow_call",
			"workflow_dispatch",
		]);
		expect(workflow.on.pull_request ?? {}).toEqual({});
		expect(workflow.on.push).toEqual({ branches: ["main"] });
		expect(workflow.on.workflow_dispatch ?? {}).toEqual({});
	});

	test("has minimal permissions, no secrets and PR-only cancellation", () => {
		expect(workflow.permissions).toEqual({ contents: "read" });
		expect(JSON.stringify(workflow)).not.toMatch(/secrets\s*\./i);
		expect(workflow.concurrency.group).toContain("github.workflow");
		expect(workflow.concurrency.group).toContain("github.event.pull_request.number || github.ref");
		expect(workflow.concurrency["cancel-in-progress"]).toBe(
			expression("github.event_name == 'pull_request'"),
		);
		expect(workflow.defaults.run.shell).toBe("bash");
	});

	test("bounds every job and pins all actions to verified official commits", () => {
		expect(Object.keys(workflow.jobs).sort()).toEqual(["build", "gate", "static-checks", "tests"]);
		for (const [id, value] of Object.entries(workflow.jobs)) {
			expect(value["runs-on"]).toBe("ubuntu-24.04");
			expect(Number.isInteger(value["timeout-minutes"])).toBe(true);
			expect(value["timeout-minutes"]).toBeGreaterThan(0);
			expect(value["timeout-minutes"]).toBeLessThanOrEqual(60);
			expect(value["continue-on-error"]).toBeUndefined();
			if (id !== "gate") expect(value.if).toBeUndefined();
			for (const valueStep of value.steps) {
				expect(valueStep["continue-on-error"]).toBeUndefined();
				const isReport = id === "tests" && valueStep.uses === pins.upload;
				const isFailureSummary =
					id === "tests" && valueStep.name === "Summarize test shard failure";
				const isDeclaredRemoteAsset =
					(id === "build" &&
						[
							"Build declared remote frontend",
							"Upload remote frontend",
							"Upload remote UI for isolated browser tests",
						].includes(valueStep.name ?? "")) ||
					(id === "tests" && valueStep.name === "Download remote UI for isolated browser tests");
				expect(valueStep.if).toBe(
					isReport
						? expression("always()")
						: isFailureSummary
							? expression("failure() || cancelled()")
							: isDeclaredRemoteAsset
								? expression("hashFiles('shared/remote-access/frontend-capability.json') != ''")
								: id === "build" && valueStep.name === "Prepare declared release frontend assets"
									? expression("inputs.checkout-ref != ''")
									: undefined,
				);
				if (valueStep.uses) {
					expect(valueStep.uses).toMatch(/^[\w-]+\/[\w-]+@[a-f0-9]{40}$/);
					expect(Object.values(pins)).toContain(valueStep.uses);
				}
			}
		}
	});

	test("leaves the npm registry to the default so lockfiles carry no tarball URLs", () => {
		// Dependabot runs bun install in a checkout of the repository, so a registry committed here
		// would be written into bun.lock. A local mirror belongs in ~/.bunfig.toml or
		// BUN_CONFIG_REGISTRY instead.
		for (const directory of ["", "vscode-extension"]) {
			const bunfig = join(repository, directory, "bunfig.toml");
			if (existsSync(bunfig)) {
				const config = Bun.TOML.parse(readFileSync(bunfig, "utf8")) as {
					install?: Record<string, unknown>;
				};
				expect(config.install?.registry, bunfig).toBeUndefined();
			}
			const npmrc = join(repository, directory, ".npmrc");
			if (existsSync(npmrc)) expect(readFileSync(npmrc, "utf8"), npmrc).not.toMatch(/registry/);
			expect(readFileSync(join(repository, directory, "bun.lock"), "utf8")).not.toMatch(
				/https:\/\/registry\.(?:npmmirror\.com|npmjs\.org)\//,
			);
		}
	});

	test("uses the native toolchain without reinstalling legacy packages transitively", () => {
		const pkg = JSON.parse(readFileSync(join(repository, "package.json"), "utf8"));
		expect(pkg.scripts.typecheck).toBe(rootTypecheck);
		expect(pkg.scripts.check).toBe("bun lint --quiet . && bun fmt --check .");
		expect(pkg.scripts.format).toBe("bun fmt .");
		const lock = Bun.JSONC.parse(readFileSync(join(repository, "bun.lock"), "utf8")) as {
			packages: Record<string, [string, string?, { dependencies?: Record<string, string> }?]>;
		};
		const consumers: string[] = [];
		for (const [name, [resolved, , metadata]] of Object.entries(lock.packages)) {
			if (metadata?.dependencies?.diff) consumers.push(name);
			if (/^(?:diff@|@biomejs\/|@typescript\/native-preview)/.test(resolved)) {
				throw new Error(`Unexpected legacy dependency: ${resolved}`);
			}
		}
		// The local build-only adapter implements only the router's debug logger contract.
		expect(consumers).toEqual(["@tanstack/router-utils"]);
		expect(lock.packages["@tanstack/router-utils/diff"]?.[0]).toStartWith(
			"@narrafork/router-log-diff@file:",
		);
	});

	test("uses the official registry for every GitHub Bun install step", () => {
		for (const file of new Bun.Glob(".github/workflows/*.yml").scanSync({ cwd: repository })) {
			const value = Bun.YAML.parse(readFileSync(join(repository, file), "utf8")) as Workflow;
			for (const [id, job] of Object.entries(value.jobs)) {
				for (const step of job.steps ?? []) {
					if (!/\bbun install\b/.test(step.run ?? "")) continue;
					expect(
						step.env?.BUN_CONFIG_REGISTRY ??
							job.env?.BUN_CONFIG_REGISTRY ??
							value.env?.BUN_CONFIG_REGISTRY,
						`${file}:${id}:${step.name ?? step.run}`,
					).toBe("https://registry.npmjs.org");
				}
			}
		}
	});

	test("installs the packageManager Bun version with the frozen lockfile before any check", () => {
		expect(packageManager).toBe("bun@1.5.0");
		for (const id of ["static-checks", "build", "tests"]) {
			const steps = job(id).steps;
			const checkout = step(id, (value) => value.uses === pins.checkout);
			const setup = step(id, (value) => value.uses === pins.bun);
			const install = command(id, "bun install --frozen-lockfile");
			expect(checkout.with?.["persist-credentials"]).toBe(false);
			expect(setup.with?.["bun-version"]).toBe(packageManager.slice(4));
			expect(steps.indexOf(checkout)).toBeLessThan(steps.indexOf(setup));
			expect(steps.indexOf(setup)).toBeLessThan(steps.indexOf(install));
			const validate = step(id, (value) => value.name === "Validate checkout reference");
			expect(steps.findIndex((value) => !!value.run)).toBe(steps.indexOf(validate));
			expect(steps.indexOf(validate)).toBeLessThan(steps.indexOf(checkout));
			expect(checkout.with?.ref).toBe(expression("inputs.checkout-ref || github.sha"));
		}
	});

	test("installs extension type dependencies with its frozen lockfile only before root typecheck", () => {
		const install = command("build", "bun install --cwd vscode-extension --frozen-lockfile");
		const steps = job("build").steps;
		expect(steps.indexOf(command("build", "bun install --frozen-lockfile"))).toBeLessThan(
			steps.indexOf(install),
		);
		expect(steps.indexOf(install)).toBeLessThan(steps.indexOf(command("build", rootTypecheck)));
		expect(install.if).toBeUndefined();
		for (const id of ["static-checks", "tests"]) {
			expect(job(id).steps.some((value) => value.run?.includes("--cwd vscode-extension"))).toBe(
				false,
			);
		}
	});

	test("file revert keeps profile aliases covered and uses runner-owned scratch without relaxed tests", () => {
		const workflow = Bun.YAML.parse(
			readFileSync(join(repository, ".github/workflows/file-revert-cross-platform.yml"), "utf8"),
		) as Workflow;
		for (const event of ["push", "pull_request"]) {
			expect(workflow.on[event]?.paths).toContain("server/services/file-write-*.ts");
			expect(workflow.on[event]?.paths).not.toContain("server/services/workspace-write-*.ts");
		}
		const fileRevert = workflow.jobs["file-revert"];
		const steps = fileRevert.steps;
		const volumes = steps.find((step) => step.name === "Verify Windows scratch volumes");
		const profile = steps.find((step) => step.name === "Check profile temp path isolation");
		const record = steps.find((step) => step.name === "Record file revert scratch location");
		const tests = steps.find((step) => step.name === "Run file revert tests");
		if (!volumes || !profile || !record || !tests)
			throw new Error("Missing file revert scratch checks");
		expect(volumes.if).toBe("runner.os == 'Windows'");
		expect(volumes.run).toContain("$env:TEMP, $env:RUNNER_TEMP");
		expect(volumes.run).toContain("$volume.DriveFormat -ne 'NTFS'");
		expect(volumes.run).toContain("$volume.DriveType -ne 'Fixed'");
		expect(profile.if).toBe("runner.os == 'Windows'");
		expect(record.if).toBeUndefined();
		expect(tests.if).toBeUndefined();
		expect(profile.run?.trim().split(/\s+/)).toEqual([
			"bun",
			"test",
			"--isolate",
			"./tests/preload-isolation.test.ts",
			"./server/lib/agent/execution/__tests__/local-backend-read.test.ts",
		]);
		for (const key of ["TEMP", "TMP", "TMPDIR", "NARRAFORK_HOME"])
			expect(profile.env?.[key] ?? fileRevert.env?.[key] ?? workflow.env?.[key]).toBeUndefined();
		const scratch = {
			TEMP: "${{ runner.temp }}",
			TMP: "${{ runner.temp }}",
			TMPDIR: "${{ runner.temp }}",
		};
		expect(record.env).toEqual(scratch);
		expect(tests.env).toEqual(scratch);
		expect(record.run).toContain("statfs(path)");
		expect(tests.run?.trim().split(/\s+/)).toEqual([
			"bun",
			"test",
			"--isolate",
			"./server/services/file-change-platform-capability.test.ts",
			"./server/services/file-change-local-restore.test.ts",
			"./server/services/file-change-runtime.test.ts",
			"./server/services/file-change-runtime-default.test.ts",
			"./server/services/file-write-queue.test.ts",
			"./server/services/revert-transaction-service.test.ts",
			"./server/services/revert-transaction-interleaving.test.ts",
			"./server/services/revert-transaction-real-tools.test.ts",
			"./server/services/revert-history-commit.test.ts",
			"./server/services/revert-planner-local-access.test.ts",
			"./server/services/revert-mutation-journal.test.ts",
			"./server/services/narrator-scoped-revert.test.ts",
			"./server/lib/agent/tools/__tests__/bash-workspace-activity.test.ts",
		]);
		for (const file of tests.run?.trim().split(/\s+/).slice(3) ?? [])
			expect(existsSync(join(repository, file))).toBe(true);
		expect(steps.indexOf(volumes)).toBeLessThan(steps.indexOf(profile));
		expect(steps.indexOf(profile)).toBeLessThan(steps.indexOf(record));
		expect(steps.indexOf(record)).toBeLessThan(steps.indexOf(tests));
		for (const step of [volumes, profile, record, tests])
			expect(step["continue-on-error"]).toBeUndefined();
	});

	test("Linux executor Go tests install and verify real ripgrep before the unchanged full suite", () => {
		const auxiliary = Bun.YAML.parse(
			readFileSync(join(repository, ".github/workflows/executor.yml"), "utf8"),
		) as Workflow;
		const linux = auxiliary.jobs["executor-go"];
		const install = linux.steps.find(
			(value) => value.name === "Install Go test system dependencies",
		);
		const tests = linux.steps.find((value) => value.name === "Run Go tests");
		if (!install || !tests) throw new Error("Missing Linux executor test preparation");
		expect(linux["runs-on"]).toBe("ubuntu-latest");
		expect(
			install.run
				?.trim()
				.split("\n")
				.map((line) => line.trim()),
		).toEqual([
			"sudo apt-get update",
			"sudo apt-get install --yes ripgrep",
			"command -v rg",
			"rg --version",
		]);
		expect(linux.steps.indexOf(install)).toBeLessThan(linux.steps.indexOf(tests));
		expect(tests.run?.trim()).toBe("go test ./...");
		expect(linux["continue-on-error"]).toBeUndefined();
		expect(linux.if).toBeUndefined();
		for (const value of [install, tests]) {
			expect(value.if).toBeUndefined();
			expect(value["continue-on-error"]).toBeUndefined();
		}
		expect(
			auxiliary.jobs["executor-native-files"].steps.some((value) => value.run?.includes("apt-get")),
		).toBe(false);
	});

	test("executor dry-run uses the shared component pin instead of a fabricated CI version", () => {
		const auxiliary = Bun.YAML.parse(
			readFileSync(join(repository, ".github/workflows/executor.yml"), "utf8"),
		) as Workflow;
		const releaseChecks = Object.values(auxiliary.jobs).flatMap((value) =>
			value.steps.filter((entry) => entry.name === "Verify executor release pipeline"),
		);
		expect(releaseChecks).toHaveLength(1);
		expect(releaseChecks[0]?.run?.trim()).toBe("bun scripts/release-executor.ts --dry-run");
		expect(releaseChecks[0]?.["continue-on-error"]).toBeUndefined();
	});

	test("the executor Go job fails when the generated protocol is stale", () => {
		const auxiliary = Bun.YAML.parse(
			readFileSync(join(repository, ".github/workflows/executor.yml"), "utf8"),
		) as Workflow;
		const steps = auxiliary.jobs["executor-go"].steps;
		const install = steps.findIndex(
			(entry) => entry.run?.trim() === "bun install --frozen-lockfile",
		);
		const check = steps.findIndex(
			(entry) => entry.run?.trim() === "bun scripts/generate-executor-protocol.ts --check",
		);
		const go = steps.findIndex((entry) => entry.name === "Set up Go");
		expect(install).toBeGreaterThan(go);
		expect(check).toBeGreaterThan(install);
		expect(steps[check]?.if).toBeUndefined();
		expect(steps[check]?.["continue-on-error"]).toBeUndefined();
		for (const trigger of [auxiliary.on.push, auxiliary.on.pull_request])
			expect(trigger?.paths).toEqual(
				expect.arrayContaining([
					"shared/executor-protocol/**",
					"scripts/generate-executor-protocol.ts",
				]),
			);
	});

	test("every auxiliary root typecheck prepares generated routes and extension types first", () => {
		const checked: string[] = [];
		for (const name of [
			"executor.yml",
			"file-revert-cross-platform.yml",
			"plugin-platform-acceptance.yml",
		]) {
			const auxiliary = Bun.YAML.parse(
				readFileSync(join(repository, ".github/workflows", name), "utf8"),
			) as Workflow;
			for (const [id, value] of Object.entries(auxiliary.jobs)) {
				const typecheck = value.steps.findIndex((entry) => entry.run?.trim() === rootTypecheck);
				if (typecheck < 0) continue;
				checked.push(`${name}:${id}`);
				const before = value.steps.slice(0, typecheck);
				const install = before.findIndex(
					(entry) => entry.run?.trim() === "bun install --frozen-lockfile",
				);
				const build = before.findIndex((entry) => entry.run?.trim() === "bun run build");
				const extension = before.findIndex(
					(entry) => entry.run?.trim() === "bun install --cwd vscode-extension --frozen-lockfile",
				);
				expect(install, `${name}:${id} installs root dependencies`).toBeGreaterThanOrEqual(0);
				expect(build, `${name}:${id} generates routes after installation`).toBeGreaterThan(install);
				expect(extension, `${name}:${id} installs extension types`).toBeGreaterThan(install);
				for (const entry of [before[build], before[extension]]) {
					expect(entry.if).toBeUndefined();
					expect(entry["continue-on-error"]).not.toBe(true);
				}
			}
		}
		expect(checked).toEqual([
			"executor.yml:integration-typescript",
			"file-revert-cross-platform.yml:file-revert",
			"plugin-platform-acceptance.yml:contract-tests",
		]);
	});
	test("enforces migration assets, whole-repository lint and format, translation and knowledge checks", () => {
		for (const run of [
			"bun scripts/check-sqlite-migration-assets.ts",
			"bun run check",
			"bun run i18n:check",
			"bun scripts/knowledge.ts check",
		]) {
			expect(command("static-checks", run).if).toBeUndefined();
		}
	});

	test("only release checkouts prepare pinned target assets before Vite and fail on script errors", () => {
		const steps = job("build").steps;
		const prepare = step(
			"build",
			(value) => value.name === "Prepare declared release frontend assets",
		);
		expect(prepare.if).toBe(expression("inputs.checkout-ref != ''"));
		expect(steps.indexOf(prepare)).toBeGreaterThan(
			steps.indexOf(command("build", "bun install --frozen-lockfile")),
		);
		expect(steps.indexOf(prepare)).toBeLessThan(steps.indexOf(command("build", "bun run build")));

		const root = mkdtempSync(join(tmpdir(), "ci-release-assets-"));
		roots.push(root);
		const run = (scripts?: Record<string, string>) => {
			writeFileSync(join(root, "package.json"), JSON.stringify({ scripts }));
			return shell(prepare.run ?? "", {}, root);
		};
		const script = "scripts/prepare-demo_ui-2-assets.ts";
		const declared = { "prepare:demo_ui-2": `bun ${script}` };
		mkdirSync(join(root, "scripts"));
		writeFileSync(join(root, script), 'console.log("prepared");');
		const skipped = { status: 0, stdout: "" };
		expect(run(declared)).toMatchObject(skipped);
		mkdirSync(join(root, "vendor/demo_ui-2"), { recursive: true });
		writeFileSync(join(root, "vendor/demo_ui-2/version.json"), "{}");
		expect(run()).toMatchObject(skipped);
		expect(run({ "prepare:demo_ui-2": `bun ${script} && exit 7` })).toMatchObject(skipped);
		expect(run(declared)).toMatchObject({ status: 0, stdout: "prepared\n" });
		writeFileSync(join(root, script), 'console.error("asset failure"); process.exit(23);');
		const failed = run(declared);
		expect(failed.status).toBeGreaterThan(0);
		expect(failed.stderr).toContain("asset failure");
	});

	test("generates the route tree before typecheck and hands a non-nested frontend artifact to tests", () => {
		const steps = job("build").steps;
		const build = command("build", "bun run build");
		const verify = step(
			"build",
			(value) => !!value.run?.includes("test -f frontend/routeTree.gen.ts"),
		);
		const typecheck = command("build", rootTypecheck);
		const upload = step(
			"build",
			(value) => value.uses === pins.upload && value.with?.name === "ci-frontend",
		);
		expect(steps.indexOf(build)).toBeLessThan(steps.indexOf(verify));
		expect(verify.run).toContain("test -f dist/frontend/index.html");
		expect(steps.indexOf(verify)).toBeLessThan(steps.indexOf(typecheck));
		expect(steps.indexOf(typecheck)).toBeLessThan(steps.indexOf(upload));
		expect(upload.with?.path).toBe("dist/frontend/");
		expect(upload.with?.["if-no-files-found"]).toBe("error");
		expect(job("tests").needs).toEqual(["build"]);
		const download = step("tests", (value) => value.uses === pins.download);
		expect(download.with?.name).toBe(upload.with?.name);
		expect(download.with?.path).toBe("dist/frontend/");
		expect(download.with?.["merge-multiple"]).toBeUndefined();
		const verifyDownload = command("tests", "test -f dist/frontend/index.html");
		expect(job("tests").steps.indexOf(download)).toBeLessThan(
			job("tests").steps.indexOf(verifyDownload),
		);
	});

	test.each(["update-first", "install-first"] as const)(
		"switches signed Ubuntu mirrors after %s failure without dropping dependencies",
		(mode) => {
			const { result, script, sources, actual, trace } = aptMirrorScenario(mode);
			expect(result.stderr).toBe("");
			expect(result.status).toBe(0);
			expect(actual).toBe(
				sources.replace(/^URIs:.*$/gm, "URIs: https://azure.archive.ubuntu.com/ubuntu/"),
			);
			expect(trace).toEqual([
				"update https://archive.ubuntu.com/ubuntu/",
				...(mode === "install-first" ? ["install https://archive.ubuntu.com/ubuntu/"] : []),
				"update https://azure.archive.ubuntu.com/ubuntu/",
				"install https://azure.archive.ubuntu.com/ubuntu/",
			]);
			expect(script).not.toMatch(/allow-unauthenticated|trusted=yes|Check-Valid-Until=false/);
		},
	);

	test("touches neither apt nor its mirrors when the runner image has every tool", () => {
		const { result, sources, actual, trace } = aptMirrorScenario("none-missing");
		expect(result.stderr).toBe("");
		expect(result.status).toBe(0);
		expect(actual).toBe(sources);
		expect(trace).toEqual([]);
	});

	test("fails explicitly after all independent Ubuntu mirrors fail", () => {
		const { result, trace } = aptMirrorScenario("all");
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("Unable to install test dependencies");
		expect(trace).toEqual([
			"update https://archive.ubuntu.com/ubuntu/",
			"update https://azure.archive.ubuntu.com/ubuntu/",
			"update https://mirrors.edge.kernel.org/ubuntu/",
		]);
	});

	test("prepares real system dependencies and PostgreSQL in the harness's rootless storage", () => {
		const dependencies = step(
			"tests",
			(value) => value.name === "Install test system dependencies",
		);
		expect(dependencies.run).toMatch(/install --yes "\$\{missing\[@\]\}"/);
		expect(dependencies.run).toContain(
			"zstd:zstd podman:podman git:git setfacl:acl python3:python3",
		);
		// ripgrep is the pinned upstream release, checked against its SHA-256 before use.
		expect(dependencies.run).toContain("rg_version=14.1.1");
		expect(dependencies.run).toContain(
			"rg_sha256=4cf9f2741e6c465ffdb7c26f38056a59e2a2544b51f7cc128ef28337eeae4d8e",
		);
		expect(dependencies.run).toContain("sha256sum --check --strict");
		const run = dependencies.run ?? "";
		expect(run.indexOf("sha256sum --check")).toBeLessThan(run.indexOf("install -m 0755"));
		for (const binary of ["zstd", "podman", "git", "rg"]) {
			expect(dependencies.run).toContain(`command -v ${binary}`);
			expect(dependencies.run).toContain(`${binary} --version`);
		}
		expect(dependencies.run).toContain("mkdir -p .narrafork artifacts");
		const image = step("tests", (value) => !!value.run?.includes("podman pull"));
		expect(image.run).toContain("podman info");
		expect(image.run).toContain("podman pull docker.io/library/postgres:17-alpine");
		expect(image.run).toContain("podman image inspect docker.io/library/postgres:17-alpine");
		expect(image.run).not.toMatch(/sudo|\bHOME=|\bUSERPROFILE=/);
		const environment = { ...workflow.env, ...job("tests").env, ...image.env };
		for (const key of ["HOME", "USERPROFILE", "PG_TEST_IMAGE", "PG_INTEGRATION"]) {
			expect(environment[key]).toBeUndefined();
		}
	});

	test("installs the exact official Chrome146 build and probes a real headless launch before tests", () => {
		const install = step("tests", (value) => value.name === "Install and verify pinned Chrome");
		const installer = readFileSync(join(repository, "scripts/install-ci-chrome.ts"), "utf8");
		expect(install.run).toBe("bun scripts/install-ci-chrome.ts");
		for (const required of [
			'from "@puppeteer/browsers"',
			'const buildId = "146.0.7680.31"',
			"browser: Browser.CHROME",
			"process.env.RUNNER_TEMP",
			'cacheDir: join(temp, "narrafork-ci-chrome")',
			'baseUrl: "https://storage.googleapis.com/chrome-for-testing-public"',
			'spawnSync(executablePath, ["--version"]',
			"version.error || version.status !== 0",
			"version.stdout.trim() !== expectedVersion",
			"Google Chrome for Testing",
			"process.env.GITHUB_ENV",
		])
			expect(installer).toContain(required);
		for (const variable of ["NF_TEST_CHROMIUM_PATH", "PUPPETEER_EXECUTABLE_PATH"])
			expect(installer).toContain(`${variable}=\${executablePath}`);
		expect(installer.indexOf("version.stdout.trim() !== expectedVersion")).toBeLessThan(
			installer.indexOf("appendFileSync("),
		);
		expect(installer).not.toMatch(/command -v|latest|buildIdAlias|forceFallback|providers:/);
		expect(install.if).toBeUndefined();
		const probe = step("tests", (value) => !!value.run?.includes("puppeteer.launch"));
		expect(probe.run).toContain("process.env.PUPPETEER_EXECUTABLE_PATH");
		expect(probe.run).toContain('args: ["--no-sandbox", "--disable-setuid-sandbox"]');
		expect(probe.run).toContain("146\\.0\\.7680\\.31");
		for (const required of [
			"Browser.getVersion",
			"Tracing.getCategories",
			"devtools.timeline",
			"disabled-by-default-v8.gc",
			"blink.user_timing",
			"dumpio: true",
			"timeout: 15000",
		])
			expect(probe.run).toContain(required);
		expect(probe.run).toContain("await page.goto(");
		expect(probe.run).toContain("await browser.close()");
		expect(probe.if).toBeUndefined();
		const steps = job("tests").steps;
		expect(steps.indexOf(command("tests", "bun install --frozen-lockfile"))).toBeLessThan(
			steps.indexOf(install),
		);
		expect(steps.indexOf(install)).toBeLessThan(steps.indexOf(probe));
		expect(steps.indexOf(probe)).toBeLessThan(
			steps.indexOf(command("tests", "bun test --isolate tests/preload-isolation.test.ts")),
		);
		const plugin = Bun.YAML.parse(
			readFileSync(join(repository, ".github/workflows/plugin-platform-acceptance.yml"), "utf8"),
		) as Workflow;
		for (const event of ["push", "pull_request"])
			expect(plugin.on[event]?.paths).toContain("scripts/install-ci-chrome.ts");
		for (const id of ["contract-tests", "browser-smoke"]) {
			const steps = plugin.jobs[id].steps;
			const setup = steps.find((value) => value.name === "Install and verify pinned Chrome");
			const probe = steps.find((value) => value.name === "Probe headless Chrome");
			expect(setup?.run).toBe(install.run);
			expect(setup?.if).toBeUndefined();
			expect(
				steps.findIndex((value) => value.name === "Install and verify pinned Chrome"),
			).toBeLessThan(steps.findIndex((value) => value.name === "Probe headless Chrome"));
			for (const required of [
				"dumpio: true",
				"timeout: 15000",
				"await page.goto(",
				"await browser.close()",
			])
				expect(probe?.run).toContain(required);
			expect(probe?.if).toBeUndefined();
			expect(steps.map((value) => value.run).join("\n")).not.toContain("command -v google-chrome");
		}
	});

	test("plugin types have a required owner while every native security platform remains mandatory", () => {
		const plugin = Bun.YAML.parse(
			readFileSync(join(repository, ".github/workflows/plugin-platform-acceptance.yml"), "utf8"),
		) as Workflow;
		const contract = plugin.jobs["contract-tests"];
		const typecheck = contract.steps.find((value) => value.name === "Check TypeScript");
		expect(typecheck?.run).toBe(rootTypecheck);
		expect(typecheck?.if).toBeUndefined();
		expect(typecheck?.["continue-on-error"]).toBeUndefined();
		expect(contract.if).toBeUndefined();
		expect(contract["continue-on-error"]).toBeUndefined();
		const native = plugin.jobs["cross-platform-security"];
		expect(native.strategy).toEqual({
			"fail-fast": false,
			matrix: { os: ["ubuntu-latest", "macos-latest", "windows-latest"] },
		});
		expect(native["runs-on"]).toBe(expression("matrix.os"));
		expect(native["timeout-minutes"]).toBe(20);
		expect(native.if).toBeUndefined();
		expect(native["continue-on-error"]).toBeUndefined();
		expect(native.steps.some((value) => value.run?.includes(rootTypecheck))).toBe(false);
		const security = native.steps.find(
			(value) => value.name === "Run path and runner security tests",
		);
		expect(security?.if).toBeUndefined();
		expect(security?.["continue-on-error"]).toBeUndefined();
		expect(security?.run).toContain("bun test --isolate");
		for (const path of [
			"server/lib/agent/execution/__tests__/local-backend-read.test.ts",
			"tests/server/services/plugin-manager.test.ts",
			"tests/server/services/plugin-runtime-windows-job.test.ts",
			"server/lib/plugins/windows-plugin-launcher.compiled.test.ts",
			"server/services/__tests__/plugin-podman-runner.test.ts",
			"server/services/__tests__/plugin-process-runner.test.ts",
			"server/services/__tests__/plugin-signature.test.ts",
			"server/services/__tests__/plugin-sbom.test.ts",
		])
			expect(security?.run).toContain(path);
		const gate = plugin.jobs["plugin-platform-gate"];
		expect(gate.if).toBe("always()");
		expect(gate.needs).toContain("contract-tests");
		expect(gate.needs).toContain("cross-platform-security");
		const script = gate.steps.find(
			(value) => value.name === "Require every acceptance lane to pass",
		)?.run;
		expect(script).toBeDefined();
		for (const [change, success] of [
			[{}, true],
			[{ CONTRACT: "failure" }, false],
			[{ CROSS_PLATFORM: "skipped" }, false],
		] as const) {
			const result = shell(script ?? "", {
				CONTRACT: "success",
				HARDENING: "success",
				CROSS_PLATFORM: "success",
				RELEASE: "success",
				BROWSER: "success",
				...change,
			});
			expect(result.error).toBeUndefined();
			expect(result.status === 0).toBe(success);
		}
	});

	test("a missing or failing pinned Chrome installer cannot export a browser environment", () => {
		const install = step("tests", (value) => value.name === "Install and verify pinned Chrome");
		const root = mkdtempSync(join(tmpdir(), "ci-chrome-guard-"));
		roots.push(root);
		const githubEnv = join(root, "github-env");
		const missing = shell(install.run ?? "", { PATH: root, GITHUB_ENV: githubEnv });
		expect(missing.error).toBeUndefined();
		expect(missing.status).not.toBe(0);
		expect(existsSync(githubEnv)).toBe(false);
		const broken = shell(`bun() { return 42; }\n${install.run}`, {
			PATH: root,
			GITHUB_ENV: githubEnv,
		});
		expect(broken.error).toBeUndefined();
		expect(broken.status).toBe(42);
		expect(existsSync(githubEnv)).toBe(false);
		for (const [name, status, stdout] of [
			["failed-version", 1, ""],
			["wrong-version", 0, "Google Chrome 158.0.8127.36\n"],
			["verified-version", 0, "Google Chrome for Testing 146.0.7680.31\n"],
		] as const) {
			const environmentFile = join(root, name);
			const executablePath = join(root, `${name}-chrome`);
			writeFileSync(
				executablePath,
				`#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(stdout)}); process.exit(${status});\n`,
				{ mode: 0o700 },
			);
			const result = spawnSync(
				process.execPath,
				[
					"--eval",
					`
				import { mock } from "bun:test";
				mock.module("@puppeteer/browsers", () => ({
					Browser: { CHROME: "chrome" },
					install: async () => ({ executablePath: ${JSON.stringify(executablePath)} }),
				}));
				await import(${JSON.stringify(join(repository, "scripts/install-ci-chrome.ts"))});
			`,
				],
				{
					cwd: repository,
					env: { ...process.env, RUNNER_TEMP: root, GITHUB_ENV: environmentFile },
					encoding: "utf8",
					timeout: 5000,
					maxBuffer: 8192,
				},
			);
			expect(result.error).toBeUndefined();
			if (name === "verified-version") {
				expect(result.status).toBe(0);
				expect(readFileSync(environmentFile, "utf8")).toBe(
					`NF_TEST_CHROMIUM_PATH=${executablePath}\nPUPPETEER_EXECUTABLE_PATH=${executablePath}\n`,
				);
			} else {
				expect(result.status).not.toBe(0);
				expect(result.stderr).toContain(
					name === "failed-version"
						? "Chrome version command failed"
						: "Expected Google Chrome for Testing",
				);
				expect(existsSync(environmentFile)).toBe(false);
			}
		}
	});

	test("covers all four native shards without fail-fast or artifact name collisions", () => {
		const tests = job("tests");
		expect(tests.name).toBe(`Tests (${expression("matrix.shard")}/4)`);
		expect(tests["timeout-minutes"]).toBe(45);
		expect(tests.strategy).toEqual({
			"fail-fast": false,
			matrix: { shard: [1, 2, 3, 4] },
		});
		const report = step("tests", (value) => value.uses === pins.upload);
		expect(report.with?.name).toBe(`ci-test-results-${expression("matrix.shard")}`);
		const names = tests.strategy?.matrix.shard.map((shard) =>
			String(report.with?.name).replaceAll(expression("matrix.shard"), String(shard)),
		);
		expect(names).toEqual([
			"ci-test-results-1",
			"ci-test-results-2",
			"ci-test-results-3",
			"ci-test-results-4",
		]);
		expect(new Set(names).size).toBe(4);
		for (const id of ["static-checks", "build", "gate"]) {
			expect(job(id).strategy).toBeUndefined();
		}
	});

	test("runs isolated sharded full discovery after preload verification and always publishes JUnit", () => {
		const isolation = command("tests", "bun test --isolate tests/preload-isolation.test.ts");
		const run = command(
			"tests",
			`bun scripts/run-ci-tests.ts --isolate --only-failures --shard=${expression("matrix.shard")}/4 --parallel=2 --timings=artifacts/ci-test-timings.json --update-timings --reporter=junit --reporter-outfile=artifacts/ci-tests.xml`,
		);
		expect(isolation.if).toBeUndefined();
		expect(run.if).toBeUndefined();
		expect(job("tests").steps.indexOf(isolation)).toBeLessThan(job("tests").steps.indexOf(run));
		const report = step("tests", (value) => value.uses === pins.upload);
		expect(report.if).toBe(expression("always()"));
		expect(String(report.with?.path).trim().split(/\r?\n/)).toEqual([
			"artifacts/ci-tests.xml",
			"artifacts/ci-test-timings.json",
			"artifacts/native-tests*.log",
			"artifacts/native-tests*-diagnostics.jsonl",
			"artifacts/ci-stage*.jsonl",
		]);
		// Logs alone satisfy upload-artifact; a separate normal step must require JUnit.
		expect(report.with?.["if-no-files-found"]).toBe("error");
		const verify = command("tests", "test -s artifacts/ci-tests.xml");
		expect(verify.name).toBe("Verify test report");
		expect(verify.if).toBeUndefined();
		expect(job("tests").steps.indexOf(run)).toBeLessThan(job("tests").steps.indexOf(verify));
		const summary = step("tests", (value) => value.name === "Summarize test shard failure");
		expect(summary.if).toBe(expression("failure() || cancelled()"));
		expect(job("tests").steps.indexOf(verify)).toBeLessThan(job("tests").steps.indexOf(summary));
		expect(job("tests").steps.indexOf(summary)).toBeLessThan(job("tests").steps.indexOf(report));
		// Render Actions expressions first: a shell substitution error is not test failure evidence.
		for (const shard of [1, 2, 3, 4]) {
			const rendered = (run.run ?? "").replaceAll(expression("matrix.shard"), String(shard));
			const failure = shell(`bun() { printf '%s\\n' "$@"; return 23; }\n${rendered}`);
			expect(failure.error).toBeUndefined();
			expect(failure.status).toBe(23);
			expect(failure.stdout.trim().split("\n")).toEqual([
				"scripts/run-ci-tests.ts",
				"--isolate",
				"--only-failures",
				`--shard=${shard}/4`,
				"--parallel=2",
				"--timings=artifacts/ci-test-timings.json",
				"--update-timings",
				"--reporter=junit",
				"--reporter-outfile=artifacts/ci-tests.xml",
			]);
			const success = shell(`bun() { return 0; }\n${rendered}`);
			expect(success.error).toBeUndefined();
			expect(success.status).toBe(0);
		}
		for (const value of job("tests").steps) {
			expect(value.run ?? "").not.toMatch(
				/PG_INTEGRATION|--retr(?:y|ies)|--bail|--path-ignore-patterns|--parallel(?![=]2(?:\s|$))|--concurrent|--no-isolate|--timeout|--(?:exclude|filter|test-name-pattern|rerun-each)/,
			);
		}
	});

	test("normal report verification rejects absent or empty JUnit even when stdio logs exist", () => {
		const verify = command("tests", "test -s artifacts/ci-tests.xml");
		expect(verify.if).toBeUndefined();
		const root = mkdtempSync(join(tmpdir(), "ci-report-guard-"));
		roots.push(root);
		mkdirSync(join(root, "artifacts"));
		writeFileSync(join(root, "artifacts/native-tests-fixture.log"), "test process output\n");
		const report = join(root, "artifacts/ci-tests.xml");
		const missing = shell(verify.run ?? "", {}, root);
		expect(missing.error).toBeUndefined();
		expect(missing.status).not.toBe(0);
		writeFileSync(report, "");
		const empty = shell(verify.run ?? "", {}, root);
		expect(empty.error).toBeUndefined();
		expect(empty.status).not.toBe(0);
		writeFileSync(report, "<testsuites/>\n");
		const nonempty = shell(verify.run ?? "", {}, root);
		expect(nonempty.error).toBeUndefined();
		expect(nonempty.status).toBe(0);
	});

	test("CI Gate always runs and rejects failed, cancelled, skipped or missing upstream results", () => {
		const gate = job("gate");
		expect(gate.name).toBe("CI Gate");
		expect(gate.if).toBe(expression("always()"));
		expect(gate.needs?.slice().sort()).toEqual(["build", "static-checks", "tests"]);
		expect(gate.steps).toHaveLength(1);
		const check = gate.steps[0];
		expect(check).toBeDefined();
		if (!check) throw new Error("Missing gate check");
		expect(check.if).toBeUndefined();
		expect(check.env).toEqual({
			STATIC_RESULT: expression("needs.static-checks.result"),
			BUILD_RESULT: expression("needs.build.result"),
			TEST_RESULT: expression("needs.tests.result"),
		});
		const results = { STATIC_RESULT: "success", BUILD_RESULT: "success", TEST_RESULT: "success" };
		expect(shell(check.run ?? "", results).status).toBe(0);
		for (const dependency of Object.keys(results)) {
			for (const result of ["failure", "cancelled", "skipped", ""]) {
				const output = shell(check.run ?? "", { ...results, [dependency]: result });
				expect(output.error).toBeUndefined();
				expect(output.status).toBe(1);
			}
		}
	});
});

function privateRunnerRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "ci-file-stdio-"));
	roots.push(root);
	return root;
}

const fixtureDiagnostics = { shardIndex: 2, shardTotal: 4, parallel: 2 };

function readDiagnostics(cwd: string, shard = 2) {
	const raw = readFileSync(
		join(cwd, `artifacts/native-tests-${shard}-of-4-diagnostics.jsonl`),
		"utf8",
	);
	const records = raw
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line));
	return { raw, records };
}

function fixture(source: string, options: Partial<FileStdioOptions> = {}) {
	return runWithFileStdio({
		cwd: privateRunnerRoot(),
		command: [process.execPath, "--eval", source],
		timeoutMs: 2_000,
		killGraceMs: 100,
		...options,
	});
}

function running(pid: number): boolean {
	try {
		process.kill(pid, 0);
		// An orphan can briefly be a zombie awaiting reaping; it cannot run or own open fds.
		if (process.platform === "linux") {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			return !/\) [ZX] /.test(stat);
		}
		return true;
	} catch (error) {
		if (["ESRCH", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
		throw error;
	}
}

function expectReleased(result: FileStdioResult) {
	expect(result.pid).toBeGreaterThan(0);
	expect(running(result.pid ?? 0)).toBe(false);
}

const ownedGroupFixture = `
	import { spawn } from "node:child_process";
	const descendant = spawn(process.execPath, ["--eval",
		'process.on("SIGTERM", () => {}); setInterval(() => {}, 100);'
	], { stdio: ["ignore", 1, 2] });
	process.on("SIGTERM", () => {});
	process.stdout.write("pids:" + JSON.stringify([process.pid, descendant.pid]) + "\\n");
	setInterval(() => {}, 100);
`;

function expectGroupReleased(result: FileStdioResult) {
	expectReleased(result);
	const match = readFileSync(result.stdoutLog, "utf8").match(/pids:(\[[^\n]+\])/);
	expect(match).not.toBeNull();
	if (!match) throw new Error("Owned group fixture never started");
	const pids = JSON.parse(match[1] ?? "[]") as number[];
	expect(pids).toHaveLength(2);
	for (const pid of pids) expect(running(pid)).toBe(false);
}

function nativeArgs(shard = 1): string[] {
	return [
		"--isolate",
		"--only-failures",
		`--shard=${shard}/4`,
		"--reporter=junit",
		"--reporter-outfile=artifacts/ci-tests.xml",
	];
}

function balancedArgs(shard = 1): string[] {
	return [
		...nativeArgs(shard),
		"--parallel=2",
		`--timings=${CI_TEST_TIMINGS_PATH}`,
		"--update-timings",
	];
}

function timingsFixture(value: unknown) {
	const root = privateRunnerRoot();
	mkdirSync(join(root, ".github"));
	writeFileSync(join(root, CI_TEST_TIMINGS_SOURCE), JSON.stringify(value));
	return root;
}

const validTimings = {
	version: 1 as const,
	files: { "fixtures/slow.test.ts": 1200, "fixtures/fast.spec.ts": 0 },
};

describe("CI runner argument contract", () => {
	test("forwards fixed native timing balance and two isolated workers without changing discovery", () => {
		for (const shard of [1, 2, 3, 4]) {
			const args = balancedArgs(shard);
			expect(buildNativeTestCommand(args)).toEqual([process.execPath, "test", ...args]);
			expect(buildNativeTestCommand([...args].reverse())).toEqual([
				process.execPath,
				"test",
				...[...args].reverse(),
			]);
		}
		for (const args of [
			balancedArgs().slice(0, -1),
			balancedArgs().map((flag) => flag.replace("--parallel=2", "--parallel=8")),
			balancedArgs().map((flag) => flag.replace(CI_TEST_TIMINGS_PATH, "../elsewhere.json")),
			[...balancedArgs(), "--concurrent"],
			[...balancedArgs(), "--no-isolate"],
			[...balancedArgs(), "--retry=1"],
			[...balancedArgs(), "--test-name-pattern=fast"],
		])
			expect(() => buildNativeTestCommand(args)).toThrow("Expected --isolate");
	});

	test("validates scheduling hints without making them a discovery manifest", () => {
		expect(validateNativeTestTimings(validTimings)).toEqual(validTimings);
		expect(validateNativeTestTimings({ version: 1, files: {} })).toEqual({ version: 1, files: {} });
		for (const value of [
			null,
			[],
			{ ...validTimings, version: 2 },
			{ ...validTimings, extra: true },
			{ version: 1, files: [] },
			{ version: 1, files: { "../outside.test.ts": 1 } },
			{ version: 1, files: { "/outside.test.ts": 1 } },
			{ version: 1, files: { "dir\\outside.test.ts": 1 } },
			{ version: 1, files: { "README.md": 1 } },
			{ version: 1, files: { "a.test.ts": -1 } },
			{ version: 1, files: { "a.test.ts": Number.POSITIVE_INFINITY } },
			{ version: 1, files: { "a.test.ts": "100" } },
		])
			expect(() => validateNativeTestTimings(value)).toThrow();
	});

	test("seeds only private timing output and never rewrites checked-in calibration", async () => {
		const root = timingsFixture(validTimings);
		const source = join(root, CI_TEST_TIMINGS_SOURCE);
		const original = readFileSync(source, "utf8");
		await prepareNativeTestTimings(balancedArgs(), root);
		const output = join(root, CI_TEST_TIMINGS_PATH);
		expect(JSON.parse(readFileSync(output, "utf8"))).toEqual(validTimings);
		expect(readFileSync(source, "utf8")).toBe(original);
		writeFileSync(output, "native-run-output");
		await expect(prepareNativeTestTimings(balancedArgs(), root)).rejects.toThrow();
		expect(readFileSync(output, "utf8")).toBe("native-run-output");
		expect(readFileSync(source, "utf8")).toBe(original);
	});

	test("rejects corrupt, oversized and cancelled hints before creating timing output", async () => {
		for (const content of ["{", " ".repeat(CI_TEST_TIMINGS_MAX_BYTES + 1)]) {
			const root = timingsFixture(validTimings);
			writeFileSync(join(root, CI_TEST_TIMINGS_SOURCE), content);
			await expect(prepareNativeTestTimings(balancedArgs(), root)).rejects.toThrow();
			expect(existsSync(join(root, CI_TEST_TIMINGS_PATH))).toBe(false);
		}
		const root = timingsFixture(validTimings);
		const controller = new AbortController();
		controller.abort();
		await expect(
			prepareNativeTestTimings(balancedArgs(), root, controller.signal),
		).rejects.toThrow();
		expect(existsSync(join(root, CI_TEST_TIMINGS_PATH))).toBe(false);
		await prepareNativeTestTimings(nativeArgs(), root);
		expect(existsSync(join(root, CI_TEST_TIMINGS_PATH))).toBe(false);
	});

	test("preserves every native argument and its order without altering the per-test timeout", () => {
		for (const shard of [1, 2, 3, 4]) {
			const args = nativeArgs(shard);
			expect(buildNativeTestCommand(args)).toEqual([process.execPath, "test", ...args]);
			expect(buildNativeTestCommand([...args].reverse())).toEqual([
				process.execPath,
				"test",
				...args.reverse(),
			]);
		}
		expect(CI_TEST_TIMEOUT_MS).toBe(30 * 60 * 1_000);
		expect(CI_TEST_OUTPUT_LIMIT_BYTES).toBe(64 * 1024 * 1024);
		expect(CI_TEST_CHUNK_BYTES).toBe(64 * 1024);
		expect(CI_TEST_KILL_GRACE_MS).toBeGreaterThan(0);
		expect(CI_TEST_KILL_GRACE_MS).toBeLessThanOrEqual(1_000);
	});

	test("rejects incomplete shards, changed discovery, reporter paths and timeout or retry flags", () => {
		for (const args of [
			[],
			nativeArgs().slice(1),
			[...nativeArgs(), "--timeout=30000"],
			[...nativeArgs(), "--bail"],
			[...nativeArgs(), "--retry=1"],
			[...nativeArgs(), "tests/scripts"],
			nativeArgs(0),
			nativeArgs(5),
			nativeArgs().map((flag) => flag.replace("1/4", "1/3")),
			nativeArgs().map((flag) => flag.replace("--only-failures", "--isolate")),
			nativeArgs().map((flag) => flag.replace("artifacts/ci-tests.xml", "elsewhere.xml")),
		]) {
			expect(() => buildNativeTestCommand(args)).toThrow("Expected --isolate");
		}
	});
});

describe.skipIf(process.platform === "win32")("CI regular-file stdio runner", () => {
	test("native balanced shards run every discovered file exactly once with worker isolation", async () => {
		const seen: number[] = [];
		for (const shard of [1, 2, 3, 4]) {
			const root = timingsFixture({
				version: 1,
				files: Object.fromEntries(
					Array.from({ length: 6 }, (_, i) => [`fixture-${i}.test.ts`, (6 - i) * 100]),
				),
			});
			const marker = join(root, "observed.jsonl");
			for (let i = 0; i < 8; i++) {
				writeFileSync(
					join(root, `fixture-${i}.test.ts`),
					`import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
test("discovered file ${i} has a fresh global", () => {
  expect(globalThis.__ciFixtureLeak).toBeUndefined();
  globalThis.__ciFixtureLeak = ${i};
  appendFileSync(${JSON.stringify(marker)}, "${i}\\n");
});\n`,
				);
			}
			const original = readFileSync(join(root, CI_TEST_TIMINGS_SOURCE), "utf8");
			const args = balancedArgs(shard);
			const result = spawnSync(
				process.execPath,
				[join(repository, "scripts/run-ci-tests.ts"), ...args],
				{
					cwd: root,
					timeout: 10_000,
					encoding: "utf8",
				},
			);
			expect(result.error).toBeUndefined();
			expect(result.status, result.stderr).toBe(0);
			const { records } = readDiagnostics(root, shard);
			expect(records[0]).toMatchObject({ event: "start", shard: `${shard}/4`, parallel: 2 });
			expect(records.at(-1)).toMatchObject({ event: "exit", exitCode: 0, failure: null });
			expect(readFileSync(join(root, CI_TEST_TIMINGS_SOURCE), "utf8")).toBe(original);
			if (existsSync(marker))
				seen.push(...readFileSync(marker, "utf8").trim().split("\n").map(Number));
			expect(readFileSync(join(root, "artifacts/ci-tests.xml"), "utf8")).toContain('failures="0"');
		}
		expect(seen.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
	}, 20_000);
	test("child fds are real private regular files and raw stdout/stderr plus nonzero exit survive", async () => {
		const cwd = privateRunnerRoot();
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		const result = await fixture(
			`import { fstatSync, writeSync } from "node:fs";
			const metadata = [1, 2].map(fd => ({ file: fstatSync(fd).isFile(), fifo: fstatSync(fd).isFIFO() }));
			writeSync(1, JSON.stringify(metadata) + "\\n");
			writeSync(1, Buffer.from([0, 255, 128, 10]));
			writeSync(2, Buffer.from([255, 0, 129, 10]));
			process.exit(23);`,
			{
				cwd,
				diagnostics: fixtureDiagnostics,
				onStdout: (chunk) => {
					stdoutChunks.push(Buffer.from(chunk));
				},
				onStderr: (chunk) => {
					stderrChunks.push(Buffer.from(chunk));
				},
			},
		);
		const out = readFileSync(result.stdoutLog);
		const err = readFileSync(result.stderrLog);
		expect(JSON.parse(out.subarray(0, out.indexOf(10)).toString())).toEqual([
			{ file: true, fifo: false },
			{ file: true, fifo: false },
		]);
		expect(out.subarray(out.length - 4)).toEqual(Buffer.from([0, 255, 128, 10]));
		expect(err).toEqual(Buffer.from([255, 0, 129, 10]));
		expect(Buffer.concat(stdoutChunks)).toEqual(out);
		expect(Buffer.concat(stderrChunks)).toEqual(err);
		expect(result.exitCode).toBe(23);
		const { records } = readDiagnostics(cwd);
		expect(records.find((record) => record.event === "child-exit")).toMatchObject({
			exitCode: 23,
			failure: "nonzero-exit",
		});
		expect(records.at(-1)).toMatchObject({
			event: "exit",
			exitCode: 23,
			stdoutBytes: out.length,
			stderrBytes: err.length,
		});
		expect(result.error).toBeUndefined();
		expect(result.timedOut || result.cancelled || result.outputLimitExceeded).toBe(false);
		for (const path of [result.stdoutLog, result.stderrLog]) {
			expect(path).toContain("/artifacts/native-tests-");
			expect(statSync(path).mode & 0o777).toBe(0o600);
		}
		expectReleased(result);
	});

	test("forwards multiple bounded chunks without overwriting existing run evidence", async () => {
		const cwd = privateRunnerRoot();
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		const first = await fixture(
			`import { writeSync } from "node:fs";
			writeSync(1, Buffer.alloc(196_731, 65)); writeSync(2, Buffer.alloc(131_077, 66));`,
			{
				cwd,
				diagnostics: fixtureDiagnostics,
				onStdout: (chunk) => {
					out.push(Buffer.from(chunk));
				},
				onStderr: (chunk) => {
					err.push(Buffer.from(chunk));
				},
			},
		);
		const firstDiagnostics = readDiagnostics(cwd).raw;
		const second = await fixture('console.log("another run")', {
			cwd,
			diagnostics: fixtureDiagnostics,
		});
		expect(readDiagnostics(cwd).raw).toBe(firstDiagnostics);
		const artifacts = join(cwd, "artifacts");
		const retryDiagnostics = readdirSync(artifacts).find((name) =>
			/^native-tests-2-of-4-.+-diagnostics\.jsonl$/.test(name),
		);
		expect(retryDiagnostics).toBeDefined();
		if (retryDiagnostics)
			expect(statSync(join(artifacts, retryDiagnostics)).mode & 0o777).toBe(0o600);
		expect(first.exitCode).toBe(0);
		expect(second.exitCode).toBe(0);
		expect(first.stdoutLog).not.toBe(second.stdoutLog);
		expect(first.stderrLog).not.toBe(second.stderrLog);
		expect(Buffer.concat(out)).toEqual(Buffer.alloc(196_731, 65));
		expect(Buffer.concat(err)).toEqual(Buffer.alloc(131_077, 66));
		expect(readFileSync(first.stdoutLog)).toEqual(Buffer.concat(out));
		for (const chunk of [...out, ...err]) expect(chunk.length).toBeLessThanOrEqual(65_536);
		expect(out.length).toBeGreaterThan(1);
		expect(err.length).toBeGreaterThan(1);
	});

	test("watchdog fails and kills its stubborn leader and owned descendants", async () => {
		const started = Date.now();
		const cwd = privateRunnerRoot();
		const secret = "must-not-leak-private-command-or-stdio";
		const result = await fixture(
			`${ownedGroupFixture}\nprocess.env.CI_PRIVATE_FIXTURE = ${JSON.stringify(secret)}; console.error(${JSON.stringify(secret)});`,
			{
				cwd,
				timeoutMs: 600,
				diagnostics: { ...fixtureDiagnostics, quietMs: 75, heartbeatMs: 100 },
			},
		);
		expect(result.exitCode).not.toBe(0);
		expect(result.timedOut).toBe(true);
		expect(result.cancelled).toBe(false);
		expect(Date.now() - started).toBeLessThan(3_000);
		expectGroupReleased(result);
		const { raw, records } = readDiagnostics(cwd);
		expect(raw).not.toContain(secret);
		expect(records[0]).toMatchObject({ schemaVersion: 1, event: "start", bunVersion: Bun.version });
		expect(records.find((record) => record.event === "spawn")).toMatchObject({ pid: result.pid });
		const quiet = records.find(
			(record) => record.event === "quiet" && record.lastOutputElapsedMs !== null,
		);
		expect(quiet).toMatchObject({
			stdoutBytes: result.stdoutBytes,
			stderrBytes: result.stderrBytes,
		});
		expect(quiet.elapsedMs - quiet.lastOutputElapsedMs).toBeGreaterThanOrEqual(75);
		expect(records.find((record) => record.event === "timeout")).toMatchObject({
			failure: "timeout",
		});
		expect(records.at(-1)).toMatchObject({
			event: "exit",
			failure: "timeout",
			exitCode: result.exitCode,
		});
		if (process.platform === "linux") {
			const timeoutSample = records.find(
				(record) => record.event === "sample" && record.reason === "timeout",
			);
			const snapshots = records.filter((record) => record.event === "sample");
			expect(timeoutSample.resources.hostPressure).toHaveProperty("cpu");
			expect(timeoutSample.resources.hostPressure).toHaveProperty("memory");
			expect(timeoutSample.resources.hostPressure).toHaveProperty("io");
			expect(
				snapshots.some((sample) =>
					sample.resources.processes.some((entry: { ppid: number }) => entry.ppid === result.pid),
				),
			).toBe(true);
			for (const sample of snapshots) {
				expect(sample.resources.processes.length).toBeLessThanOrEqual(24);
				for (const entry of sample.resources.processes) {
					expect(entry.pid).not.toBe(process.pid);
					expect(entry.session).toBe(result.pid);
				}
			}
		}
	});

	test("regular heartbeat records activity without requiring a quiet interval", async () => {
		const cwd = privateRunnerRoot();
		const result = await fixture(
			`
			const timer = setInterval(() => { console.log("out"); console.error("err"); }, 15);
			setTimeout(() => clearInterval(timer), 250);
		`,
			{ cwd, diagnostics: { ...fixtureDiagnostics, quietMs: 1_000, heartbeatMs: 75 } },
		);
		expect(result.exitCode).toBe(0);
		const { records } = readDiagnostics(cwd);
		expect(records.some((record) => record.event === "quiet")).toBe(false);
		const beat = records.find(
			(record) => record.event === "heartbeat" && record.stdoutBytes && record.stderrBytes,
		);
		expect(beat.lastStdoutElapsedMs).toBeGreaterThanOrEqual(0);
		expect(beat.lastStderrElapsedMs).toBeGreaterThanOrEqual(0);
	});

	test("abort after real child startup fails and releases the entire owned group", async () => {
		const cwd = privateRunnerRoot();
		const controller = new AbortController();
		let sawEarlyAbort = false;
		const result = await fixture(ownedGroupFixture, {
			cwd,
			diagnostics: fixtureDiagnostics,
			signal: controller.signal,
			onStdout: (chunk) => {
				if (!Buffer.from(chunk).toString().includes("pids:")) return;
				controller.abort();
				const { records } = readDiagnostics(cwd);
				sawEarlyAbort =
					records.some((record) => record.event === "abort") &&
					!records.some((record) => record.event === "exit");
			},
		});
		expect(result.exitCode).not.toBe(0);
		expect(result.cancelled).toBe(true);
		expect(result.timedOut).toBe(false);
		expect(sawEarlyAbort).toBe(true);
		expect(readDiagnostics(cwd).records.at(-1)).toMatchObject({ event: "exit", failure: "abort" });
		expectGroupReleased(result);
	});

	test("pre-abort does not execute the child at all", async () => {
		const cwd = privateRunnerRoot();
		const controller = new AbortController();
		controller.abort();
		const result = await fixture(
			'import { writeFileSync } from "node:fs"; writeFileSync("started", "unsafe");',
			{ cwd, signal: controller.signal },
		);
		expect(result.cancelled).toBe(true);
		expect(result.exitCode).not.toBe(0);
		expect(result.pid).toBeUndefined();
		expect(existsSync(join(cwd, "started"))).toBe(false);
		expect(statSync(result.stdoutLog).size + statSync(result.stderrLog).size).toBe(0);
	});

	test("combined output cap is failure even when the real child exits zero", async () => {
		const result = await fixture(
			'import { writeSync } from "node:fs"; writeSync(1, Buffer.alloc(2048)); writeSync(2, Buffer.alloc(2048));',
			{ maxOutputBytes: 4096 },
		);
		expect(result.outputLimitExceeded).toBe(true);
		expect(result.exitCode).not.toBe(0);
		expect(result.stdoutBytes + result.stderrBytes).toBe(4096);
		expectReleased(result);
	});

	test("output cap terminates a live owned group without limiting unrelated fixture files", async () => {
		const cwd = privateRunnerRoot();
		const result = await fixture(
			`${ownedGroupFixture}
			import { writeFileSync, writeSync } from "node:fs";
			writeFileSync("fixture-data", Buffer.alloc(128 * 1024));
			setInterval(() => writeSync(2, Buffer.alloc(1024)), 10);`,
			{ cwd, maxOutputBytes: 4096, diagnostics: fixtureDiagnostics },
		);
		expect(result.outputLimitExceeded).toBe(true);
		expect(result.exitCode).not.toBe(0);
		const { records } = readDiagnostics(cwd);
		expect(records.find((record) => record.event === "output-limit")).toMatchObject({
			failure: "output-limit",
		});
		expect(records.at(-1)).toMatchObject({ event: "exit", failure: "output-limit" });
		expect(statSync(join(cwd, "fixture-data")).size).toBe(128 * 1024);
		expectGroupReleased(result);
	});

	test("a blocked log consumer cannot disable the watchdog", async () => {
		const result = await fixture('console.log("ready"); setInterval(() => {}, 100)', {
			timeoutMs: 300,
			onStdout: () => new Promise<void>(() => {}),
		});
		expect(result.exitCode).not.toBe(0);
		expect(result.timedOut).toBe(true);
		expectReleased(result);
	});

	test("consumer errors and real spawn errors are never converted into success", async () => {
		const brokenOutput = await fixture('console.log("ready"); setInterval(() => {}, 100)', {
			onStdout: () => {
				throw new Error("output sink failed");
			},
		});
		expect(brokenOutput.exitCode).not.toBe(0);
		expect(brokenOutput.error).toContain("output sink failed");
		expectReleased(brokenOutput);
		const cwd = privateRunnerRoot();
		const missing = await runWithFileStdio({
			cwd,
			command: [join(cwd, "nonexistent-executable")],
			timeoutMs: 1_000,
			killGraceMs: 100,
			diagnostics: fixtureDiagnostics,
		});
		expect(missing.exitCode).not.toBe(0);
		expect(missing.error).toBeDefined();
		const { raw, records } = readDiagnostics(cwd);
		expect(raw).not.toContain("nonexistent-executable");
		expect(records.find((record) => record.event === "error")).toMatchObject({
			failure: "error",
			pid: null,
		});
		expect(records.at(-1)).toMatchObject({ event: "exit", failure: "error" });
	});

	test("invalid low-level budgets reject before spawning a real fixture", async () => {
		const cwd = privateRunnerRoot();
		for (const budget of [
			{ timeoutMs: 0 },
			{ timeoutMs: Number.NaN },
			{ timeoutMs: CI_TEST_TIMEOUT_MS + 1 },
			{ maxOutputBytes: 0 },
			{ maxOutputBytes: 1.5 },
			{ maxOutputBytes: CI_TEST_OUTPUT_LIMIT_BYTES + 1 },
			{ killGraceMs: -1 },
			{ killGraceMs: 5_001 },
		]) {
			let error: unknown;
			try {
				await fixture(
					'import { writeFileSync } from "node:fs"; writeFileSync("started", "unsafe");',
					{ cwd, ...budget },
				);
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(Error);
			expect(existsSync(join(cwd, "started"))).toBe(false);
		}
	});

	test("the real CLI rejects misconfiguration rather than launching a different test gate", async () => {
		const result = await runWithFileStdio({
			cwd: privateRunnerRoot(),
			command: [
				process.execPath,
				join(repository, "scripts/run-ci-tests.ts"),
				...nativeArgs(),
				"--timeout=30000",
			],
			timeoutMs: 2_000,
			killGraceMs: 100,
		});
		expect(result.exitCode).not.toBe(0);
		expect(result.timedOut).toBe(false);
		expect(readFileSync(result.stderrLog, "utf8")).toContain("Expected --isolate");
		expectReleased(result);
	});
});
