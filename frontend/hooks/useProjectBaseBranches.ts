/**
 * P3a: a new team's base picker reads the project repository's branches
 * (`GET /api/projects/:projectId/teams/branches`) when the dialog has no session to read them
 * through. Kept apart from `useTeams` so the new-session dialog's "start as a team" does not pull
 * the team page's data layer into its bundle.
 */
import {
	BASE_BRANCHES_DEADLINE_MS,
	type BaseBranchesState,
	projectBranchesState,
} from "@frontend/components/teams/team-draft";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "../lib/api";

/** Whether `loading` has lasted longer than `ms` (reset whenever it stops). */
export function useLoadingDeadline(loading: boolean, ms = BASE_BRANCHES_DEADLINE_MS): boolean {
	const [expired, setExpired] = useState(false);
	useEffect(() => {
		setExpired(false);
		if (!loading) return;
		const timer = setTimeout(() => setExpired(true), ms);
		return () => clearTimeout(timer);
	}, [loading, ms]);
	return loading && expired;
}

/** The project's branches as a picker state, plus its default branch once known. */
export function useProjectBaseBranches(projectId: string | null): {
	branches: BaseBranchesState;
	/** The project's default branch: undefined until the listing answered. */
	defaultBranch: string | null | undefined;
} {
	const query = useQuery({
		queryKey: ["teams", "branches", projectId],
		queryFn: ({ signal }) => api.getTeamBaseBranches(projectId as string, signal),
		enabled: !!projectId,
		retry: false,
		staleTime: 10_000,
		gcTime: 60_000,
		refetchOnWindowFocus: false,
		// A picker falls back to a text field; nothing to announce.
		meta: { suppressErrorToast: true },
	});
	const loading = !!projectId && query.isPending && !query.isError;
	const expired = useLoadingDeadline(loading);
	return {
		branches: projectBranchesState({
			enabled: !!projectId,
			data: query.data,
			isError: query.isError,
			expired,
		}),
		defaultBranch: query.data ? query.data.defaultBranch : undefined,
	};
}
