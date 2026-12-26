import { ActionIcon, Indicator, Tooltip } from "@mantine/core";
import { IconBell } from "@tabler/icons-react";
import { type Ref, useImperativeHandle, useState } from "react";
import { useTranslation } from "react-i18next";
import { loadedHumanAttentionItems, useHumanAttention } from "../../hooks/useHumanAttention";
import { useReviewInboxCount, useUnreadSubmissionOutcomeCount } from "../../hooks/useKnowledge";
import {
	NotificationCenterLazyDrawer,
	preloadNotificationCenterDrawer,
} from "./NotificationCenterLazyDrawer";
import { formatUnreadBadge, type NotificationCenterTab } from "./types";
import { useNotificationUnreadCounts } from "./useNotificationCenter";

/** The sidebar shortcut and the bell share one drawer, including its mobile Back entry. */
export function NotificationBell({
	openTasks,
	onOpen,
}: {
	openTasks?: Ref<() => void>;
	onOpen?: () => void;
}) {
	const { t } = useTranslation("nav");
	const [opened, setOpened] = useState(false);
	const [initialTab, setInitialTab] = useState<NotificationCenterTab>("activity");
	function open(tab: NotificationCenterTab) {
		setInitialTab(tab);
		setOpened(true);
		onOpen?.();
	}
	useImperativeHandle(openTasks, () => () => open("attention"));
	const counts = useNotificationUnreadCounts();
	const attention = useHumanAttention();
	const reviewInbox = useReviewInboxCount();
	const reviewUnread = useUnreadSubmissionOutcomeCount();
	const items = loadedHumanAttentionItems(attention.data?.pages);
	const hasAttention = items.length > 0 || attention.hasNextPage;
	const unknown = attention.isError || counts.isError;
	const attentionPending = attention.isPending || attention.isError;
	const conversationLabel = attentionPending
		? null
		: formatUnreadBadge(counts.data?.unreadConversations, counts.data?.conversationsLowerBound);
	// Only UNREAD verdicts count: a verdict the author has opened keeps its row in the
	// panel but must not hold the badge up.
	const reviewCount = (reviewInbox.data?.count ?? 0) + (reviewUnread.data?.count ?? 0);
	const reviewLabel = formatUnreadBadge(
		reviewCount,
		reviewInbox.data?.capped === true || reviewUnread.data?.capped === true,
	);
	// Attention and unread conversations keep the badge they had. Knowledge review
	// fills it only when those are idle and empty, so a pending inbox is not silent.
	const label = hasAttention
		? formatUnreadBadge(items.length, attention.hasNextPage)
		: attentionPending
			? null
			: (conversationLabel ?? reviewLabel);
	const reviewBadge = !hasAttention && !attentionPending && !conversationLabel && !!reviewLabel;
	const noticeDot =
		!label &&
		!attentionPending &&
		(counts.data?.hasUnreadSubagentMessages || counts.data?.hasUnreadScheduledRuns);
	const badgeAria = [
		label
			? t(
					hasAttention
						? "notificationAttentionBadge"
						: reviewBadge
							? "notificationKnowledgeBadge"
							: "notificationConversationBadge",
					{ count: label },
				)
			: t(
					!noticeDot
						? "notificationCenterTooltip"
						: counts.data?.hasUnreadSubagentMessages
							? "notificationSubagentUnread"
							: "notificationScheduledUnread",
				),
		unknown ? t("notificationCountUnknown") : null,
	]
		.filter(Boolean)
		.join(" · ");
	return (
		<>
			<Tooltip label={badgeAria} position="bottom" withArrow>
				{/* Mantine Indicator defaults to `display: block`, which adds baseline
				    descender space around the inline-flex ActionIcon and parks the bell
				    higher than sibling header icons. Flex shrinks the root to the button. */}
				<Indicator
					disabled={!label && !unknown && !noticeDot}
					label={label ?? (unknown ? "?" : undefined)}
					size={noticeDot ? 8 : 16}
					color={hasAttention ? "yellow" : reviewBadge ? "indigo" : "gray"}
					offset={2}
					withBorder
					data-testid="notification-bell-badge"
					style={{ display: "flex", alignItems: "center" }}
				>
					<ActionIcon
						variant="default"
						aria-label={badgeAria}
						data-testid="notification-bell"
						onPointerEnter={preloadNotificationCenterDrawer}
						onFocus={preloadNotificationCenterDrawer}
						onPointerDown={preloadNotificationCenterDrawer}
						onClick={() => open(hasAttention || attention.isError ? "attention" : "activity")}
					>
						<IconBell size={20} />
					</ActionIcon>
				</Indicator>
			</Tooltip>
			<NotificationCenterLazyDrawer
				opened={opened}
				onClose={() => setOpened(false)}
				initialTab={initialTab}
				summaryError={counts.isError}
				onRetrySummary={() => void counts.refetch()}
			/>
		</>
	);
}
