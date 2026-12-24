import { AppError, catalogError, ValidationError } from "../errors";
import { generateId } from "../id";
import { routingGrantChangeSchema, routingGrantsSchema } from "../validators/model-routing";
import { saveSettings, settings } from "./index";
import { settingsUpdateLock } from "./write-lock";

/** An opt-in, not an admin check. Each enable gets a fresh id so an old authorized
 * request cannot outlive a revoke followed by a second enable. */
export function modelRoutingGrantId(userId: string | null | undefined): string | undefined {
	if (!userId) return;
	return settings.agent.modelRoutingGrants?.find((g) => g.userId === userId)?.grantId;
}
export function hasModelRoutingGrant(userId: string | null | undefined): boolean {
	return !!modelRoutingGrantId(userId);
}

/** The authenticated admin is the only target. No subject is accepted in the body. */
export async function changeModelRoutingGrant(
	userId: string,
	input: unknown,
	signal?: AbortSignal,
) {
	const change = routingGrantChangeSchema.safeParse(input);
	if (!change.success || !userId)
		throw new ValidationError(
			"Expected enabled and expected booleans for your own model routing grant.",
		);
	const { enabled, expected } = change.data;
	return settingsUpdateLock.acquire("settings", async () => {
		// An authentication check at route entry can predate time spent waiting for a settings write.
		signal?.throwIfAborted();
		const { authSessionStore } = await import("../../services/auth/store");
		const actor = await authSessionStore.findSessionState(userId);
		signal?.throwIfAborted();
		if (actor?.role !== "admin") throw catalogError("ADMIN_REQUIRED");
		const previous = hasModelRoutingGrant(userId);
		if (previous !== expected)
			throw new AppError(
				"Model routing permission has changed. Reload it before saving.",
				409,
				"ROUTING_GRANT_CONFLICT",
			);
		if (enabled === previous) return { enabled };
		const grants = (settings.agent.modelRoutingGrants ?? []).filter((g) => g.userId !== userId);
		if (enabled) grants.push({ userId, grantId: generateId() });
		if (!routingGrantsSchema.safeParse(grants).success)
			throw new ValidationError("Cannot add another model routing grant.");
		const next = structuredClone(settings);
		if (grants.length) next.agent.modelRoutingGrants = grants;
		else delete next.agent.modelRoutingGrants;
		saveSettings(next);
		return { enabled };
	});
}
