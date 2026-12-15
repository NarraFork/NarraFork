import { createFileRoute, redirect } from "@tanstack/react-router";

// `/windows` is only the standalone-window layout and has no page of its own. A bare
// visit (a relative `..` from a window page, a typed URL) goes home instead of an
// empty frame.
export const Route = createFileRoute("/windows/")({
	beforeLoad: () => {
		throw redirect({ to: "/", replace: true });
	},
});
