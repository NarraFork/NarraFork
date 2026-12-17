import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	prepareIndexRepairReceiptAssets,
	writePublicationReceipt,
} from "../../scripts/lib/publication-receipt";
import { textIdentity } from "../../scripts/lib/update-index";
import { remoteReleaseFixture } from "./remote-frontend-release.fixture";

const target = {
	repository: "owner/repo",
	version: "0.9.20",
	tag: "v0.9.20",
	commit: "a".repeat(40),
};
const name = "narrafork-0.9.20-linux-x64";
const binary = {
	name,
	platform: "linux-x64",
	...textIdentity("binary"),
	sha512: Buffer.alloc(64).toString("base64"),
	metadata: { name: `${name}.metadata.json`, ...textIdentity("metadata") },
	patches: [],
};
const release = {
	version: target.version,
	tag: target.tag,
	commit: target.commit,
	publishedAt: "2026-01-01T00:00:00Z",
	prerelease: true,
	files: [binary],
};
let root: string;
let remote: Awaited<ReturnType<typeof remoteReleaseFixture>>;
let manifest: string;
beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "receipt-"));
	remote = await remoteReleaseFixture(root, target);
	manifest = await readFile(join(remote.directory, remote.names.manifest), "utf8");
});
afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});
function fixture(raw = manifest) {
	const assets = [
		binary,
		binary.metadata,
		{ name: "narrafork-0.9.20-SHA256SUMS", ...textIdentity("report") },
		remote.manifest.archive,
		{ name: remote.names.manifest, ...textIdentity(raw) },
	].map(({ name, size, sha256 }, i) => ({
		id: i + 1,
		name,
		size,
		digest: `sha256:${sha256}`,
		state: "uploaded",
	}));
	const response = { id: 42, draft: false, tag_name: target.tag, assets };
	const run = (args: string[]) => {
		if (args[1] === `repos/${target.repository}/releases/tags/${target.tag}`)
			return JSON.stringify(response);
		if (args[1] === `repos/${target.repository}/releases/assets/5`) return raw;
		throw new Error("Unexpected request");
	};
	const prepare = () => prepareIndexRepairReceiptAssets({ ...target, release, run });
	const write = {
		...target,
		run,
		kind: "main" as const,
		source: {
			runId: 9,
			runAttempt: 1,
			workflowPath: ".github/workflows/release.yml",
			nativeProof: "verified-public-index-repair" as const,
		},
		indexCommit: "b".repeat(40),
		generation: 2,
		promote: true as const,
		path: join(root, "receipt.json"),
	};
	return { response, assets, prepare, write };
}
test("preflight pins actual Release, remote frontend pair and checksum; promote is top-level", async () => {
	const { prepare, write, response, assets } = fixture();
	const pinned = await prepare();
	expect(pinned.expectedReleaseId).toBe(42);
	expect(pinned.expectedAssets).toHaveLength(5);
	response.id++;
	await expect(writePublicationReceipt({ ...write, ...pinned })).rejects.toThrow("Release ID");
	response.id--;
	assets[3].id = 99;
	await expect(writePublicationReceipt({ ...write, ...pinned })).rejects.toThrow(
		"identity mismatch",
	);
	assets[3].id = 4;
	const receipt = await writePublicationReceipt({ ...write, ...pinned });
	expect(receipt.promote).toBe(true);
	expect(receipt.assets).toEqual(
		assets.map(({ id, name, size, digest }) => ({ id, name, size, digest })),
	);
});
test("older release without remote artifacts remains valid; non-main or original publications cannot promote", async () => {
	const { assets, prepare, write } = fixture();
	assets.splice(3);
	const pinned = await prepare();
	expect(pinned.expectedAssets).toHaveLength(3);
	await expect(writePublicationReceipt({ ...write, ...pinned, kind: "helpers" })).rejects.toThrow(
		"provenance",
	);
	const source = { ...write.source, nativeProof: "verified-original-bundle" as const };
	await expect(
		writePublicationReceipt({ ...write, ...pinned, source, buildSource: source }),
	).rejects.toThrow("provenance");
});
test("rejects a manifest bound to another commit even with matching GitHub digest", async () => {
	const { prepare } = fixture(JSON.stringify({ ...remote.manifest, sourceCommit: "b".repeat(40) }));
	await expect(prepare()).rejects.toThrow("manifest identity mismatch");
});
for (const mutation of [
	"archive missing",
	"manifest missing",
	"unknown",
	"archive digest",
	"manifest digest",
	"binary digest",
	"duplicate ID",
	"oversized manifest",
])
	test(`preflight rejects ${mutation}`, async () => {
		const { assets, prepare } = fixture();
		const invalid = `sha256:${"c".repeat(64)}`;
		switch (mutation) {
			case "archive missing":
				assets.splice(3, 1);
				break;
			case "manifest missing":
				assets.pop();
				break;
			case "unknown":
				assets.push({ ...assets[0], id: 9, name: "unknown" });
				break;
			case "archive digest":
				assets[3].digest = invalid;
				break;
			case "manifest digest":
				assets[4].digest = invalid;
				break;
			case "binary digest":
				assets[0].digest = invalid;
				break;
			case "duplicate ID":
				assets[2].id = 1;
				break;
			case "oversized manifest":
				assets[4].size = 1024 ** 2 + 1;
				break;
		}
		await expect(prepare()).rejects.toThrow();
	});
