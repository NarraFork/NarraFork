import { createFileRoute, redirect } from "@tanstack/react-router";

/** Old address, kept for bookmarks and links in released versions. */
export const Route = createFileRoute("/settings/workspace")({
	beforeLoad: () => {
		throw redirect({ to: "/settings/environment", hash: "containers", replace: true });
	},
});
