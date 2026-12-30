/**
 * Auxiliary release controller. No implicit publishing: use preview for offline
 * validation; publish is an explicit remote write and --dry-run makes it offline.
 */

import { appendFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
	HELPER_PLATFORMS,
	HELPER_RELEASE_TAG,
	type HelperPlatform,
} from "../shared/helper-distribution";
import { isRemotePeerPlatform } from "../shared/remote-peer";
import {
	ciPublicationDeadlineSignal,
	createPublicationGhRunner,
} from "./lib/ci-publication-runtime";
import { timeReleasePhase } from "./lib/ci-release-io";
import {
	assembleHelperReleaseBundle,
	assertHelperReleaseGate,
	type AuxiliaryPlatform,
	buildHelperReleasePlatform,
	type HelperReleasePlan,
	planHelperRelease,
	publishHelperReleasePlan,
	readHelperReleasePlan,
	restoreHelperReleaseBundle,
	smokeHelperReleasePlatform,
	writeHelperReleasePlan,
} from "./lib/helper-release-control";

const COMMANDS = [
	"preflight",
	"build",
	"smoke",
	"assemble",
	"restore",
	"preview",
	"publish",
	"prepare-bridge",
	"mirror",
	"gate",
] as const;
type HelperControllerCommand = (typeof COMMANDS)[number];
const COMMAND_OPTIONS: Record<HelperControllerCommand, readonly string[]> = {
	preflight: ["root", "plan", "kind", "tag", "source-run-id", "publish", "reuse-executor-0113"],
	build: ["root", "plan", "output", "cache", "platform"],
	smoke: ["root", "plan", "output", "platform"],
	assemble: ["root", "plan", "output", "native"],
	restore: ["root", "plan", "output", "source-run-id"],
	preview: ["root", "plan", "output"],
	publish: ["root", "plan", "output", "dry-run", "source-run-attempt", "bundle-artifact-id"],
	"prepare-bridge": [],
	mirror: [],
	gate: [],
};
function validRunId(value: string): boolean {
	return /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value));
}
export function parseHelperReleaseArguments(args: string[]): {
	command: HelperControllerCommand;
	options: ReadonlyMap<string, string>;
	dryRun: boolean;
} {
	const command = args[0] as HelperControllerCommand;
	if (command === "prepare-bridge" || command === "mirror")
		throw new Error(
			"Legacy bridge publication is retired; use the independent update-server-mirror workflow. Historical seals are diagnostic only.",
		);
	if (!COMMANDS.includes(command))
		throw new Error(
			"Expected preflight|build|smoke|assemble|restore|preview|publish; publish explicitly writes remotely, preview and publish --dry-run validate offline",
		);
	const options = new Map<string, string>();
	for (const argument of args.slice(1)) {
		if (!argument.startsWith("--")) throw new Error("Unexpected positional argument");
		const equals = argument.indexOf("=");
		const name = argument.slice(2, equals === -1 ? undefined : equals);
		if (!COMMAND_OPTIONS[command].includes(name))
			throw new Error(`Unknown option for ${command}: --${name}`);
		if (options.has(name)) throw new Error(`Duplicate option: --${name}`);
		if (name === "dry-run") {
			if (equals !== -1) throw new Error("--dry-run is a flag without a value");
			options.set(name, "true");
			continue;
		}
		if (equals === -1) throw new Error(`Expected --${name}=value`);
		const value = argument.slice(equals + 1);
		if (
			value.length > 4096 ||
			Array.from(value).some(
				(character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
			) ||
			(!value.trim() &&
				!(value === "" && command === "preflight" && ["source-run-id"].includes(name)))
		)
			throw new Error(`Invalid option value: --${name}`);
		options.set(name, value);
	}
	if (command === "preflight") {
		const publish = options.get("publish") ?? "false";
		if (publish !== "true" && publish !== "false") throw new Error("Expected --publish=true|false");
		const kind = options.get("kind");
		const tag = options.get("tag");
		if (kind !== "helpers" && kind !== "executor" && kind !== "remote-peer")
			throw new Error("preflight requires --kind=helpers|executor|remote-peer");
		if (
			!tag ||
			(kind === "helpers"
				? tag !== HELPER_RELEASE_TAG
				: !new RegExp(`^${kind}-v\\d+\\.\\d+\\.\\d+(?:-[A-Za-z0-9._-]+)?$`).test(tag))
		)
			throw new Error("preflight requires a valid fixed --tag");
		const reuse = options.get("reuse-executor-0113") ?? "false";
		if (reuse !== "false" && reuse !== "true")
			throw new Error("Expected --reuse-executor-0113=true|false");
		if (
			reuse === "true" &&
			(kind !== "executor" || tag !== "executor-v0.11.3" || options.get("source-run-id"))
		)
			throw new Error("--reuse-executor-0113 requires executor-v0.11.3 without --source-run-id");
	}
	if (
		(command === "build" || command === "smoke") &&
		!HELPER_PLATFORMS.includes(options.get("platform") as HelperPlatform) &&
		!isRemotePeerPlatform(options.get("platform") ?? "")
	)
		throw new Error(`${command} requires a supported --platform`);
	for (const name of ["source-run-id", "source-run-attempt", "bundle-artifact-id"]) {
		const value = options.get(name);
		if (value !== undefined && value !== "" && !validRunId(value))
			throw new Error(`Invalid --${name}`);
	}
	return { command, options, dryRun: options.has("dry-run") };
}
export function resolveHelperRestoreSource(
	plan: HelperReleasePlan,
	requested?: string,
	environment: NodeJS.ProcessEnv = process.env,
): string {
	if (requested === undefined || requested === plan.sourceRunId) return plan.sourceRunId;
	if (
		plan.sourceRunId !== "" ||
		!validRunId(requested) ||
		requested !== environment.GITHUB_RUN_ID ||
		plan.controlCommit !== environment.GITHUB_SHA ||
		environment.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
		environment.GITHUB_REF !== `refs/heads/${plan.defaultBranch}` ||
		environment.GITHUB_REPOSITORY?.toLowerCase() !== plan.repository.toLowerCase()
	)
		throw new Error("Restore source override cannot change the frozen plan provenance");
	return requested;
}
export async function runHelperReleaseController(args: string[]): Promise<void> {
	const abort = new AbortController();
	const cancel = () => abort.abort(new Error("Helper release cancelled"));
	process.once("SIGINT", cancel);
	process.once("SIGTERM", cancel);
	const signal = ["publish", "restore"].includes(args[0] ?? "")
		? ciPublicationDeadlineSignal(process.env, abort.signal)
		: abort.signal;
	try {
		await timeReleasePhase(
			`auxiliary.${args[0] ?? "unknown"}.total`,
			{},
			() => runHelperReleaseCommand(args, signal),
			signal,
		);
	} finally {
		process.removeListener("SIGINT", cancel);
		process.removeListener("SIGTERM", cancel);
	}
}
async function runHelperReleaseCommand(args: string[], signal: AbortSignal): Promise<void> {
	const parsed = parseHelperReleaseArguments(args);
	const { command } = parsed;
	const option = (name: string, fallback = "") => parsed.options.get(name) ?? fallback;
	const root = resolve(option("root", "."));
	const planPath = resolve(root, option("plan", ".helper-release/control/plan.json"));
	const output = resolve(root, option("output", ".helper-release/bundle"));
	if (command === "gate") {
		assertHelperReleaseGate(
			process.env,
			process.env.REUSE_EXECUTOR_0113 === "true"
				? await readHelperReleasePlan(planPath)
				: undefined,
		);
		return;
	}
	if (command === "preflight") {
		await writeHelperReleasePlan(
			planPath,
			await planHelperRelease(root, option("kind"), option("tag"), option("source-run-id"), {
				publish: option("publish", "false") === "true",
				reuseExecutor0113: option("reuse-executor-0113") === "true",
				signal,
			}),
		);
		return;
	}
	const plan = await readHelperReleasePlan(planPath);
	if (command === "build" || command === "smoke") {
		const platform = option("platform") as AuxiliaryPlatform;
		if (command === "build")
			await buildHelperReleasePlatform(
				root,
				plan,
				platform,
				resolve(root, option("cache", ".helper-release/cache")),
				output,
				signal,
			);
		else await smokeHelperReleasePlatform(plan, platform, output, signal);
	} else if (command === "assemble") {
		await assembleHelperReleaseBundle(
			root,
			plan,
			resolve(root, option("native", ".helper-release/native")),
			output,
		);
	} else if (command === "restore") {
		const restored = await restoreHelperReleaseBundle(
			root,
			{
				...plan,
				sourceRunId: resolveHelperRestoreSource(plan, parsed.options.get("source-run-id")),
			},
			output,
			{ signal, run: createPublicationGhRunner(signal) },
		);
		if (process.env.GITHUB_OUTPUT)
			await appendFile(
				process.env.GITHUB_OUTPUT,
				`source-run-attempt=${restored.sourceRunAttempt}\nbundle-artifact-id=${restored.artifactId}\n`,
			);
	} else if (command === "preview" || command === "publish") {
		await publishHelperReleasePlan(plan, output, command === "preview" || parsed.dryRun, {
			run: createPublicationGhRunner(signal),
			sourceRunAttempt: option("source-run-attempt"),
			bundleArtifactId: option("bundle-artifact-id"),
			signal,
		});
	} else throw new Error("Expected preflight|build|smoke|assemble|restore|preview|publish");
}
if (import.meta.main) await runHelperReleaseController(process.argv.slice(2));
