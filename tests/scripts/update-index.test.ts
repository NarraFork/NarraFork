import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	computeBinaryMetadataFromBuffer,
	formatMetadataJson,
} from "../../scripts/lib/binary-metadata";
import { githubReleaseBody } from "../../scripts/lib/github-release";
import {
	type PreparedUpdateNotes,
	prepareUpdateIndexRelease,
	textIdentity,
} from "../../scripts/lib/update-index";
import {
	executeGitHubPromotion,
	prepareGitHubPromotion,
	preparePublishedUpdateIndexRelease,
	publishUpdateIndex,
} from "../../scripts/lib/update-index-github";
import {
	mergeUpdateIndex,
	UPDATE_INDEX_FILE,
	UPDATE_INDEX_PLATFORMS,
	type UpdateIndexV1,
} from "../../shared/update-index";

const repository = "fork-owner/fork-repo";
const commit = "a".repeat(40);
const publishedAt = "2026-07-01T00:00:00.000Z";
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function fixture(
	version = "1.2.0",
	patch = false,
	changelog: string | Record<string, string> = "更新日志",
	source = { repository, commit, fromVersion: "1.0.0" },
) {
	const root = mkdtempSync(join(tmpdir(), "narrafork-update-index-test-"));
	roots.push(root);
	const name = `narrafork-${version}-linux-x64`;
	const bytes = Buffer.alloc(2 * 1024 * 1024, 7);
	const metadata = computeBinaryMetadataFromBuffer(name, bytes, {
		version,
		platformId: "linux-x64",
		target: "bun-linux-x64",
		commit: source.commit.slice(0, 12),
		buildDate: publishedAt,
	});
	const raw = formatMetadataJson(metadata);
	writeFileSync(join(root, name), bytes);
	writeFileSync(join(root, `${name}.metadata.json`), raw);
	const sidecars = new Map([[`${name}.metadata.json`, raw]]);
	if (patch) {
		const patchName = `${name}.from-${source.fromVersion}.zstd-patch`;
		const patchBytes = Buffer.from("real fixture patch bytes");
		const raw = JSON.stringify({
			fromVersion: source.fromVersion,
			toVersion: version,
			oldFileSize: 10,
			oldFileSha512: Buffer.alloc(64, 2).toString("base64"),
			stableEnd: 0,
			newTailSize: bytes.length,
			patchSize: patchBytes.length,
			newFileSize: bytes.length,
			newFileSha512: metadata.sha512,
			mode: "patch-from",
		});
		writeFileSync(join(root, patchName), patchBytes);
		writeFileSync(join(root, `${patchName}.meta.json`), raw);
		sidecars.set(`${patchName}.meta.json`, raw);
	}
	const options = {
		distDir: root,
		repository: source.repository,
		version,
		commit: source.commit,
		publishedAt,
		changelog,
		platformSuffixes: new Map([["linux-x64", "linux-x64"]]),
	};
	const prepared = await prepareUpdateIndexRelease(options);
	return { root, name, bytes, metadata, sidecars, options, ...prepared };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
type RemoteAsset = { id: number; name: string; size: number; digest: string | null; state: string };
type StoredRelease = {
	id: number;
	tag_name: string;
	draft: boolean;
	prerelease: boolean;
	published_at: string;
	body: string;
	commit: string;
	assets: RemoteAsset[];
	sidecars: Map<number, string>;
};
function fakeGitHub(fixtures: Fixture[]) {
	const repository = fixtures[0].options.repository.toLowerCase();
	let sequence = 0;
	const nextSha = () => (++sequence).toString(16).padStart(40, "0");
	const releases = new Map<string, StoredRelease>();
	for (const [index, fixture] of fixtures.entries()) {
		const assets: RemoteAsset[] = [];
		const sidecars = new Map<number, string>();
		for (const file of fixture.release.files) {
			const identities = [file, file.metadata, ...file.patches.flatMap((p) => [p, p.metadata])];
			for (const identity of identities) {
				const id = index * 1000 + assets.length + 1;
				assets.push({
					id,
					name: identity.name,
					size: identity.size,
					state: "uploaded",
					digest: `sha256:${identity.sha256}`,
				});
				const content = fixture.sidecars.get(identity.name);
				if (content !== undefined) sidecars.set(id, content);
			}
		}
		releases.set(fixture.release.tag, {
			id: index + 1,
			tag_name: fixture.release.tag,
			draft: false,
			prerelease: fixture.release.prerelease,
			published_at: fixture.release.publishedAt,
			body: githubReleaseBody(fixture.options.changelog),
			commit: fixture.release.commit,
			assets,
			sidecars,
		});
	}
	const blobs = new Map<string, string>();
	const trees = new Map<string, Map<string, string>>();
	const commits = new Map<string, { tree: string; parents: string[] }>();
	const calls: { args: string[]; body?: Record<string, unknown> }[] = [];
	const inputs: string[] = [];
	let head: string | null = null;
	let conflicts = 0;
	let onConflict: (() => void) | undefined;
	let corruptReadback = false;
	const repositoryMetadata = { full_name: repository, default_branch: "main" };
	function seed(index: UpdateIndexV1 | string, notes?: PreparedUpdateNotes) {
		const tree = new Map<string, string>();
		const indexBlob = nextSha();
		blobs.set(indexBlob, typeof index === "string" ? index : JSON.stringify(index));
		tree.set(UPDATE_INDEX_FILE, indexBlob);
		const untouched = nextSha();
		blobs.set(untouched, "unrelated preserved content");
		tree.set("unrelated.json", untouched);
		if (notes) {
			const sha = nextSha();
			blobs.set(sha, notes.content);
			tree.set(notes.path, sha);
		}
		const treeSha = nextSha();
		trees.set(treeSha, tree);
		const sha = nextSha();
		commits.set(sha, { tree: treeSha, parents: head ? [head] : [] });
		head = sha;
		return sha;
	}
	const run = async (args: string[]) => {
		const endpoint = args[1];
		const input = args.indexOf("--input");
		const body = input < 0 ? undefined : JSON.parse(readFileSync(args[input + 1], "utf8"));
		if (input >= 0) inputs.push(args[input + 1]);
		calls.push({ args, body });
		if (endpoint === "graphql") {
			expect(args.join(" ")).not.toContain("body");
			expect(args).toContain("owner=fork-owner");
			expect(args).toContain("name=fork-repo");
			return JSON.stringify({
				data: {
					repository: {
						nameWithOwner: repository,
						releases: {
							nodes: [...releases.values()].map((r) => ({
								databaseId: r.id,
								tagName: r.tag_name,
								isDraft: r.draft,
								isPrerelease: r.prerelease,
								publishedAt: r.published_at,
								releaseAssets: { totalCount: r.assets.length },
							})),
							pageInfo: { hasNextPage: false, endCursor: null },
						},
					},
				},
			});
		}
		if (endpoint === `repos/${repository}`) {
			expect(args).toContain("{full_name,default_branch}");
			return JSON.stringify(repositoryMetadata);
		}
		expect(endpoint.startsWith(`repos/${repository}/`)).toBe(true);
		const path = endpoint.slice(`repos/${repository}/`.length);
		const json = (value: unknown) => JSON.stringify(value);
		const notFound = () => {
			throw new Error("gh: Not Found (HTTP 404)");
		};
		if (path === "git/ref/heads/narrafork-updates")
			return head
				? json({ ref: "refs/heads/narrafork-updates", object: { type: "commit", sha: head } })
				: notFound();
		if (path === "releases/latest") {
			const latest = [...releases.values()].find((r) => !r.draft && !r.prerelease);
			return latest ? json(latest) : notFound();
		}
		if (/^releases\/\d+$/.test(path) && body) {
			expect(args).toContain("PATCH");
			expect(body).toEqual({ prerelease: false, make_latest: "true" });
			const release = [...releases.values()].find((r) => r.id === Number(path.slice(9)));
			if (!release) return notFound();
			release.prerelease = false;
			return json(release);
		}
		if (path.startsWith("releases/tags/")) {
			const release = releases.get(decodeURIComponent(path.slice(14)));
			if (!release) return notFound();
			if (args.includes("{body}")) return json({ body: release.body });
			expect(args).toContain("{id,tag_name,draft,prerelease,published_at}");
			return json(release);
		}
		if (path.startsWith("git/ref/tags/")) {
			const tag = decodeURIComponent(path.slice(13));
			const release = releases.get(tag);
			return release
				? json({ ref: `refs/tags/${tag}`, object: { type: "commit", sha: release.commit } })
				: notFound();
		}
		const assetList = /^releases\/(\d+)\/assets\?per_page=100&page=(\d+)$/.exec(path);
		if (assetList) {
			const release = [...releases.values()].find((r) => r.id === Number(assetList[1]));
			expect(args).toContain("map({id,name,size,state,digest})");
			return json(
				release?.assets.slice((Number(assetList[2]) - 1) * 100, Number(assetList[2]) * 100),
			);
		}
		if (path.startsWith("releases/assets/")) {
			const id = Number(path.slice(16));
			for (const release of releases.values()) {
				const raw = release.sidecars.get(id);
				if (raw !== undefined) return raw;
			}
			return notFound();
		}
		if (path.startsWith("git/commits/") && !body) {
			const sha = path.slice(12);
			const value = commits.get(sha);
			return value
				? json({ sha, tree: { sha: value.tree }, parents: value.parents.map((sha) => ({ sha })) })
				: notFound();
		}
		if (path.startsWith("contents/")) {
			const [file, sha] = path.slice(9).split("?ref=");
			const commit = commits.get(sha);
			const blob = commit && trees.get(commit.tree)?.get(file);
			const raw = blob && blobs.get(blob);
			if (raw === undefined) return notFound();
			const content =
				corruptReadback &&
				calls.some((c) => c.args[1].endsWith("git/refs")) &&
				file === UPDATE_INDEX_FILE
					? "{}"
					: raw;
			if (args.includes("Accept: application/vnd.github.raw+json")) return content;
			return json({
				type: "file",
				path: file,
				size: Buffer.byteLength(content),
				encoding: "base64",
				content: Buffer.from(content).toString("base64"),
			});
		}
		if (path === "git/blobs") {
			expect(body.encoding).toBe("utf-8");
			const sha = nextSha();
			blobs.set(sha, body.content);
			return json({ sha });
		}
		if (path === "git/trees") {
			const sha = nextSha();
			const tree = new Map<string, string>(body.base_tree ? trees.get(body.base_tree) : []);
			for (const entry of body.tree) {
				expect(entry.mode).toBe("100644");
				expect(entry.type).toBe("blob");
				expect(entry.path === UPDATE_INDEX_FILE || entry.path.startsWith("notes/")).toBe(true);
				tree.set(entry.path, entry.sha);
			}
			trees.set(sha, tree);
			return json({ sha });
		}
		if (path === "git/commits") {
			const sha = nextSha();
			commits.set(sha, { tree: body.tree, parents: body.parents });
			return json({ sha });
		}
		if (path === "git/refs" || path === "git/refs/heads/narrafork-updates") {
			if (conflicts > 0) {
				conflicts--;
				onConflict?.();
				throw new Error("gh: Reference update failed (HTTP 422)");
			}
			if (path === "git/refs") {
				expect(head).toBeNull();
				expect(body.ref).toBe("refs/heads/narrafork-updates");
				expect(commits.get(body.sha)?.parents).toEqual([]);
			} else {
				expect(body.force).toBe(false);
				expect(commits.get(body.sha)?.parents).toEqual([head as string]);
			}
			head = body.sha;
			return json({ ref: "refs/heads/narrafork-updates", object: { type: "commit", sha: head } });
		}
		throw new Error(`Unexpected mock gh path: ${path}`);
	};
	return {
		run,
		calls,
		inputs,
		repositoryMetadata,
		releases,
		trees,
		commits,
		blobs,
		seed,
		get head() {
			return head;
		},
		set conflicts(n: number) {
			conflicts = n;
		},
		set onConflict(fn: () => void) {
			onConflict = fn;
		},
		set corruptReadback(value: boolean) {
			corruptReadback = value;
		},
		index() {
			if (!head) return null;
			const blob = trees.get(commits.get(head)?.tree ?? "")?.get(UPDATE_INDEX_FILE);
			return JSON.parse(blobs.get(blob ?? "") ?? "null") as UpdateIndexV1;
		},
		writes() {
			return calls.filter((c) => c.body);
		},
	};
}

describe("local update index producer", () => {
	test("a cancelled preview stops before scanning dist", async () => {
		const f = await fixture();
		const reason = new Error("cancelled index preparation");
		await expect(
			prepareUpdateIndexRelease({
				...f.options,
				distDir: join(f.root, "missing"),
				signal: AbortSignal.abort(reason),
			}),
		).rejects.toBe(reason);
	});

	test("parallel platform checks preserve canonical index order and patch ownership", async () => {
		const f = await fixture("1.2.0", true);
		const name = "narrafork-1.2.0-macos-x64";
		const bytes = Buffer.from("darwin binary");
		const metadata = computeBinaryMetadataFromBuffer(name, bytes, {
			version: f.options.version,
			platformId: "darwin-x64",
			target: "bun-darwin-x64",
			commit,
			buildDate: publishedAt,
		});
		writeFileSync(join(f.root, name), bytes);
		writeFileSync(join(f.root, `${name}.metadata.json`), formatMetadataJson(metadata));
		f.options.platformSuffixes.set("darwin-x64", "macos-x64");
		const { release } = await prepareUpdateIndexRelease(f.options);
		expect(release.files).toEqual([
			expect.objectContaining({ name, sha256: metadata.sha256, patches: [] }),
			f.release.files[0],
		]);
		writeFileSync(join(f.root, name), "corrupt");
		await expect(prepareUpdateIndexRelease(f.options)).rejects.toThrow(
			`Binary metadata identity mismatch: ${name}`,
		);
	});

	test("a patch with an explicit stable changelog enters the stable index immediately", async () => {
		const f = await fixture("1.2.1", true, {
			version: "1.2.1",
			channel: "stable",
			en: "Fix",
			"zh-CN": "修复",
		});
		expect(f.release.prerelease).toBe(false);
		expect((await fixture("1.2.1")).release.prerelease).toBe(true);
	});
	test("streams real binary/patch hashes, uses canonical names and external content-addressed notes", async () => {
		const f = await fixture("1.2.0", true);
		expect(f.release.files[0].sha256).toBe(createHash("sha256").update(f.bytes).digest("hex"));
		expect(f.release.files[0].patches[0].fromVersion).toBe("1.0.0");
		expect(JSON.stringify(f.release)).not.toContain("更新日志");
		expect(f.notes.path).toBe(`notes/1.2.0-${textIdentity(f.notes.content).sha256}.json`);
		expect(f.notes.content).toContain("更新日志");
		expect(f.release.prerelease).toBe(false);
	});
	test("sidecar hashes describe exact UTF-8 bytes rather than replacement-decoded text", async () => {
		const f = await fixture();
		const original = f.sidecars.get(`${f.name}.metadata.json`);
		if (!original) throw new Error("fixture");
		writeFileSync(
			join(f.root, `${f.name}.metadata.json`),
			Buffer.concat([
				Buffer.from(`${original.trim().slice(0, -1)},"comment":"`),
				Buffer.from([255]),
				Buffer.from('"}'),
			]),
		);
		await expect(prepareUpdateIndexRelease(f.options)).rejects.toThrow("UTF-8");
	});
	test("does not trust sidecar hash, altered patch/base, orphan metadata, wrong suffix or symlink", async () => {
		const f = await fixture("1.2.1", true);
		expect(f.release.prerelease).toBe(true);
		writeFileSync(join(f.root, f.name), "different bytes");
		await expect(prepareUpdateIndexRelease(f.options)).rejects.toThrow("identity");
		writeFileSync(join(f.root, f.name), f.bytes);
		const patch = f.release.files[0].patches[0];
		writeFileSync(join(f.root, patch.name), "wrong size");
		await expect(prepareUpdateIndexRelease(f.options)).rejects.toThrow();
		rmSync(join(f.root, patch.name));
		await expect(prepareUpdateIndexRelease(f.options)).rejects.toThrow("unpaired");
		rmSync(join(f.root, `${patch.name}.meta.json`));
		await expect(
			prepareUpdateIndexRelease({
				...f.options,
				platformSuffixes: new Map([["linux-x64", "macos-x64"]]),
			}),
		).rejects.toThrow("canonical");
		rmSync(join(f.root, f.name));
		symlinkSync(join(f.root, `${f.name}.metadata.json`), join(f.root, f.name));
		await expect(prepareUpdateIndexRelease(f.options)).rejects.toThrow("size/type");
	});
});

describe("metadata-only GitHub promotion", () => {
	async function setup() {
		const target = await fixture("1.2.1", true);
		const newer = await fixture("1.2.2");
		const gh = fakeGitHub([target, newer]);
		const index = mergeUpdateIndex(
			mergeUpdateIndex(null, target.release, repository),
			newer.release,
			repository,
		);
		gh.seed(index, target.notes);
		const identity = { repository, commit, version: target.release.version, run: gh.run };
		const published = await preparePublishedUpdateIndexRelease(identity);
		const remote = gh.releases.get(target.release.tag);
		const other = gh.releases.get(newer.release.tag);
		if (!remote || !other) throw new Error("missing fixture");
		const preview = async () =>
			prepareGitHubPromotion({
				...identity,
				published: remote.prerelease
					? published
					: await preparePublishedUpdateIndexRelease(identity),
			});
		const execute = (prepared: Awaited<ReturnType<typeof preview>>) =>
			executeGitHubPromotion({ ...identity, prepared });
		gh.calls.length = 0;
		return { gh, index, target, remote, other, preview, execute };
	}
	test("retains newer beta, exact notes and patches; repeating makes no writes", async () => {
		const { gh, index, target, preview, execute } = await setup();
		const plan = await preview();
		expect(gh.writes()).toHaveLength(0);
		expect(plan.release).toEqual({ ...target.release, prerelease: false });
		expect(plan.index.channels).toEqual({ stable: "1.2.1", beta: "1.2.2" });
		const result = await execute(plan);
		expect(result.generation).toBe(index.generation + 1);
		expect(gh.index()?.channels).toEqual(plan.index.channels);
		expect(gh.index()?.releases).toEqual(plan.index.releases);
		expect(gh.writes().filter((c) => c.args[1].endsWith("git/blobs"))).toHaveLength(1);
		expect(gh.writes().filter((c) => c.args[1].endsWith("releases/1"))).toHaveLength(1);
		expect(gh.calls.some((c) => c.args.includes("Accept: application/octet-stream"))).toBe(false);
		gh.calls.length = 0;
		expect(await execute(await preview())).toEqual({ ...result, unchanged: true });
		expect(gh.writes()).toHaveLength(0);
	});
	test("already promoted on GitHub repairs only the index", async () => {
		const { remote, gh, execute, preview } = await setup();
		remote.prerelease = false;
		expect((await execute(await preview())).unchanged).toBe(false);
		expect(gh.writes().some((c) => c.args[1].includes("releases/"))).toBe(false);
	});
	test("rejects a higher promoted nonzero stable, missing notes and changed indexed patches", async () => {
		const { gh, index, target, other, preview } = await setup();
		other.prerelease = false;
		await expect(preview()).rejects.toThrow(/rollback/);
		other.prerelease = true;
		gh.seed(index);
		await expect(preview()).rejects.toThrow(/notes/);
		const changed = structuredClone(index);
		for (const release of changed.releases) for (const file of release.files) file.patches = [];
		gh.seed(changed, target.notes);
		await expect(preview()).rejects.toThrow(/identity/);
		expect(gh.writes()).toHaveLength(0);
	});
	test("preflight pins the Release, assets, tag SHA and metadata head", async () => {
		const { gh, index, target, remote, preview, execute } = await setup();
		const plan = await preview();
		remote.commit = "b".repeat(40);
		await expect(execute(plan)).rejects.toThrow(/identity/);
		remote.commit = commit;
		remote.id++;
		await expect(execute(plan)).rejects.toThrow();
		remote.id--;
		const asset = remote.assets[0];
		if (!asset) throw new Error("missing asset");
		const digest = asset.digest;
		asset.digest = null;
		await expect(execute(plan)).rejects.toThrow(/identity/);
		asset.digest = digest;
		gh.seed(index, target.notes);
		await expect(execute(plan)).rejects.toThrow(/preflight/);
		expect(gh.writes()).toHaveLength(0);
	});
	test("a competing ref update after the GitHub edit requires a new preview", async () => {
		const { gh, index, target, remote, preview, execute } = await setup();
		gh.conflicts = 1;
		gh.onConflict = () => gh.seed(index, target.notes);
		await expect(execute(await preview())).rejects.toThrow(/index changed/);
		expect(remote.prerelease).toBe(false);
		expect(gh.index()?.channels.stable).toBeNull();
		expect((await execute(await preview())).generation).toBe(index.generation + 1);
	});
});

describe("published Release index-only repair", () => {
	test("reads public identities and existing patches only, without fetching body or writing anything", async () => {
		const f = await fixture("1.2.0", true);
		const gh = fakeGitHub([f]);
		const prepared = await preparePublishedUpdateIndexRelease({
			repository,
			version: f.release.version,
			commit,
			run: gh.run,
		});
		expect(prepared.release.files).toEqual(f.release.files);
		expect(prepared.release.notes).toBeUndefined();
		expect(prepared.notes).toBeUndefined();
		expect(gh.writes()).toHaveLength(0);
		expect(gh.calls.every((call) => !call.args.includes("{body}"))).toBe(true);
		const result = await publishUpdateIndex({ repository, ...prepared, run: gh.run });
		expect(result.unchanged).toBe(false);
		expect(gh.writes().filter((call) => call.args[1].endsWith("git/blobs"))).toHaveLength(1);
	});
	test("repair accepts Chinese-first downloads and historical layout without changing note identity", async () => {
		const changelog = { en: "English release notes", "zh-CN": "中文发布说明" };
		const f = await fixture("1.2.0", true, changelog);
		const gh = fakeGitHub([f]);
		const remote = gh.releases.get("v1.2.0");
		if (!remote) throw new Error("Missing fixture release");
		const downloads = { repository, version: "1.2.0", filenames: [f.name] };
		for (const body of [
			`## English\n\n${changelog.en}\n\n## 简体中文\n\n${changelog["zh-CN"]}\n`,
			githubReleaseBody(changelog, downloads),
		]) {
			remote.body = body;
			const prepared = await preparePublishedUpdateIndexRelease({
				repository,
				version: "1.2.0",
				commit,
				changelog,
				run: gh.run,
			});
			expect(prepared.notes).toEqual(f.notes);
		}
		remote.body = githubReleaseBody(changelog, downloads).replace("github.com", "evil.invalid");
		await expect(
			preparePublishedUpdateIndexRelease({
				repository,
				version: "1.2.0",
				commit,
				changelog,
				run: gh.run,
			}),
		).rejects.toThrow("published body");
		expect(gh.writes()).toHaveLength(0);
	});
	test("repair preserves existing notes and remains idempotent; provided notes require published body equality", async () => {
		const f = await fixture("1.2.0", true);
		const gh = fakeGitHub([f]);
		gh.seed(mergeUpdateIndex(null, f.release, repository, publishedAt), f.notes);
		const prepared = await preparePublishedUpdateIndexRelease({
			repository,
			version: f.release.version,
			commit,
			run: gh.run,
		});
		expect((await publishUpdateIndex({ repository, ...prepared, run: gh.run })).unchanged).toBe(
			true,
		);
		expect(gh.index()?.releases[0].notes).toEqual(f.release.notes);
		expect(gh.writes()).toHaveLength(0);
		const withNotes = await preparePublishedUpdateIndexRelease({
			repository,
			version: f.release.version,
			commit,
			changelog: f.options.changelog,
			run: gh.run,
		});
		expect(withNotes.notes).toEqual(f.notes);
		await expect(
			preparePublishedUpdateIndexRelease({
				repository,
				version: f.release.version,
				commit,
				changelog: "invented notes",
				run: gh.run,
			}),
		).rejects.toThrow("published body");
		await expect(
			preparePublishedUpdateIndexRelease({
				repository,
				version: f.release.version,
				commit: "b".repeat(40),
				run: gh.run,
			}),
		).rejects.toThrow("commit mismatch");
		expect(gh.writes()).toHaveLength(0);
	});
});

describe("deferred darwin-arm64 publication (fake gh only)", () => {
	const source = {
		repository: "NarraFork/NarraFork",
		commit: "bdc1daaa4a7fd95b937427d0ed561e2fe6ee36bb",
		fromVersion: "0.10.0",
	};
	async function setup(version = "0.11.0") {
		const changelog = { en: "Release notes", "zh-CN": "更新说明" };
		const f = await fixture(version, true, changelog, source);
		for (const [platformId, suffix] of Object.entries(UPDATE_INDEX_PLATFORMS)) {
			if (f.options.platformSuffixes.has(platformId)) continue;
			const name = `narrafork-${version}-${suffix}`;
			const bytes = Buffer.from(platformId);
			const raw = formatMetadataJson(
				computeBinaryMetadataFromBuffer(name, bytes, {
					version,
					platformId,
					target: `bun-${platformId.replace(/^win-/, "windows-")}`,
					commit: source.commit,
					buildDate: publishedAt,
				}),
			);
			writeFileSync(join(f.root, name), bytes);
			writeFileSync(join(f.root, `${name}.metadata.json`), raw);
			f.sidecars.set(`${name}.metadata.json`, raw);
			f.options.platformSuffixes.set(platformId, suffix);
		}
		const full = await prepareUpdateIndexRelease(f.options);
		const gh = fakeGitHub([{ ...f, ...full }]);
		const remote = gh.releases.get(full.release.tag);
		if (!remote) throw new Error("missing fixture");
		remote.body = githubReleaseBody(changelog, {
			repository: source.repository,
			version,
			filenames: full.release.files.map((file) => file.name),
		});
		const identity = { repository: source.repository, version, commit: source.commit, run: gh.run };
		const prepared = await preparePublishedUpdateIndexRelease({ ...identity, changelog });
		const options = { ...identity, ...prepared, deferredDarwinArm64: true as const };
		const seven = {
			...full.release,
			files: full.release.files.filter((f) => f.platform !== "darwin-arm64"),
		};
		const index = mergeUpdateIndex(null, seven, source.repository, publishedAt);
		gh.calls.length = 0;
		return { gh, remote, full, index, options, identity };
	}

	test("only adds the verified Mac, rebases on newer channels and repeats without writes", async () => {
		const { gh, full, index, options, identity } = await setup();
		gh.seed(index, full.notes);
		const stable = (await fixture("0.12.0")).release;
		const beta = (await fixture("0.12.1")).release;
		const winner = mergeUpdateIndex(
			mergeUpdateIndex(index, stable, source.repository),
			beta,
			source.repository,
		);
		gh.conflicts = 1;
		gh.onConflict = () => gh.seed(winner, full.notes);
		const receipt = await publishUpdateIndex(options);
		expect(gh.head).toBe(receipt.commit);
		expect(receipt.generation).toBe(winner.generation + 1);
		expect(receipt.unchanged).toBe(false);
		expect(gh.index()?.channels).toEqual({ stable: "0.12.0", beta: "0.12.1" });
		expect(gh.index()?.releases).toEqual([beta, stable, full.release]);
		expect(gh.writes().filter((c) => c.args.includes("PATCH"))).toHaveLength(2);
		expect(gh.writes().filter((c) => c.args[1].endsWith("git/blobs"))).toHaveLength(2);
		expect(gh.writes().every((c) => c.args[1].includes("/git/"))).toBe(true);
		const withoutNotes = await preparePublishedUpdateIndexRelease(identity);
		gh.calls.length = 0;
		expect(await publishUpdateIndex({ ...options, ...withoutNotes, notes: undefined })).toEqual({
			...receipt,
			unchanged: true,
		});
		expect(gh.calls.some((c) => c.args.includes("Accept: application/octet-stream"))).toBe(true);
		expect(gh.writes()).toHaveLength(0);
	});

	test("requires the exact official stable source and all eight incoming platforms", async () => {
		const { gh, options, index } = await setup();
		for (const override of [
			{ repository },
			{ release: { ...options.release, commit } },
			{ release: { ...options.release, prerelease: true } },
			{ release: index.releases[0] },
			{ release: (await setup("0.12.0")).full.release },
		]) {
			await expect(publishUpdateIndex({ ...options, ...override })).rejects.toThrow(
				"official stable",
			);
		}
		expect(gh.calls).toHaveLength(0);
	});

	test("cannot bootstrap, insert an unindexed tag, write missing notes, or expand via normal repair", async () => {
		const { gh, options, index, full } = await setup();
		await expect(publishUpdateIndex(options)).rejects.toThrow("existing indexed Release");
		gh.seed(mergeUpdateIndex(null, (await fixture()).release, source.repository));
		await expect(publishUpdateIndex(options)).rejects.toThrow("existing indexed Release");
		gh.seed(index);
		await expect(publishUpdateIndex(options)).rejects.toThrow("notes missing");
		gh.seed(index, { ...full.notes, content: "{}" });
		await expect(publishUpdateIndex(options)).rejects.toThrow("different bytes");
		gh.seed(index, full.notes);
		await expect(
			publishUpdateIndex({ ...options, deferredDarwinArm64: undefined }),
		).rejects.toThrow("immutable release asset identity");
		expect(gh.calls.some((c) => c.args[1] === "graphql")).toBe(false);
		expect(gh.writes()).toHaveLength(0);
	});

	test("requires exact previous coverage, publication time, notes, binaries, sidecars and patch set", async () => {
		const { gh, options, index, full } = await setup();
		const previous = index.releases[0];
		const patch = previous.files.find((file) => file.patches.length)?.patches[0];
		if (!patch) throw new Error("missing fixture patch");
		for (const changed of [
			{ ...previous, files: previous.files.slice(1) },
			{ ...previous, files: full.release.files.filter((file) => file.platform !== "darwin-x64") },
			{ ...previous, publishedAt: "2026-07-02T00:00:00.000Z" },
			{ ...previous, commit },
			{ ...previous, prerelease: true },
			{ ...previous, notes: undefined },
			{ ...previous, files: previous.files.map((file) => ({ ...file, patches: [] })) },
			{
				...previous,
				files: previous.files.map((file) => ({ ...file, metadata: { ...file.metadata, size: 1 } })),
			},
			{
				...previous,
				files: previous.files.map((file) => ({
					...file,
					patches: file.patches.map(() => ({ ...patch, sha256: "c".repeat(64) })),
				})),
			},
			{
				...full.release,
				files: full.release.files.map((file) =>
					file.platform === "darwin-arm64" ? { ...file, size: 1 } : file,
				),
			},
		]) {
			gh.seed(mergeUpdateIndex(null, changed, source.repository), full.notes);
			await expect(publishUpdateIndex(options)).rejects.toThrow("indexed Release identity");
		}
		expect(gh.writes()).toHaveLength(0);
	});

	test("re-reads the full public inventory even on idempotent retries", async () => {
		const { gh, options, full, remote } = await setup();
		gh.seed(mergeUpdateIndex(null, full.release, source.repository), full.notes);
		remote.prerelease = true;
		await expect(publishUpdateIndex(options)).rejects.toThrow("public Release identity");
		remote.prerelease = false;
		remote.published_at = "2026-07-02T00:00:00.000Z";
		await expect(publishUpdateIndex(options)).rejects.toThrow("public Release identity");
		remote.published_at = publishedAt;
		const omitted = {
			...full.release,
			files: full.release.files.map((file) => ({ ...file, patches: [] })),
		};
		gh.seed(mergeUpdateIndex(null, omitted, source.repository), full.notes);
		await expect(publishUpdateIndex({ ...options, release: omitted })).rejects.toThrow(
			"public Release identity",
		);
		expect(gh.writes()).toHaveLength(0);
	});

	test("a CAS retry cannot replace a changed entry or publish stale public assets", async () => {
		for (const changeIndex of [true, false]) {
			const { gh, options, index, full, remote } = await setup();
			gh.seed(index, full.notes);
			gh.conflicts = 1;
			gh.onConflict = () => {
				if (changeIndex) index.releases[0].files[0].size++;
				else remote.assets[0].digest = null;
				gh.seed(index, full.notes);
			};
			await expect(publishUpdateIndex(options)).rejects.toThrow("identity mismatch");
			expect(gh.index()).toEqual(index);
			expect(gh.writes().filter((c) => c.args.includes("PATCH"))).toHaveLength(1);
		}
	});
});

describe("atomic metadata branch publication (fake gh only)", () => {
	test("refuses default-branch collision or redirected repository before any remote write", async () => {
		const f = await fixture();
		for (const metadata of [
			{ full_name: repository, default_branch: "narrafork-updates" },
			{ full_name: "upstream/other", default_branch: "main" },
			{ full_name: repository, default_branch: "" },
		]) {
			const gh = fakeGitHub([f]);
			Object.assign(gh.repositoryMetadata, metadata);
			await expect(publishUpdateIndex({ repository, ...f, run: gh.run })).rejects.toThrow();
			expect(gh.writes()).toHaveLength(0);
		}
	});
	test("rechecks default branch after a CAS conflict and immediately before moving a ref", async () => {
		const f = await fixture();
		const conflict = fakeGitHub([f]);
		conflict.conflicts = 1;
		conflict.onConflict = () => {
			conflict.repositoryMetadata.default_branch = "narrafork-updates";
		};
		await expect(publishUpdateIndex({ repository, ...f, run: conflict.run })).rejects.toThrow(
			"default branch",
		);
		expect(conflict.writes().filter((call) => call.args[1].endsWith("git/blobs"))).toHaveLength(2);
		expect(conflict.calls.filter((call) => call.args[1] === `repos/${repository}`)).toHaveLength(3);
		expect(conflict.head).toBeNull();
		const renamed = fakeGitHub([f]);
		const run = async (args: string[]) => {
			const result = await renamed.run(args);
			if (args[1].endsWith("git/commits") && args.includes("--input"))
				renamed.repositoryMetadata.default_branch = "narrafork-updates";
			return result;
		};
		await expect(publishUpdateIndex({ repository, ...f, run })).rejects.toThrow("default branch");
		expect(renamed.writes().some((call) => call.args[1].endsWith("git/refs"))).toBe(false);
		expect(renamed.head).toBeNull();
	});
	test("creates orphan branch using blobs/tree/one commit; keeps large notes out of argv; repeats idempotently", async () => {
		const f = await fixture("1.2.0", true, "Long notes ".repeat(50000));
		const gh = fakeGitHub([f]);
		const result = await publishUpdateIndex({ repository, ...f, run: gh.run });
		expect(result.unchanged).toBe(false);
		expect(gh.writes().map((c) => c.args[1].split("/").slice(-2).join("/"))).toEqual([
			"git/blobs",
			"git/blobs",
			"git/trees",
			"git/commits",
			"git/refs",
		]);
		expect(gh.writes().every((c) => c.args.join(" ").length < 1000)).toBe(true);
		expect(gh.inputs.every((path) => !existsSync(path))).toBe(true);
		const count = gh.writes().length;
		const repeated = await publishUpdateIndex({ repository, ...f, run: gh.run });
		expect(repeated).toEqual({ ...result, unchanged: true });
		expect(gh.writes()).toHaveLength(count);
	});
	test("near-limit UTF-8 notes read back under a one-MiB caller output budget", async () => {
		const f = await fixture("1.2.0", false, "界".repeat(300000));
		const gh = fakeGitHub([f]);
		const run = async (args: string[]) => {
			const result = await gh.run(args);
			if (Buffer.byteLength(result) > 1024 * 1024) throw new Error("Caller gh output limit");
			return result;
		};
		expect(f.notes.size).toBeGreaterThan(800000);
		await publishUpdateIndex({ repository, ...f, run });
		expect((await publishUpdateIndex({ repository, ...f, run })).unchanged).toBe(true);
		expect(
			gh.calls
				.filter((call) => call.args[1].includes("/contents/notes/"))
				.every((call) => call.args.includes("Accept: application/vnd.github.raw+json")),
		).toBe(true);
	});
	test("existing base_tree and parent retain unrelated files with non-force fixed ref update", async () => {
		const old = await fixture("1.2.0");
		const next = await fixture("1.2.1");
		const gh = fakeGitHub([old, next]);
		const head = gh.seed(mergeUpdateIndex(null, old.release, repository, publishedAt), old.notes);
		const previousTree = gh.commits.get(head)?.tree;
		const result = await publishUpdateIndex({ repository, ...next, run: gh.run });
		expect(gh.writes().find((c) => c.args[1].endsWith("git/trees"))?.body?.base_tree).toBe(
			previousTree,
		);
		expect(gh.commits.get(result.commit)?.parents).toEqual([head]);
		expect(gh.trees.get(gh.commits.get(result.commit)?.tree ?? "")?.get("unrelated.json")).toBe(
			gh.trees.get(previousTree ?? "")?.get("unrelated.json"),
		);
		expect(gh.index()?.channels).toEqual({ stable: "1.2.0", beta: "1.2.1" });
		expect(gh.calls.some((c) => c.args[1] === "graphql")).toBe(false);
	});
	test("bootstrap full-only historical targets can be repaired or promoted without dropping patch identities", async () => {
		const historical = await fixture("9.0.1", true);
		const current = await fixture("8.0.0");
		for (const promote of [false, true]) {
			for (const useOriginalBundle of [false, true]) {
				const gh = fakeGitHub([historical, current]);
				await publishUpdateIndex({ repository, ...current, run: gh.run });
				expect(
					gh.index()?.releases.find((entry) => entry.version === "9.0.1")?.files[0].patches,
				).toEqual([]);
				const remote = gh.releases.get(historical.release.tag);
				if (!remote) throw new Error("fixture");
				remote.prerelease = !promote;
				const prepared = useOriginalBundle
					? historical
					: await preparePublishedUpdateIndexRelease({
							repository,
							version: "9.0.1",
							commit,
							run: gh.run,
						});
				await publishUpdateIndex({ repository, ...prepared, run: gh.run });
				expect(gh.index()?.releases.find((entry) => entry.version === "9.0.1")?.files).toEqual(
					historical.release.files,
				);
				expect(gh.index()?.channels).toEqual({
					stable: promote ? "9.0.1" : "8.0.0",
					beta: "9.0.1",
				});
				expect((await publishUpdateIndex({ repository, ...prepared, run: gh.run })).unchanged).toBe(
					true,
				);
				const writes = gh.writes().length;
				const dropped = structuredClone(prepared.release);
				dropped.files[0].patches = [];
				await expect(
					publishUpdateIndex({ repository, ...prepared, release: dropped, run: gh.run }),
				).rejects.toThrow("immutable release patch identity");
				expect(gh.writes()).toHaveLength(writes);
			}
		}
	});
	test("bootstrap protects old high stable and highest beta while incoming is older", async () => {
		const stable = await fixture("8.0.0", true);
		const beta = await fixture("9.0.1");
		const current = await fixture("1.2.0");
		const gh = fakeGitHub([stable, beta, current]);
		await publishUpdateIndex({ repository, ...current, run: gh.run });
		expect(gh.index()?.channels).toEqual({ stable: "8.0.0", beta: "9.0.1" });
		expect(gh.index()?.releases).toHaveLength(3);
		expect(gh.index()?.releases.find((r) => r.version === "8.0.0")?.files[0].patches).toEqual([]);
		expect(gh.calls.filter((c) => c.args[1] === "graphql")).toHaveLength(1);
		expect(gh.writes().every((c) => c.args[1].includes("/git/"))).toBe(true);
	});
	test("untrustworthy historical target fails before any writes rather than hiding higher stable", async () => {
		const stable = await fixture("8.0.0");
		const current = await fixture("1.2.1");
		const gh = fakeGitHub([stable, current]);
		const remote = gh.releases.get(stable.release.tag);
		if (!remote) throw new Error("fixture");
		remote.assets[0].digest = null;
		await expect(publishUpdateIndex({ repository, ...current, run: gh.run })).rejects.toThrow(
			"identity",
		);
		expect(gh.writes()).toEqual([]);
		expect(gh.head).toBeNull();
	});
	test("uses remote prerelease and publication time; rejects draft, tag, binary and sidecar mismatches", async () => {
		const f = await fixture("1.2.1");
		const gh = fakeGitHub([f]);
		const remote = gh.releases.get(f.release.tag);
		if (!remote) throw new Error("fixture");
		remote.prerelease = false;
		remote.published_at = "2026-08-01T00:00:00.000Z";
		await publishUpdateIndex({ repository, ...f, run: gh.run });
		expect(gh.index()?.channels.stable).toBe("1.2.1");
		expect(gh.index()?.releases[0].publishedAt).toBe(remote.published_at);
		for (const mutate of [
			(r: StoredRelease) => {
				r.draft = true;
			},
			(r: StoredRelease) => {
				r.commit = "b".repeat(40);
			},
			(r: StoredRelease) => {
				r.assets[0].digest = `sha256:${"c".repeat(64)}`;
			},
			(r: StoredRelease) => {
				r.sidecars.set(r.assets[1].id, "{}");
			},
		]) {
			const gh = fakeGitHub([f]);
			const remote = gh.releases.get(f.release.tag);
			if (!remote) throw new Error("fixture");
			mutate(remote);
			await expect(publishUpdateIndex({ repository, ...f, run: gh.run })).rejects.toThrow();
			expect(gh.writes()).toHaveLength(0);
		}
	});
	test("CAS retries cannot delete a patch announced by the winning concurrent writer", async () => {
		const f = await fixture("1.2.0", true);
		const gh = fakeGitHub([f]);
		const fullOnly = structuredClone(f.release);
		fullOnly.files[0].patches = [];
		gh.seed(mergeUpdateIndex(null, fullOnly, repository, publishedAt), f.notes);
		const concurrent = structuredClone(f.release);
		const extraName = `${f.name}.from-0.9.0.zstd-patch`;
		concurrent.files[0].patches.push({
			...concurrent.files[0].patches[0],
			name: extraName,
			fromVersion: "0.9.0",
			metadata: { ...concurrent.files[0].patches[0].metadata, name: `${extraName}.meta.json` },
		});
		gh.conflicts = 1;
		gh.onConflict = () => {
			gh.seed(mergeUpdateIndex(gh.index(), concurrent, repository, publishedAt), f.notes);
		};
		await expect(publishUpdateIndex({ repository, ...f, run: gh.run })).rejects.toThrow(
			"immutable release patch identity",
		);
		expect(gh.index()?.releases[0].files[0].patches).toHaveLength(2);
		expect(gh.writes().filter((call) => call.args.includes("PATCH"))).toHaveLength(1);
	});
	test("CAS conflict rereads and merges higher concurrent target; no force and max three attempts", async () => {
		const old = await fixture("1.2.0");
		const current = await fixture("1.2.1");
		const concurrent = await fixture("9.0.0");
		const gh = fakeGitHub([old, current, concurrent]);
		gh.seed(mergeUpdateIndex(null, old.release, repository, publishedAt), old.notes);
		gh.conflicts = 1;
		gh.onConflict = () => {
			gh.seed(
				mergeUpdateIndex(gh.index(), concurrent.release, repository, publishedAt),
				concurrent.notes,
			);
		};
		await publishUpdateIndex({ repository, ...current, run: gh.run });
		expect(gh.index()?.channels).toEqual({ stable: "9.0.0", beta: "9.0.0" });
		expect(gh.writes().filter((c) => c.args.includes("PATCH"))).toHaveLength(2);
		const failing = fakeGitHub([current]);
		failing.conflicts = 3;
		await expect(publishUpdateIndex({ repository, ...current, run: failing.run })).rejects.toThrow(
			"422",
		);
		expect(failing.writes().filter((c) => c.args[1].endsWith("git/refs"))).toHaveLength(3);
	});
	test("corrupt index, occupied notes hash path and failed readback are detected", async () => {
		const f = await fixture();
		const gh = fakeGitHub([f]);
		gh.seed("{}");
		await expect(publishUpdateIndex({ repository, ...f, run: gh.run })).rejects.toThrow();
		expect(gh.writes()).toHaveLength(0);
		const occupied = fakeGitHub([f]);
		occupied.seed(mergeUpdateIndex(null, f.release, repository), {
			...f.notes,
			content: "wrong bytes",
		});
		await expect(publishUpdateIndex({ repository, ...f, run: occupied.run })).rejects.toThrow(
			"different bytes",
		);
		expect(occupied.writes()).toHaveLength(0);
		const readback = fakeGitHub([f]);
		readback.corruptReadback = true;
		await expect(publishUpdateIndex({ repository, ...f, run: readback.run })).rejects.toThrow();
		expect(readback.head).not.toBeNull();
	});
	test("asset paging is bounded and projected without Release bodies", async () => {
		const f = await fixture();
		const gh = fakeGitHub([f]);
		const remote = gh.releases.get(f.release.tag);
		if (!remote) throw new Error("fixture");
		while (remote.assets.length < 200)
			remote.assets.push({
				id: 10000 + remote.assets.length,
				name: `extra-${remote.assets.length}`,
				size: 1,
				state: "uploaded",
				digest: `sha256:${"a".repeat(64)}`,
			});
		await publishUpdateIndex({ repository, ...f, run: gh.run });
		expect(
			gh.calls.filter((call) => call.args[1].includes("assets?per_page=100&page=")),
		).toHaveLength(3);
		expect(gh.calls.every((call) => !call.args[1].endsWith("/releases"))).toBe(true);
		const oversized = fakeGitHub([f]);
		const over = oversized.releases.get(f.release.tag);
		if (!over) throw new Error("fixture");
		over.assets = [
			...remote.assets,
			{ id: 20000, name: "overflow", size: 1, state: "uploaded", digest: null },
		];
		await expect(publishUpdateIndex({ repository, ...f, run: oversized.run })).rejects.toThrow(
			"count exceeded",
		);
		expect(oversized.writes()).toHaveLength(0);
	});
	test("bootstrap Release changes after summary discovery fail closed", async () => {
		const stable = await fixture("8.0.0");
		const current = await fixture("1.2.1");
		const gh = fakeGitHub([stable, current]);
		const run = async (args: string[]) => {
			const response = await gh.run(args);
			if (args[1] === "graphql") {
				const remote = gh.releases.get(stable.release.tag);
				if (!remote) throw new Error("fixture");
				remote.prerelease = true;
			}
			return response;
		};
		await expect(publishUpdateIndex({ repository, ...current, run })).rejects.toThrow(
			"changed after summary",
		);
		expect(gh.writes()).toHaveLength(0);
	});
	test("one-MiB raw notes and sidecar response budgets cannot be bypassed", async () => {
		const f = await fixture();
		await expect(
			prepareUpdateIndexRelease({ ...f.options, changelog: "中".repeat(400000) }),
		).rejects.toThrow("byte limit");
		const gh = fakeGitHub([f]);
		const run = async (args: string[]) =>
			args.includes("Accept: application/octet-stream") ? " ".repeat(65537) : gh.run(args);
		await expect(publishUpdateIndex({ repository, ...f, run })).rejects.toThrow("output limit");
		expect(gh.writes()).toHaveLength(0);
	});
	test("invalid repository, notes tamper and cancelled publication make zero gh calls", async () => {
		const f = await fixture();
		const gh = fakeGitHub([f]);
		await expect(
			publishUpdateIndex({ ...f, repository: "../upstream", run: gh.run }),
		).rejects.toThrow("repository");
		await expect(
			publishUpdateIndex({ repository, ...f, notes: { ...f.notes, content: "{}" }, run: gh.run }),
		).rejects.toThrow("notes identity");
		await expect(
			publishUpdateIndex({ repository, ...f, signal: AbortSignal.abort(), run: gh.run }),
		).rejects.toThrow();
		expect(gh.calls).toHaveLength(0);
	});
});
