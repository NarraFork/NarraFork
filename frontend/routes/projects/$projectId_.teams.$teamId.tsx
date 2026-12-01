/**
 * The retired team page `/projects/$projectId/teams/$teamId`: a permanent client-side redirect.
 *
 * A team is its coordinator's session page now (the team id is the coordinator's narrator id), its
 * team panels laid out by `?team=open`. Kept so stored links, bookmarks and pasted links keep
 * working. No request and nothing rendered: the session page decides access, archive and
 * existence, and its fallback for a coordinator it cannot read leads back to `project`.
 * `replace`, so Back never returns here to be redirected again.
 */
import { createFileRoute, redirect } from "@tanstack/react-router";
import { teamSessionLocation } from "../../lib/team-session-link";

export const Route = createFileRoute("/projects/$projectId_/teams/$teamId")({
	beforeLoad: ({ params }) => {
		throw redirect({ ...teamSessionLocation(params.teamId, params.projectId), replace: true });
	},
});
