import type { CompiledExecutionPolicy } from "./execution-policy/compiler";
import type { ExecutionTargetContext } from "./execution-policy/types";

/** A whole-tree operation cannot skip forbidden descendants or widen a subtree grant. */
export function gitPathPolicyAllows(
	policy: CompiledExecutionPolicy,
	context: ExecutionTargetContext,
	root: string,
	need: "read" | "write",
): boolean {
	return gitPathPolicyDecision(policy, context, root, need) === "allow";
}

/** Only a single-worktree retirement may distinguish a subtree grant from a hard denial. */
export function gitPathPolicyDecision(
	policy: CompiledExecutionPolicy,
	context: ExecutionTargetContext,
	root: string,
	need: "read" | "write",
): "allow" | "deny" | "subtree" {
	const paths = context.paths;
	if (
		policy.directoryBlacklist.some(
			(rule) =>
				rule.enabled &&
				(rule.denyLevel === "denyAll" || need === "write") &&
				(paths.contains(root, rule.path) || paths.contains(rule.path, root)),
		)
	)
		return "deny";
	const decision = policy.evaluatePath({ path: root, operation: need });
	if (decision.decision === "deny") return "deny";
	// An explicit narrower grant is not permission to manage its containing repository.
	// Only rules strictly INSIDE root count: a whitelist only ever grants, so an ancestor
	// (or identical) rule with a lower access level — e.g. a readOnly grant on the parent
	// directory holding sibling projects — must not downgrade the narrator's own workspace.
	const scoped = policy.directoryWhitelist.some(
		(rule) => paths.contains(root, rule.path) && !paths.equals(root, rule.path),
	);
	return scoped && decision.decision !== "allow" ? "subtree" : "allow";
}
