/**
 * Git commit identities, and the per-narrator pick between them.
 *
 * Both queries are personal: the server answers with the CALLER's identities and
 * the caller's pick only, so two people driving one narrator see different menus
 * and never overwrite each other's choice. They share one query-key prefix so an
 * identity edit (which can invalidate every pick — deleting an identity drops it)
 * refreshes the narrator menu as well as the settings list.
 */

import type { GitIdentity } from "@frontend/lib/api/auth";
import { REMOTE_BUILD } from "@frontend/lib/build-target";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api } from "../lib/api";
import {
	folderGitIdentityQueryKey,
	GIT_IDENTITIES_QUERY_KEY,
	invalidateNarratorGitIdentities,
	narratorGitIdentityQueryKey,
} from "./git-identity-query-keys";

export { folderGitIdentityQueryKey, narratorGitIdentityQueryKey };

export interface NarratorGitIdentityState {
	/** The caller's own identities, in the order the settings page shows them. */
	identities: GitIdentity[];
	/** The identity the caller picked for this narrator, or null when they made no pick. */
	selectedId: string | null;
	/** The pick of the sidebar folder this narrator sits in, which applies when it has none. */
	folderSelectedId?: string | null;
	/** What a subagent takes from its parent session, which applies when both above are unset. */
	parentSelectedId?: string | null;
}

const IDENTITIES_KEY = GIT_IDENTITIES_QUERY_KEY;

/** Every identity write reports the same way: a toast naming what the server refused. */
function useIdentityWriteFailure(): (error: unknown) => void {
	const { t } = useTranslation("common");
	return (error: unknown) => {
		notifications.show({
			color: "red",
			title: t("operationFailed"),
			message: error instanceof Error ? error.message : t("unknownError"),
		});
	};
}

/** The caller's identities. Pass false to skip the request until a surface is actually shown. */
export function useGitIdentities(enabled = true) {
	return useQuery({
		queryKey: IDENTITIES_KEY,
		queryFn: () => api.listGitIdentities(),
		staleTime: 30_000,
		enabled: !REMOTE_BUILD && enabled,
	});
}

/** The caller's pick for one narrator, together with the identities to choose from. */
export function useNarratorGitIdentity(narratorId: string | null) {
	return useQuery({
		queryKey: narratorGitIdentityQueryKey(narratorId ?? ""),
		queryFn: () => api.getNarratorGitIdentity(narratorId as string),
		enabled: !REMOTE_BUILD && !!narratorId,
		staleTime: 30_000,
	});
}

export function useCreateGitIdentity() {
	const qc = useQueryClient();
	const onError = useIdentityWriteFailure();
	return useMutation({
		mutationFn: (data: { name: string; email: string }) => api.createGitIdentity(data),
		onSuccess: () => qc.invalidateQueries({ queryKey: IDENTITIES_KEY }),
		onError,
	});
}

export function useUpdateGitIdentity() {
	const qc = useQueryClient();
	const onError = useIdentityWriteFailure();
	return useMutation({
		mutationFn: ({
			id,
			...data
		}: {
			id: string;
			name?: string;
			email?: string;
			isDefault?: true;
		}) => api.updateGitIdentity(id, data),
		onSuccess: () => qc.invalidateQueries({ queryKey: IDENTITIES_KEY }),
		onError,
	});
}

export function useDeleteGitIdentity() {
	const qc = useQueryClient();
	const onError = useIdentityWriteFailure();
	return useMutation({
		mutationFn: (id: string) => api.deleteGitIdentity(id),
		onSuccess: () => qc.invalidateQueries({ queryKey: IDENTITIES_KEY }),
		onError,
	});
}

/** Pick which of the caller's identities this narrator commits under (null = follow the default). */
export function useSetNarratorGitIdentity(narratorId: string) {
	const qc = useQueryClient();
	const onError = useIdentityWriteFailure();
	return useMutation({
		mutationFn: (identityId: string | null) => api.setNarratorGitIdentity(narratorId, identityId),
		// Subagents of this session that follow it now follow a different identity.
		onSuccess: () => invalidateNarratorGitIdentities(qc),
		onError,
	});
}

/** The caller's pick for one sidebar folder, together with the identities to choose from. */
export function useFolderGitIdentity(folderId: string | null) {
	return useQuery({
		queryKey: folderGitIdentityQueryKey(folderId ?? ""),
		queryFn: () => api.getFolderGitIdentity(folderId as string),
		enabled: !REMOTE_BUILD && !!folderId,
		staleTime: 30_000,
	});
}

/**
 * Pick which of the caller's identities commits inside one sidebar folder
 * (null = no folder pick, so sessions there follow the default).
 */
export function useSetFolderGitIdentity(folderId: string) {
	const qc = useQueryClient();
	const onError = useIdentityWriteFailure();
	return useMutation({
		mutationFn: (identityId: string | null) => api.setFolderGitIdentity(folderId, identityId),
		onSuccess: () =>
			Promise.all([
				qc.invalidateQueries({ queryKey: folderGitIdentityQueryKey(folderId) }),
				// Sessions in this folder that follow it now follow a different identity.
				invalidateNarratorGitIdentities(qc),
			]),
		onError,
	});
}
