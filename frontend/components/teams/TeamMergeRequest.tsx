/**
 * 「合并」 (P1a): merging moved to the agents. The button sends the coordinator a merge request as
 * the current person's own message (no composer; queued while the coordinator works), worded by
 * `mergeRequestMessage`; the coordinator merges the item (a pull request on GitHub, or a local
 * merge into a clean checkout of the base) and records it with Team work.merged. Shown only where
 * the person may write to the team (a member: the attention cards and the drawer's bar).
 */
import { useMessageCoordinator } from "@frontend/hooks/useTeams";
import { describeApiError } from "@frontend/lib/api-error";
import { Button } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconGitMerge } from "@tabler/icons-react";
import { useTranslation } from "react-i18next";
import { mergeRequestMessage } from "./team-page-model";

export function MergeRequestButton({
	teamId,
	item,
	base,
	size = "sm",
}: {
	/** The coordinator's narrator id. */
	teamId: string;
	item: { id: string; title: string; branch: string | null };
	base: string;
	size?: "xs" | "sm";
}) {
	const { t } = useTranslation("projects");
	const send = useMessageCoordinator(teamId);
	const ask = () => {
		const message = mergeRequestMessage(item, base);
		send.mutate(t(message.key, message.values), {
			onSuccess: () =>
				notifications.show({ color: "green", message: t("teams.page.askMerge.sent") }),
			onError: (error) =>
				notifications.show({
					color: "red",
					message: `${t("teams.page.askMerge.failed")} ${describeApiError(error, t).message}`,
				}),
		});
	};
	return (
		<Button
			size={size}
			loading={send.isPending}
			leftSection={<IconGitMerge size={size === "xs" ? 14 : 16} aria-hidden />}
			onClick={ask}
			title={t("teams.page.askMerge.hint", { base })}
			data-testid="team-ask-merge"
		>
			{t("teams.page.askMerge.button")}
		</Button>
	);
}
