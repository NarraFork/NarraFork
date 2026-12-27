import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { REQUIRED_RELEASE_SOURCE_JOBS } from "../../scripts/lib/ci-release-restore";
import {
	CI_RELEASE_REPOSITORY,
	CI_RELEASE_TARGETS,
	CI_RELEASE_WORKFLOW,
	DEFERRED_MAC,
} from "../../scripts/lib/ci-release-types";
import type { PublicMirrorRelease } from "../../scripts/lib/mirror-public-github";
import type { PublicationReceipt } from "../../scripts/lib/publication-receipt";
import {
	assertMacProof,
	checkMacAppend,
	checkMacDispatch,
	macDeadline,
} from "../../scripts/release-darwin-arm64";
import type { UpdateIndexRelease } from "../../shared/update-index";

const { tag, version, commit } = DEFERRED_MAC;
const path = ".github/workflows/release-darwin-arm64.yml";
const created = "2026-12-25T15:00:00Z";
const fullDay = 86_400_000;
const origin = Date.parse(created);

describe("One-day isolated macOS ARM64 publication", () => {
	test("only independent protected dispatch can write; no dependency installation in publisher", () => {
		const config = Bun.YAML.parse(readFileSync(path, "utf8")) as {
			on: { workflow_dispatch: { inputs: { publish: { default: boolean } } } };
			concurrency: { group: string };
			permissions: Record<string, string>;
			jobs: Record<
				string,
				{
					needs?: string;
					environment?: string;
					permissions?: Record<string, string>;
					steps: { uses?: string; run?: string }[];
					"timeout-minutes": number;
				}
			>;
		};
		expect(Object.keys(config.on)).toEqual(["workflow_dispatch"]);
		expect(config.on.workflow_dispatch.inputs.publish.default).toBe(false);
		expect(config.concurrency.group).not.toBe("main-program-release");
		expect(config.permissions.contents).toBe("read");
		expect(config.jobs.verify.permissions).toBeUndefined();
		expect(config.jobs.publish).toMatchObject({
			needs: "verify",
			environment: "release",
			permissions: { contents: "write", actions: "read" },
		});
		expect(config.jobs.publish.steps.some((s) => s.run?.includes("install"))).toBe(false);
		for (const job of Object.values(config.jobs)) {
			expect(job["timeout-minutes"]).toBeLessThanOrEqual(360);
			for (const step of job.steps) if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
		}
		expect(readFileSync(CI_RELEASE_WORKFLOW, "utf8")).not.toContain("release-darwin-arm64");
	});
	test("queueing, reruns and waiting for approval cannot extend the deadline", () => {
		expect(macDeadline(created, origin)).toBe(fullDay);
		expect(macDeadline(created, origin + fullDay - 1)).toBe(1);
		for (const time of [origin - 1, origin + fullDay, origin + fullDay + 1])
			expect(() => macDeadline(created, time)).toThrow("24-hour");
		expect(() => macDeadline("bad", origin)).toThrow();
	});
	test("rejects an untrusted branch, repository, workflow, source or missing publish flag", () => {
		const env = {
			GITHUB_JOB: "publish",
			GITHUB_EVENT_NAME: "workflow_dispatch",
			GITHUB_REPOSITORY: CI_RELEASE_REPOSITORY,
			GITHUB_WORKFLOW_REF: `${CI_RELEASE_REPOSITORY}/${path}@refs/heads/main`,
			GITHUB_REF: "refs/heads/main",
			GITHUB_SHA: commit,
			GITHUB_WORKFLOW_SHA: commit,
			PUBLISH_REQUESTED: "true",
			GITHUB_RUN_ID: "111",
			GITHUB_RUN_ATTEMPT: "1",
			MAIN_RUN_ID: "123",
		};
		expect(checkMacDispatch(env, "publish")).toEqual({ runId: 111, attempt: 1, mainId: 123 });
		for (const changed of [
			{ GITHUB_JOB: "verify" },
			{ GITHUB_EVENT_NAME: "push" },
			{ GITHUB_REF: "refs/heads/fork" },
			{ GITHUB_WORKFLOW_REF: CI_RELEASE_WORKFLOW },
			{ GITHUB_SHA: "d".repeat(40) },
			{ PUBLISH_REQUESTED: "false" },
			{ GITHUB_REPOSITORY: "fork/NarraFork" },
			{ MAIN_RUN_ID: "123/attempts/1" },
		])
			expect(() => checkMacDispatch({ ...env, ...changed }, "publish")).toThrow();
	});
	test("only the pinned original attempt with signed, hosted Mac build and native proof qualifies", () => {
		const jobs = ["Release preflight", ...REQUIRED_RELEASE_SOURCE_JOBS].map((name) => ({
			name,
			run_id: 51788994457,
			run_attempt: 1,
			head_sha: commit,
			runner_name: "hosted",
			labels: ["macos-26"],
			status: "completed",
			conclusion: "success",
		}));
		assertMacProof(jobs);
		for (const name of [
			"Build (darwin-arm64)",
			"Smoke (darwin-arm64)",
			"Assemble release bundle",
		]) {
			const match = jobs.find((j) => j.name === name)!;
			const changes = [
				{ run_attempt: 2 },
				{ run_id: DEFERRED_MAC.runId },
				{ head_sha: "a".repeat(40) },
				{ conclusion: "cancelled" },
				...(name.includes("darwin") ? [{ runner_name: "" }, { labels: ["macos-15-intel"] }] : []),
			];
			expect(() => assertMacProof(jobs.filter((j) => j !== match))).toThrow();
			expect(() => assertMacProof([...jobs, match])).toThrow();
			for (const change of changes)
				expect(() =>
					assertMacProof(jobs.map((j) => (j === match ? { ...j, ...change } : j))),
				).toThrow();
		}
	});
});

