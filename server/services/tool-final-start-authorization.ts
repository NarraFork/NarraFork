import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import { db } from "../db";
import {
	aclGrants,
	narratorProjectLinks,
	narrators,
	narratorToolCalls,
	projects,
	projectTeams,
	users,
} from "../db/schema";
import type { AgentConfig, ToolCallBinding } from "../lib/agent/types";
import {
	measureSerializedCharacters,
	queueContextCharacterRefresh,
} from "../lib/context-characters";
import { withRunDbRetry } from "../lib/db-resilience";
import { getBlockedSkills, getDisabledToolSet } from "../lib/narrator-custom-traits";
import { COMPUTER_USE_TOOL } from "./agent-runtime/policy";
import { loadNarratorForAccess, NARRATOR_ACL_COLUMNS } from "./narrator-acl";

/** Trusted permission-time canonicalization belongs to the exact unstarted receipt.
 *  Never rewrite an approval from the final-start gate itself. */
export async function persistPermissionResolvedInput(
	narratorId: string,
	toolUseId: string,
	binding: ToolCallBinding,
	input: Record<string, unknown>,
): Promise<void> {
	const changed = await withRunDbRetry("persistPermissionResolvedInput", () =>
		db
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
			.returning({ id: narratorToolCalls.id, messageId: narratorToolCalls.messageId })
			.all(),
	);
	if (changed.length !== 1)
		throw new Error(
			"Permission canonicalization cannot change an expired/started execution receipt",
		);
	queueContextCharacterRefresh(narratorId, changed[0].messageId);
}

import { assertOAuthNarratorRuntimeActive } from "./oauth-narrator-runtime-policy";

function actorAuthorizationSnapshot(
	narratorId: string,
	userId: string,
	includeTeamProject: boolean,
) {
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
	// A coordinator's project may not be the primary project inferred from its cwd.
	const teamProjectId = includeTeamProject
		? db
				.select({ projectId: projectTeams.projectId })
				.from(projectTeams)
				.where(eq(projectTeams.narratorId, narratorId))
				.get()?.projectId
		: undefined;
	if (teamProjectId && !projectIds.includes(teamProjectId)) projectIds.push(teamProjectId);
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
	// Two narrators and at most three projects plus global, two principals and
	// three capabilities are bounded by the ACL unique indexes.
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
		revision: JSON.stringify({ user, rows, teamProjectId, projectRows, grants }),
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
		const [
			{ recheckFinalToolExecutionPermission, worktreeDeletion },
			{ resolveNarratorCapabilities, resolveNarratorRuntimePolicyNow },
		] = await Promise.all([import("./narrator-permission"), import("./trait-layer-service")]);
		const removal = !!worktreeDeletion(context.toolUse.name, context.effectiveInput);
		const actorBefore = actorId
			? actorAuthorizationSnapshot(config.narratorId, actorId, removal)
			: undefined;
		if (
			(context.toolUse.name === "ModelRouting" || context.toolUse.name === COMPUTER_USE_TOOL) &&
			!actorBefore?.isAdmin
		)
			throw new Error(`${context.toolUse.name} is restricted to administrators.`);
		if (actorId && actorBefore) {
			const principal = { userId: actorId, isAdmin: actorBefore.isAdmin };
			await loadNarratorForAccess(config.narratorId, principal, "write");
			if (removal) {
				const { assertCanDriveTeamCoordinator } = await import("./teams/coordinator-drive-access");
				await assertCanDriveTeamCoordinator(config.narratorId, principal);
			}
		}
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
			approvedPermission: context.approvedPermission,
			executionBackend: context.executionBackend,
			executionTarget: context.executionTarget,
			executionIdentity: context.executionIdentity,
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
			actorAuthorizationSnapshot(config.narratorId, actorId, removal).revision !==
				actorBefore.revision
		)
			throw new Error("Actor ACL changed during final policy preparation");
		const ceiling = JSON.stringify(runtimePolicy);
		return {
			worktreeRemovalAuthorization: policyFence.worktreeRemovalAuthorization,
			genUiPreviewOnly: policyFence.genUiPreviewOnly,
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
					actorAuthorizationSnapshot(config.narratorId, actorId, removal).revision !==
						actorBefore.revision
				)
					throw new Error("Actor ACL changed before the tool body started");
			},
		};
	};
}
