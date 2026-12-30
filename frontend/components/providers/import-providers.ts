import { notifications } from "@mantine/notifications";
import type { TFunction } from "i18next";
import type { AddProviderDraft } from "./provider-add-draft";

/** Save several providers one after another, announce how many arrived, return what failed. */
export async function importProviders(
	drafts: readonly AddProviderDraft[],
	importProvider: (draft: AddProviderDraft) => Promise<{ refreshFailed: boolean }>,
	t: TFunction<"settings">,
	language: string,
): Promise<{ imported: AddProviderDraft[]; failures: string[] }> {
	const imported: AddProviderDraft[] = [];
	const failures: string[] = [];
	const refreshFailed: string[] = [];
	for (const draft of drafts) {
		try {
			const result = await importProvider(draft);
			imported.push(draft);
			if (result.refreshFailed) refreshFailed.push(draft.name);
		} catch (cause) {
			failures.push(
				t("localImport.importFailed", {
					name: draft.name,
					error: cause instanceof Error ? cause.message : String(cause),
				}),
			);
		}
	}
	if (imported.length > 0) {
		notifications.show({
			title: t("localImport.importDone", { count: imported.length }),
			message:
				refreshFailed.length > 0
					? t("localImport.importRefreshFailed", {
							names: new Intl.ListFormat(language, { type: "conjunction" }).format(refreshFailed),
						})
					: t("addProviderModelsRefreshed"),
			color: refreshFailed.length > 0 ? "yellow" : "green",
		});
	}
	return { imported, failures };
}