function fixture() {
	const asset = (name: string) => ({ name, size: 10, sha256: "a".repeat(64) });
	const binaries = CI_RELEASE_TARGETS.map(({ platform, suffix }) => {
		const name = `narrafork-${version}-${suffix}`,
			patch = `${name}.from-0.10.1.zstd-patch`;
		return {
			...asset(name),
			platform,
			sha512: "b".repeat(86) + "==",
			metadata: asset(`${name}.metadata.json`),
			patches: [{ ...asset(patch), fromVersion: "0.10.1", metadata: asset(`${patch}.meta.json`) }],
		};
	});
	const file = binaries.find((f) => f.platform === "darwin-arm64")!;
	const seven = binaries.filter((f) => f !== file);
	const indexed: UpdateIndexRelease = {
		version,
		tag,
		commit,
		prerelease: false,
		publishedAt: created,
		files: seven,
	};
	const files = (f: typeof file) => [f, f.metadata, f.patches[0], f.patches[0].metadata];
	const other = [
		"SHA256SUMS",
		"checksums.txt",
		"remote-frontend.tar.gz",
		"remote-frontend.manifest.json",
	].map((s) => asset(`narrafork-${version}-${s}`));
	const assets = [...seven.flatMap(files), ...other, ...files(file)].map(
		({ name, size, sha256 }, i) => ({
			id: i + 1,
			state: "uploaded",
			name,
			size,
			digest: `sha256:${sha256}`,
		}),
	);
	const remote: PublicMirrorRelease = {
		id: 1,
		draft: false,
		prerelease: false,
		published_at: created,
		tag_name: tag,
		assets: assets.slice(0, 32),
	};
	const receipt: PublicationReceipt = {
		schemaVersion: 1,
		kind: "main",
		repository: CI_RELEASE_REPOSITORY,
		tag,
		version,
		commit,
		releaseId: remote.id,
		assets: structuredClone(remote.assets),
		source: {
			runId: 123,
			runAttempt: 1,
			workflowPath: CI_RELEASE_WORKFLOW,
			nativeProof: "verified-original-bundle",
		},
	};
	return { receipt, remote, indexed, file, extra: assets.slice(32) };
}

describe("append only; preserve original GitHub asset IDs, bytes and reports", () => {
	test("supports each partial upload and exact idempotent retry", () => {
		const { receipt, remote, indexed, file, extra } = fixture();
		for (let i = 0; i <= extra.length; i++) {
			expect(checkMacAppend(receipt, remote, indexed, file).map((a) => a.name)).toEqual(
				extra.slice(i).map((a) => a.name),
			);
			if (i < extra.length) remote.assets.push(extra[i]);
		}
		indexed.files.push(file);
		expect(checkMacAppend(receipt, remote, indexed, file)).toEqual([]);
		expect(receipt.assets).toHaveLength(32);
	});
	test("rejects changed originals even if the filename and bytes are unchanged", () => {
		for (const index of [0, 28, 29, 30, 31]) {
			const { receipt, remote, indexed, file } = fixture();
			remote.assets[index].id = 700;
			expect(() => checkMacAppend(receipt, remote, indexed, file)).toThrow("asset changed");
		}
	});
	test("never replaces a corrupt Mac file, appends extra names, or silently repairs damage", () => {
		const { receipt, remote, indexed, file, extra } = fixture();
		for (const bad of [
			{ ...extra[0], digest: "sha256:" + "0".repeat(64) },
			{ ...extra[0], name: "extra" },
		])
			expect(() =>
				checkMacAppend(receipt, { ...remote, assets: [...remote.assets, bad] }, indexed, file),
			).toThrow();
		for (const change of [
			{ draft: true },
			{ prerelease: true },
			{ id: 2 },
			{ tag_name: "v0.10.1" },
		])
			expect(() => checkMacAppend(receipt, { ...remote, ...change }, indexed, file)).toThrow();
		indexed.files.push(file);
		expect(() => checkMacAppend(receipt, remote, indexed, file)).toThrow("cannot replace");
		expect(() => checkMacAppend(receipt, remote, indexed, { ...file, size: 1 })).toThrow(
			"index target",
		);
	});
});
