import { Alert, Button, Group, Loader, Stack, Tabs, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import type { NotificationListItem as NotificationListItemData } from "@shared/notification-center";
import { IconCheck } from "@tabler/icons-react";
import { useRouter } from "@tanstack/react-router";
import { lazy, type RefObject, Suspense, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCurrentUser } from "../../hooks/useCurrentUser";
import { useAttentionAuth } from "../../hooks/useHumanAttention";
import { useHasKnowledgeReviewNotices } from "../../hooks/useKnowledge";
import { navigateToChatRoom } from "../chat/chat-room-navigation";
import { KnowledgeReviewNotices } from "./KnowledgeReviewNotices";
import { NotificationCenterLazyDrawer } from "./NotificationCenterLazyDrawer";
import { NotificationListItem } from "./NotificationListItem";
import {
	listQueryParams,
	type NotificationCenterFilter,
	type NotificationCenterTab,
	notificationNavigateTarget,
} from "./types";
import { useMarkNotificationsRead, useNotificationList } from "./useNotificationCenter";

const AttentionInbox = lazy(() => import("./AttentionInbox"));

export interface NotificationCenterDrawerProps {
	opened: boolean;
	onClose: () => void;
	initialTab?: NotificationCenterTab;
	summaryError?: boolean;
	onRetrySummary?: () => void;
}

export interface NotificationBodyProps extends NotificationCenterDrawerProps {
	backRef: RefObject<(() => void) | null>;
	tools: HTMLDivElement | null;
	tab: NotificationCenterTab;
}

/** The profile cache can belong to a previous login. Only use the query for status and retry. */
function AttentionAuthStatus() {
	const { t } = useTranslation("nav");
	const me = useCurrentUser();
	if (me.isFetching)
		return (
			<Text role="status" size="sm">
				{t("attention.verifyingAccount")}
			</Text>
		);
	return (
		<Group gap="xs" role="alert">
			<Text size="sm">{t("attention.accountError")}</Text>
			<Button variant="default" size="compact-sm" onClick={() => void me.refetch()}>
				{t("notificationRetry")}
			</Button>
		</Group>
	);
}

export function NotificationCenterDrawerBody({
	opened,
	onClose,
	tab,
	tools,
	summaryError,
	onRetrySummary,
	backRef,
}: NotificationBodyProps) {
	const { t } = useTranslation("nav");
	const router = useRouter();
	const auth = useAttentionAuth();
	// Keep drafts mounted while switching tabs, but don't fetch tasks until the first visit.
	const [visitedAttention, setVisitedAttention] = useState(tab === "attention");
	const [filter, setFilter] = useState<NotificationCenterFilter>("all");
	useEffect(() => {
		if (tab === "attention") setVisitedAttention(true);
	}, [tab]);
	const query = useNotificationList(filter, opened && tab === "activity");
	const markRead = useMarkNotificationsRead();
	const showKnowledge = opened && tab === "activity" && filter === "all";
	const hasKnowledgeNotices = useHasKnowledgeReviewNotices();
	const activate = (item: NotificationListItemData) => {
		if (item.readAt === null)
			// A per-mutate observer callback is dropped on unmount. This promise outlives navigation.
			void markRead.mutateAsync({ scope: "items", ids: item.notificationIds }).catch(() => {
				notifications.show({ color: "red", message: t("notificationMarkReadFailed") });
			});
		const target = notificationNavigateTarget(item);
		if (!target) return;
		if (target.type === "chat_room") navigateToChatRoom(router, target.roomId);
		else if (target.type === "scheduled_task")
			void router.navigate({
				to: "/scheduled-tasks/$taskId",
				params: { taskId: target.taskId },
			});
		else
			void router.navigate({
				to: "/narrators/$narratorId",
				params: { narratorId: target.narratorId },
			});
		onClose();
	};
	// First page defines the displayed feed's boundary, never the browser clock or a later page.
	const asOf = query.data?.pages[0]?.asOf;
	return (
		<Stack gap="md" miw={0}>
			{summaryError && (
				<Alert color="red" role="alert">
					<Text size="sm">{t("notificationCountUnknown")}</Text>
					<Button size="compact-sm" variant="default" onClick={onRetrySummary}>
						{t("notificationRetry")}
					</Button>
				</Alert>
			)}
			<Tabs.Panel value="attention" keepMounted>
				{opened &&
					tab === "attention" &&
					!auth.userId &&
					(auth.hasToken ? (
						<AttentionAuthStatus />
					) : (
						<Text size="sm">{t("attention.signIn")}</Text>
					))}
				<Suspense fallback={<Loader size="sm" />}>
					{opened && visitedAttention && auth.userId && (
						<AttentionInbox
							key={JSON.stringify([auth.userId, auth.generation])}
							onClose={onClose}
							active={tab === "attention"}
							tools={tools}
							backRef={backRef}
						/>
					)}
				</Suspense>
			</Tabs.Panel>
			<Tabs.Panel value="activity">
				<Stack gap="md">
					<Group justify="space-between" gap="xs">
						<Group
							gap={4}
							data-testid="notification-filter-control"
							aria-label={t("notificationFilterLabel")}
						>
							{(["all", "messages", "subagents", "scheduled", "permissions"] as const).map(
								(value) => (
									<Button
										key={value}
										size="compact-sm"
										variant="default"
										leftSection={filter === value ? <IconCheck size={16} /> : undefined}
										aria-pressed={filter === value}
										data-filter={value}
										onClick={() => setFilter(value)}
									>
										{t(
											value === "all"
												? "notificationFilterAll"
												: value === "messages"
													? "notificationFilterMessages"
													: value === "subagents"
														? "notificationSubagentMessages"
														: value === "scheduled"
															? "notificationScheduledRuns"
															: "notificationFilterPermissions",
										)}
									</Button>
								),
							)}
						</Group>
						<Button
							variant="default"
							size="compact-sm"
							data-testid="notification-mark-all-read"
							loading={markRead.isPending}
							disabled={asOf == null || query.isError || query.isFetching}
							onClick={() => {
								if (asOf != null)
									markRead.mutate({
										scope: "all",
										before: asOf,
										...(listQueryParams(filter).kind ? { kind: listQueryParams(filter).kind } : {}),
									});
							}}
						>
							{t("notificationMarkAllRead")}
						</Button>
					</Group>
					{markRead.isError && (
						<Alert color="red" role="alert">
							{t("notificationMarkReadFailed")}
						</Alert>
					)}
					{query.isLoading && (
						<Group justify="center">
							<Loader size="sm" />
							<Text size="sm">{t("notificationLoading")}</Text>
						</Group>
					)}
					{query.isError && (
						<Alert color="red" role="alert">
							<Text size="sm">{t("notificationLoadError")}</Text>
							<Button variant="default" size="compact-sm" onClick={() => void query.refetch()}>
								{t("notificationRetry")}
							</Button>
						</Alert>
					)}
					{showKnowledge ? <KnowledgeReviewNotices onOpen={onClose} /> : null}
					{!query.isLoading &&
					!query.isError &&
					!query.items.length &&
					!query.hasNextPage &&
					!(showKnowledge && hasKnowledgeNotices) ? (
						<Text size="sm" ta="center" p="md" data-testid="notification-empty">
							{t(filter === "all" ? "notificationEmpty" : "notificationEmptyFiltered")}
						</Text>
					) : null}
					<Stack gap={4} data-testid="notification-list">
						{query.items.map((item) => (
							<NotificationListItem key={item.groupKey} item={item} onActivate={activate} />
						))}
					</Stack>
					{query.hasNextPage && (
						<Button
							variant="default"
							size="compact-sm"
							loading={query.isFetchingNextPage}
							onClick={() => void query.fetchNextPage()}
						>
							{t("notificationLoadMore")}
						</Button>
					)}
				</Stack>
			</Tabs.Panel>
		</Stack>
	);
}

/** Direct imports can render the already loaded body without waiting on the lazy chunk. */
export function NotificationCenterDrawer(props: NotificationCenterDrawerProps) {
	return <NotificationCenterLazyDrawer {...props} Body={NotificationCenterDrawerBody} />;
}
