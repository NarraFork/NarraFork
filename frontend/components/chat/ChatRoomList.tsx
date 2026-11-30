/**
 * ChatRoomList.tsx — The conversation list: people, and the bots that talk to you.
 *
 * Renders only what the server's room-list endpoint returns (peer, preview,
 * unread) — never message bodies. That is why the list stays cheap regardless of
 * how much history a conversation holds.
 */

import {
	ActionIcon,
	Badge,
	Box,
	Group,
	Loader,
	ScrollArea,
	Stack,
	Text,
	Tooltip,
} from "@mantine/core";
import { IconMessagePlus } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { ChatRoomSummary } from "../../lib/api/chat";
import { WCO_TITLEBAR_TITLE_MIN_WIDTH } from "../../lib/wco-titlebar";
import { NarratorAvatar } from "../narrator/header/NarratorAvatar";
import { UserAvatar } from "../UserAvatar";
import { CHAT_HEADER_HEIGHT } from "./chat-header";

/** Above this the badge reads "99+" rather than an exact number. */
const UNREAD_DISPLAY_MAX = 99;

export function formatUnread(unread: number, capped: boolean): string {
	if (capped || unread > UNREAD_DISPLAY_MAX) return `${UNREAD_DISPLAY_MAX}+`;
	return String(unread);
}

export interface ChatRoomListProps {
	rooms: ChatRoomSummary[];
	activeRoomId?: string | null;
	onSelect: (room: ChatRoomSummary) => void;
	onNewConversation?: () => void;
	isLoading?: boolean;
	/** The header may be the window's title bar under WCO (see ChatRoomView's prop). */
	titlebarCandidate?: boolean;
	/** Before the header's title: the phone's menu button on /messages (`MobileNavButton`). */
	leading?: ReactNode;
}

export function ChatRoomList({
	rooms,
	activeRoomId,
	onSelect,
	onNewConversation,
	isLoading,
	titlebarCandidate = false,
	leading,
}: ChatRoomListProps) {
	const { t } = useTranslation("chat");

	return (
		<Box style={{ height: "100%", display: "flex", flexDirection: "column", minHeight: 0 }}>
			<Group
				gap="xs"
				px="md"
				h={CHAT_HEADER_HEIGHT}
				wrap="nowrap"
				className="nf-chat-header"
				data-nf-titlebar-candidate={titlebarCandidate || undefined}
				style={{ flexShrink: 0, borderBottom: "1px solid var(--mantine-color-default-border)" }}
			>
				{leading}
				{/* The title gives way first beside the WCO window buttons (lib/wco-titlebar.ts). */}
				<Text
					size="sm"
					fw={600}
					truncate
					style={{ flex: 1, minWidth: 0 }}
					data-nf-titlebar-shrink={WCO_TITLEBAR_TITLE_MIN_WIDTH}
				>
					{t("conversations")}
				</Text>
				{onNewConversation ? (
					<Tooltip label={t("newConversation")}>
						<ActionIcon size="sm" variant="subtle" onClick={onNewConversation}>
							<IconMessagePlus size={16} />
						</ActionIcon>
					</Tooltip>
				) : null}
			</Group>
			<ScrollArea style={{ flex: 1, minHeight: 0 }}>
				<Stack gap={0} p={4}>
					{rooms.length === 0 && isLoading ? (
						<Box py="md" style={{ display: "grid", placeItems: "center" }}>
							<Loader size="sm" />
						</Box>
					) : null}
					{rooms.length === 0 && !isLoading ? (
						<Text size="xs" c="dimmed" p="sm">
							{t("noConversations")}
						</Text>
					) : null}
					{rooms.map((room) => {
						const active = room.id === activeRoomId;
						return (
							<Box
								key={room.id}
								// A styled row rather than a <button>: the row nests its own
								// controls, which a button would swallow. role + key handler keep
								// it keyboard reachable.
								role="button"
								tabIndex={0}
								onClick={() => onSelect(room)}
								onKeyDown={(event) => {
									if (event.key === "Enter" || event.key === " ") {
										event.preventDefault();
										onSelect(room);
									}
								}}
								style={{
									cursor: "pointer",
									borderRadius: 6,
									padding: "8px 10px",
									background: active ? "var(--mantine-primary-color-light)" : undefined,
								}}
							>
								<Group gap="sm" wrap="nowrap">
									{room.peer?.isBot ? (
										<NarratorAvatar
											narratorId={room.peer.id}
											avatarImageId={room.peer.avatarImageId}
											title={room.peer.username}
											size={32}
											showTooltip={false}
										/>
									) : (
										<UserAvatar
											userId={room.peer?.id ?? ""}
											username={room.peer?.username ?? "?"}
											avatarColor={room.peer?.avatarColor ?? null}
											avatarImageId={room.peer?.avatarImageId ?? null}
											size={32}
											showTooltip={false}
										/>
									)}
									<Box style={{ flex: 1, minWidth: 0 }}>
										<Group gap={6} wrap="nowrap">
											<Text size="sm" fw={500} truncate>
												{room.peer?.username ?? t("unknownSender")}
											</Text>
											{room.peer?.isBot ? (
												<Badge size="xs" variant="light" color="grape" style={{ flexShrink: 0 }}>
													{t("botBadge")}
												</Badge>
											) : null}
										</Group>
										<Text size="xs" c="dimmed" truncate>
											{room.lastMessagePreview ?? t("noMessagesYet")}
										</Text>
									</Box>
									{room.unread > 0 ? (
										<Badge size="sm" circle variant="filled" color="indigo">
											{formatUnread(room.unread, room.unreadCapped)}
										</Badge>
									) : null}
								</Group>
							</Box>
						);
					})}
				</Stack>
			</ScrollArea>
		</Box>
	);
}
