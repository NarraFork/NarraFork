import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
	computeRemoteFrontendBuildId,
	parseRemoteFrontendManifest,
	REMOTE_FRONTEND_MANIFEST_MAX_BYTES,
	remoteFrontendArtifactNames,
} from "../../shared/remote-access/frontend-manifest";
import {
	parseUpdateIndexRelease,
	type UpdateIndexAsset,
	type UpdateIndexRelease,
} from "../../shared/update-index";
import { type GhRunner, validateGitHubRepository } from "./github-release";

export const PUBLICATION_RECEIPT_PATH = "artifacts/publication/publication-receipt.json";
export const MAIN_PUBLICATION_ARTIFACT = "main-publication-receipt";
export const AUXILIARY_PUBLICATION_ARTIFACT = "auxiliary-publication-receipt";
export const REMOTE_PEER_PUBLICATION_ARTIFACT = "remote-peer-publication-receipt";
export const REMOTE_PEER_PUBLICATION_RECEIPT_PATH =
	"artifacts/publication/remote-peer-publication-receipt.json";
export interface PublicationAssetIdentity {
	id: number;
	name: string;
	size: number;
	digest: string;
}
export interface PublicationReceipt {
	schemaVersion: 1;
	kind: "main" | "helpers" | "executor" | "remote-peer";
	repository: string;
	tag: string;
	version: string;
	commit: string;
	releaseId: number;
	assets: PublicationAssetIdentity[];
	indexCommit?: string;
	generation?: number;
	promote?: true;
	/** Current publisher run that owns this attempt-scoped publication artifact. */
	source: {
		runId: number;
		runAttempt: number;
		workflowPath: string;
		nativeProof: "verified-original-bundle" | "verified-public-index-repair";
	};
	/** Original verified QA provenance, independent of a later publisher run/attempt. */
	buildSource?: PublicationBuildSource;
}
export interface PublicationBuildSource {
	runId: number;
	runAttempt: number;
	workflowPath: string;
	bundleArtifactId?: number;
	nativeProof: "verified-original-bundle";
}

interface PublicationReadOptions {
	repository: string;
	tag: string;
	run: GhRunner;
	signal?: AbortSignal;
}

function positive(n: unknown): n is number {
	return typeof n === "number" && Number.isSafeInteger(n) && n > 0;
}

async function readPublicRelease(options: PublicationReadOptions) {
	options.signal?.throwIfAborted();
	validateGitHubRepository(options.repository);
	const raw = await options.run([
		"api",
		`repos/${options.repository}/releases/tags/${options.tag}`,
	]);
	options.signal?.throwIfAborted();
	if (Buffer.byteLength(raw) > 1024 * 1024) throw new Error("Publication readback exceeds limit");
	const release = JSON.parse(raw) as {
		id: number;
		tag_name: string;
		draft: boolean;
		assets: (PublicationAssetIdentity & { state: string })[];
	};
	if (
		!positive(release.id) ||
		release.tag_name !== options.tag ||
		release.draft !== false ||
		!Array.isArray(release.assets) ||
		release.assets.length === 0 ||
		release.assets.length > 256
	)
		throw new Error("Publication receipt requires the exact public Release");
	const assets = new Map<string, PublicationAssetIdentity>();
	const ids = new Set<number>();
	for (const { id, name, size, digest, state } of release.assets) {
		if (
			!positive(id) ||
			typeof name !== "string" ||
			!positive(size) ||
			typeof digest !== "string" ||
			!/^sha256:[a-f0-9]{64}$/.test(digest) ||
			state !== "uploaded"
		)
			throw new Error("Publication receipt asset identity mismatch");
		if (ids.has(id) || assets.has(name)) throw new Error("Duplicate publication asset identity");
		ids.add(id);
		assets.set(name, { id, name, size, digest });
	}
	return { id: release.id, assets };
}

function checksumReports(
	assets: Map<string, PublicationAssetIdentity>,
	version: string,
	names?: string[],
) {
	const allowed = [`narrafork-${version}-SHA256SUMS`, `narrafork-${version}-checksums.txt`];
	const reports: UpdateIndexAsset[] = [];
	for (const name of names ?? allowed) {
		if (!allowed.includes(name)) throw new Error("Invalid supplemental publication asset");
		const asset = assets.get(name);
		if (!asset) continue;
		if (asset.size > 64 * 1024) throw new Error("Invalid supplemental publication asset identity");
		reports.push({ name, size: asset.size, sha256: asset.digest.slice(7) });
	}
	return reports;
}

function verifyAssets(
	assets: Map<string, PublicationAssetIdentity>,
	expected: (UpdateIndexAsset & { id?: number })[],
) {
	if (
		assets.size !== expected.length ||
		new Set(expected.map((asset) => asset.name)).size !== expected.length
	)
		throw new Error("Publication receipt requires the exact public Release");
	return expected.map(({ name, size, sha256, id }) => {
		const asset = assets.get(name);
		if (
			!asset ||
			(id !== undefined && asset.id !== id) ||
			asset.size !== size ||
			asset.digest !== `sha256:${sha256}`
		)
			throw new Error("Publication receipt asset identity mismatch");
		return asset;
	});
}

