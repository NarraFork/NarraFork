import type { CompiledExecutionPolicy } from "./execution-policy/compiler";
import type { DirectoryBlacklistRule, ExecutionTargetContext } from "./execution-policy/types";

/**
 * Verdict for a whole-tree Git operation.
 *
 * `deny` carries the directory rule that refused when a blacklist rule is responsible, so a
 * caller can tell the user which rule keeps the whole tree unmanageable, and where it is set,
 * instead of only that something refused it.
 */
export type GitPathPolicyVerdict =
	| { decision: "allow" }
	| { decision: "subtree" }
	| { decision: "deny"; rule?: DirectoryBlacklistRule };

/** A whole-tree operation cannot skip forbidden descendants or widen a subtree grant. */
export function gitPathPolicyAllows(
	policy: CompiledExecutionPolicy,
	context: ExecutionTargetContext,
	root: string,
	need: "read" | "write",
): boolean {
	return gitPathPolicyDecision(policy, context, root, need).decision === "allow";
}

/** Only a single-worktree retirement may distinguish a subtree grant from a hard denial. */
export function gitPathPolicyDecision(
	policy: CompiledExecutionPolicy,
	context: ExecutionTargetContext,
	root: string,
	need: "read" | "write",
): GitPathPolicyVerdict {
	const paths = context.paths;
	const blocking = policy.directoryBlacklist.find(
		(rule) =>
			rule.enabled &&
			(rule.denyLevel === "denyAll" || need === "write") &&
			(paths.contains(root, rule.path) || paths.contains(rule.path, root)),
	);
	if (blocking) return { decision: "deny", rule: blocking };
	const decision = policy.evaluatePath({ path: root, operation: need });
	if (decision.decision === "deny") return { decision: "deny" };
	// An explicit narrower grant is not permission to manage its containing repository.
	// Only rules strictly INSIDE root count: a whitelist only ever grants, so an ancestor
	// (or identical) rule with a lower access level — e.g. a readOnly grant on the parent
	// directory holding sibling projects — must not downgrade the narrator's own workspace.
	const scoped = policy.directoryWhitelist.some(
		(rule) => paths.contains(root, rule.path) && !paths.equals(root, rule.path),
	);
	return scoped && decision.decision !== "allow" ? { decision: "subtree" } : { decision: "allow" };
}
