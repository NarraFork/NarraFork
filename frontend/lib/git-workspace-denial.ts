import type { GitWorkspaceDenial } from "@shared/git-workspace";
import type { TFunction } from "i18next";
import type { ApiError } from "./api";

const SOURCES = ["narrator", "parent", "project", "global"] as const;
const text = (value: unknown) => (typeof value === "string" ? value : undefined);

/** Read a denial off the wire; an unknown code is not a refusal this client can explain. */
export function readGitWorkspaceDenial(value: unknown): GitWorkspaceDenial | undefined {
	const denial = value as Partial<Record<keyof GitWorkspaceDenial, unknown>> | null | undefined;
	if (denial?.code !== "directory_rule") return undefined;
	const rulePath = text(denial.rulePath);
	const source = SOURCES.find((candidate) => candidate === denial.source);
	const projectId = text(denial.projectId);
	return {
		code: "directory_rule",
		...(rulePath ? { rulePath } : {}),
		...(source ? { source } : {}),
		...(projectId ? { projectId } : {}),
	};
}

/**
 * Read the named Git workspace refusal out of a failed request.
 *
 * The server sends it as `details.denial` on the 403 body. Anything else — proxy prose, an
 * older server, a 403 for some other reason — is not a named refusal and stays undefined, so
 * the caller falls back to the generic wording instead of guessing a cause.
 */
export function gitWorkspaceDenialOf(error: unknown): GitWorkspaceDenial | undefined {
	const details = (error as ApiError | null | undefined)?.data?.details;
	return readGitWorkspaceDenial((details as { denial?: unknown } | undefined)?.denial);
}

/**
 * The sentence explaining a named refusal and where to lift it, in the reader's language.
 *
 * `t` is the `git` namespace translator, so the wording sits next to every other Git workspace
 * message. The rule path and its source are only used when the server sent them — it withholds
 * them from a caller who may not see the working tree, and the message must not invent one.
 */
export function gitWorkspaceDenialMessage(
	t: TFunction,
	denial: GitWorkspaceDenial | undefined,
): string | undefined {
	if (!denial) return undefined;
	const fix = t(`workspace.denial.fix.${denial.source ?? "unknown"}`);
	return denial.rulePath
		? t("workspace.denial.directory_rule_path", { path: denial.rulePath, fix })
		: t("workspace.denial.directory_rule", { fix });
}
