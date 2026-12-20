import { formatUnifiedPatch } from "../lib/unified-patch";
import {
	createTextOwnership,
	rebaseTextOwnership,
	TEXT_DIFF_MAX_EDITS,
	TextOwnershipError,
	updateTextOwnership,
} from "./git-changelist-ownership";
import {
	decodeDiff,
	type DiffRequest,
	type DiffResponse,
	encodeDiff,
} from "./git-staging-diff-process";
import { GitStagingKernelError } from "./git-staging-process";

// Pure CPU only. No repository, child Git commands, transactions or locks live here.
const commands = {
	create: createTextOwnership,
	update: updateTextOwnership,
	rebase: rebaseTextOwnership,
	preview(before: string, after: string, basePath: string, path: string, listId: string) {
		const hunks = Bun.diff.hunks(before, after, { context: 3, maxEditLength: TEXT_DIFF_MAX_EDITS });
		if (!hunks)
			throw new GitStagingKernelError(
				"GIT_STAGING_LIMIT",
				"The display diff exceeded its edit budget",
			);
		return formatUnifiedPatch(hunks, basePath, path, "HEAD", listId);
	},
};
export type DiffCommands = typeof commands;

if (!process.send) throw new Error("Git staging diff worker requires private IPC");
process.on("disconnect", () => process.exit(0));
process.on("message", ({ id, command, payload }: DiffRequest) => {
	let response: DiffResponse;
	try {
		if (!Object.hasOwn(commands, command)) throw new Error("Invalid Git staging diff command");
		const args = decodeDiff(payload);
		if (!Array.isArray(args)) throw new Error("Invalid Git staging diff arguments");
		const value = Reflect.apply(commands[command], undefined, args);
		response = { id, payload: encodeDiff(value) };
	} catch (error) {
		const message = (error instanceof Error ? error.message : String(error)).slice(0, 2048);
		response =
			error instanceof TextOwnershipError
				? { id, ownershipCode: error.code, message }
				: {
						id,
						code:
							error instanceof GitStagingKernelError
								? error.code
								: "GIT_STAGING_WORKER_UNAVAILABLE",
						message,
					};
	}
	process.send?.(response);
});
process.send("ready");
