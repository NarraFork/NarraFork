import { targetPathSemantics } from "@server/lib/agent/execution/path-semantics";
import { eventBus } from "@server/lib/event-bus";
import { hotSafe } from "@server/lib/hot-safe";
import type { NarratorServerMessage } from "@server/websocket/narrator-ws-types";
import type { FileHistoryTarget } from "@shared/file-change-protocol";
import { GEN_UI_DIRECTORY, type GenUiFileReference } from "@shared/gen-ui-files";

type Hint = Extract<NarratorServerMessage, { type: "canvas_changed" }>;
type Route = { deviceId: string; directory: string; message: Hint; pending: boolean };

// A preview can be open in a standalone window with no subscription to the writer.
// Keep only recent, successfully authorized destinations. No sources or ACL decisions.
const routes = hotSafe("canvas.preview-routes", () => new Map<string, Route>());
const MAX_ROUTES = 512;

/** Called after the final read authorization, including for a not-modified response. */
export function registerCanvasPreview(narratorId: string, reference: GenUiFileReference) {
	const { canvasId, toolCallId, deviceId, directory } = reference;
	const address = canvasId ? { canvasId } : { toolCallId };
	const key = JSON.stringify([narratorId, address]);
	const previous = routes.get(key);
	const route: Route =
		previous?.deviceId === deviceId && previous.directory === directory
			? previous
			: {
					deviceId,
					directory,
					message: { type: "canvas_changed", narratorId, ...address },
					pending: false,
				};
	routes.delete(key);
	routes.set(key, route);
	if (routes.size > MAX_ROUTES) routes.delete(routes.keys().next().value as string);
}

/** Match controlled edits by physical device and canonical workspace directory, not
 * session ID. Only the preview's own opaque address crosses its private WS channel. */
export function hintCanvasFileWrite(target: FileHistoryTarget) {
	if (!routes.size) return;
	const paths = targetPathSemantics(target.pathFlavor);
	const path = paths.identityKey(target.canonicalPath).replaceAll("\\", "/");
	if (!path.includes(`/${GEN_UI_DIRECTORY}/`)) return;
	for (const [key, route] of routes) {
		if (route.pending || route.deviceId !== target.deviceId) continue;
		if (
			!paths.contains(route.directory, target.canonicalPath) &&
			!paths.contains(paths.resolve(paths.dirname(route.directory), "kit"), target.canonicalPath)
		)
			continue;
		// Coalesce multi-file edits, without starving a continuous stream of writes.
		route.pending = true;
		setTimeout(() => {
			route.pending = false;
			if (routes.get(key) !== route) return;
			const { message } = route;
			eventBus.emit({ type: "narrator:ws_broadcast", narratorId: message.narratorId, message });
		}, 100).unref();
	}
}
