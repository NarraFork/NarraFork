import type { GitWorkspaceDenial } from "@shared/git-workspace";
import type { TFunction } from "i18next";
import type { ApiError } from "./api";

/**
 * Read the named Git workspace refusal out of a failed request.
 *
 * The server sends it as `details.denial` on the 403 body. Anything else — proxy prose, an
 * older server, a 403 for some other reason — is not a named refusal and stays undefined, so
 * the caller falls back to the generic wording instead of guessing a cause.
 */
export function gitWorkspaceDenialOf(error: unknown): GitWorkspaceDenial | undefined {
	const details = (error as ApiError | null | undefined)?.data?.details;
	const denial = (details as { denial?: { code?: unknown; rulePath?: unknown } } | undefined)
		?.denial;
	if (denial?.code !== "directory_rule") return undefined;
	return typeof denial.rulePath === "string"
		? { code: "directory_rule", rulePath: denial.rulePath }
		: { code: "directory_rule" };
}

/**
 * The sentence explaining a named refusal, in the reader's language.
 *
 * `t` is the `git` namespace translator, so the wording sits next to every other Git workspace
 * message. The rule path is only shown when the server sent it — it withholds the path from a
 * caller who may not see the working tree, and the message must not invent one.
 */
export function gitWorkspaceDenialMessage(
	t: TFunction,
	denial: GitWorkspaceDenial | undefined,
): string | undefined {
	if (!denial) return undefined;
	return denial.rulePath
		? t("workspace.denial.directory_rule_path", { path: denial.rulePath })
		: t("workspace.denial.directory_rule");
}
