import type { RegisteredRouter } from "@tanstack/react-router";

/** Both the room list and the notification drawer can target an already open room. */
export function navigateToChatRoom(router: RegisteredRouter, roomId: string) {
	const { pathname, search } = router.state.location;
	const inMessages = pathname === "/messages" || pathname === "/messages/";
	// Pushing the same URL without its list-origin state would add a duplicate Back step.
	if (inMessages && search.room === roomId) return;
	void router.navigate({
		to: "/messages",
		search: { room: roomId },
		state: inMessages && !search.room ? { chatRoomFromList: true } : undefined,
	});
}
