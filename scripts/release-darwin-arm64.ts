import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { UpdateIndexRelease } from "../shared/update-index";
import { assertPrimaryReleaseCheckout } from "./ci-release";
import { createPublicationGhRunner, runPublicationProcess } from "./lib/ci-publication-runtime";
import { verifyReleaseBundle } from "./lib/ci-release-bundle";
import { hashReleaseFile } from "./lib/ci-release-io";
import {
	assertCiMainAncestor,
	assertReleaseEnvironment,
	ciApi,
	ciApiList,
	parseCiId,
	resolveCiTag,
} from "./lib/ci-release-plan";
import {
	downloadArchive,
	extractReleaseBundle,
	REQUIRED_RELEASE_SOURCE_JOBS,
} from "./lib/ci-release-restore";
import {
	CI_RELEASE_REPOSITORY as repo,
	CI_RELEASE_WORKFLOW,
	DEFERRED_MAC,
	DEFERRED_MAC_TARGETS,
} from "./lib/ci-release-types";
import { type GhRunner, githubReleaseBody } from "./lib/github-release";
import {
	currentPublicRelease,
	matchPublicAsset,
	type PublicMirrorRelease,
	readIndexSnapshot,
} from "./lib/mirror-public-github";
import { resolveMirrorWorkflowTrigger } from "./lib/mirror-workflow";
import {
	prepareIndexRepairReceiptAssets,
	type PublicationReceipt,
} from "./lib/publication-receipt";
import { prepareUpdateIndexRelease } from "./lib/update-index";
import { preparePublishedUpdateIndexRelease, publishUpdateIndex } from "./lib/update-index-github";

const { tag, version, commit } = DEFERRED_MAC;
const workflow = ".github/workflows/release-darwin-arm64.yml";
const source = {
	run: 51788994457,
	attempt: 1,
	artifact: 17851856349,
	digest: "sha256:e977a6652047d5665d1010583c25458da6c74ada6533ea3ae0325fd74438a316",
};
const mac = "darwin-arm64";
type Binary = UpdateIndexRelease["files"][number];
const repository = z.object({ id: z.literal(1183360584), full_name: z.literal(repo) });
const mainRun = z.object({
	id: z.number().int().positive(),
	run_attempt: z.number().int().positive(),
	head_sha: z.string().regex(/^[a-f0-9]{40}$/),
	path: z.literal(CI_RELEASE_WORKFLOW),
	head_branch: z.literal("main"),
	event: z.literal("workflow_dispatch"),
	repository,
	head_repository: repository,
	status: z.literal("completed"),
	conclusion: z.string(),
});

// Re-runs, queueing and time spent waiting for a reviewer share the original run's clock.
export function macDeadline(createdAt: string, now = Date.now()) {
	const start = Date.parse(createdAt);
	const remaining = start + 24 * 60 * 60_000 - now;
	if (!Number.isFinite(start) || start > now || remaining <= 0)
		throw new Error("Invalid or expired 24-hour macOS publication window");
	return remaining;
}

export function checkMacDispatch(env: NodeJS.ProcessEnv, mode: string) {
	if (
		(mode !== "verify" && mode !== "publish") ||
		env.GITHUB_JOB !== mode ||
		env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
		env.GITHUB_REPOSITORY !== repo ||
		env.GITHUB_WORKFLOW_REF !== `${repo}/${workflow}@refs/heads/main` ||
		env.GITHUB_REF !== "refs/heads/main" ||
		env.GITHUB_SHA !== env.GITHUB_WORKFLOW_SHA ||
		!/^[a-f0-9]{40}$/.test(env.GITHUB_SHA ?? "") ||
		(mode === "publish" && env.PUBLISH_REQUESTED !== "true")
	)
		throw new Error("Expected the dedicated default-branch macOS release workflow");
	return {
		runId: parseCiId(env.GITHUB_RUN_ID),
		attempt: parseCiId(env.GITHUB_RUN_ATTEMPT),
		mainId: parseCiId(env.MAIN_RUN_ID),
	};
}

async function fetchArtifact(
	run: GhRunner,
	origin: z.infer<typeof mainRun>,
	id: number,
	name: string,
	path: string,
	signal: AbortSignal,
	pinned?: string,
) {
	const artifact = z
		.object({
			id: z.literal(id),
			name: z.literal(name),
			expired: z.literal(false),
			size_in_bytes: z
				.number()
				.int()
				.positive()
				.max(pinned ? 1024 ** 3 : 128 * 1024),
			digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
			workflow_run: z.object({
				id: z.literal(origin.id),
				repository_id: z.literal(origin.repository.id),
				head_repository_id: z.literal(origin.repository.id),
				head_branch: z.literal("main"),
				head_sha: z.literal(origin.head_sha),
			}),
		})
		.parse(await ciApi(run, `actions/artifacts/${id}`));
	if (pinned && artifact.digest !== pinned) throw new Error("Sealed macOS bundle digest changed");
	await downloadArchive(artifact, repo, path, process.env, fetch, signal);
}

