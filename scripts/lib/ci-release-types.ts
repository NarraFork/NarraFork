import { OFFICIAL_GITHUB_REPOSITORY } from "../../shared/github-repository";
import type { BinaryMetadata } from "./binary-metadata";
import type { RemotePeerReleasePlan } from "./remote-peer-release-prepare";

/** Compatibility default only; live CI derives identity from validated GITHUB_REPOSITORY. */
export const CI_RELEASE_REPOSITORY = OFFICIAL_GITHUB_REPOSITORY;
export const CI_RELEASE_WORKFLOW = ".github/workflows/release.yml";
export const CI_RELEASE_BUN = "1.5.0";
export const CI_RELEASE_TARGETS = [
	{
		target: "linux-x64",
		platform: "linux-x64",
		suffix: "linux-x64",
		buildRunner: "ubuntu-24.04",
		smokeRunner: "ubuntu-24.04",
	},
	{
		target: "linux-x64-baseline",
		platform: "linux-x64-baseline",
		suffix: "linux-x64-baseline",
		buildRunner: "ubuntu-24.04",
		smokeRunner: "ubuntu-24.04",
	},
	{
		target: "linux-arm64",
		platform: "linux-arm64",
		suffix: "linux-arm64",
		buildRunner: "ubuntu-24.04",
		smokeRunner: "ubuntu-24.04-arm",
	},
	{
		target: "windows-x64",
		platform: "win-x64",
		suffix: "windows-x64.exe",
		buildRunner: "ubuntu-24.04",
		smokeRunner: "windows-2022",
	},
	{
		target: "windows-x64-baseline",
		platform: "win-x64-baseline",
		suffix: "windows-x64-baseline.exe",
		buildRunner: "ubuntu-24.04",
		smokeRunner: "windows-2022",
	},
	{
		target: "windows-arm64",
		platform: "win-arm64",
		suffix: "windows-arm64.exe",
		buildRunner: "ubuntu-24.04",
		smokeRunner: "windows-11-arm",
	},
	{
		target: "darwin-x64",
		platform: "darwin-x64",
		suffix: "macos-x64",
		buildRunner: "macos-15-intel",
		smokeRunner: "macos-15-intel",
	},
	{
		target: "darwin-arm64",
		platform: "darwin-arm64",
		suffix: "macos-arm64",
		buildRunner: "macos-26",
		smokeRunner: "macos-26",
	},
] as const;
export type CiReleaseTarget = (typeof CI_RELEASE_TARGETS)[number]["target"];

/** Only v0.11.0 is eligible for the separate macOS arm64 backfill. */
export const DEFERRED_MAC = {
	tag: "v0.11.0",
	version: "0.11.0",
	commit: "bdc1daaa4a7fd95b937427d0ed561e2fe6ee36bb",
	runId: 51799935674,
	runAttempt: 1,
	workflowCommit: "fbd98b4fb2614a61998f88a23229221ea897ffd6",
	controlDigest: "sha256:46f85e4478d676a5f73a6db108bb18fdab56bca29850555e19b3ddd9299636ed",
} as const;
export const DEFERRED_MAC_FRESH = {
	tag: "v0.11.3",
	version: "0.11.3",
	commit: "10f671afb3b656415428efbe82cd33995955642e",
} as const;
export const DEFERRED_MAC_TARGETS = CI_RELEASE_TARGETS.filter(
	({ target }) => target !== "darwin-arm64",
);

export function isDeferredMacRun(
	repository: string,
	runId: number,
	runAttempt: number,
	workflowCommit: string,
): boolean {
	return (
		repository === CI_RELEASE_REPOSITORY &&
		runId === DEFERRED_MAC.runId &&
		runAttempt === DEFERRED_MAC.runAttempt &&
		workflowCommit === DEFERRED_MAC.workflowCommit
	);
}

