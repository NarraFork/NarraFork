import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fsPromises from "node:fs/promises";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CI_RELEASE_TARGETS } from "../../scripts/lib/ci-release-types";
import {
	resolveUpdateServerMirrorConfig,
	UpdateServerMirrorHttp,
} from "../../scripts/lib/update-server-bridge-http";
import {
	IndependentMirrorError,
	MAIN_MIRROR_SNAPSHOT_TIMEOUT_MS,
	MIRROR_TOTAL_BYTES,
	prepareUpdateServerMainMirror,
} from "../../scripts/lib/update-server-main-mirror";
import { mirrorPublishedGitHubRelease } from "../../scripts/mirror-update-server";
import { MAX_RELEASE_BINARY_BYTES } from "../../shared/release-patch";
import { mergeUpdateIndex } from "../../shared/update-index";
import { WebDavClient } from "../../shared/webdav-transport";
import { createApp } from "../../update-server/app";
import { initConfig } from "../../update-server/lib/config";
import { LocalStorage } from "../../update-server/storage/local";
import { createWebDavFixture } from "../fixtures/webdav-fixture";
import { config, mirrorFixture, repository, sha } from "./mirror-fixture";

function relayFixture() {
	const dav = createWebDavFixture();
	const config = { url: dav.baseUrl, feed: "default", auth: { bearerToken: "fixture" } };
	return {
		dav,
		options: {
			config,
			signingKey: Buffer.alloc(32, 4).toString("base64"),
			client: new WebDavClient(config, { fetchImpl: dav.fetchImpl }),
		},
	};
}

