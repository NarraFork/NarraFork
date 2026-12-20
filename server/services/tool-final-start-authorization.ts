import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import { db } from "../db";
import {
	aclGrants,
	narratorProjectLinks,
	narrators,
	narratorToolCalls,
	projects,
	users,
} from "../db/schema";
import type { AgentConfig, ToolCallBinding } from "../lib/agent/types";
import {
	measureSerializedCharacters,
	queueContextCharacterRefresh,
} from "../lib/context-characters";
import { getBlockedSkills, getDisabledToolSet } from "../lib/narrator-custom-traits";
import { loadNarratorForAccess, NARRATOR_ACL_COLUMNS } from "./narrator-acl";

/** Trusted permission-time canonicalization belongs to the exact unstarted receipt.
 *  Never rewrite an approval from the final-start gate itself. */
export async function persistPermissionResolvedInput(
	narratorId: string,
	toolUseId: string,
	binding: ToolCallBinding,
	input: Record<string, unknown>,
): Promise<void> {
	const changed = await db
		.update(narratorToolCalls)
		.set({ inputJson: input, inputChars: measureSerializedCharacters(input) })
		.where(
			and(
				eq(narratorToolCalls.id, binding.toolCallId),
				eq(narratorToolCalls.narratorId, narratorId),
				eq(narratorToolCalls.toolUseId, toolUseId),
				eq(narratorToolCalls.executionAttempt, binding.attempt),
				isNull(narratorToolCalls.executionStartedAt),
				inArray(narratorToolCalls.status, ["initializing", "pending", "running"]),
			),
		)
		.returning({ id: narratorToolCalls.id, messageId: narratorToolCalls.messageId });
	if (changed.length !== 1)
		throw new Error(
			"Permission canonicalization cannot change an expired/started execution receipt",
		);
	queueContextCharacterRefresh(narratorId, changed[0].messageId);
}

import { assertOAuthNarratorRuntimeActive } from "./oauth-narrator-runtime-policy";

function actorAuthorizationSnapshot(narratorId: string, userId: string) {
	const user = db
		.select({ id: users.id, role: users.role })
		.from(users)
		.where(eq(users.id, userId))
		.get();
	if (!user) throw new Error("Final authorization actor no longer exists");
	const row = db.query.narrators
		.findFirst({ where: eq(narrators.id, narratorId), columns: NARRATOR_ACL_COLUMNS })
		.sync();
	if (!row) throw new Error("Final authorization narrator no longer exists");
	const judged =
		row.aclRootNarratorId && row.aclRootNarratorId !== row.id
			? db.query.narrators
					.findFirst({
						where: eq(narrators.id, row.aclRootNarratorId),
						columns: NARRATOR_ACL_COLUMNS,
					})
					.sync()
			: row;
	if (!judged) throw new Error("Final authorization ACL root no longer exists");
	const rows = row.id === judged.id ? [row] : [row, judged];
	// Same rule as `resolveNarratorProjectId`, read synchronously: the explicit project,
	// else the primary link of the project index.
	const projectIdOf = (entry: (typeof rows)[number]): string | null =>
		entry.contextProjectId ??
		db
			.select({ projectId: narratorProjectLinks.projectId })
			.from(narratorProjectLinks)
			.where(
				and(
					eq(narratorProjectLinks.narratorId, entry.id),
					eq(narratorProjectLinks.role, "primary"),
				),
			)
			.get()?.projectId ??
		null;
	const projectIds = [
		...new Set(
			rows.flatMap((entry) => {
				const projectId = projectIdOf(entry);
				return projectId ? [projectId] : [];
			}),
		),
	];
	const projectRows = projectIds.length
		? db
				.select({
					id: projects.id,
					ownerUserId: projects.ownerUserId,
					visibility: projects.visibility,
				})
				.from(projects)
				.where(inArray(projects.id, projectIds))
				.orderBy(asc(projects.id))
				.limit(3)
				.all()
		: [];
	// Two narrator/project scopes plus global, two principals and three
	// capabilities are bounded by the ACL unique indexes (at most 42 rows).
	const grants = db
		.select({
			id: aclGrants.id,
			scopeType: aclGrants.scopeType,
			scopeId: aclGrants.scopeId,
			principalType: aclGrants.principalType,
			principalId: aclGrants.principalId,
			capability: aclGrants.capability,
		})
		.from(aclGrants)
		.where(
			and(
				isNull(aclGrants.domainKind),
				or(
					and(eq(aclGrants.principalType, "user"), eq(aclGrants.principalId, userId)),
					and(eq(aclGrants.principalType, "role"), eq(aclGrants.principalId, user.role)),
				),
				or(
					eq(aclGrants.scopeType, "global"),
					and(
						eq(aclGrants.scopeType, "narrator"),
						inArray(
							aclGrants.scopeId,
							rows.map((entry) => entry.id),
						),
					),
					projectIds.length
						? and(eq(aclGrants.scopeType, "project"), inArray(aclGrants.scopeId, projectIds))
						: undefined,
				),
			),
		)
		.orderBy(asc(aclGrants.id))
		.limit(65)
		.all();
	if (grants.length > 64)
		throw new Error("Final ACL authorization scope exceeds its bounded budget");
	return {
		isAdmin: user.role === "admin",
		revision: JSON.stringify({ user, rows, projectRows, grants }),
	};
}