export function assertMacProof(jobs: unknown[]) {
	const rows = z
		.array(
			z.object({
				name: z.string(),
				status: z.string(),
				conclusion: z.string().nullable(),
				run_id: z.literal(source.run),
				run_attempt: z.literal(source.attempt),
				head_sha: z.literal(commit),
				labels: z.array(z.string()),
				runner_name: z.string().nullable(),
			}),
		)
		.parse(jobs);
	for (const name of ["Release preflight", ...REQUIRED_RELEASE_SOURCE_JOBS]) {
		const matches = rows.filter((j) => j.name === name);
		const [job] = matches;
		if (
			matches.length !== 1 ||
			job.status !== "completed" ||
			job.conclusion !== "success" ||
			(name.endsWith(`(${mac})`) && (!job.runner_name || !job.labels.includes("macos-26")))
		)
			throw new Error(`Missing original macOS bundle proof: ${name}`);
	}
}

// This archive was assembled after all eight native smokes. The independent peer gate
// failed in that run. No peer, aggregate checksum or other platform is taken from it.
async function originalMac(run: GhRunner, dir: string, signal: AbortSignal) {
	const path = `actions/runs/${source.run}/attempts/${source.attempt}`;
	const origin = mainRun.parse(await ciApi(run, path));
	if (
		origin.id !== source.run ||
		origin.run_attempt !== source.attempt ||
		origin.head_sha !== commit
	)
		throw new Error("Unexpected original macOS source");
	assertMacProof(await ciApiList(run, `${path}/jobs`, "jobs"));
	const archive = join(dir, "mac.zip");
	await fetchArtifact(
		run,
		origin,
		source.artifact,
		`release-bundle-${source.run}-${source.attempt}`,
		archive,
		signal,
		source.digest,
	);
	const bundle = join(dir, "bundle");
	await extractReleaseBundle(archive, bundle, process.env, signal);
	const { plan } = await verifyReleaseBundle(bundle);
	if (
		plan.repository !== repo ||
		plan.defaultBranch !== "main" ||
		plan.runId !== source.run ||
		plan.runAttempt !== source.attempt ||
		plan.workflowCommit !== commit ||
		plan.commit !== commit ||
		plan.tag !== tag ||
		plan.channel !== "stable" ||
		plan.buildSource
	)
		throw new Error("Unexpected sealed macOS release identity");
	const distDir = join(bundle, "dist");
	const { release } = await prepareUpdateIndexRelease({
		repository: repo,
		version,
		commit,
		distDir,
		platformSuffixes: new Map([[mac, "macos-arm64"]]),
		signal,
	});
	const [file] = release.files;
	// Bound separately to the digest in the successful native smoke artifact (17850827680).
	if (file.sha256 !== "58932526eea0dd08aac025a2a366005ca2d49d79c92951c3f4a9e25f8132cc05")
		throw new Error("Apple Silicon binary differs from the original native smoke");
	if (file.patches.length !== 1 || file.patches[0].fromVersion !== "0.10.1")
		throw new Error("Expected the sealed v0.10.1 macOS delta");
	return { file, distDir, changelog: { ...plan.changelog } };
}

