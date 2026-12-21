import { join } from "node:path";
import type { Page } from "puppeteer-core";
import { fileReference } from "./test-fixtures";

/** The visible surface owns the navigation guard; only its sandboxed child runs App.tsx. */
export async function fileAppFrame(page: Page, selector: string) {
	const guard = await (await page.waitForSelector(selector))?.contentFrame();
	const app = await (await guard?.waitForSelector("iframe"))?.contentFrame();
	if (!app) throw new Error("Missing isolated app frame");
	return app;
}
export const otherFile = {
	...fileReference,
	toolUseId: "tool/2",
	toolCallId: "call/2",
	title: "Another preview",
};

/** Surface tabs read user preferences; panels must also request the exact private tool row. */
export function previewDockResponse(
	request: Request,
	mode: "created" | "waiting" | "expired" | "revoked" | "wrong-id",
) {
	const url = new URL(request.url);
	if (url.pathname === "/nf/api/health") return Response.json({ platform: "linux" });
	const authorized = request.headers.get("Authorization") === "Bearer fixture-private-token";
	if (url.pathname === "/nf/api/auth/me")
		return Response.json({ id: authorized ? "actor" : "other" });
	if (url.pathname === "/nf/api/user-preferences/ui") return Response.json({});
	if (!url.pathname.includes("/tool-calls/")) return;
	if (!authorized || mode === "revoked")
		return Response.json({ error: "Revoked" }, { status: 403 });
	const file = [fileReference, otherFile].find(
		({ toolUseId, toolCallId }) =>
			url.pathname + url.search ===
			`/nf/api/narrators/narrator-id/tool-calls/${encodeURIComponent(toolUseId)}?toolCallId=${encodeURIComponent(toolCallId)}`,
	);
	if (!file) return Response.json({ error: "No such tool call" }, { status: 404 });
	const form = mode === "waiting" || mode === "expired";
	return Response.json({
		id: mode === "wrong-id" ? "different-call" : file.toolCallId,
		narratorId: "narrator-id",
		toolUseId: file.toolUseId,
		toolName: "GenUI",
		status: mode === "waiting" ? "running" : "success",
		inputJson: form
			? { action: "render", path: file.directory, title: file.title, wait: true }
			: { action: "create", prefix: "demo" },
		outputJson: form ? null : { _metadata: { genUi: file } },
	});
}

/** Serve only the fixture and the built-in UI runtime. Tests own all API responses. */
export async function buildBrowserAssets(entry: string, base = "/nf") {
	const build = (file: string, format: "esm" | "iife") =>
		Bun.build({
			entrypoints: [join(import.meta.dir, file)],
			target: "browser",
			format,
			minify: true,
			define: { "process.env.NODE_ENV": '"production"' },
		});
	const [fixture, vendor] = await Promise.all([
		build(entry, "esm"),
		build("../../plugin-runtime/vendor.ts", "iife"),
	]);
	const assets = new Map<string, Blob>();
	for (const [path, result] of [
		["/fixture", fixture],
		["/plugin-runtime/vendor", vendor],
	] as const) {
		if (!result.success) throw new AggregateError(result.logs, "Browser fixture build failed");
		for (const ext of [".js", ".css"]) {
			const file = result.outputs.find((out) => out.path.endsWith(ext));
			if (!file || file.size > 32 * 1024 * 1024)
				throw new Error(`Invalid browser asset ${path}${ext}`);
			assets.set(base + path + ext, file);
		}
	}
	return (path: string) => {
		const file = assets.get(path);
		if (file)
			return new Response(file, {
				headers: { "Content-Type": path.endsWith(".js") ? "text/javascript" : "text/css" },
			});
	};
}