const options = (fixture: ReturnType<typeof mirrorFixture>) => ({
	kind: "main" as const,
	patchOnly: false,
	repository,
	tag: fixture.release.tag,
	config,
	run: fixture.run,
	http: fixture.http,
	downloadAsset: fixture.downloadAsset,
});
describe("canonical independent main mirror", () => {
	test("unsupported promotion endpoint never falls back to uploads or relay", async () => {
		const f = mirrorFixture();
		f.failPath = "/promote";
		const relay = relayFixture();
		await expect(
			mirrorPublishedGitHubRelease({
				...options(f),
				patchOnly: undefined,
				promote: true,
				relay: relay.options,
			}),
		).rejects.toBeInstanceOf(IndependentMirrorError);
		expect(f.httpCalls.map((r) => r.path)).toEqual(["/api/v3/products/narrafork/mirror/promote"]);
		expect(f.downloaded).toHaveLength(0);
		expect(relay.dav.requests).toHaveLength(0);
	});
	test("remote frontend release extras are ignored without extending main mirror or index DTOs", async () => {
		const f = mirrorFixture();
		const originalIndex = structuredClone(f.index);
		for (const [index, suffix] of ["tar.gz", "manifest.json"].entries())
			f.assets.push({
				id: 900 + index,
				name: `narrafork-${f.release.version}-remote-frontend.${suffix}`,
				size: 12,
				digest: `sha256:${"c".repeat(64)}`,
				state: "uploaded",
			});
		const receipt = await mirrorPublishedGitHubRelease(options(f));
		expect(receipt.status).toBe("MIRRORED");
		expect(f.committed?.index).toEqual(originalIndex);
		expect(f.committed?.assets.some((asset) => asset.name.includes("remote-frontend"))).toBe(false);
		expect(f.downloaded.some((id) => id >= 900)).toBe(false);
	});
	for (const transport of ["direct", "webdav"] as const)
		test(`${transport} overall deadline cancels binary download without further requests`, async () => {
			const f = mirrorFixture(true);
			const relay = relayFixture();
			// Expire only the overall deadline, after disk checks and download admission. A real
			// 40 ms timer can fire during setup on a busy runner and never test in-flight cancellation.
			const totalTimeoutMs = 40;
			const deadline = new AbortController();
			const expired = new DOMException("The operation timed out.", "TimeoutError");
			const timeout = AbortSignal.timeout.bind(AbortSignal);
			const timer = spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
				ms === totalTimeoutMs ? deadline.signal : timeout(ms),
			);
			let downloads = 0;
			let downloadSignal: AbortSignal | undefined;
			const downloadAsset = async ({ signal }: { signal?: AbortSignal }) => {
				downloads++;
				downloadSignal = signal;
				return new Promise<void>((_, reject) => {
					if (signal?.aborted) return reject(signal.reason);
					signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
					queueMicrotask(() => deadline.abort(expired));
				});
			};
			try {
				await expect(
					mirrorPublishedGitHubRelease({
						...options(f),
						transport,
						downloadAsset,
						totalTimeoutMs,
						uploadConcurrency: 1,
						relay: relay.options,
					}),
				).rejects.toMatchObject({ receipt: { failureCode: "CANCELLED" } });
				expect(timer).toHaveBeenCalledWith(totalTimeoutMs);
				expect(downloadSignal?.reason).toBe(expired);
			} finally {
				timer.mockRestore();
			}
			expect(downloads).toBe(1);
			expect(relay.dav.requests).toHaveLength(0);
			expect(f.httpCalls).toHaveLength(0);
			expect(f.committed).toBeUndefined();
		});
	test("temporary disk reservation includes the full binary even without a patch", async () => {
		const f = mirrorFixture(false);
		const disk = spyOn(fsPromises, "statfs").mockResolvedValue({
			bavail: 64 * 1024 ** 2 + f.release.files[0].size - 1,
			bsize: 1,
		} as Awaited<ReturnType<typeof fsPromises.statfs>>);
		try {
			await expect(mirrorPublishedGitHubRelease(options(f))).rejects.toBeInstanceOf(
				IndependentMirrorError,
			);
			expect(disk).toHaveBeenCalledTimes(1);
			expect(f.downloaded).toHaveLength(0);
			expect(f.httpCalls).toHaveLength(0);
		} finally {
			disk.mockRestore();
		}
	});
	for (const withPatch of [true, false])
		test(`empty real Hono and LocalStorage server commits ${withPatch ? "binary and current raw patch" : "binary without a patch"} with server verification and no GET readback`, async () => {
			const root = await mkdtemp(join(tmpdir(), "nf-producer-server-e2e-"));
			try {
				const configFile = join(root, "config.json");
				const initialized = await initConfig(configFile);
				if (!initialized.adminToken) throw new Error("Missing isolated fixture token");
				const operatorConfig = JSON.parse(await readFile(configFile, "utf8"));
				operatorConfig.mirrorRepositories = { narrafork: repository };
				operatorConfig.mirrorLimits = {
					minFreeBytes: 0,
					quotaBytes: 1024 * 1024,
					uploadTimeoutMs: 1000,
				};
				await writeFile(configFile, JSON.stringify(operatorConfig));
				await initConfig(configFile);
				const storage = new LocalStorage(join(root, "data"));
				const app = createApp(storage);
				const f = mirrorFixture(withPatch);
				const serverConfig = { ...config, token: initialized.adminToken };
				const requests: { path: string; method: string; status: number }[] = [];
				const http = new UpdateServerMirrorHttp(serverConfig, {
					fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
						const response = await app.request(String(url), init);
						requests.push({
							path: new URL(String(url)).pathname,
							method: init?.method ?? "GET",
							status: response.status,
						});
						return response;
					}) as unknown as typeof fetch,
				});
				const asset = [...f.raw.keys()].find((name) => name.endsWith(".metadata.json")) as string;
				const sidecar = f.raw.get(asset);
				if (!sidecar) throw new Error("Missing sidecar fixture");
				expect(
					(await app.request(`/api/v3/products/narrafork/mirror/assets/${sha(sidecar)}`)).status,
				).toBe(404);
				const result = await mirrorPublishedGitHubRelease({
					...options(f),
					config: serverConfig,
					http,
				});
				expect(result.status).toBe("MIRRORED");
				expect(result.uploaded).toEqual(result.verified);
				expect(result.snapshotCommitted).toBe(true);
				const commitAt = requests.findIndex(
					(r) => r.method === "POST" && r.path.endsWith("/snapshot"),
				);
				expect(commitAt).toBeGreaterThan(0);
				expect(
					requests.slice(0, commitAt).every((r) => r.method === "PUT" && r.status === 200),
				).toBe(true);
				expect(requests.slice(commitAt + 1)).toHaveLength(0);
				expect(requests.some((r) => r.method === "GET")).toBe(false);
				expect(result.verification).toBe("server-sha256");
				expect(result.uploaded).toContain(f.name);
				// Independent retry after commit reuses the original server projection.
				requests.length = 0;
				f.ghCalls.length = 0;
				f.downloaded.length = 0;
				const retry = await mirrorPublishedGitHubRelease({
					...options(f),
					patchOnly: undefined,
					promote: true,
					config: serverConfig,
					http,
				});
				expect(retry).toMatchObject({
					promote: true,
					status: "METADATA_ONLY",
					snapshotCommitted: true,
					uploaded: [],
					verified: result.verified,
				});
				expect(requests.map((r) => [r.method, r.path.split("/").at(-1)])).toEqual([
					["POST", "promote"],
					["GET", "index"],
				]);
				expect(f.downloaded).toHaveLength(0);
				expect(f.ghCalls.some((args) => /releases\/assets\/|contents\/notes\//.test(args[1]))).toBe(
					false,
				);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		});
	test("copies all current original binary/patch/sidecars/notes, never historical server state", async () => {
		const f = mirrorFixture();
		const receipt = await mirrorPublishedGitHubRelease(options(f));
		expect(receipt.status).toBe("MIRRORED");
		expect(receipt.snapshotCommitted).toBe(true);
		expect(f.downloaded).toHaveLength(2);
		expect(f.committed?.schemaVersion).toBe(2);
		expect(f.committed?.index).toEqual(f.index);
		for (const asset of f.committed?.assets ?? []) {
			const expected = asset.kind === "notes" ? Buffer.from(f.notesRaw) : f.raw.get(asset.name);
			expect(f.stored.get(asset.sha256)).toEqual(expected);
			if (asset.name === f.name) expect(asset.kind).toBe("main-binary");
		}
		const write = f.httpCalls.findIndex((c) => c.path.endsWith("/snapshot"));
		expect(
			f.httpCalls
				.slice(0, write)
				.every((c) => !c.path.includes("/index") && !c.path.includes("/availability")),
		).toBe(true);
		expect(f.indexReads).toBeGreaterThanOrEqual(2); // fresh GitHub index immediately before commit
		expect(
			f.httpCalls
				.filter((c) => c.method === "PUT")
				.every((c) => c.headers.get("authorization") === `Bearer ${config.token}`),
		).toBe(true);
	});
	test("default mirror commits a v1 projection without downloading or uploading the full binary", async () => {
		const f = mirrorFixture();
		const receipt = await mirrorPublishedGitHubRelease({ ...options(f), patchOnly: undefined });
		expect(receipt.status).toBe("MIRRORED");
		expect(receipt.snapshotCommitted).toBe(true);
		expect(f.committed?.schemaVersion).toBe(1);
		expect(f.committed?.assets.map((asset) => asset.kind).sort()).toEqual([
			"binary-sidecar",
			"notes",
			"patch",
			"patch-meta",
		]);
		expect(f.downloaded).toHaveLength(1);
		expect(receipt.verified).not.toContain(f.name);
		expect(f.stored.has(f.release.files[0].sha256)).toBe(false);
	});
	test("patch-only commits metadata when the release has no patches", async () => {
		const f = mirrorFixture(false);
		const receipt = await mirrorPublishedGitHubRelease({ ...options(f), patchOnly: true });
		expect(receipt.status).toBe("METADATA_ONLY");
		expect(receipt.snapshotCommitted).toBe(true);
		expect(f.downloaded).toHaveLength(0);
		expect(f.committed?.schemaVersion).toBe(1);
		expect(f.committed?.assets.map((asset) => asset.kind).sort()).toEqual([
			"binary-sidecar",
			"notes",
		]);
	});
	test.each([true, false])(
		"build metadata version mirrors canonical assets (patch=%s)",
		async (withPatch) => {
			const f = mirrorFixture(withPatch, true, "1.2.0+build.42");
			const receipt = await mirrorPublishedGitHubRelease(options(f));
			expect(receipt.status).toBe("MIRRORED");
			expect(receipt.tag).toBe("v1.2.0+build.42");
			expect(receipt.snapshotCommitted).toBe(true);
			expect(f.committed?.targetVersion).toBe("1.2.0+build.42");
			for (const asset of f.committed?.assets ?? []) {
				const expected = asset.kind === "notes" ? Buffer.from(f.notesRaw) : f.raw.get(asset.name);
				expect(f.stored.get(asset.sha256)).toEqual(expected);
			}
			expect(receipt.uploaded.some((name) => name.includes("+build.42"))).toBe(true);
			expect(receipt.uploaded).toContain(f.name);
		},
	);
	test("no-patch current release mirrors its full binary even with unrelated old v999 data", async () => {
		const f = mirrorFixture(false);
		f.stored.set(sha("historical-v999"), Buffer.from("unrelated old data"));
		expect((await mirrorPublishedGitHubRelease(options(f))).status).toBe("MIRRORED");
		expect(f.downloaded).toHaveLength(1);
		expect(f.stored.has(f.release.files[0].sha256)).toBe(true);
		expect(f.stored.has(sha("historical-v999"))).toBe(true);
	});
	test("preview revalidates public GitHub identity without mirror token or server calls", async () => {
		const f = mirrorFixture();
		expect(
			(await mirrorPublishedGitHubRelease({ ...options(f), config: undefined, dryRun: true }))
				.status,
		).toBe("DRY_RUN");
		expect(f.httpCalls).toHaveLength(0);
		expect(f.downloaded).toHaveLength(0);
	});
	test("two empty configuration fields skip without consuming primary/GitHub work", async () => {
		const f = mirrorFixture();
		expect(resolveUpdateServerMirrorConfig({})).toBeUndefined();
		expect((await mirrorPublishedGitHubRelease({ ...options(f), config: undefined })).status).toBe(
			"SKIPPED_UNCONFIGURED",
		);
		expect(f.ghCalls).toHaveLength(0);
		expect(f.httpCalls).toHaveLength(0);
	});
	for (const env of [
		{ NF_UPDATE_SERVER: config.serverUrl },
		{ NF_UPDATE_TOKEN: "only-token" },
		{ NF_UPDATE_SERVER: "http://bad.invalid", NF_UPDATE_TOKEN: "token" },
		{ NF_UPDATE_SERVER: `${config.serverUrl}/other`, NF_UPDATE_TOKEN: "token" },
	])
		test("partial/invalid configuration fails independently", () =>
			expect(() => resolveUpdateServerMirrorConfig(env)).toThrow());
	test("bad runtime configuration returns an independent config receipt before GitHub/network", async () => {
		const f = mirrorFixture();
		try {
			await mirrorPublishedGitHubRelease({
				...options(f),
				config: { ...config, serverUrl: "http://invalid" },
			});
			throw new Error("must reject");
		} catch (error) {
			expect(error).toBeInstanceOf(IndependentMirrorError);
			expect((error as IndependentMirrorError).receipt.failureCode).toBe("FAILED_CONFIG");
		}
		expect(f.ghCalls).toHaveLength(0);
	});
	for (const corrupt of ["draft", "tag", "digest", "index", "orphan"] as const)
		test(`rejects current source ${corrupt} without uploading`, async () => {
			const f = mirrorFixture();
			if (corrupt === "draft") f.publicRelease.draft = true;
			if (corrupt === "tag") f.publicRelease.tag_name = "v1.3.0";
			if (corrupt === "digest") f.assets[0].digest = "";
			if (corrupt === "index") f.index.releases[0].commit = "c".repeat(40);
			if (corrupt === "orphan")
				f.assets.splice(
					f.assets.findIndex((a) => a.name.endsWith(".meta.json")),
					1,
				);
			await expect(mirrorPublishedGitHubRelease(options(f))).rejects.toBeInstanceOf(
				IndependentMirrorError,
			);
			expect(f.httpCalls).toHaveLength(0);
		});
	test.each([
		"../binary",
		"dir/binary",
		"binary\\path",
		"binary%2fpath",
		"binary?token=secret",
		"binary\n",
	])("unsafe public asset name %j still fails before uploading", async (name) => {
		const f = mirrorFixture();
		f.assets[0].name = name;
		await expect(mirrorPublishedGitHubRelease(options(f))).rejects.toBeInstanceOf(
			IndependentMirrorError,
		);
		expect(f.httpCalls).toHaveLength(0);
	});
	test("fork repository never silently falls back to official", async () => {
		const f = mirrorFixture(false);
		await mirrorPublishedGitHubRelease(options(f));
		expect(f.ghCalls.every((args) => args[1].startsWith(`repos/${repository}/`))).toBe(true);
	});
	function declaredBinaryFixture(size: number, count = 1) {
		const f = mirrorFixture(false, false);
		const file = f.release.files[0];
		const original = JSON.parse(f.raw.get(file.metadata.name)?.toString() ?? "{}");
		f.release.files = CI_RELEASE_TARGETS.slice(0, count).map((target) => {
			const name = `narrafork-${f.release.version}-${target.suffix}`;
			const raw = Buffer.from(
				JSON.stringify({
					...original,
					name,
					size,
					platform: target.platform,
					target: `bun-${target.target}`,
				}),
			);
			f.raw.set(`${name}.metadata.json`, raw);
			return {
				...file,
				name,
				size,
				platform: target.platform,
				metadata: { name: `${name}.metadata.json`, size: raw.length, sha256: sha(raw) },
			};
		});
		f.assets.splice(
			0,
			f.assets.length,
			...f.release.files.flatMap((file, index) => [
				{
					id: 2 * index + 1,
					name: file.name,
					size: file.size,
					digest: `sha256:${file.sha256}`,
					state: "uploaded",
				},
				{
					id: 2 * index + 2,
					...file.metadata,
					digest: `sha256:${file.metadata.sha256}`,
					state: "uploaded",
				},
			]),
		);
		f.index = mergeUpdateIndex(null, f.release, repository, f.release.publishedAt);
		return f;
	}
	for (const size of [1024 ** 3 + 1, MAX_RELEASE_BINARY_BYTES])
		test(`dry-run permits a ${size} byte full descriptor without fetching payload`, async () => {
			const f = declaredBinaryFixture(size);
			expect((await mirrorPublishedGitHubRelease({ ...options(f), dryRun: true })).status).toBe(
				"DRY_RUN",
			);
			expect(f.downloaded).toHaveLength(0);
			expect(f.httpCalls).toHaveLength(0);
		});
	test("five individually valid 4GiB full assets exceed the 32GiB bidirectional hard budget", async () => {
		const fitting = declaredBinaryFixture(1024 ** 3 + 1, 5);
		expect((await mirrorPublishedGitHubRelease({ ...options(fitting), dryRun: true })).status).toBe(
			"DRY_RUN",
		);
		const f = declaredBinaryFixture(MAX_RELEASE_BINARY_BYTES, 5);
		expect(MIRROR_TOTAL_BYTES).toBe(32 * 1024 ** 3);
		await expect(
			mirrorPublishedGitHubRelease({ ...options(f), dryRun: true }),
		).rejects.toBeInstanceOf(IndependentMirrorError);
		expect(f.downloaded).toHaveLength(0);
		expect(f.httpCalls).toHaveLength(0);
	});
	test("4GiB plus one byte full descriptor is rejected before payload", async () => {
		const f = declaredBinaryFixture(MAX_RELEASE_BINARY_BYTES);
		f.index.releases[0].files[0].size = MAX_RELEASE_BINARY_BYTES + 1;
		await expect(mirrorPublishedGitHubRelease({ ...options(f), dryRun: true })).rejects.toThrow();
		expect(f.downloaded).toHaveLength(0);
		expect(f.httpCalls).toHaveLength(0);
	});
	test("total byte budget rejects before download, with no server mutation", async () => {
		const f = mirrorFixture();
		await expect(
			mirrorPublishedGitHubRelease({ ...options(f), maxTotalBytes: 1 }),
		).rejects.toBeInstanceOf(IndependentMirrorError);
		expect(f.downloaded).toHaveLength(0);
		expect(f.httpCalls).toHaveLength(0);
	});
	for (const transport of ["direct", "webdav"] as const)
		for (const budget of ["excluding-binary", "above-hard-limit"] as const)
			test(`${transport} ${budget} fails before any payload or transport request`, async () => {
				const f = mirrorFixture(false);
				const relay = relayFixture();
				const metadataOnlyBytes =
					2 * (f.release.files[0].metadata.size + Buffer.byteLength(f.notesRaw));
				await expect(
					mirrorPublishedGitHubRelease({
						...options(f),
						transport,
						relay: relay.options,
						maxTotalBytes:
							budget === "excluding-binary" ? metadataOnlyBytes : MIRROR_TOTAL_BYTES + 1,
					}),
				).rejects.toBeInstanceOf(IndependentMirrorError);
				expect(f.downloaded).toHaveLength(0);
				expect(relay.dav.requests).toHaveLength(0);
				expect(f.httpCalls).toHaveLength(0);
			});
	test("binary upload and snapshot use explicit bounded large-file timeouts", async () => {
		const f = mirrorFixture(false);
		const put = f.http.putRaw.bind(f.http);
		const post = f.http.postJson.bind(f.http);
		f.http.putRaw = (path, body, request) => {
			expect(request.timeoutMs).toBe(15 * 60_000);
			return put(path, body, request);
		};
		f.http.postJson = (path, body, request) => {
			expect(request?.timeoutMs).toBe(MAIN_MIRROR_SNAPSHOT_TIMEOUT_MS);
			return post(path, body, request);
		};
		expect((await mirrorPublishedGitHubRelease(options(f))).status).toBe("MIRRORED");
	});
	test("corrupt binary bytes fail before upload and never commit a partial projection", async () => {
		const f = mirrorFixture(false);
		f.raw.set(f.name, Buffer.alloc(f.release.files[0].size, 8));
		await expect(
			mirrorPublishedGitHubRelease({ ...options(f), uploadConcurrency: 1 }),
		).rejects.toBeInstanceOf(IndependentMirrorError);
		expect(f.downloaded).toHaveLength(1);
		expect(f.httpCalls).toHaveLength(0);
		expect(f.committed).toBeUndefined();
	});
	test("partial upload failure retains real verified subset and never commits snapshot", async () => {
		const f = mirrorFixture();
		const patch = f.assets.find((a) => a.name.endsWith("zstd-patch"));
		f.failPath = patch?.digest.slice(7) as string;
		try {
			await mirrorPublishedGitHubRelease({ ...options(f), uploadConcurrency: 1 });
			throw new Error("must reject");
		} catch (error) {
			expect(error).toBeInstanceOf(IndependentMirrorError);
			const r = (error as IndependentMirrorError).receipt;
			expect(r.status).toBe("FAILED");
			expect(r.snapshotCommitted).toBe(false);
			expect(r.uploaded).toEqual([f.name, `${f.name}.metadata.json`]);
			expect(r.verified).toEqual([]);
		}
		expect(f.committed).toBeUndefined();
		expect(f.publicRelease.draft).toBe(false);
	});
	for (const malformed of [
		undefined,
		{ ok: true },
		{ schemaVersion: 1, verification: "server-sha256", repository, verified: [] },
	])
		test("missing/forged commit receipt fails with no asset GET fallback", async () => {
			const f = mirrorFixture();
			f.http.postJson = async () => malformed;
			try {
				await mirrorPublishedGitHubRelease(options(f));
				throw new Error("must reject");
			} catch (error) {
				expect(error).toBeInstanceOf(IndependentMirrorError);
				const r = (error as IndependentMirrorError).receipt;
				expect(r.status).toBe("FAILED");
				expect(r.snapshotCommitted).toBe(false);
				expect(r.verified).toEqual([]);
			}
			expect(f.httpCalls.every((r) => r.method !== "GET")).toBe(true);
		});
	for (const field of [
		"repository",
		"indexCommit",
		"generation",
		"targetVersion",
		"verification",
		"verified",
	])
		test(`commit receipt binds exact ${field} rather than trusting early success`, async () => {
			const f = mirrorFixture(false);
			const post = f.http.postJson.bind(f.http);
			f.http.postJson = async (...args) => {
				const acknowledgement = (await post(...args)) as Record<string, unknown>;
				acknowledgement[field] = field === "generation" ? 999 : field === "verified" ? [] : "wrong";
				return acknowledgement;
			};
			await expect(mirrorPublishedGitHubRelease(options(f))).rejects.toThrow(
				"upgrade update server",
			);
			expect(f.httpCalls.some((r) => r.method === "GET")).toBe(false);
		});
	test("legacy upload ack fails before commit and never falls back to GET", async () => {
		const f = mirrorFixture();
		f.http.putRaw = async () => ({ schemaVersion: 1 });
		await expect(mirrorPublishedGitHubRelease(options(f))).rejects.toBeInstanceOf(
			IndependentMirrorError,
		);
		expect(f.committed).toBeUndefined();
		expect(f.httpCalls).toHaveLength(0);
	});
	test("corrupt patch byte stream rejects before a canonical snapshot is visible", async () => {
		const f = mirrorFixture();
		const patch = [...f.raw.keys()].find((n) => n.endsWith("zstd-patch")) as string;
		f.raw.set(patch, Buffer.from("corrupt"));
		await expect(mirrorPublishedGitHubRelease(options(f))).rejects.toBeInstanceOf(
			IndependentMirrorError,
		);
		expect(f.committed).toBeUndefined();
	});
	test("canonical target changed during transfer cannot replace newer snapshot", async () => {
		const f = mirrorFixture(false);
		f.onIndexRead = () => {
			if (f.indexReads > 1) f.index.releases[0].commit = "c".repeat(40);
		};
		await expect(mirrorPublishedGitHubRelease(options(f))).rejects.toBeInstanceOf(
			IndependentMirrorError,
		);
		expect(f.committed).toBeUndefined();
	});
	test("parent cancellation has a truthful cancelled receipt and zero network", async () => {
		const f = mirrorFixture();
		const controller = new AbortController();
		controller.abort();
		try {
			await mirrorPublishedGitHubRelease({ ...options(f), signal: controller.signal });
			throw new Error("must reject");
		} catch (error) {
			expect((error as IndependentMirrorError).receipt.failureCode).toBe("CANCELLED");
		}
		expect(f.httpCalls).toHaveLength(0);
	});
	test("fresh canonical index preserves a newer GitHub channel instead of electing the target or old server versions", async () => {
		const f = mirrorFixture(false, false);
		const next = structuredClone(f.release);
		next.version = "1.3.0";
		next.tag = "v1.3.0";
		for (const file of next.files) {
			file.name = file.name.replace("1.2.0", "1.3.0");
			file.metadata.name = `${file.name}.metadata.json`;
		}
		f.onIndexRead = () => {
			if (f.indexReads === 2) f.index = mergeUpdateIndex(f.index, next, repository);
		};
		expect((await mirrorPublishedGitHubRelease(options(f))).status).toBe("MIRRORED");
		expect(f.committed?.index.channels.stable).toBe("1.3.0");
		expect(f.committed?.targetVersion).toBe("1.2.0");
	});
	test("canonical 409 refreshes only GitHub and retries snapshot without uploading patches twice", async () => {
		const f = mirrorFixture(true, false);
		const next = structuredClone(f.release);
		next.version = "1.3.0";
		next.tag = "v1.3.0";
		for (const file of next.files) {
			file.name = file.name.replace("1.2.0", "1.3.0");
			file.metadata.name = `${file.name}.metadata.json`;
			file.patches = [];
		}
		f.snapshotConflicts = 1;
		f.onSnapshotConflict = () => {
			f.index = mergeUpdateIndex(f.index, next, repository);
		};
		expect((await mirrorPublishedGitHubRelease(options(f))).status).toBe("MIRRORED");
		expect(f.committed?.index.channels.stable).toBe("1.3.0");
		expect(f.httpCalls.filter((c) => c.method === "POST")).toHaveLength(2);
		expect(f.httpCalls.filter((c) => c.method === "PUT")).toHaveLength(4);
		expect(f.downloaded).toHaveLength(2);
	});
	test("repeated canonical conflicts exhaust a finite budget without reading mirror history", async () => {
		const f = mirrorFixture(false);
		f.snapshotConflicts = 10;
		await expect(mirrorPublishedGitHubRelease(options(f))).rejects.toThrow();
		expect(f.httpCalls.filter((c) => c.method === "POST")).toHaveLength(3);
		expect(f.httpCalls.every((c) => c.method !== "GET")).toBe(true);
		expect(f.committed).toBeUndefined();
	});
	test("canonical conflict cannot revive a target pruned from the latest GitHub window", async () => {
		const f = mirrorFixture(false, false);
		f.snapshotConflicts = 1;
		f.onSnapshotConflict = () => {
			const next = structuredClone(f.release);
			next.version = "1.3.0";
			next.tag = "v1.3.0";
			for (const file of next.files) {
				file.name = file.name.replace("1.2.0", "1.3.0");
				file.metadata.name = `${file.name}.metadata.json`;
			}
			f.index = mergeUpdateIndex(null, next, repository);
		};
		await expect(mirrorPublishedGitHubRelease(options(f))).rejects.toThrow();
		expect(f.httpCalls.filter((c) => c.method === "POST")).toHaveLength(1);
		expect(f.committed).toBeUndefined();
	});
	test("a current orphan patch is never misclassified as legal no-patch", async () => {
		const f = mirrorFixture(false);
		f.assets.push({
			id: 99,
			name: "unknown-platform.from-1.0.0.zstd-patch",
			size: 3,
			digest: `sha256:${sha("raw")}`,
			state: "uploaded",
		});
		await expect(mirrorPublishedGitHubRelease(options(f))).rejects.toThrow();
		expect(f.httpCalls).toHaveLength(0);
	});
	test("preview rejects corrupted canonical notes without any mirror access", async () => {
		const f = mirrorFixture(false);
		const run = (args: string[]) =>
			args[1].includes("/contents/notes/") ? f.notesRaw.replace("exact", "wrong") : f.run(args);
		await expect(
			mirrorPublishedGitHubRelease({ ...options(f), dryRun: true, run }),
		).rejects.toThrow();
		expect(f.httpCalls).toHaveLength(0);
	});
	test("disk-full download fails only this mirror and never commits incomplete projection", async () => {
		const f = mirrorFixture();
		await expect(
			mirrorPublishedGitHubRelease({
				...options(f),
				downloadAsset: async () => {
					throw Object.assign(new Error("fixture disk full"), { code: "ENOSPC" });
				},
			}),
		).rejects.toThrow();
		expect(f.committed).toBeUndefined();
		expect(f.publicRelease.draft).toBe(false);
	});
	test("raw PUT has bounded backpressure and hashes exact chunks without collecting the payload", async () => {
		const chunk = new Uint8Array(64 * 1024).fill(7);
		const count = 64;
		const hash = createHash("sha256");
		for (let i = 0; i < count; i++) hash.update(chunk);
		let produced = 0;
		let consumed = 0;
		let ahead = 0;
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (produced === count) {
					controller.close();
					return;
				}
				produced++;
				ahead = Math.max(ahead, produced - consumed);
				controller.enqueue(chunk);
			},
		});
		const http = new UpdateServerMirrorHttp(config, {
			fetchImpl: (async (_url: unknown, init?: RequestInit) => {
				const reader = (init?.body as ReadableStream<Uint8Array>).getReader();
				try {
					while (true) {
						const item = await reader.read();
						if (item.done) break;
						consumed++;
						await Promise.resolve();
					}
				} finally {
					reader.releaseLock();
				}
				return Response.json({ ok: true });
			}) as unknown as typeof fetch,
		});
		await http.putRaw("/api/v3/products/narrafork/mirror/assets/raw", stream, {
			maxBytes: chunk.length * count,
			expected: { size: chunk.length * count, sha256: hash.digest("hex") },
			headers: {},
		});
		expect(consumed).toBe(count);
		expect(ahead).toBeLessThanOrEqual(3);
	});
	test("deprecated pre-publication bridge entry refuses instead of selecting historical artifacts", async () => {
		await expect(prepareUpdateServerMainMirror({ bridgeArtifactId: 11912974901 })).rejects.toThrow(
			"retired",
		);
	});
	test("raw streaming upload cancels its body on parent abort", async () => {
		const controller = new AbortController();
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			pull() {
				return new Promise(() => {});
			},
			cancel() {
				cancelled = true;
			},
		});
		const http = new UpdateServerMirrorHttp(config, {
			fetchImpl: (async (_url: unknown, init?: RequestInit) => {
				controller.abort();
				await new Response(init?.body).arrayBuffer();
				return Response.json({ ok: true });
			}) as unknown as typeof fetch,
		});
		await expect(
			http.putRaw("/api/v3/products/narrafork/mirror/assets/a", body, {
				maxBytes: 8,
				signal: controller.signal,
				expected: { size: 8, sha256: "a".repeat(64) },
				headers: {},
			}),
		).rejects.toThrow();
		expect(cancelled).toBe(true);
	});
});