async function sevenReceipt(run: GhRunner, mainId: number, dir: string, signal: AbortSignal) {
	const origin = mainRun.parse(await ciApi(run, `actions/runs/${mainId}`));
	if (origin.id !== mainId || origin.conclusion !== "success")
		throw new Error("Main publication did not succeed");
	await assertCiMainAncestor(run, origin.head_sha);
	const trigger = await resolveMirrorWorkflowTrigger(
		{ repository: { full_name: repo, default_branch: "main" }, workflow_run: origin },
		repo,
		run,
	);
	if (
		!trigger ||
		trigger.workflowPath !== CI_RELEASE_WORKFLOW ||
		trigger.runId !== mainId ||
		trigger.runAttempt !== origin.run_attempt
	)
		throw new Error("Missing approved main publication receipt");
	const archive = join(dir, "receipt.zip");
	await fetchArtifact(run, origin, trigger.artifactId, trigger.artifactName, archive, signal);
	const raw = await runPublicationProcess("unzip", ["-p", archive, "publication-receipt.json"], {
		signal,
		timeoutMs: 10_000,
		maximumOutputBytes: 64 * 1024,
	});
	const receipt = JSON.parse(raw) as PublicationReceipt;
	if (
		receipt.schemaVersion !== 1 ||
		receipt.kind !== "main" ||
		receipt.repository !== repo ||
		receipt.tag !== tag ||
		receipt.commit !== commit ||
		receipt.version !== version ||
		receipt.source.runId !== mainId ||
		receipt.source.runAttempt !== origin.run_attempt ||
		receipt.source.workflowPath !== CI_RELEASE_WORKFLOW ||
		receipt.source.nativeProof !== "verified-original-bundle" ||
		!receipt.buildSource?.bundleArtifactId ||
		!Number.isSafeInteger(receipt.generation) ||
		!/^[a-f0-9]{40}$/.test(receipt.indexCommit ?? "")
	)
		throw new Error("Not the original v0.11.0 main receipt");
	return receipt;
}

function filesOf(file: Binary) {
	return [file, file.metadata, ...file.patches.flatMap((p) => [p, p.metadata])];
}

// A retry may have already uploaded some or all of these four known files. On any
// conflict, fail before the next write. The original, immutable receipt is never edited.
export function checkMacAppend(
	receipt: PublicationReceipt,
	remote: PublicMirrorRelease,
	indexed: UpdateIndexRelease,
	file: Binary,
) {
	if (
		remote.id !== receipt.releaseId ||
		remote.tag_name !== tag ||
		remote.draft ||
		remote.prerelease ||
		indexed.tag !== tag ||
		indexed.commit !== commit ||
		indexed.prerelease ||
		remote.published_at !== indexed.publishedAt ||
		file.platform !== mac
	)
		throw new Error("Main Release identity changed");
	const seven = indexed.files.filter((f) => f.platform !== mac);
	const existing = indexed.files.find((f) => f.platform === mac);
	if (
		seven.length !== 7 ||
		!DEFERRED_MAC_TARGETS.every((t) => seven.some((f) => f.platform === t.platform)) ||
		(existing && !isDeepStrictEqual(existing, file))
	)
		throw new Error("Unexpected macOS index target");
	const original = new Set([
		...seven.flatMap(filesOf).map((f) => f.name),
		...[
			"SHA256SUMS",
			"checksums.txt",
			"remote-frontend.tar.gz",
			"remote-frontend.manifest.json",
		].map((s) => `narrafork-${version}-${s}`),
	]);
	if (
		receipt.assets.length !== original.size ||
		new Set(receipt.assets.map((a) => a.name)).size !== original.size
	)
		throw new Error("Incomplete original asset set");
	for (const asset of receipt.assets) {
		const found = remote.assets.find((a) => a.name === asset.name);
		if (
			!original.has(asset.name) ||
			!found ||
			found.id !== asset.id ||
			found.digest !== asset.digest ||
			found.size !== asset.size
		)
			throw new Error(`Original Release asset changed: ${asset.name}`);
	}
	for (const asset of seven.flatMap(filesOf)) matchPublicAsset(remote, asset);
	const extra = filesOf(file);
	for (const asset of remote.assets) {
		if (original.has(asset.name)) continue;
		const expected = extra.find((a) => a.name === asset.name);
		if (!expected) throw new Error(`Unexpected additional asset: ${asset.name}`);
		matchPublicAsset(remote, expected);
	}
	const missing = extra.filter((f) => !remote.assets.some((a) => a.name === f.name));
	if (existing && missing.length)
		throw new Error("Indexed macOS assets are missing; cannot replace");
	return missing;
}

