/**
 * The user side of a plugin call: a panel works with the sessions and projects of the person
 * using it, by the same rules as the session pages.
 *
 * Only `user` invocations carry a person. A plugin's own backend calls (`plugin_background`)
 * act for the installation and are governed by its grants.
 */
import { loadNarratorGateForAccess, type NarratorPrincipal } from "./narrator-acl";
import type { HostCallContext } from "./plugin-capability-broker";
import { assertCanDriveTeamCoordinator } from "./teams/coordinator-drive-access";

/**
 * `write` drives the session, so a team coordinator also needs project write; `stop` only ever
 * makes it do less and needs the session's write access alone, as on the session routes.
 */
export type PluginNarratorNeed = "read" | "write" | "stop";

/** The person a call runs for, or `null` when it runs for the plugin itself. */
export function pluginUserPrincipal(
	context: Pick<HostCallContext, "invocation">,
): NarratorPrincipal | null {
	const { invocation } = context;
	if (invocation.kind !== "user") return null;
	return { userId: invocation.userId ?? "", isAdmin: invocation.userRole === "admin" };
}

/** Throw unless this person may do `need` with the session. */
export async function assertPluginUserNarratorAccess(
	narratorId: string,
	principal: NarratorPrincipal,
	need: PluginNarratorNeed,
	signal?: AbortSignal,
): Promise<void> {
	await loadNarratorGateForAccess(narratorId, principal, need === "read" ? "read" : "write", {
		signal,
	});
	if (need === "write") await assertCanDriveTeamCoordinator(narratorId, principal);
}
