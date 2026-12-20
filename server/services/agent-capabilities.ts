import { isDeepStrictEqual } from "node:util";
import {
	AGENT_CAPABILITY_KEYS,
	type AgentCapabilityChanges,
	type AgentCapabilityPatch,
	type AgentCapabilityView,
} from "@shared/agent-capabilities";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "../db";
import { narrators } from "../db/schema";
import { narratorTraitsLock } from "../lib/async-mutex";
import { withDbRetry } from "../lib/db-resilience";
import { ForbiddenError, ValidationError } from "../lib/errors";
import { buildCustomTraitsResponse, getDisabledToolSet } from "../lib/narrator-custom-traits";
import { redactInternalTraits } from "../lib/narrator-utils";
import { parseRuntimePolicyTraits, replaceRuntimePolicyAt } from "../lib/runtime-policy-trait";
import { controllerOf, policySourceIdOf } from "../lib/runtime-source";
import { broadcastToNarrator } from "../websocket/narrator-ws";
import { resolveAgentLifecycleTarget } from "./agent-communication";
import {
	BUILTIN_DELEGATION_TEMPLATES,
	compileDelegationPolicy,
	DELEGATION_OPTIONAL_TOOLS,
	delegationSettings,
	editDelegationPolicy,
	isRuntimeToolAllowed,
	withDelegationDepth,
} from "./agent-runtime/policy";
import { canonicalTemplateName } from "./custom-subagent-service";
import { delegationDepthOf } from "./delegation-depth";
import { authorizeAgentControl } from "./narrator-control";
import { narratorService } from "./narrator-service";
import { withNarratorWorkAdmission } from "./narrator-session-state";
import { assertNarratorSurfaceObservation } from "./narrator-surface-reads";
import {
	resolveNarratorCapabilities,
	resolveNarratorRuntimePolicyNow,
} from "./trait-layer-service";

const agentColumns = {
	type: true,
	parentNarratorId: true,
	traits: true,
	subagentType: true,
	taskBackend: true,
	permissionMode: true,
	policySourceNarratorId: true,
	runtimeRegistrationJson: true,
	cwd: true,
	defaultDeviceId: true,
	workspaceContext: true,
} as const;
const readAgent = (id: string) => narratorService.getColumns(id, agentColumns);
/** A template is an initial setting, not authority to replace an arbitrary policy on the row. */
function delegationOf(row: Awaited<ReturnType<typeof readAgent>>) {
	if (row.type !== "subagent" || !row.parentNarratorId) {
		throw new ValidationError("Only a delegated agent has editable capabilities.");
	}
	const policies = parseRuntimePolicyTraits(row.traits);
	const index = policies.findIndex((p) => p.agent);
	if (index >= 0) return { index, policy: policies[index] };
	// Old sessions have no editor metadata. Adopt only an exact, stamped built-in preset.
	// Keep unidentified/custom or extra ceilings intact and layer restrictions on top.
	const template = canonicalTemplateName(row.subagentType ?? "general");
	const outlineSession = row.taskBackend === "outline";
	const original = policies[0];
	if (
		original?.delegationDepth &&
		BUILTIN_DELEGATION_TEMPLATES.has(template) &&
		isDeepStrictEqual(
			original,
			withDelegationDepth(
				compileDelegationPolicy({ template, outlineSession }),
				original.delegationDepth,
			),
		)
	) {
		return { index: 0, policy: original };
	}
	return {
		index: policies.length,
		policy: compileDelegationPolicy({ template, outlineSession, inheritCapabilities: true }),
	};
}

export async function getAgentCapabilities(
	id: string,
	userId: string | null,
): Promise<AgentCapabilityView> {
	const row = await readAgent(id);
	const own = delegationOf(row);
	const { policy, traits } = await resolveNarratorCapabilities(id, userId);
	const disabled = getDisabledToolSet(traits.traits);
	const available = (name: string) => !disabled.has(name) && isRuntimeToolAllowed(policy, name);
	const readOnly = row.permissionMode === "readOnly" || policy.tools.readOnly;
	return {
		...delegationSettings(own.policy),
		readOnly,
		effective: {
			write: !readOnly && (available("Write") || available("Edit")),
			terminal: !readOnly && available("Terminal"),
			browser: available("Browser"),
			delegate: available("Agent"),
		},
	};
}