async function execute(mode: string) {
	const { runId, attempt, mainId } = checkMacDispatch(process.env, mode);
	if (mode === "publish") assertPrimaryReleaseCheckout(process.cwd());
	const budget = AbortSignal.timeout(25 * 60_000);
	const self = z
		.object({
			id: z.literal(runId),
			run_attempt: z.literal(attempt),
			path: z.literal(workflow),
			event: z.literal("workflow_dispatch"),
			head_branch: z.literal("main"),
			repository,
			head_repository: repository,
			head_sha: z.literal(process.env.GITHUB_SHA),
			created_at: z.string().datetime(),
		})
		.parse(await ciApi(createPublicationGhRunner(budget), `actions/runs/${runId}`));
	const signal = AbortSignal.any([budget, AbortSignal.timeout(macDeadline(self.created_at))]);
	const gh = createPublicationGhRunner(signal);
	const run: GhRunner = (args) => {
		macDeadline(self.created_at);
		return gh(args);
	};
	await assertReleaseEnvironment(run);
	await assertCiMainAncestor(run, commit);
	await assertCiMainAncestor(run, self.head_sha as string);
	const dir = await mkdtemp(resolve(".ci-release/mac-"));
	try {
		const receipt = await sevenReceipt(run, mainId, dir, signal);
		const { file, distDir, changelog } = await originalMac(run, dir, signal);
		const filenames = DEFERRED_MAC_TARGETS.map((t) => `narrafork-${version}-${t.suffix}`);
		const body = (names: string[]) =>
			githubReleaseBody(changelog, { repository: repo, version, filenames: names });
		const before = body(filenames),
			after = body([...filenames, file.name]);
		async function state() {
			if ((await resolveCiTag(run, tag)) !== commit) throw new Error("Release tag moved");
			const remote = (await currentPublicRelease(run, repo, tag)) as PublicMirrorRelease & {
				body: string;
				immutable: boolean;
			};
			const { index, indexCommit } = await readIndexSnapshot(run, repo);
			const target = index.releases.find((r) => r.tag === tag);
			if (
				!target ||
				index.generation < (receipt.generation as number) ||
				(remote.body !== before && remote.body !== after)
			)
				throw new Error("Original main announcement or index changed");
			if (indexCommit !== receipt.indexCommit) {
				const lineage = (await ciApi(
					run,
					`compare/${receipt.indexCommit}...${indexCommit}?per_page=1`,
					repo,
					"{status}",
				)) as { status: string };
				if (lineage.status !== "ahead") throw new Error("Original index is not canonical ancestry");
			}
			const missing = checkMacAppend(receipt, remote, target, file);
			if (missing.length && (remote.immutable !== false || remote.body !== before))
				throw new Error("Cannot safely append macOS files");
			return { remote, missing };
		}
		let current = await state();
		console.log(
			`Verified ${tag} Apple Silicon SHA256 ${file.sha256}, ${current.missing.length} pending assets; deadline ${new Date(Date.parse(self.created_at) + 86400000).toISOString()}`,
		);
		if (mode === "verify") return;
		for (const asset of current.missing) {
			const path = join(distDir, asset.name);
			const checked = await hashReleaseFile(path, asset.size, signal);
			if (checked.size !== asset.size || checked.sha256 !== asset.sha256)
				throw new Error("macOS bytes changed before upload");
			await run(["release", "upload", tag, path, "--repo", repo]);
			current = await state();
			matchPublicAsset(current.remote, asset);
		}
		if (current.missing.length) throw new Error("Missing macOS assets after upload");
		if (current.remote.body !== after) {
			await run([
				"api",
				`repos/${repo}/releases/${receipt.releaseId}`,
				"--method",
				"PATCH",
				"-f",
				`body=${after}`,
			]);
		}
		const identity = { repository: repo, tag, version, commit, run, signal };
		const prepared = await preparePublishedUpdateIndexRelease({ ...identity, changelog });
		const assets = await prepareIndexRepairReceiptAssets({
			...identity,
			release: prepared.release,
		});
		if (
			assets.expectedReleaseId !== receipt.releaseId ||
			prepared.releaseId !== receipt.releaseId ||
			!isDeepStrictEqual(
				prepared.release.files.find((f) => f.platform === mac),
				file,
			)
		)
			throw new Error("Published Mac differs from sealed bytes");
		current = await state();
		if (current.missing.length || current.remote.body !== after)
			throw new Error("Incomplete macOS publication");
		const result = await publishUpdateIndex({
			...identity,
			...prepared,
			deferredDarwinArm64: true,
		});
		const snapshot = await readIndexSnapshot(run, repo);
		if (
			!isDeepStrictEqual(
				snapshot.index.releases.find((r) => r.tag === tag),
				prepared.release,
			)
		)
			throw new Error("Final macOS index readback mismatch");
		await writeFile(
			".ci-release/mac-publication.json",
			JSON.stringify(
				{
					mainId,
					runId,
					attempt,
					source,
					releaseId: receipt.releaseId,
					index: result,
					assets: current.remote.assets,
				},
				null,
				2,
			),
			{ flag: "wx" },
		);
		console.log(
			`Verified ${tag}: eight platforms, index generation ${result.generation}. Re-sync the main mirror.`,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
if (import.meta.main) await execute(process.argv[2]);
