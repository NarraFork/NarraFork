/**
 * Listen for the wheel on a scroll container without holding its scrolling back.
 *
 * A blocking (`passive: false`) wheel listener makes the browser ask this thread before it
 * starts scrolling, so every wheel gesture waits for whatever long task is running. Only the
 * Alt+wheel detail step ever cancels the scroll, so the listener blocks only while Alt is down.
 *
 * Alt can also change while another window has the focus, which sends no key event here. Each
 * wheel event therefore corrects the mode for the next one.
 */
export function listenWheelForLodStep(
	node: HTMLElement,
	onWheel: (event: WheelEvent) => void,
	lodAltGesture: boolean,
): () => void {
	let blocking = false;
	const handleWheel = (event: WheelEvent) => {
		onWheel(event);
		sync(event);
	};
	const sync = (event: { altKey: boolean }) => {
		const next = lodAltGesture && event.altKey;
		if (next === blocking) return;
		blocking = next;
		node.removeEventListener("wheel", handleWheel);
		node.addEventListener("wheel", handleWheel, { passive: !blocking });
	};
	node.addEventListener("wheel", handleWheel, { passive: true });
	if (lodAltGesture) {
		window.addEventListener("keydown", sync, true);
		window.addEventListener("keyup", sync, true);
	}
	return () => {
		node.removeEventListener("wheel", handleWheel);
		window.removeEventListener("keydown", sync, true);
		window.removeEventListener("keyup", sync, true);
	};
}
