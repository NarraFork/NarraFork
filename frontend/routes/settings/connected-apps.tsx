import { createFileRoute, redirect } from "@tanstack/react-router";

/** Old address, kept for bookmarks and links in released versions. */
export const Route = createFileRoute("/settings/connected-apps")({
	beforeLoad: () => {
		throw redirect({ to: "/settings/account", hash: "connected-apps", replace: true });
	},
});
