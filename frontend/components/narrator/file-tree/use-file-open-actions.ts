/**
 * Shared file-opening actions driven by the user's `fileOpenConfig` preference:
 * - default opener resolution per file category (NarraFork internal by default)
 * - launching external apps on the server desktop via `/api/fs/open-external`
 * - saving a per-category default from a context menu without requiring a
 *   component-local mutation hook (uses `api.updateUIPreferences` + cache invalidation)
 */

import { useUserPreferences } from "@frontend/hooks/useUserPreferences";
import { api } from "@frontend/lib/api";
import { isLocalBrowserSession } from "@frontend/lib/local-origin";
import {
	type CustomFileOpener,
	DEFAULT_FILE_OPEN_CONFIG,
	type FileOpenConfig,
	INTERNAL_FILE_OPENER_ID,
	normalizeFileOpenConfig,
	resolveDefaultOpener,
	resolveFileOpenCategory,
	SYSTEM_FILE_OPENER_ID,
} from "@shared/file-open";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";

export function useFileOpenActions() {
	const { t } = useTranslation("narrator");
	const { data: userPrefs } = useUserPreferences();

	const config: FileOpenConfig = useMemo(() => {
		const raw = (userPrefs as { fileOpenConfig?: unknown } | undefined)?.fileOpenConfig;
		if (!raw) return DEFAULT_FILE_OPEN_CONFIG;
		return normalizeFileOpenConfig(raw);
	}, [userPrefs]);

	const treatAsLocalAccess = userPrefs?.treatAsLocalAccess ?? false;
	const localBrowser = isLocalBrowserSession(treatAsLocalAccess);

	const openerLabel = useCallback(
		(openerId: string, openers: readonly CustomFileOpener[] = config.openers): string => {
			if (openerId === INTERNAL_FILE_OPENER_ID) return t("fileTree.openWithInternal");
			if (openerId === SYSTEM_FILE_OPENER_ID) return t("fileTree.openWithSystem");
			return openers.find((o) => o.id === openerId)?.label ?? openerId;
		},
		[config.openers, t],
	);

	const defaultOpenerFor = useCallback(
		(path: string, externalAllowed = localBrowser) =>
			resolveDefaultOpener(resolveFileOpenCategory(path), config, { externalAllowed }),
		[config, localBrowser],
	);

	const reportOpenError = useCallback(
		(error: unknown, path: string) => {
			void import("@mantine/notifications").then(({ notifications }) =>
				notifications.show({
					color: "red",
					title: t("fileTree.openWithFailed"),
					message: `${path.split(/[\\/]/u).pop() ?? path}: ${error instanceof Error ? error.message : String(error)}`,
					autoClose: 6000,
				}),
			);
		},
		[t],
	);

	/**
	 * Open `path` with `openerId`. For `narrafork` (or an external target when
	 * `externalAllowed === false`) invokes `openInternal`. Returns true when an external
	 * launch succeeded (or internal open was invoked), false when an external launch failed.
	 */
	const openWith = useCallback(
		async (
			path: string,
			openerId: string,
			options: {
				openInternal?: () => void;
				externalAllowed?: boolean;
				fallbackOnError?: boolean;
			} = {},
		): Promise<boolean> => {
			const externalAllowed = options.externalAllowed ?? localBrowser;
			if (
				openerId === INTERNAL_FILE_OPENER_ID ||
				(!externalAllowed && openerId !== INTERNAL_FILE_OPENER_ID)
			) {
				options.openInternal?.();
				return true;
			}
			try {
				await api.fsOpenExternal(path, openerId);
				return true;
			} catch (error) {
				reportOpenError(error, path);
				if (options.fallbackOnError) {
					options.openInternal?.();
					return true;
				}
				return false;
			}
		},
		[localBrowser, reportOpenError],
	);

	/** Open `path` using its category's configured default (falls back to internal). */
	const openDefault = useCallback(
		(path: string, options: { openInternal?: () => void; externalAllowed?: boolean } = {}) => {
			const openerId = defaultOpenerFor(path, options.externalAllowed ?? localBrowser);
			return openWith(path, openerId, {
				...options,
				fallbackOnError: openerId !== INTERNAL_FILE_OPENER_ID,
			});
		},
		[defaultOpenerFor, localBrowser, openWith],
	);

	const setDefaultFor = useCallback(
		async (category: Parameters<typeof resolveDefaultOpener>[0], openerId: string) => {
			const next: FileOpenConfig = {
				defaults: { ...config.defaults, [category]: openerId },
				openers: config.openers,
			};
			try {
				await api.updateUIPreferences({ fileOpenConfig: next });
				const [{ queryClient }, { notifications }] = await Promise.all([
					import("@frontend/lib/query-client"),
					import("@mantine/notifications"),
				]);
				await queryClient.invalidateQueries({ queryKey: ["user-preferences"] });
				notifications.show({
					color: "teal",
					message: t("fileTree.defaultSaved", { opener: openerLabel(openerId, next.openers) }),
				});
			} catch (error) {
				const { notifications } = await import("@mantine/notifications");
				notifications.show({
					color: "red",
					title: t("fileTree.openWithFailed"),
					message: error instanceof Error ? error.message : String(error),
				});
			}
		},
		[config.defaults, config.openers, openerLabel, t],
	);

	return {
		config,
		localBrowser,
		openerLabel,
		defaultOpenerFor,
		openWith,
		openDefault,
		setDefaultFor,
	};
}