/** Pin the complete public Release before changing the index. Only fetch the small manifest, not the archive. */
export async function prepareIndexRepairReceiptAssets(
	options: PublicationReadOptions & {
		version: string;
		commit: string;
		release: UpdateIndexRelease;
	},
) {
	const release = parseUpdateIndexRelease(options.release);
	if (
		release.tag !== options.tag ||
		release.version !== options.version ||
		release.commit !== options.commit
	)
		throw new Error("Index repair release identity mismatch");
	const { id, assets } = await readPublicRelease(options);
	const expected: UpdateIndexAsset[] = release.files.flatMap((binary) => [
		binary,
		binary.metadata,
		...binary.patches.flatMap((patch) => [patch, patch.metadata]),
	]);
	expected.push(...checksumReports(assets, release.version));
	const names = remoteFrontendArtifactNames(release.version);
	const manifest = assets.get(names.manifest);
	const archive = assets.get(names.archive);
	if (manifest || archive) {
		if (!manifest || !archive || manifest.size > REMOTE_FRONTEND_MANIFEST_MAX_BYTES)
			throw new Error("Invalid remote frontend asset pair");
		const raw = await options.run(
			[
				"api",
				`repos/${options.repository}/releases/assets/${manifest.id}`,
				"-H",
				"Accept: application/octet-stream",
			],
			{ signal: options.signal, maxOutputBytes: manifest.size },
		);
		options.signal?.throwIfAborted();
		if (Buffer.byteLength(raw) !== manifest.size)
			throw new Error("Remote frontend manifest size mismatch");
		const identity = {
			size: manifest.size,
			sha256: createHash("sha256").update(raw).digest("hex"),
		};
		if (`sha256:${identity.sha256}` !== manifest.digest)
			throw new Error("Remote frontend manifest digest mismatch");
		const parsed = parseRemoteFrontendManifest(JSON.parse(raw));
		if (
			parsed.repository.toLowerCase() !== options.repository.toLowerCase() ||
			parsed.nfVersion !== release.version ||
			parsed.sourceCommit !== release.commit ||
			parsed.buildId !== (await computeRemoteFrontendBuildId(parsed))
		)
			throw new Error("Remote frontend manifest identity mismatch");
		expected.push(parsed.archive, { name: manifest.name, ...identity });
	}
	const verified = verifyAssets(assets, expected);
	return {
		expectedReleaseId: id,
		expectedAssets: verified.map(({ id, name, size, digest }) => ({
			id,
			name,
			size,
			sha256: digest.slice(7),
		})),
	};
}

/** Only verified current public identities enter this small CI artifact; it is never a public asset. */
export async function writePublicationReceipt(options: {
	kind: PublicationReceipt["kind"];
	repository: string;
	tag: string;
	version: string;
	commit: string;
	expectedAssets: (UpdateIndexAsset & { id?: number })[];
	expectedReleaseId?: number;
	/** Legacy callers can opt into the two historical checksum reports. */
	additionalAssetNames?: string[];
	promote?: true;
	source: PublicationReceipt["source"];
	buildSource?: PublicationBuildSource;
	indexCommit?: string;
	generation?: number;
	run: GhRunner;
	signal?: AbortSignal;
	path?: string;
}): Promise<PublicationReceipt> {
	options.signal?.throwIfAborted();
	validateGitHubRepository(options.repository);
	if (
		(options.promote !== undefined &&
			(options.promote !== true ||
				options.kind !== "main" ||
				options.source.nativeProof !== "verified-public-index-repair" ||
				options.source.workflowPath !== ".github/workflows/release.yml" ||
				options.tag !== `v${options.version}`)) ||
		(options.kind === "remote-peer" &&
			(![".github/workflows/remote-peer-release.yml", ".github/workflows/release.yml"].includes(
				options.source.workflowPath,
			) ||
				options.source.nativeProof !== "verified-original-bundle" ||
				options.tag !== `remote-peer-v${options.version}`)) ||
		!/^[a-f0-9]{40}$/.test(options.commit) ||
		!positive(options.source.runId) ||
		!positive(options.source.runAttempt) ||
		!["verified-original-bundle", "verified-public-index-repair"].includes(
			options.source.nativeProof,
		) ||
		(options.source.nativeProof === "verified-original-bundle" && !options.buildSource) ||
		(options.buildSource !== undefined &&
			(!positive(options.buildSource.runId) ||
				!positive(options.buildSource.runAttempt) ||
				options.buildSource.nativeProof !== "verified-original-bundle" ||
				options.buildSource.workflowPath !== options.source.workflowPath ||
				(options.buildSource.bundleArtifactId !== undefined &&
					!positive(options.buildSource.bundleArtifactId)))) ||
		(options.kind === "main" &&
			(!/^[a-f0-9]{40}$/.test(options.indexCommit ?? "") || !positive(options.generation)))
	)
		throw new Error("Invalid publication receipt provenance");
	const release = await readPublicRelease(options);
	if (options.expectedReleaseId !== undefined && options.expectedReleaseId !== release.id)
		throw new Error("Publication receipt Release ID mismatch");
	const assets = verifyAssets(release.assets, [
		...options.expectedAssets,
		...checksumReports(release.assets, options.version, options.additionalAssetNames ?? []),
	]);
	const receipt: PublicationReceipt = {
		schemaVersion: 1,
		kind: options.kind,
		repository: options.repository,
		tag: options.tag,
		version: options.version,
		commit: options.commit,
		releaseId: release.id,
		assets,
		...(options.promote ? { promote: true as const } : {}),
		source: options.source,
		...(options.buildSource ? { buildSource: options.buildSource } : {}),
		...(options.kind === "main"
			? { indexCommit: options.indexCommit, generation: options.generation }
			: {}),
	};
	const text = `${JSON.stringify(receipt, null, 2)}\n`;
	if (Buffer.byteLength(text) > 64 * 1024) throw new Error("Publication receipt exceeds limit");
	options.signal?.throwIfAborted();
	const path = options.path ?? PUBLICATION_RECEIPT_PATH;
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, text, { flag: "wx" });
	return receipt;
}
