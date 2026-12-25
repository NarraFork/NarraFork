import { createFileRoute, redirect } from "@tanstack/react-router";

/** Old address, kept for bookmarks and links in released versions. */
export const Route = createFileRoute("/settings/security")({
	beforeLoad: () => {
		throw redirect({ to: "/settings/account", replace: true });
	},
});
