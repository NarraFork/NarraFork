import { createFileRoute, redirect } from "@tanstack/react-router";

/** Old address, kept for bookmarks and links in released versions. */
export const Route = createFileRoute("/settings/server")({
	beforeLoad: () => {
		throw redirect({ to: "/settings/general", replace: true });
	},
});
