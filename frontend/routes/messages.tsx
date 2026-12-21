/**
 * /messages — standalone conversation page.
 *
 * Conversation list on the left, the selected room on the right. The active room
 * lives in a `?room=` search param so a conversation is linkable and survives a
 * reload.
 *
 * The narrator-side discussion rooms are NOT listed here: they belong to a
 * narrator and are opened from its toolbar. This page holds a person's own
 * conversations — with people, and with bots (a bot that writes to you lands here
 * like a DM). That is also why there is no "send to narrator" action: posting in a
 * bot room already reaches its bot, and a DM has no narrator to send to.
 */

import { ActionIcon, Box, Button, Text } from "@mantine/core";
import { IconArrowLeft, IconRobot } from "@tabler/icons-react";
import { createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { CHAT_HEADER_HEIGHT } from "../components/chat/chat-header";
import { ChatRoomList } from "../components/chat/ChatRoomList";
import { ChatRoomView } from "../components/chat/ChatRoomView";
import { NewDmModal } from "../components/chat/NewDmModal";
import { MobileNavButton } from "../components/nav/MobileNavButton";
import { useBotChatRoom, useChatRooms, useOpenChatDm } from "../hooks/useChat";
import { useMobileViewport } from "../hooks/useMobileViewport";
import { APP_SHELL_FULL_BLEED_HEIGHT } from "../lib/safe-area";
import { useWcoTitlebarRows } from "../lib/wco-titlebar";

interface MessagesSearch {
	room?: string;
}

export const Route = createFileRoute("/messages")({
	component: MessagesPage,
	validateSearch: (search: Record<string, unknown>): MessagesSearch => ({
		room: typeof search.room === "string" ? search.room : undefined,
	}),
});

function MessagesPage() {
	const { t } = useTranslation("chat");
	const { room: activeRoomId } = Route.useSearch();
	const mobile = useMobileViewport();
	const roomOnly = mobile && !!activeRoomId;
	const navigate = useNavigate();
	const router = useRouter();
	const { data: rooms, isLoading } = useChatRooms();
	const openDm = useOpenChatDm();
	const [pickerOpen, setPickerOpen] = useState(false);

	const selectRoom = useCallback(
		(roomId: string) => {
			navigate({
				to: "/messages",
				search: { room: roomId },
				state: activeRoomId ? undefined : { chatRoomFromList: true },
			});
		},
		[activeRoomId, navigate],
	);

	function backToConversations() {
		if (router.state.location.state.chatRoomFromList && router.history.canGoBack()) {
			router.history.back();
		} else {
			// A notification or pasted URL may have no list entry behind it.
			void navigate({ to: "/messages", search: {}, replace: true });
		}
	}

	const activeRoom = rooms?.find((room) => room.id === activeRoomId);
	// Whether you may still drive a bot is not in the list (its owner can narrow access
	// after it wrote to you). The bot's room lookup says, and is the query its page uses.
	const activeBotId = activeRoom?.kind === "bot" ? (activeRoom.narratorId ?? undefined) : undefined;
	const { data: botRoom, error: botRoomError } = useBotChatRoom(activeBotId);
	const botReadOnly = !!activeBotId && (!!botRoomError || botRoom?.canPost === false);
	// WCO: the two columns' header bars are the window's title bar (lib/wco-titlebar.ts) while
	// their controls fit beside the window buttons (`data-nf-wco-titlebar-fit`). The room column
	// is what is left beside the list and the app sidebar (up to 480 px), so in a narrow window it
	// can be narrower than the buttons; then both bars sit below a drag band instead.
	const titlebarRootRef = useWcoTitlebarRows(true);

	return (
		// Full bleed: Main's symmetric `md` gutter is cancelled with negative margins so
		// the column divider and the header borders reach the edges of the content area
		// instead of stopping short of them. Under WCO the page is the title bar itself, like a
		// session page: the shell's empty strip above Main would push this full-height box down
		// and make Main scroll; instead the header bars grow to the overlay and drag the window.
		<Box
			ref={titlebarRootRef}
			data-nf-wco-titlebar
			data-nf-wco-titlebar-fit
			h={APP_SHELL_FULL_BLEED_HEIGHT}
			mx="calc(var(--mantine-spacing-md) * -1)"
			my="calc(var(--mantine-spacing-md) * -1)"
			style={{ minHeight: 0, overflow: "hidden" }}
		>
			<Box style={{ height: "100%", minHeight: 0, display: "flex" }}>
				{/* Keep the list mounted so returning from a room preserves its scroll position. */}
				<Box
					hidden={roomOnly}
					style={{
						width: mobile ? "100%" : 300,
						flexShrink: 0,
						height: "100%",
						minHeight: 0,
						borderInlineEnd: mobile ? undefined : "1px solid var(--mantine-color-border)",
					}}
				>
					{/* The header shows while the list loads: it carries the phone's menu button and is
					    the leading title-bar row, so the shell's floating fallback (which a title-bar
					    row's drag region would catch under WCO) never shows here. */}
					<ChatRoomList
						rooms={rooms ?? []}
						activeRoomId={activeRoomId ?? null}
						onSelect={(room) => selectRoom(room.id)}
						onNewConversation={() => setPickerOpen(true)}
						isLoading={isLoading}
						titlebarCandidate
						leading={roomOnly ? undefined : <MobileNavButton />}
					/>
				</Box>
				<Box
					hidden={mobile && !activeRoomId}
					style={{ flex: 1, minWidth: 0, height: "100%", minHeight: 0 }}
				>
					{activeRoomId ? (
						// Keyed by room so switching conversations REMOUNTS the view instead of
						// reusing it. Its subtree keeps per-room refs (the read watermark's
						// last-sent seq, the list's scroll/boot state) plus draft, reply target
						// and selection — all of which are meaningless in another room, and a
						// carried-over watermark seq higher than the new room's would suppress
						// its read reports entirely.
						<ChatRoomView
							key={activeRoomId}
							roomId={activeRoomId}
							title={activeRoom?.peer?.username ?? t("conversations")}
							readOnlyReason={botReadOnly ? t("botReadOnly") : undefined}
							titlebarCandidate
							leading={
								roomOnly ? (
									<>
										<MobileNavButton />
										<ActionIcon
											variant="default"
											aria-label={t("backToConversations")}
											onClick={backToConversations}
										>
											<IconArrowLeft size={16} />
										</ActionIcon>
									</>
								) : undefined
							}
							headerActions={
								activeBotId && botRoom ? (
									// The bot's own page adds its live status and the monitor.
									<Button
										size="compact-xs"
										variant="subtle"
										color="gray"
										leftSection={<IconRobot size={14} />}
										onClick={() =>
											navigate({
												to: "/narrators/$narratorId",
												params: { narratorId: activeBotId },
											})
										}
									>
										{t("openBot")}
									</Button>
								) : undefined
							}
						/>
					) : (
						<Box style={{ height: "100%", display: "flex", flexDirection: "column" }}>
							{/* An empty bar beside the list's, so the title bar (WCO) spans the window
							    and the two bars' bottom borders meet across the divider. */}
							<Box
								h={CHAT_HEADER_HEIGHT}
								className="nf-chat-header"
								data-nf-titlebar-candidate
								data-testid="messages-empty-header"
								style={{
									flexShrink: 0,
									borderBottom: "1px solid var(--mantine-color-default-border)",
								}}
							/>
							<Box style={{ flex: 1, minHeight: 0, display: "grid", placeItems: "center" }}>
								<Text size="sm" c="dimmed">
									{t("noRoomSelected")}
								</Text>
							</Box>
						</Box>
					)}
				</Box>
			</Box>
			<NewDmModal
				opened={pickerOpen}
				onClose={() => setPickerOpen(false)}
				isPending={openDm.isPending}
				onPick={(user) => {
					openDm.mutate(user.id, {
						onSuccess: (room) => {
							setPickerOpen(false);
							selectRoom(room.id);
						},
					});
				}}
			/>
		</Box>
	);
}
