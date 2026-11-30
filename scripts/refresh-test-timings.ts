/**
 * Refresh the CI test-timing hints (`.github/test-timings.json`) from a CI run.
 *
 * Bun balances the four test shards by these historical durations. Each shard's
 * `--update-timings` artifact holds the timings of exactly the files it ran, but
 * nothing writes them back to the checked-in baseline, so new test files have no
 * hint and the shards drift apart. This merges the four shard artifacts of one CI
 * run into a fresh baseline.
 *
 *   bun scripts/refresh-test-timings.ts            # latest successful CI run of a push to main
 *   bun scripts/refresh-test-timings.ts --run <id> # a specific run (all 4 shards needed)
 *
 * Needs `gh` (REST only) and `unzip`. Review and commit the result.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CI_TEST_TIMINGS_MAX_BYTES,
	CI_TEST_TIMINGS_SOURCE,
	type NativeTestTimings,
	validateNativeTestTimings,
} from "./run-ci-tests";

export const CI_TEST_SHARDS = 4;
const ARTIFACT_PREFIX = "ci-test-results-";
const MAX_COMMAND_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * Merge the shards' timings into one baseline: every shard must be present and
 * the shards must not overlap (each file runs in exactly one shard). Durations are
 * rounded to whole milliseconds; paths are sorted so later refreshes diff cleanly.
 */
export function mergeShardTimings(shards: readonly unknown[]): NativeTestTimings {
	if (shards.length !== CI_TEST_SHARDS)
		throw new Error(`Expected timings from ${CI_TEST_SHARDS} shards, got ${shards.length}`);
	const merged = new Map<string, number>();
	for (const [index, shard] of shards.entries()) {
		const { files } = validateNativeTestTimings(shard);
		const paths = Object.keys(files);
		if (paths.length === 0) throw new Error(`Shard ${index + 1} reported no test files`);
		for (const path of paths) {
			if (merged.has(path)) throw new Error(`Test file ${path} appears in more than one shard`);
			merged.set(path, Math.round(files[path] as number));
		}
	}
	const files: Record<string, number> = {};
	for (const path of [...merged.keys()].sort()) files[path] = merged.get(path) as number;
	const result = validateNativeTestTimings({ version: 1, files });
	if (Buffer.byteLength(formatTimings(result)) > CI_TEST_TIMINGS_MAX_BYTES)
		throw new Error("Merged test timings exceed the size CI accepts");
	return result;
}

export function formatTimings(timings: NativeTestTimings): string {
	return `${JSON.stringify(timings, null, "\t")}\n`;
}

function run(command: string, args: string[]): string {
	const result = spawnSync(command, args, {
		encoding: "utf8",
		maxBuffer: MAX_COMMAND_OUTPUT_BYTES,
		timeout: 120_000,
	});
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr.trim().slice(0, 500)}`);
	return result.stdout;
}

/**
 * The latest successful CI run of a push to this repository's main. Only pushes:
 * `branch=main` alone also matches pull requests from a fork's branch named main.
 */
function latestSuccessfulMainRun(): string {
	const id = run("gh", [
		"api",
		"repos/{owner}/{repo}/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=1",
		"--jq",
		".workflow_runs[0].id",
	]).trim();
	if (!/^\d+$/.test(id)) throw new Error("No successful CI run on main found");
	return id;
}

function shardTimings(runId: string, directory: string): unknown[] {
	const artifacts = JSON.parse(
		run("gh", [
			"api",
			`repos/{owner}/{repo}/actions/runs/${runId}/artifacts?per_page=100`,
			"--jq",
			"[.artifacts[] | {id, name, expired}]",
		]),
	) as { id: number; name: string; expired: boolean }[];
	const shards: unknown[] = [];
	for (let shard = 1; shard <= CI_TEST_SHARDS; shard++) {
		const artifact = artifacts.find((entry) => entry.name === `${ARTIFACT_PREFIX}${shard}`);
		if (!artifact || artifact.expired)
			throw new Error(`Run ${runId} has no ${ARTIFACT_PREFIX}${shard} artifact`);
		const zip = join(directory, `${shard}.zip`);
		const body = spawnSync(
			"gh",
			["api", `repos/{owner}/{repo}/actions/artifacts/${artifact.id}/zip`],
			{ maxBuffer: MAX_COMMAND_OUTPUT_BYTES, timeout: 120_000 },
		);
		if (body.error) throw body.error;
		if (body.status !== 0) throw new Error(`Downloading ${artifact.name} failed`);
		writeFileSync(zip, body.stdout);
		shards.push(JSON.parse(run("unzip", ["-p", zip, "ci-test-timings.json"])));
	}
	return shards;
}

if (import.meta.main) {
	const runFlag = process.argv.indexOf("--run");
	const runId = runFlag === -1 ? latestSuccessfulMainRun() : process.argv[runFlag + 1];
	if (!runId || !/^\d+$/.test(runId)) throw new Error("Usage: --run <numeric run id>");
	const directory = mkdtempSync(join(tmpdir(), "test-timings-"));
	try {
		const timings = mergeShardTimings(shardTimings(runId, directory));
		writeFileSync(CI_TEST_TIMINGS_SOURCE, formatTimings(timings));
		const total = Object.values(timings.files).reduce((sum, ms) => sum + ms, 0);
		console.log(
			`Wrote ${CI_TEST_TIMINGS_SOURCE} from run ${runId}: ${Object.keys(timings.files).length} files, ${Math.round(total / 1000)}s in total`,
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}