/** Required release set, never a diagnostic or caller-selected subset. */
export function ciReleaseTargets(
	plan: CiReleasePlan,
): readonly (typeof CI_RELEASE_TARGETS)[number][] {
	const source = plan.buildSource;
	if (plan.deferDarwinArm64 === true) {
		const peer = plan.remotePeer;
		return source === undefined &&
			plan.repository === CI_RELEASE_REPOSITORY &&
			plan.defaultBranch === "main" &&
			plan.tag === DEFERRED_MAC_FRESH.tag &&
			plan.version === DEFERRED_MAC_FRESH.version &&
			plan.commit === DEFERRED_MAC_FRESH.commit &&
			plan.channel === "stable" &&
			plan.remoteFrontend?.buildMode === "remote" &&
			peer?.action === "reuse" &&
			peer.version === "0.2.0-alpha.6" &&
			peer.tag === `remote-peer-v${peer.version}` &&
			peer.protocolVersion === 2 &&
			!peer.buildSource &&
			peer.manifestSha256
			? DEFERRED_MAC_TARGETS
			: CI_RELEASE_TARGETS;
	}
	if (
		source?.platforms.length === DEFERRED_MAC_TARGETS.length &&
		plan.tag === DEFERRED_MAC.tag &&
		plan.version === DEFERRED_MAC.version &&
		plan.commit === DEFERRED_MAC.commit &&
		isDeferredMacRun(plan.repository, source.runId, source.runAttempt, source.workflowCommit) &&
		source.controlArtifact.digest === DEFERRED_MAC.controlDigest &&
		DEFERRED_MAC_TARGETS.every(({ target }) => source.platforms.some((p) => p.target === target))
	)
		return DEFERRED_MAC_TARGETS;
	return CI_RELEASE_TARGETS;
}

export interface CiReleaseChangelog {
	version: string;
	channel?: "stable";
	date: string;
	en: string;
	"zh-CN": string;
}
export interface CiReleaseBaseline {
	releaseId: number;
	version: string;
	platform: string;
	binaryAsset: { id: number; name: string; size: number };
	metadataAsset: { id: number; name: string; size: number };
	metadataSha256: string;
	metadata: BinaryMetadata;
}
export interface CiReleaseArtifactIdentity {
	id: number;
	digest: string;
	size: number;
}
/** Original build inputs; never a chain of re-verification runs. */
export interface CiReleaseBuildSource {
	/** Original remote artifact bound to this source run/attempt, never rebuilt on recovery. */
	remoteFrontend?: CiReleaseArtifactIdentity;
	runId: number;
	runAttempt: number;
	workflowCommit: string;
	controlArtifact: CiReleaseArtifactIdentity;
	platforms: { target: CiReleaseTarget; artifact: CiReleaseArtifactIdentity }[];
}
export interface CiReleaseComponentEvidence {
	executor: {
		version: string;
		protocolVersion: number;
		tag: string;
		commit: string;
		manifestSha256: string;
		buildInputsSha256: string;
	};
}
export interface CiReleasePlan {
	schemaVersion: 1;
	repository: string;
	/** Absent only in legacy main-branch bundles. */
	defaultBranch?: string;
	tag: string;
	version: string;
	commit: string;
	workflowCommit: string;
	bunVersion: string;
	channel: "stable" | "beta";
	changelog: CiReleaseChangelog;
	runId: number;
	runAttempt: number;
	baselines: CiReleaseBaseline[];
	/** Read-only component identities, collected only by an online publisher control plan. */
	componentEvidence?: CiReleaseComponentEvidence;
	/** Optional for historical bundles; frozen before either NF or peer compilation. */
	remotePeer?: RemotePeerReleasePlan;
	/** Declaration read from the exact target commit; absent only for historical targets. */
	remoteFrontend?: import("../../shared/remote-access/application").RemoteFrontendCapability;
	/** Explicit opt-in for the fresh official v0.11.3 build, never inferred from missing jobs. */
	deferDarwinArm64?: true;
	/** Present only for native re-verification of byte-identical original builds. */
	buildSource?: CiReleaseBuildSource;
}
export interface CiReleaseSmokeResult {
	schemaVersion: 1;
	/** Verified by querying fresh settings from the actual downloaded binary. */
	repository?: string;
	target: string;
	commit: string;
	version: string;
	sha256: string;
	sha512: string;
	size: number;
	checks: {
		startup: true;
		frontend: true;
		database: true;
		watcher: true;
		pty: true;
		signature: boolean;
	};
}
export interface CiReleaseFile {
	name: string;
	size: number;
	sha256: string;
	sha512: string;
}
export interface CiReleaseManifest {
	schemaVersion: 1;
	plan: CiReleasePlan;
	files: CiReleaseFile[];
	smoke: CiReleaseSmokeResult[];
	/** Optional for legacy bundles; exactly matches every release sidecar when declared. */
	helperDistribution?: BinaryMetadata["helperDistribution"];
}