/** Human callers have passed the narrator write gate. Agent callers additionally require steer. */
export async function updateAgentCapabilities(
	id: string,
	userId: string | null,
	patch: AgentCapabilityPatch,
	callerNarratorId?: string,
): Promise<AgentCapabilityView> {
	return narratorTraitsLock.acquire(id, async () => {
		const row =
			callerNarratorId !== undefined
				? await authorizeAgentControl({
						callerNarratorId,
						targetNarratorId: id,
						action: "steer",
						userId,
					})
				: await readAgent(id);
		const own = delegationOf(row);
		const settings = delegationSettings(own.policy);
		if (callerNarratorId !== undefined) {
			if (
				row.parentNarratorId !== callerNarratorId ||
				policySourceIdOf(row) !== callerNarratorId ||
				id === callerNarratorId
			)
				throw new ForbiddenError("Only the direct delegator may change agent capabilities.");
			if (patch.locks) throw new ForbiddenError("Only a person may change capability locks.");
			const locked = settings.locked.find((key) => patch.capabilities?.[key] !== undefined);
			if (locked) throw new ForbiddenError(`The user has locked the ${locked} capability.`);
		}
		const depth = Math.max(own.policy.delegationDepth ?? 0, await delegationDepthOf(id));
		const next = withDelegationDepth(editDelegationPolicy(own.policy, patch), depth);
		const traits = replaceRuntimePolicyAt(row.traits, own.index, next);
		const { reprocessAllPendingPermissions, updateActiveLoadedTools } = await import(
			"./narrator-session"
		);
		const enabled = await withDbRetry(async () =>
			db.transaction(
				(tx) => {
					const current = tx.query.narrators
						.findFirst({
							columns: { ...agentColumns, id: true, enabledTools: true },
							where: and(eq(narrators.id, id), isNull(narrators.deletedAt)),
						})
						.sync();
					if (!current) throw new ValidationError("Agent no longer exists.");
					assertNarratorSurfaceObservation(row, current, [
						"traits",
						"type",
						"subagentType",
						"taskBackend",
						"permissionMode",
						"parentNarratorId",
						"policySourceNarratorId",
						"cwd",
						"defaultDeviceId",
						"workspaceContext",
					]);
					if (callerNarratorId !== undefined) {
						const grant = controllerOf(current);
						const parent = resolveNarratorRuntimePolicyNow(callerNarratorId, userId, tx);
						if (
							grant?.narratorId !== callerNarratorId ||
							!grant.actions.includes("steer") ||
							!isRuntimeToolAllowed(parent, "Agent")
						)
							throw new ForbiddenError("The delegator no longer controls this agent.");
						// A read-only directory admission is not permission to enable writes there later.
						if (
							settings.capabilities.write === "deny" &&
							patch.capabilities?.write &&
							patch.capabilities.write !== "deny"
						) {
							const source = tx
								.select({
									cwd: narrators.cwd,
									defaultDeviceId: narrators.defaultDeviceId,
									workspaceContext: narrators.workspaceContext,
								})
								.from(narrators)
								.where(eq(narrators.id, callerNarratorId))
								.get();
							if (
								!source ||
								source.cwd !== current.cwd ||
								source.defaultDeviceId !== current.defaultDeviceId ||
								!isDeepStrictEqual(source.workspaceContext, current.workspaceContext)
							)
								throw new ForbiddenError(
									"Only a person can enable writes in a different workspace.",
								);
						}
					}
					tx.update(narrators)
						.set({ traits, updatedAt: new Date().toISOString() })
						.where(eq(narrators.id, id))
						.run();
					const policy = resolveNarratorRuntimePolicyNow(id, userId, tx);
					const enabled = DELEGATION_OPTIONAL_TOOLS.filter((name) =>
						isRuntimeToolAllowed(policy, name),
					);
					const rest = (current.enabledTools ?? []).filter(
						(name) => !DELEGATION_OPTIONAL_TOOLS.some((tool) => tool === name),
					);
					const tools = [...rest, ...enabled];
					if (!isDeepStrictEqual(current.enabledTools ?? [], tools))
						tx.update(narrators)
							.set({ enabledTools: tools.length ? tools : null })
							.where(eq(narrators.id, id))
							.run();
					return enabled;
				},
				{ behavior: "immediate" },
			),
		);
		for (const name of DELEGATION_OPTIONAL_TOOLS)
			updateActiveLoadedTools(id, [name], enabled.includes(name));
		if (AGENT_CAPABILITY_KEYS.some((key) => patch.capabilities?.[key] === "deny"))
			reprocessAllPendingPermissions(id);
		broadcastToNarrator(id, {
			type: "custom_traits_changed",
			narratorId: id,
			traits: redactInternalTraits(traits),
			customTraits: buildCustomTraitsResponse(traits),
		});
		return getAgentCapabilities(id, userId);
	});
}

export async function updateChildCapabilities(input: {
	callerNarratorId: string;
	userId: string | null;
	target: string;
	capabilities: AgentCapabilityChanges;
}) {
	const { callerNarratorId, target, capabilities, userId } = input;
	const id = await resolveAgentLifecycleTarget(callerNarratorId, target, "update");
	return withNarratorWorkAdmission(id, async () => ({
		id,
		...(await updateAgentCapabilities(id, userId, { capabilities }, callerNarratorId)),
	}));
}
