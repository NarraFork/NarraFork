import { useRouterState } from "@tanstack/react-router";
import { useEffect } from "react";

/** Long enough for a lazily loaded page to put its cards up. */
const GIVE_UP_MS = 3_000;

/**
 * Scrolls to the card named by the address's hash. The router looks once, right after it
 * resolves; settings cards often appear later, when their data arrives.
 */
export function useScrollToHash(): void {
	const hash = useRouterState({ select: (s) => s.location.hash });
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	useEffect(() => {
		if (!hash) return;
		const deadline = Date.now() + GIVE_UP_MS;
		let frame = 0;
		const look = () => {
			const target = document.getElementById(hash);
			if (target) target.scrollIntoView({ block: "start" });
			else if (Date.now() < deadline) frame = requestAnimationFrame(look);
		};
		frame = requestAnimationFrame(look);
		return () => cancelAnimationFrame(frame);
	}, [hash, pathname]);
}