/**
 * One real final-start gate shared by every runtime and persisted recovery runner. The
 * capability ceiling is re-resolved here, for this narrator and actor, so an approval or
 * tool history from before a source tightened cannot start a now-excluded tool.
 */
export function buildFinalToolStartAuthorization(
	config: Pick<AgentConfig, "narratorId" | "cwd" | "signal" | "userId">,
): NonNullable<AgentConfig["onToolExecutionFinalAuthorization"]> {
	return async (context) => {
		config.signal.throwIfAborted();
		if (!context.binding)
			throw new Error("Final policy authorization requires a durable execution binding");
		const runtime = await assertOAuthNarratorRuntimeActive(config.narratorId, config.userId);
		if (runtime && !runtime.allowedTools.has(context.toolUse.name))
			throw new Error("OAuth tool capability was revoked");
		const actorId = config.userId ?? runtime?.userId;
		const actorBefore = actorId
			? actorAuthorizationSnapshot(config.narratorId, actorId)
			: undefined;
		if (actorId && actorBefore)
			await loadNarratorForAccess(
				config.narratorId,
				{ userId: actorId, isAdmin: actorBefore.isAdmin },
				"write",
			);
		const [
			{ recheckFinalToolExecutionPermission },
			{ resolveNarratorCapabilities, resolveNarratorRuntimePolicyNow },
		] = await Promise.all([import("./narrator-permission"), import("./trait-layer-service")]);
		const { policy: runtimePolicy, traits } = await resolveNarratorCapabilities(
			config.narratorId,
			actorId ?? null,
		);
		if (getDisabledToolSet(traits.traits).has(context.toolUse.name))
			throw new Error(`Tool disabled by the current effective traits: ${context.toolUse.name}`);
		if (context.toolUse.name === "Skill") {
			const blocked = getBlockedSkills(traits.traits);
			const requested = context.effectiveInput.skill ?? context.effectiveInput.name;
			if (blocked.all || (typeof requested === "string" && blocked.names.has(requested)))
				throw new Error("Skill blocked by the current effective traits");
		}
		const policyFence = await recheckFinalToolExecutionPermission({
			narratorId: config.narratorId,
			toolName: context.toolUse.name,
			input: context.effectiveInput,
			toolUseId: context.toolUse.toolUseId,
			binding: context.binding,
			executionBackend: context.executionBackend,
			executionTarget: context.executionTarget,
			executionPlan: context.executionPlan,
			cwd: context.executionTarget?.cwd ?? config.cwd,
			runtimeConstraint: runtime
				? {
						permissionMode: runtime.permissionMode,
						allowKnowledgeWrite: runtime.allowKnowledgeWrite,
						dangerReflectionPrompt: runtime.dangerReflectionPrompt,
						useRobotDiagnosticPreset: runtime.useRobotDiagnosticPreset,
						deviceAccess: runtime.policy.deviceAccess,
						oauthClientId: runtime.clientId,
						grantId: runtime.grantId,
					}
				: undefined,
			runtimePolicy,
			actingUserId: actorId ?? null,
			signal: config.signal,
		});
		const runtimeAfter = await assertOAuthNarratorRuntimeActive(config.narratorId, config.userId);
		const runtimeSignature = (value: typeof runtime) =>
			JSON.stringify(value ? { ...value, allowedTools: [...value.allowedTools].sort() } : null);
		if (runtimeSignature(runtimeAfter) !== runtimeSignature(runtime))
			throw new Error("OAuth authorization changed during final policy preparation");
		if (
			actorId &&
			actorBefore &&
			actorAuthorizationSnapshot(config.narratorId, actorId).revision !== actorBefore.revision
		)
			throw new Error("Actor ACL changed during final policy preparation");
		const ceiling = JSON.stringify(runtimePolicy);
		return {
			runtimePolicy,
			assertStillCurrent() {
				config.signal.throwIfAborted();
				policyFence.assertStillCurrent();
				// The permission fence captures this narrator's row, not the whole source chain.
				// A delegator may narrow it during Worker reads or in a tool_executing observer.
				const current = resolveNarratorRuntimePolicyNow(config.narratorId, actorId ?? null, db);
				if (JSON.stringify(current) !== ceiling)
					throw new Error("Runtime capability ceiling changed before the tool body started");
				if (
					actorId &&
					actorBefore &&
					actorAuthorizationSnapshot(config.narratorId, actorId).revision !== actorBefore.revision
				)
					throw new Error("Actor ACL changed before the tool body started");
			},
		};
	};
}
