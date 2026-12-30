import { OFFICIAL_GITHUB_REPOSITORY } from "../../shared/github-repository";
import { HELPER_PLATFORMS, type HelperPlatform } from "../../shared/helper-distribution";
import type { GhRunner } from "./github-release";
import type { HelperReleasePlan } from "./helper-release-control";

const commit = "10f671afb3b656415428efbe82cd33995955642e";
export const EXECUTOR_0113_RUN = 52719392222;
export const EXECUTOR_0113_DOWNLOAD = `Download executor-v0.11.3 from ${EXECUTOR_0113_RUN}/1`;

// Archive digests bind the Actions metadata; raw hashes bind the files we execute and publish.
export const EXECUTOR_0113_BUILDS = {
	"linux-x64": {
		id: 18227872683,
		digest: "sha256:03285e2ff07fcd82a64ac83be87a305b7bcc5fbda7a63c079528fe07179a72d2",
		sha256: "856d88cc3457773e4e5270b9a5ff018db4f9718cf8de6278207bebadafda0158",
	},
	"linux-arm64": {
		id: 18227312869,
		digest: "sha256:366fbcf9e72e4271d68d96dc4f2e9fcf367b08c9b175e64ce98b74466046b972",
		sha256: "2b1d2603a15811580aa5ae0e5f73d8d4a9b56bb9b9614396c1950eefb0dfb0db",
	},
	"darwin-x64": {
		id: 18228157072,
		digest: "sha256:2dcf65881837878b445e14ce4733249d1c40fb897608c563f2fe33f887aacdd9",
		sha256: "7f0d4a0e3b206b21344693a72de44be8efb7a2652032aa8d6f018015351d607d",
	},
	"darwin-arm64": {
		id: 18228086008,
		digest: "sha256:af2d5ad26fbbf12a581b66e2c609e7c84e8cd17bf639fe2538914e6d487a3ad5",
		sha256: "dcce984cc34cf2cfa54482ce54389489bb966b01dabf176fb71830954545e640",
	},
	"windows-x64": {
		id: 18228785153,
		digest: "sha256:e1216b0de7bd5c811c85043e446d836fad698d5c2d0b1babe7888b10de2b1227",
		sha256: "4265a2e8d7d4cb37a74c180e27446062846a53af53355801d4ea67770dd147f2",
	},
	"windows-arm64": {
		id: 18226928138,
		digest: "sha256:effcde4ff106e2007aa8a4681244488eab089f947ce0cd993ef5cba2da755526",
		sha256: "f01fcb192f6f73b06d841f1c2c84da12585af4bf3a6b02ce50e7a15c9d9f6674",
	},
} as const satisfies Record<HelperPlatform, { id: number; digest: string; sha256: string }>;

export function assertExecutor0113Identity(plan: HelperReleasePlan) {
	if (
		plan.repository !== OFFICIAL_GITHUB_REPOSITORY ||
		plan.defaultBranch !== "main" ||
		plan.kind !== "executor" ||
		plan.tag !== "executor-v0.11.3" ||
		plan.version !== "0.11.3" ||
		plan.commit !== commit ||
		plan.protocolVersion !== 1
	)
		throw new Error("Build reuse is restricted to the official executor-v0.11.3 source");
}

export function assertExecutor0113Binary(platform: HelperPlatform, sha256: string | undefined) {
	if (sha256 !== EXECUTOR_0113_BUILDS[platform].sha256)
		throw new Error(`Original executor-v0.11.3 SHA-256 mismatch: ${platform}`);
}

export async function verifyExecutor0113Source(run: GhRunner, signal?: AbortSignal) {
	const base = `repos/${OFFICIAL_GITHUB_REPOSITORY}/actions/runs/${EXECUTOR_0113_RUN}`;
	const read = async (suffix: string) => JSON.parse(await run(["api", base + suffix], { signal }));
	const [source, jobs, listing] = await Promise.all([
		read("/attempts/1"),
		read("/attempts/1/jobs?per_page=100"),
		read("/artifacts?per_page=100"),
	]);
	if (
		source.id !== EXECUTOR_0113_RUN ||
		source.run_attempt !== 1 ||
		source.status !== "completed" ||
		source.conclusion !== "failure" ||
		source.event !== "workflow_dispatch" ||
		source.repository?.full_name !== OFFICIAL_GITHUB_REPOSITORY ||
		source.head_repository?.full_name !== OFFICIAL_GITHUB_REPOSITORY ||
		source.head_branch !== "main" ||
		source.head_sha !== commit ||
		source.path !== ".github/workflows/helpers-release.yml"
	)
		throw new Error("Untrusted original executor-v0.11.3 run");
	if (
		!Array.isArray(jobs.jobs) ||
		jobs.total_count !== jobs.jobs.length ||
		jobs.total_count > 100 ||
		!Array.isArray(listing.artifacts) ||
		listing.total_count !== listing.artifacts.length ||
		listing.total_count > 100
	)
		throw new Error("Incomplete original executor-v0.11.3 job or artifact listing");
	function requireJob(name: string, conclusion: string) {
		const matches = jobs.jobs.filter((job: { name: string }) => job.name === name);
		const job = matches[0];
		if (
			matches.length !== 1 ||
			job.run_id !== EXECUTOR_0113_RUN ||
			job.run_attempt !== 1 ||
			job.head_sha !== commit ||
			job.conclusion !== conclusion ||
			(conclusion === "cancelled" && (job.runner_id !== 0 || job.steps?.length !== 0))
		)
			throw new Error(`Unexpected original executor-v0.11.3 job: ${name}`);
	}
	function requireArtifact(name: string, pin: { id: number; digest: string }) {
		const matches = listing.artifacts.filter((asset: { name: string }) => asset.name === name);
		const asset = matches[0];
		if (
			matches.length !== 1 ||
			asset.id !== pin.id ||
			asset.digest !== pin.digest ||
			asset.expired !== false ||
			asset.workflow_run?.id !== EXECUTOR_0113_RUN ||
			asset.workflow_run.head_sha !== commit ||
			asset.workflow_run.head_branch !== "main"
		)
			throw new Error(`Missing pinned executor-v0.11.3 artifact: ${name}`);
	}
	requireJob("Helper preflight", "success");
	requireJob("Assemble exact helper bundle", "skipped");
	requireArtifact(`helper-control-${EXECUTOR_0113_RUN}-1`, {
		id: 18226484061,
		digest: "sha256:d78ed461ea7122aa8b569a876ead7ac758f623f48c57392975208e250b0720d6",
	});
	for (const platform of HELPER_PLATFORMS) {
		requireJob(`Build (${platform})`, "success");
		requireJob(`Native smoke (${platform})`, platform === "darwin-arm64" ? "cancelled" : "success");
		requireArtifact(`helper-build-${platform}`, EXECUTOR_0113_BUILDS[platform]);
	}
}
