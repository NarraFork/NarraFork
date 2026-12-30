import { lstat, mkdir, mkdtemp, opendir, rename, rm, statfs, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { applyZstdPatchToFile, generateZstdPatchToFile } from "../../server/lib/zstd-patch";
import {
	isValidGitHubRepository,
	OFFICIAL_GITHUB_REPOSITORY,
} from "../../shared/github-repository";
import { parseHelperDistributionDependencies } from "../../shared/helper-distribution";
import {
	MAX_RELEASE_BINARY_BYTES,
	MAX_RELEASE_PATCH_BYTES,
	validateReleasePatchMetadata,
} from "../../shared/release-patch";
import { compareReleaseVersions } from "../../shared/release-version";
import {
	REMOTE_FRONTEND_ARCHIVE_MAX_BYTES,
	REMOTE_FRONTEND_MANIFEST_MAX_BYTES,
	remoteFrontendArtifactNames,
} from "../../shared/remote-access/frontend-manifest";
import { type BinaryMetadata, formatChecksumsReport, formatSha256Sums } from "./binary-metadata";
import {
	CI_BUNDLE_LIMIT,
	CI_DISK_RESERVE,
	CI_METADATA_LIMIT,
	CI_TEXT_LIMIT,
	copyReleaseFile,
	downloadReleaseAsset,
	hashReleaseFile,
	mapReleaseItems,
	readReleaseText,
	RELEASE_CONCURRENCY,
	type ReleaseAssetDownloader,
	type ReleasePhaseDetails,
	timeReleasePhase,
} from "./ci-release-io";
import { validateCiComponentDependencies, validateCiReleasePlan } from "./ci-release-plan";
import {
	CI_RELEASE_TARGETS,
	type CiReleaseBaseline,
	type CiReleaseManifest,
	type CiReleasePlan,
	type CiReleaseSmokeResult,
	ciReleaseTargets,
} from "./ci-release-types";
import { publishGitHubRelease } from "./github-release";
import { validateBaselineMetadata } from "./github-release-baseline";

const hash256 = z.string().regex(/^[a-f0-9]{64}$/);
const hash512 = z.string().regex(/^[A-Za-z0-9+/]{86}==$/);
const sizeSchema = z.number().int().positive().max(MAX_RELEASE_BINARY_BYTES);
const smokeSchema = z
	.object({
		schemaVersion: z.literal(1),
		repository: z.string().refine(isValidGitHubRepository).optional(),
		target: z.string(),
		commit: z.string().regex(/^[a-f0-9]{40}$/),
		version: z.string(),
		sha256: hash256,
		sha512: hash512,
		size: sizeSchema,
		checks: z
			.object({
				startup: z.literal(true),
				frontend: z.literal(true),
				database: z.literal(true),
				watcher: z.literal(true),
				pty: z.literal(true),
				signature: z.boolean(),
			})
			.strict(),
	})
	.strict();
const manifestSchema = z
	.object({
		schemaVersion: z.literal(1),
		plan: z.unknown(),
		helperDistribution: z.unknown().optional(),
		files: z
			.array(
				z
					.object({
						name: z
							.string()
							.min(1)
							.max(255)
							.regex(/^[A-Za-z0-9.+_-]+$/),
						size: sizeSchema,
						sha256: hash256,
						sha512: hash512,
					})
					.strict(),
			)
			.max(52),
		smoke: z.array(smokeSchema).max(CI_RELEASE_TARGETS.length),
	})
	.strict();

export interface AssembleReleaseBundleOptions {
	plan: CiReleasePlan;
	/** Target-commit JSON pin, not the control checkout's current configuration. */
	targetHelperDistribution?: BinaryMetadata["helperDistribution"];
	platformsDir: string;
	smokeDir: string;
	/** Exactly two previously built assets; never rebuild in the assembler. */
	remoteFrontendDir?: string;
	bundleDir: string;
	signal?: AbortSignal;
	/** Fixture injection only; defaults use bounded gh and actual file-to-file zstd. */
	dependencies?: {
		downloadAsset?: ReleaseAssetDownloader;
		generatePatch?: typeof generateZstdPatchToFile;
		applyPatch?: typeof applyZstdPatchToFile;
	};
}

async function directoryEntries(path: string, maximum = 200): Promise<string[]> {
	const stat = await lstat(path);
	if (!stat.isDirectory() || stat.isSymbolicLink())
		throw new Error(`Invalid release directory type: ${path}`);
	const names: string[] = [];
	for await (const entry of await opendir(path)) {
		if (names.length >= maximum) throw new Error(`Release directory entry limit exceeded: ${path}`);
		names.push(entry.name);
	}
	return names.sort();
}

function assertSameNames(actual: string[], expected: string[], context: string): void {
	if (!isDeepStrictEqual([...actual].sort(), [...expected].sort()))
		throw new Error(`Missing/extra/duplicate ${context}`);
}

function assertIdentity(
	actual: { size: number; sha256: string; sha512: string },
	expected: { size: number; sha256: string; sha512: string },
	context: string,
): void {
	if (
		actual.size !== expected.size ||
		actual.sha256 !== expected.sha256 ||
		actual.sha512 !== expected.sha512
	)
		throw new Error(`Release size/hash mismatch: ${context}`);
}

function validateBundlePlan(value: unknown) {
	const plan = validateCiReleasePlan(value);
	const targets = ciReleaseTargets(plan);
	if (plan.buildSource && plan.buildSource.platforms.length !== targets.length)
		throw new Error("Single-platform diagnostics cannot become a release bundle");
	if (plan.baselines.length > targets.length * 2) throw new Error("Baseline count limit exceeded");
	const seen = new Set<string>();
	const counts = new Map<string, number>();
	for (const baseline of plan.baselines) {
		const target = targets.find((entry) => entry.platform === baseline.platform);
		if (!target || compareReleaseVersions(baseline.version, plan.version) >= 0)
			throw new Error("Invalid baseline version/platform");
		const key = `${baseline.platform}:${baseline.version}`;
		const count = (counts.get(baseline.platform) ?? 0) + 1;
		if (seen.has(key) || count > (plan.channel === "stable" ? 2 : 1))
			throw new Error("Duplicate/excess baseline");
		seen.add(key);
		counts.set(baseline.platform, count);
		const name = `narrafork-${baseline.version}-${target.suffix}`;
		if (
			!Number.isSafeInteger(baseline.releaseId) ||
			baseline.releaseId <= 0 ||
			!Number.isSafeInteger(baseline.binaryAsset.id) ||
			baseline.binaryAsset.id <= 0 ||
			!Number.isSafeInteger(baseline.metadataAsset.id) ||
			baseline.metadataAsset.id <= 0 ||
			baseline.binaryAsset.id === baseline.metadataAsset.id ||
			baseline.binaryAsset.name !== name ||
			baseline.metadataAsset.name !== `${name}.metadata.json` ||
			!Number.isSafeInteger(baseline.metadataAsset.size) ||
			baseline.metadataAsset.size <= 0 ||
			baseline.metadataAsset.size > CI_METADATA_LIMIT ||
			!/^[a-f0-9]{64}$/.test(baseline.metadataSha256)
		)
			throw new Error("Invalid baseline asset identity");
		validateBaselineMetadata(baseline.metadata, {
			version: baseline.version,
			platform: baseline.platform,
			name,
			size: baseline.binaryAsset.size,
		});
	}
	return { plan, targets };
}

function validateSmoke(
	value: unknown,
	plan: CiReleasePlan,
	target: (typeof CI_RELEASE_TARGETS)[number],
	binary: BinaryMetadata,
): CiReleaseSmokeResult {
	const smoke = smokeSchema.parse(value);
	if (
		smoke.target !== target.target ||
		smoke.commit !== plan.commit ||
		smoke.version !== plan.version ||
		((binary.repository !== undefined || plan.defaultBranch !== undefined) &&
			smoke.repository?.toLowerCase() !== plan.repository.toLowerCase()) ||
		(target.target.startsWith("darwin-") && smoke.checks.signature !== true)
	)
		throw new Error(`Smoke identity/signature mismatch: ${target.target}`);
	assertIdentity(smoke, binary, `smoke ${target.target}`);
	return smoke;
}

async function hashBundleFile(
	phase: string,
	path: string,
	maximum: number,
	details: ReleasePhaseDetails,
	signal?: AbortSignal,
): Promise<Awaited<ReturnType<typeof hashReleaseFile>>> {
	return timeReleasePhase(
		phase,
		details,
		async () => {
			const identity = await hashReleaseFile(path, maximum, signal);
			details.outputBytes = identity.size;
			return identity;
		},
		signal,
	);
}

async function readBinary(
	directory: string,
	plan: CiReleasePlan,
	target: (typeof CI_RELEASE_TARGETS)[number],
	signal?: AbortSignal,
): Promise<BinaryMetadata> {
	const name = `narrafork-${plan.version}-${target.suffix}`;
	const details = { platform: target.platform, version: plan.version };
	const raw = await timeReleasePhase(
		"platform.metadata.read",
		details,
		() => readReleaseText(join(directory, `${name}.metadata.json`), CI_METADATA_LIMIT, signal),
		signal,
	);
	const identity = await hashBundleFile(
		"platform.binary.hash",
		join(directory, name),
		MAX_RELEASE_BINARY_BYTES,
		{ ...details },
		signal,
	);
	return timeReleasePhase(
		"platform.metadata.verify",
		{ ...details, inputBytes: identity.size },
		() => {
			const metadata = validateBaselineMetadata(JSON.parse(raw), {
				version: plan.version,
				platform: target.platform,
				name,
				size: identity.size,
				commit: plan.commit,
			});
			assertIdentity(identity, metadata, name);
			if (plan.defaultBranch !== undefined && metadata.repository === undefined)
				throw new Error(`Missing strict build repository provenance: ${name}`);
			const buildRepository = metadata.repository ?? OFFICIAL_GITHUB_REPOSITORY;
			if (
				!isValidGitHubRepository(buildRepository) ||
				buildRepository.toLowerCase() !== plan.repository.toLowerCase()
			)
				throw new Error(`Binary build repository mismatch: ${name}`);
			return metadata;
		},
		signal,
	);
}

function patchName(plan: CiReleasePlan, baseline: CiReleaseBaseline): string {
	const target = ciReleaseTargets(plan).find((entry) => entry.platform === baseline.platform);
	if (!target) throw new Error("Invalid baseline platform");
	return `narrafork-${plan.version}-${target.suffix}.from-${baseline.version}.zstd-patch`;
}

function assetLimit(name: string): number {
	if (name.endsWith("-remote-frontend.tar.gz")) return REMOTE_FRONTEND_ARCHIVE_MAX_BYTES;
	if (name.endsWith("-remote-frontend.manifest.json")) return REMOTE_FRONTEND_MANIFEST_MAX_BYTES;
	if (name.endsWith(".metadata.json") || name.endsWith(".meta.json")) return CI_METADATA_LIMIT;
	if (name.endsWith(".zstd-patch")) return MAX_RELEASE_PATCH_BYTES;
	if (name.endsWith("-SHA256SUMS") || name.endsWith("-checksums.txt")) return CI_TEXT_LIMIT;
	return MAX_RELEASE_BINARY_BYTES;
}

/** Never infer dependencies from the control script: legacy bytes retain their old contract. */
export function validateBundleHelperDistribution(
	binaries: readonly BinaryMetadata[],
): BinaryMetadata["helperDistribution"] {
	const declared = binaries.map((binary) =>
		binary.helperDistribution === undefined
			? undefined
			: parseHelperDistributionDependencies(binary.helperDistribution),
	);
	const first = declared[0];
	if (declared.some((value) => !isDeepStrictEqual(value, first)))
		throw new Error("Inconsistent release helper dependencies across platforms");
	return first;
}
/** Validation does not execute binaries, download bases, regenerate checksums or repair a bundle. */
export async function verifyReleaseBundle(
	bundleDir: string,
	expectedPlan?: CiReleasePlan,
): Promise<CiReleaseManifest> {
	return verifyBundle(bundleDir, expectedPlan, AbortSignal.timeout(30 * 60 * 1000));
}

// Inclusive parent timings overlap their nested phases; do not sum them as independent costs.
async function verifyBundle(
	bundleDir: string,
	expectedPlan: CiReleasePlan | undefined,
	signal: AbortSignal,
): Promise<CiReleaseManifest> {
	const expected = expectedPlan === undefined ? undefined : validateCiReleasePlan(expectedPlan);
	return timeReleasePhase(
		"bundle.verify",
		{
			version: expected?.version,
			targetCount: expected && ciReleaseTargets(expected).length,
		},
		() => verifyBundleContents(bundleDir, expected, signal),
		signal,
	);
}

async function verifyBundleContents(
	bundleDir: string,
	expectedPlan: CiReleasePlan | undefined,
	signal: AbortSignal,
): Promise<CiReleaseManifest> {
	signal.throwIfAborted();
	assertSameNames(
		await directoryEntries(bundleDir, 3),
		["dist", "manifest.json"],
		"bundle root entries",
	);
	const parsed = manifestSchema.parse(
		JSON.parse(await readReleaseText(join(bundleDir, "manifest.json"), CI_TEXT_LIMIT, signal)),
	);
	const { plan, targets } = validateBundlePlan(parsed.plan);
	// Every target needs a binary and sidecar, plus the two unified checksum files.
	const minimumFiles = targets.length * 2 + 2 + (plan.remoteFrontend ? 2 : 0);
	if (parsed.files.length < minimumFiles) throw new Error("Incomplete bundle assets");
	assertSameNames(
		parsed.smoke.map((entry) => entry.target),
		targets.map((entry) => entry.target),
		"smoke platforms",
	);
	if (expectedPlan) {
		for (const key of [
			"repository",
			"defaultBranch",
			"tag",
			"version",
			"commit",
			"channel",
			"changelog",
			"bunVersion",
			"workflowCommit",
			"runId",
			"runAttempt",
			"baselines",
			"deferDarwinArm64",
			"buildSource",
			"componentEvidence",
			"remoteFrontend",
			"remotePeer",
		] as const) {
			if (!isDeepStrictEqual(plan[key], expectedPlan[key]))
				throw new Error(`Bundle expected target identity mismatch: ${key}`);
		}
	}
	const dist = join(bundleDir, "dist");
	const names = await directoryEntries(dist, 53);
	const listedNames = parsed.files.map((file) => file.name);
	if (new Set(listedNames).size !== listedNames.length)
		throw new Error("Duplicate manifest filenames");
	assertSameNames(names, listedNames, "bundle assets");
	const total = parsed.files.reduce((sum, file) => sum + file.size, 0);
	if (total > CI_BUNDLE_LIMIT) throw new Error("Bundle byte limit exceeded");
	const hashDetails: ReleasePhaseDetails = {
		version: plan.version,
		fileCount: parsed.files.length,
	};
	await timeReleasePhase(
		"bundle.verify.assets.hash",
		hashDetails,
		async () => {
			await mapReleaseItems(parsed.files, signal, async (file, signal) => {
				assertIdentity(
					await hashReleaseFile(join(dist, file.name), assetLimit(file.name), signal),
					file,
					file.name,
				);
			});
			hashDetails.outputBytes = total;
		},
		signal,
	);
	const allowed = new Set<string>();
	const platforms = await timeReleasePhase(
		"bundle.verify.platforms.read",
		{ version: plan.version, targetCount: targets.length },
		() =>
			mapReleaseItems(targets, signal, async (target, signal) => {
				const details = { platform: target.platform, version: plan.version };
				const binary = await timeReleasePhase(
					"bundle.verify.platform.read",
					details,
					() => readBinary(dist, plan, target, signal),
					signal,
				);
				const smoke = await timeReleasePhase(
					"bundle.verify.smoke.verify",
					details,
					() =>
						validateSmoke(
							parsed.smoke.find((entry) => entry.target === target.target),
							plan,
							target,
							binary,
						),
					signal,
				);
				return { binary, smoke };
			}),
		signal,
	);
	const binaries = platforms.map(({ binary }) => binary);
	const smoke = platforms.map(({ smoke }) => smoke);
	for (const binary of binaries) {
		allowed.add(binary.name);
		allowed.add(`${binary.name}.metadata.json`);
	}
	const helperDistribution = validateBundleHelperDistribution(binaries);
	validateCiComponentDependencies(plan, helperDistribution);
	const recordedDependencies =
		parsed.helperDistribution === undefined
			? undefined
			: parseHelperDistributionDependencies(parsed.helperDistribution);
	if (!isDeepStrictEqual(helperDistribution, recordedDependencies))
		throw new Error("Bundle helper dependency declaration mismatch");
	const sums = `narrafork-${plan.version}-SHA256SUMS`;
	const report = `narrafork-${plan.version}-checksums.txt`;
	allowed.add(sums);
	allowed.add(report);
	if (
		(await readReleaseText(join(dist, sums), CI_TEXT_LIMIT, signal)) !==
			formatSha256Sums(binaries) ||
		(await readReleaseText(join(dist, report), CI_TEXT_LIMIT, signal)) !==
			formatChecksumsReport(plan.version, binaries)
	)
		throw new Error("Unified checksum content mismatch");
	await mapReleaseItems(plan.baselines, signal, async (baseline, signal) => {
		const name = patchName(plan, baseline);
		const metadataName = `${name}.meta.json`;
		if (!names.includes(name) && !names.includes(metadataName)) return;
		if (!names.includes(name) || !names.includes(metadataName))
			throw new Error("Unpaired bundle patch");
		const binary = binaries.find((entry) => entry.platform === baseline.platform);
		const patch = parsed.files.find((entry) => entry.name === name);
		if (!binary || !patch) throw new Error("Patch platform missing");
		const meta = validateReleasePatchMetadata(
			JSON.parse(await readReleaseText(join(dist, metadataName), CI_METADATA_LIMIT, signal)),
			{
				fromVersion: baseline.version,
				toVersion: plan.version,
				patchSize: patch.size,
				newFileSize: binary.size,
				newFileSha512: binary.sha512,
			},
		);
		if (
			meta.mode !== "patch-from" ||
			meta.oldFileSize !== baseline.metadata.size ||
			meta.oldFileSha512 !== baseline.metadata.sha512 ||
			patch.size >= binary.size
		)
			throw new Error("Patch baseline identity/size mismatch");
		allowed.add(name);
		allowed.add(metadataName);
	});
	if (plan.remoteFrontend) {
		const remote = remoteFrontendArtifactNames(plan.version);
		allowed.add(remote.archive);
		allowed.add(remote.manifest);
		const { verifyRemoteFrontendArtifact } = await import("./remote-frontend-artifact");
		await verifyRemoteFrontendArtifact(
			dist,
			{
				repository: plan.repository,
				version: plan.version,
				commit: plan.commit,
				capability: plan.remoteFrontend,
			},
			signal,
		);
	}
	assertSameNames(names, [...allowed], "allowed release assets");
	signal.throwIfAborted();
	// Publisher dryRun snapshots assets into the system temporary filesystem.
	const disk = await statfs(tmpdir());
	if (disk.bavail * disk.bsize < total + CI_DISK_RESERVE)
		throw new Error("Insufficient disk space for publisher verification and 4 GiB reserve");
	const sealed = await timeReleasePhase(
		"bundle.verify.publisher.dryrun",
		{ version: plan.version, inputBytes: total, fileCount: names.length },
		() =>
			publishGitHubRelease({
				distDir: dist,
				version: plan.version,
				repository: plan.repository,
				commit: plan.commit,
				remoteFrontend: plan.remoteFrontend,
				platformSuffixes: new Map(targets.map((entry) => [entry.platform, entry.suffix])),
				dryRun: true,
				signal,
			}),
		signal,
	);
	signal.throwIfAborted();
	assertSameNames(sealed.assets, names, "publisher dry-run assets");
	return {
		schemaVersion: 1,
		plan,
		files: parsed.files,
		smoke,
		...(helperDistribution === undefined ? {} : { helperDistribution }),
	};
}

async function addPatch(
	options: AssembleReleaseBundleOptions,
	baseline: CiReleaseBaseline,
	binaries: BinaryMetadata[],
	dist: string,
	temporary: string,
	signal: AbortSignal,
	fail: (reason: unknown) => void,
): Promise<void> {
	signal.throwIfAborted();
	const download = options.dependencies?.downloadAsset ?? downloadReleaseAsset;
	const generate = options.dependencies?.generatePatch ?? generateZstdPatchToFile;
	const apply = options.dependencies?.applyPatch ?? applyZstdPatchToFile;
	const binary = binaries.find((entry) => entry.platform === baseline.platform);
	if (!binary) throw new Error("Baseline platform missing");
	const details = {
		platform: baseline.platform,
		version: options.plan.version,
		fromVersion: baseline.version,
	};
	const workspace = await mkdtemp(join(temporary, "baseline-"));
	try {
		const oldFilePath = join(workspace, "base");
		const sidecarPath = join(workspace, "metadata.json");
		await timeReleasePhase(
			"baseline.sidecar.download",
			{ ...details, inputBytes: baseline.metadataAsset.size },
			() =>
				download({
					repository: options.plan.repository,
					assetId: baseline.metadataAsset.id,
					size: baseline.metadataAsset.size,
					outputPath: sidecarPath,
					signal,
				}),
			signal,
		);
		await timeReleasePhase(
			"baseline.sidecar.verify",
			{ ...details, inputBytes: baseline.metadataAsset.size },
			async () => {
				const sidecar = await hashReleaseFile(sidecarPath, CI_METADATA_LIMIT, signal);
				if (
					sidecar.size !== baseline.metadataAsset.size ||
					sidecar.sha256 !== baseline.metadataSha256 ||
					!isDeepStrictEqual(
						JSON.parse(await readReleaseText(sidecarPath, CI_METADATA_LIMIT, signal)),
						baseline.metadata,
					)
				)
					throw new Error("Baseline sidecar identity mismatch");
			},
			signal,
		);
		await timeReleasePhase(
			"baseline.binary.download",
			{ ...details, inputBytes: baseline.binaryAsset.size },
			() =>
				download({
					repository: options.plan.repository,
					assetId: baseline.binaryAsset.id,
					size: baseline.binaryAsset.size,
					outputPath: oldFilePath,
					signal,
				}),
			signal,
		);
		await timeReleasePhase(
			"baseline.binary.hash",
			{ ...details, inputBytes: baseline.metadata.size },
			async () => {
				assertIdentity(
					await hashReleaseFile(oldFilePath, MAX_RELEASE_BINARY_BYTES, signal),
					baseline.metadata,
					"baseline binary",
				);
			},
			signal,
		);
		const name = patchName(options.plan, baseline);
		const patchPath = join(workspace, name);
		const meta = await timeReleasePhase(
			"baseline.patch.generate",
			{ ...details, inputBytes: baseline.metadata.size + binary.size },
			() =>
				generate({
					oldFilePath,
					newFilePath: join(dist, binary.name),
					patchOutputPath: patchPath,
					fromVersion: baseline.version,
					toVersion: options.plan.version,
					timeoutMs: 15 * 60 * 1000,
					signal,
				}),
			signal,
		);
		const generated = await hashBundleFile(
			"baseline.patch.hash",
			patchPath,
			MAX_RELEASE_BINARY_BYTES + CI_TEXT_LIMIT,
			{ ...details },
			signal,
		);
		if (
			meta.mode !== "patch-from" ||
			meta.fromVersion !== baseline.version ||
			meta.toVersion !== options.plan.version ||
			meta.oldFileSize !== baseline.metadata.size ||
			meta.oldFileSha512 !== baseline.metadata.sha512 ||
			meta.newFileSize !== binary.size ||
			meta.newFileSha512 !== binary.sha512 ||
			meta.patchSize !== generated.size
		)
			throw new Error("Generated patch identity mismatch");
		const restoredPath = join(workspace, "restored");
		await timeReleasePhase(
			"baseline.patch.rebuild",
			{ ...details, inputBytes: baseline.metadata.size + generated.size },
			() =>
				apply({
					oldFilePath,
					patchFilePath: patchPath,
					outputFilePath: restoredPath,
					meta,
					maxOutputBytes: binary.size,
					timeoutMs: 15 * 60 * 1000,
					signal,
				}),
			signal,
		);
		await timeReleasePhase(
			"baseline.patch.rebuild.hash",
			{ ...details, inputBytes: binary.size },
			async () => {
				assertIdentity(
					await hashReleaseFile(restoredPath, binary.size, signal),
					binary,
					"restored patch",
				);
			},
			signal,
		);
		if (generated.size >= binary.size) {
			console.info(`Omitting patch ${name}: not smaller than full binary`);
			return;
		}
		validateReleasePatchMetadata(meta);
		await timeReleasePhase(
			"baseline.patch.copy",
			{ ...details, inputBytes: generated.size },
			() => copyReleaseFile(patchPath, join(dist, name), MAX_RELEASE_PATCH_BYTES, signal),
			signal,
		);
		const metadataText = `${JSON.stringify(meta, null, 2)}\n`;
		const metadataDetails: ReleasePhaseDetails = { ...details };
		await timeReleasePhase(
			"baseline.patch.metadata.write",
			metadataDetails,
			async () => {
				await writeFile(join(dist, `${name}.meta.json`), metadataText, { flag: "wx", signal });
				metadataDetails.outputBytes = Buffer.byteLength(metadataText);
			},
			signal,
		);
	} catch (error) {
		// Stop other downloads and zstd processes before waiting for scratch cleanup.
		fail(error);
		throw error;
	} finally {
		await timeReleasePhase(
			"baseline.scratch.cleanup",
			details,
			() => rm(workspace, { recursive: true, force: true }),
			signal,
		);
	}
}

/** Atomically seal every required target in the plan; never reuse an existing output. */
export async function assembleReleaseBundle(
	options: AssembleReleaseBundleOptions,
): Promise<CiReleaseManifest> {
	const { plan, targets } = validateBundlePlan(options.plan);
	return timeReleasePhase(
		"bundle.assemble",
		{ version: plan.version, targetCount: targets.length, baselineCount: plan.baselines.length },
		() => assembleBundle({ ...options, plan }, targets),
		options.signal,
	);
}

async function assembleBundle(
	options: AssembleReleaseBundleOptions,
	targets: ReturnType<typeof ciReleaseTargets>,
): Promise<CiReleaseManifest> {
	const { plan } = options;
	const signal = AbortSignal.any([
		AbortSignal.timeout(120 * 60 * 1000),
		...(options.signal ? [options.signal] : []),
	]);
	signal.throwIfAborted();
	const bundleDir = resolve(options.bundleDir);
	const parent = dirname(bundleDir);
	await directoryEntries(parent, 4096);
	try {
		await lstat(bundleDir);
		throw new Error("Bundle destination already exists; use verification for recovery");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const targetNames = targets.map((entry) => entry.target);
	assertSameNames(
		await directoryEntries(options.platformsDir, targets.length + 1),
		targetNames,
		"build platforms",
	);
	assertSameNames(
		await directoryEntries(options.smokeDir, targets.length + 1),
		targetNames,
		"smoke platforms",
	);
	const platforms = await mapReleaseItems(targets, signal, async (target, signal) => {
		const details = { platform: target.platform, version: plan.version };
		return timeReleasePhase(
			"platform.read",
			details,
			async () => {
				const directory = join(options.platformsDir, target.target);
				const smokeDirectory = join(options.smokeDir, target.target);
				// Diagnostics may coexist, but only these explicit artifact names are ever consumed.
				await directoryEntries(directory, 32);
				await directoryEntries(smokeDirectory, 32);
				const binary = await readBinary(directory, plan, target, signal);
				const smoke = await timeReleasePhase(
					"platform.smoke.verify",
					details,
					async () => {
						const raw = await readReleaseText(
							join(smokeDirectory, "smoke.json"),
							CI_METADATA_LIMIT,
							signal,
						);
						return validateSmoke(JSON.parse(raw), plan, target, binary);
					},
					signal,
				);
				return { target, binary, smoke };
			},
			signal,
		);
	});
	const binaries = platforms.map(({ binary }) => binary);
	const smoke = platforms.map(({ smoke }) => smoke);
	const helperDistribution = validateBundleHelperDistribution(binaries);
	validateCiComponentDependencies(plan, helperDistribution);
	if (Object.hasOwn(options, "targetHelperDistribution")) {
		const expected = options.targetHelperDistribution;
		if (expected === undefined && plan.componentEvidence !== undefined)
			throw new Error("Legacy target cannot declare component evidence");
		if (expected !== undefined) {
			if (!isDeepStrictEqual(helperDistribution, parseHelperDistributionDependencies(expected)))
				throw new Error("Release helper dependencies do not match target component configuration");
		} else if (
			helperDistribution !== undefined &&
			(helperDistribution.executor.version !== plan.version ||
				helperDistribution.executor.protocolVersion !== 1)
		) {
			throw new Error("Legacy target helper dependency version/protocol mismatch");
		}
	}
	const fullBytes = binaries.reduce((sum, entry) => sum + entry.size, 0);
	let patchBudget = 0;
	const scratch = plan.baselines.map((baseline) => {
		const binary = binaries.find((entry) => entry.platform === baseline.platform);
		if (!binary) throw new Error("Missing baseline platform");
		patchBudget += Math.min(MAX_RELEASE_PATCH_BYTES, binary.size);
		// The old binary, zstd output and restored binary coexist until verification.
		// Allow 1/256 expansion for incompressible input plus overhead and the sidecar.
		const patchScratch = binary.size + Math.ceil(binary.size / 256) + CI_TEXT_LIMIT;
		return baseline.metadata.size + patchScratch + binary.size;
	});
	const outputBudget =
		fullBytes +
		patchBudget +
		CI_TEXT_LIMIT * 4 +
		(plan.remoteFrontend
			? REMOTE_FRONTEND_ARCHIVE_MAX_BYTES + REMOTE_FRONTEND_MANIFEST_MAX_BYTES
			: 0);
	// The largest simultaneous scratch sets and the publisher copy are disjoint phases.
	const scratchBudget = scratch
		.sort((a, b) => b - a)
		.slice(0, RELEASE_CONCURRENCY)
		.reduce((a, b) => a + b, 0);
	const required = outputBudget + Math.max(outputBudget, scratchBudget) + CI_DISK_RESERVE;
	const disk = await statfs(parent);
	if (disk.bavail * disk.bsize < required)
		throw new Error("Insufficient disk space for bundle and 4 GiB reserve");
	const staging = await mkdtemp(join(parent, ".ci-release-bundle-"));
	try {
		const dist = join(staging, "dist");
		await mkdir(dist);
		await mapReleaseItems(platforms, signal, async ({ target, binary }, signal) => {
			const details = { platform: target.platform, version: plan.version };
			await timeReleasePhase(
				"platform.stage.binary.copy",
				{ ...details, inputBytes: binary.size },
				() =>
					copyReleaseFile(
						join(options.platformsDir, target.target, binary.name),
						join(dist, binary.name),
						MAX_RELEASE_BINARY_BYTES,
						signal,
					),
				signal,
			);
			// Preserve exact sidecar bytes; provenance hashes must not depend on reserialization.
			await timeReleasePhase(
				"platform.stage.sidecar.copy",
				details,
				() =>
					copyReleaseFile(
						join(options.platformsDir, target.target, `${binary.name}.metadata.json`),
						join(dist, `${binary.name}.metadata.json`),
						CI_METADATA_LIMIT,
						signal,
					),
				signal,
			);
			await timeReleasePhase(
				"platform.stage.binary.hash",
				{ ...details, inputBytes: binary.size },
				async () => {
					assertIdentity(
						await hashReleaseFile(join(dist, binary.name), MAX_RELEASE_BINARY_BYTES, signal),
						binary,
						binary.name,
					);
				},
				signal,
			);
		});
		await writeFile(
			join(dist, `narrafork-${plan.version}-SHA256SUMS`),
			formatSha256Sums(binaries),
			{ flag: "wx" },
		);
		await writeFile(
			join(dist, `narrafork-${plan.version}-checksums.txt`),
			formatChecksumsReport(plan.version, binaries),
			{ flag: "wx" },
		);
		await mapReleaseItems(plan.baselines, signal, (baseline, signal, fail) =>
			addPatch(options, baseline, binaries, dist, staging, signal, fail),
		);
		if (plan.remoteFrontend) {
			if (!options.remoteFrontendDir)
				throw new Error("Declared remote frontend artifact is missing");
			const names = Object.values(remoteFrontendArtifactNames(plan.version));
			assertSameNames(
				await directoryEntries(options.remoteFrontendDir, 3),
				names,
				"remote frontend assets",
			);
			const { verifyRemoteFrontendArtifact } = await import("./remote-frontend-artifact");
			await verifyRemoteFrontendArtifact(
				options.remoteFrontendDir,
				{
					repository: plan.repository,
					version: plan.version,
					commit: plan.commit,
					capability: plan.remoteFrontend,
				},
				signal,
			);
			const remoteDir = options.remoteFrontendDir;
			await mapReleaseItems(names, signal, (name, signal) =>
				copyReleaseFile(join(remoteDir, name), join(dist, name), assetLimit(name), signal),
			);
		} else if (options.remoteFrontendDir)
			throw new Error("Historical plan cannot acquire a new remote frontend");
		const hashDetails: ReleasePhaseDetails = { version: plan.version };
		const files = await timeReleasePhase(
			"bundle.manifest.hash",
			hashDetails,
			async () => {
				const names = await directoryEntries(dist, 53);
				const records = await mapReleaseItems(names, signal, async (name, signal) => ({
					name,
					...(await hashReleaseFile(join(dist, name), assetLimit(name), signal)),
				}));
				hashDetails.fileCount = records.length;
				hashDetails.outputBytes = records.reduce((sum, file) => sum + file.size, 0);
				return records;
			},
			signal,
		);
		const manifest: CiReleaseManifest = {
			schemaVersion: 1,
			plan,
			files,
			smoke,
			...(helperDistribution === undefined ? {} : { helperDistribution }),
		};
		const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
		const manifestDetails: ReleasePhaseDetails = {
			version: plan.version,
			fileCount: files.length,
		};
		await timeReleasePhase(
			"bundle.manifest.write",
			manifestDetails,
			async () => {
				await writeFile(join(staging, "manifest.json"), manifestText, { flag: "wx" });
				manifestDetails.outputBytes = Buffer.byteLength(manifestText);
			},
			signal,
		);
		const verified = await verifyBundle(staging, plan, signal);
		signal.throwIfAborted();
		await timeReleasePhase(
			"bundle.seal.rename",
			{ version: plan.version, fileCount: files.length },
			() => rename(staging, bundleDir),
			signal,
		);
		return verified;
	} finally {
		await timeReleasePhase(
			"bundle.staging.cleanup",
			{ version: plan.version },
			() => rm(staging, { recursive: true, force: true }),
			signal,
		);
	}
}
