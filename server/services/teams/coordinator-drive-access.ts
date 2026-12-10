/**
 * Who may drive a team coordinator.
 *
 * A coordinator merges work into the project's base and moves it with git/gh, so making it run a
 * round on a person's behalf — a message, a queued input, a retry, an edit-and-regenerate, a
 * resume, an answered question, a decided permission request — needs the same project write the
 * server-side merge routes require (`canWriteProject`). A write grant on the coordinator session
 * held by a read-only project member is not enough. Admins and project writers are unaffected;
 * ordinary sessions and team workers are not coordinators and pass untouched. Server-side
 * injections (team status, notifications) never come through here. Stopping it (`interrupt`) and
 * withdrawing one's own queued, unsent input ({@link isOwnQueuedInput}) only ever make it do less,
 * so the callers leave them to the narrator write grant.
 *
 * An agent message to a coordinator wakes it too, so a session outside the team that sends one
 * is held to the same rule through its run identity ({@link assertAgentMayMessageTeamCoordinator}):
 * otherwise a read-only project member could link their own session to the coordinator and have
 * their agent ask it to merge. The team's own sessions (the coordinator's subagents, its workers
 * reporting back) pass.
 *
 * Cheap on purpose, because it sits on the narrator write gate: admins return before any read,
 * and everyone else costs one primary-key probe of `project_teams` joined to its project. Only a
 * coordinator's non-owner caller reads their project grants on top (`acl_grants` by scope).
 * Teams live on SQLite only, so another backend has no coordinators.
 */
import { eq } from "drizzle-orm";
import { activeDatabaseBackend, db } from "../../db";
import { narrators, projects, projectTeams, users } from "../../db/schema";
import { TeamCoordinatorProjectWriteError } from "../../lib/errors";
import { executionPrincipalOf } from "../../lib/runtime-source";
import { canWriteProject, type ProjectPrincipal } from "../project-acl";
import { teamIdOfNarrator } from "./team-membership";

/**
 * The coordinated team's project (ACL columns), `undefined` when this narrator coordinates no
 * team, and `null` when the team's project row is missing (fails closed).
 */
function coordinatorProject(
	narratorId: string,
): { id: string; ownerUserId: string | null; visibility: string } | null | undefined {
	if (activeDatabaseBackend !== "sqlite" || !narratorId) return undefined;
	const row = db
		.select({
			projectId: projects.id,
			ownerUserId: projects.ownerUserId,
			visibility: projects.visibility,
		})
		.from(projectTeams)
		.leftJoin(projects, eq(projects.id, projectTeams.projectId))
		.where(eq(projectTeams.narratorId, narratorId))
		.limit(1)
		.get();
	if (!row) return undefined;
	if (!row.projectId || row.visibility === null) return null;
	return { id: row.projectId, ownerUserId: row.ownerUserId, visibility: row.visibility };
}

/**
 * Whether the principal may make this narrator run a round on their behalf, as far as teams are
 * concerned: always for a narrator that coordinates no team; for a coordinator, only with write
 * on the team's project. The narrator's own ACL is checked separately (and first) by the caller.
 */
export async function canDriveTeamCoordinator(
	narratorId: string,
	principal: ProjectPrincipal,
): Promise<boolean> {
	if (principal.isAdmin) return true;
	const project = coordinatorProject(narratorId);
	if (project === undefined) return true;
	if (project === null) return false;
	return await canWriteProject(project, principal);
}

/** Throw {@link TeamCoordinatorProjectWriteError} (403) unless {@link canDriveTeamCoordinator}. */
export async function assertCanDriveTeamCoordinator(
	narratorId: string,
	principal: ProjectPrincipal,
): Promise<void> {
	if (await canDriveTeamCoordinator(narratorId, principal)) return;
	throw new TeamCoordinatorProjectWriteError();
}

/**
 * Whether `messageId` is input still queued for this narrator that `userId` queued themselves:
 * withdrawing it never makes a coordinator act, so a narrator writer may do it without project
 * write. A message that is gone or whose sender is not recorded is not "own" (stays refused).
 * Called only after {@link canDriveTeamCoordinator} refused, so it costs nothing otherwise; the
 * queue read is bounded (`MAILBOX_LIMITS.userPending`).
 */
export async function isOwnQueuedInput(
	narratorId: string,
	messageId: string,
	userId: string,
): Promise<boolean> {
	if (!userId || !messageId) return false;
	const { getBufferedMessagesAsync } = await import("../narrator-buffer");
	const message = (await getBufferedMessagesAsync(narratorId)).find((m) => m.id === messageId);
	return !!message?.createdBy && message.createdBy === userId;
}

/**
 * Refuse (403 {@link TeamCoordinatorProjectWriteError}) an agent message from `sourceNarratorId`
 * to a team coordinator unless the source belongs to that team or its run identity (the person
 * its turns run as, as the communication ACL reads it) may drive the coordinator. Any other
 * target costs one primary-key probe; only a message to a coordinator from outside its team reads
 * the source and its user (primary keys) and their project grants.
 */
export async function assertAgentMayMessageTeamCoordinator(
	sourceNarratorId: string,
	targetNarratorId: string,
): Promise<void> {
	const project = coordinatorProject(targetNarratorId);
	if (project === undefined) return;
	if (teamIdOfNarrator(sourceNarratorId) === targetNarratorId) return;
	const source = db
		.select({
			ownerUserId: narrators.ownerUserId,
			runtimeRegistrationJson: narrators.runtimeRegistrationJson,
		})
		.from(narrators)
		.where(eq(narrators.id, sourceNarratorId))
		.limit(1)
		.get();
	const userId = source ? executionPrincipalOf(source)?.userId : null;
	const user = userId
		? db
				.select({ id: users.id, role: users.role })
				.from(users)
				.where(eq(users.id, userId))
				.limit(1)
				.get()
		: undefined;
	if (
		user &&
		project &&
		(user.role === "admin" || (await canWriteProject(project, { userId: user.id, isAdmin: false })))
	)
		return;
	throw new TeamCoordinatorProjectWriteError();
}
