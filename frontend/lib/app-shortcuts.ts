type KeyboardPlatform = { userAgentData?: { platform?: string }; platform?: string };

export function isMacPlatform(nav: KeyboardPlatform | undefined): boolean {
	return /mac|iphone|ipad/i.test(nav?.userAgentData?.platform ?? nav?.platform ?? "");
}

export const IS_MAC = isMacPlatform(typeof navigator === "undefined" ? undefined : navigator);

export function isTerminalInput(target: EventTarget | null): boolean {
	return (target as Element | null)?.classList?.contains("xterm-helper-textarea") ?? false;
}

// xterm writes to the PTY during keydown. Only its helper needs early dispatch;
// editors and other controls keep first refusal in the normal bubble phase.
export function listenForAppShortcut(handler: (event: KeyboardEvent) => void) {
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
		if (isTerminalInput(event.target) !== (event.eventPhase === Event.CAPTURING_PHASE)) return;
		handler(event);
	};
	window.addEventListener("keydown", onKeyDown, true);
	window.addEventListener("keydown", onKeyDown);
	return () => {
		window.removeEventListener("keydown", onKeyDown, true);
		window.removeEventListener("keydown", onKeyDown);
	};
}
