/**
 * P3a: a base picker for a dialog that has a session (the coordinator of a team, or the session
 * being upgraded): that session's git workspace and its branch listing (`useGitBranches`), as a
 * picker state. Not readable, failed or too slow: the picker falls back to a text field.
 */
import {
	type BaseBranchesState,
	narratorBranchesState,
} from "@frontend/components/teams/team-draft";
import { REMOTE_BUILD } from "@frontend/lib/build-target";
import { useMemo } from "react";
import { gitWorkspaceTarget, useGitBranches, useGitWorkspace } from "./useGit";
import { useLoadingDeadline } from "./useProjectBaseBranches";

export function useNarratorBaseBranches(narratorId: string | null): BaseBranchesState {
	const workspace = useGitWorkspace(narratorId);
	const target = useMemo(
		() =>
			narratorId && !workspace.isError ? gitWorkspaceTarget(narratorId, workspace.data) : null,
		[narratorId, workspace.data, workspace.isError],
	);
	const branches = useGitBranches(target, !!target);
	const input = {
		enabled: !!narratorId,
		unavailable: REMOTE_BUILD,
		workspaceFailed: workspace.isError || workspace.accessDenied === true,
		workspacePending: workspace.isPending,
		readable: !!target,
		workspaceFetching: workspace.isFetching,
		data: branches.data,
		isError: branches.isError,
	};
	const expired = useLoadingDeadline(narratorBranchesState(input).status === "loading");
	return narratorBranchesState({ ...input, expired });
}
