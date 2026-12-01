/**
 * An outline page, or any block of one focused as a page: the outline surface with the URL as
 * its props, as the main panel of a dock where sessions and other outline panels open beside it
 * (`components/outline-dock/OutlinePageDock.tsx`; the page alone on a phone).
 *
 * Everything that says what is shown lives in the URL: the focused block is the path, `asOf`
 * the commit the page is shown at, `view` the facts or all view. The surface's navigations
 * become history entries, so browser back and forward walk focus and time; its links are real
 * anchors to those URLs.
 *
 * On a desktop the dock fills the app shell's main area edge to edge, so under the Window Controls
 * Overlay it is a title-bar page like the session page (`lib/wco-titlebar.ts`): its top tab strips
 * are the window's title bar instead of sitting below the shell's empty drag strip, which would
 * push the page down and make Main scroll. Its loading states take the loaded page's place (a
 * title-bar page with no rows yet). With the outline off there is no dock, only a notice: that page
 * stays below the shell's strip and gives up the strip's height (`outlinePageFrame`).
 */
import { Box } from "@mantine/core";
import { createFileRoute } from "@tanstack/react-router";
import { OutlinePageDock } from "../../../components/outline-dock/OutlinePageDock";
import { outlinePageFrame } from "../../../components/outline-dock/outline-page-layout";
import { useMobileViewport } from "../../../hooks/useMobileViewport";
import { useOutlineEnabled } from "../../../hooks/useOutlineEnabled";
import { useOutlineRouterNavigate } from "../../../lib/outline-router";
import { parseOutlineBlockSearch } from "../../../lib/outline-view";
import { APP_SHELL_FULL_BLEED_HEIGHT } from "../../../lib/safe-area";
import { useWcoTitlebarRows } from "../../../lib/wco-titlebar";

export const Route = createFileRoute("/outline/$spaceId/$blockId")({
	component: OutlineBlockRoute,
	validateSearch: parseOutlineBlockSearch,
});

function OutlineBlockRoute() {
	const { spaceId, blockId } = Route.useParams();
	const search = Route.useSearch();
	const navigate = useOutlineRouterNavigate();
	const isMobile = useMobileViewport();
	const { enabled, loading } = useOutlineEnabled();
	const frame = outlinePageFrame({ mobile: isMobile, enabled, loading });
	const titlebar = frame === "titlebar";
	const titlebarRootRef = useWcoTitlebarRows(titlebar);
	const page = (
		<OutlinePageDock
			spaceId={spaceId}
			blockId={blockId}
			view={search.view}
			asOf={search.asOf}
			onNavigate={navigate}
		/>
	);
	if (frame === "page") return page;
	// The dock fills the app shell's main area edge to edge, like a session page.
	return (
		<Box
			ref={titlebarRootRef}
			data-nf-wco-titlebar={titlebar || undefined}
			h={
				titlebar
					? APP_SHELL_FULL_BLEED_HEIGHT
					: `calc(${APP_SHELL_FULL_BLEED_HEIGHT} - var(--nf-wco-strip-height, 0px))`
			}
			mx="calc(var(--mantine-spacing-md) * -1)"
			my="calc(var(--mantine-spacing-md) * -1)"
			style={{ display: "flex", flexDirection: "column", overflow: "hidden" }}
		>
			{page}
		</Box>
	);
}
