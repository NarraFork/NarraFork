/**
 * What a fork of a subagent takes, and from whom.
 *
 * A fork is an independent primary session. A subagent holds only half of what that needs:
 *
 * - the conversation, its model and the directory it works in are the subagent's own;
 * - who may open it, its rules, project, custom prompt and capability ceiling belong to the
 *   main session. The subagent only has frozen placeholders (its audiences) or the limits of
 *   its delegation (its template's prompt, tools and nesting depth), which describe the errand,
 *   not the session a person carries on with.
 *
 * The two are merged into one record here, so the ordinary fork path runs unchanged on it.
 */

import { FOLLOW_PARENT_MODEL } from "@shared/model-inheritance";
import { removeTrait } from "../lib/narrator-utils";
import { ownTurnPlacementOf } from "../lib/runtime-source";
import { FOLLOW_DEFAULT_MODEL } from "../lib/settings";
import { isRuntimeToolAllowed } from "./agent-runtime/policy";
import { executionPolicyRepository } from "./execution-policy/repository";
import type { NarratorRecord } from "./narrator-context-blobs";
import { resolveNarratorProjectId } from "./narrator-project";
import { resolveSubagentModelForRun, subagentRunReasoningEffort } from "./subagent-model";
import { resolveNarratorRuntimePolicy } from "./trait-layer-service";

export interface ForkOrigin {
	/** The source as the fork inherits it: a subagent's conversation under its main session's terms. */
	settings: NarratorRecord;
	/** The session whose access decisions and access rows the fork takes. */
	access: NarratorRecord;
	/** Effective gates compared before a subagent fork; the index can change without a row edit. */
	projects: { sourceProject: string | null; mainProject: string | null } | null;
	/** Sessions whose permission rules apply to the source, `access` first. */
	ruleSourceIds: string[];
}

export async function subagentForkOrigin(
	source: NarratorRecord,
	main: NarratorRecord,
): Promise<ForkOrigin> {
	const [policy, rules, sourceProject, mainProject] = await Promise.all([
		resolveNarratorRuntimePolicy(source.id),
		executionPolicyRepository.load(source.id),
		resolveNarratorProjectId(source),
		resolveNarratorProjectId(main),
	]);
	// A following subagent stores neither model nor effort; a primary has nobody to follow.
	const followed =
		source.model === FOLLOW_PARENT_MODEL
			? await resolveSubagentModelForRun(source, source.ownerUserId)
			: null;
	// The fork is judged on its own columns. In another project, "project" would mean that
	// project's members, and a named share would no longer sit behind the main session's project.
	const sameProject = sourceProject === mainProject;
	const chain = rules.inheritedNarratorIds ?? [source.id];
	const delegates = chain.includes(main.id) ? chain.slice(0, chain.indexOf(main.id)) : chain;
	const [placement] = [ownTurnPlacementOf(source)].flat();
	return {
		settings: {
			...source,
			ownerUserId: main.ownerUserId,
			visibility: !sameProject && main.visibility === "project" ? "private" : main.visibility,
			// Even public writes require access to the main project; public reads do not.
			writeAudience:
				sameProject || (mainProject === null && main.writeAudience === "public")
					? main.writeAudience
					: "owner",
			contextProjectId: source.contextProjectId ?? (sameProject ? main.contextProjectId : null),
			aclRootNarratorId: main.aclRootNarratorId,
			oauthPolicySnapshotJson: main.oauthPolicySnapshotJson,
			isAskInPassing: main.isAskInPassing,
			// Whether the main session is planning right now says nothing about this conversation;
			// a subagent created while it was already runs read-only.
			traits: removeTrait(main.traits, "plan"),
			enabledTools: main.enabledTools,
			systemPrompt: main.systemPrompt,
			policySourceNarratorId: main.policySourceNarratorId,
			runtimeRegistrationJson: {
				version: 1,
				...(main.runtimeRegistrationJson?.modelPool && {
					modelPool: main.runtimeRegistrationJson.modelPool,
				}),
				// Its opening message is stored under the call that sent it out. The mount makes that
				// row the fork's own turn too (`isTopLevelMessage`); it grants nothing.
				...(placement && { historyPlacement: { toolUseId: placement } }),
			},
			model: followed ? followed.modelRef : (source.model ?? FOLLOW_DEFAULT_MODEL),
			reasoningEffort: followed
				? (subagentRunReasoningEffort(followed, source.reasoningEffort) ?? null)
				: source.reasoningEffort,
			// The template's read-only ceiling stays behind, so writing without being asked must
			// not start by itself in a session forked from one that could not write at all.
			permissionMode:
				!isRuntimeToolAllowed(policy, "Write") &&
				(source.permissionMode === "bypassPermissions" || source.permissionMode === "acceptEdits")
					? "default"
					: source.permissionMode,
		},
		access: main,
		projects: { sourceProject, mainProject },
		ruleSourceIds: [main.id, ...delegates],
	};
}
