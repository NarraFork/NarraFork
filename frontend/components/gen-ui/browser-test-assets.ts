import { join } from "node:path";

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
