import {
	authorizedFetch,
	clearTokenOnSessionFailure,
	getAuthSnapshot,
} from "@frontend/lib/api/client";
import {
	GEN_UI_FILE_LIMITS,
	type GenUiFileReference,
	type GenUiPreview,
} from "@shared/gen-ui-files";
import { GEN_UI_KIT_LIMITS } from "@shared/gen-ui-kit";
import { boundedText, loadBuiltinRuntime, loadUiRuntime, type UiRuntime } from "./kit-client";

export interface PreviewBundle extends GenUiPreview {
	runtimeJs: string;
	runtimeCss: string;
	/** The runtime is the project's component kit, which the build was compiled against. */
	kitRuntime: boolean;
}

/** Several old cards can enter view together. Queue only their build requests, not
 * runtime loading, and drop recycled rows without sending them to the server. */
let active = 0;
const waiting = new Set<() => void>();
async function fetchBuild(url: string, signal: AbortSignal, ensureCurrent: () => void) {
	signal.throwIfAborted();
	if (active < GEN_UI_FILE_LIMITS.concurrentPreviews) active++;
	else {
		await new Promise<void>((resume, reject) => {
			const start = () => {
				waiting.delete(start);
				signal.removeEventListener("abort", cancel);
				resume();
			};
			const cancel = () => {
				waiting.delete(start);
				reject(signal.reason);
			};
			waiting.add(start);
			signal.addEventListener("abort", cancel, { once: true });
		});
	}
	try {
		ensureCurrent();
		const response = await authorizedFetch(url, { signal, cache: "no-store", redirect: "error" });
		const text = await boundedText(response, GEN_UI_FILE_LIMITS.outputBytes * 6 + 64 * 1024);
		return { response, text };
	} finally {
		const next = waiting.values().next().value;
		if (next) next();
		else active--;
	}
}
export async function loadGenUiPreview(
	narratorId: string,
	file: Pick<GenUiFileReference, "toolUseId" | "toolCallId">,
	signal: AbortSignal,
): Promise<PreviewBundle> {
	const { generation } = getAuthSnapshot();
	const ensureCurrent = () => {
		signal.throwIfAborted();
		if (generation !== getAuthSnapshot().generation) throw new Error("Session changed");
	};
	const { response, text } = await fetchBuild(
		`/api/narrators/${encodeURIComponent(narratorId)}/gen-ui/preview/${encodeURIComponent(file.toolUseId)}?toolCallId=${encodeURIComponent(file.toolCallId)}`,
		signal,
		ensureCurrent,
	);
	ensureCurrent();
	if (response.status === 401) {
		await clearTokenOnSessionFailure(
			new Response(text, { status: 401, headers: response.headers }),
			generation,
		);
	}
	if (!response.ok) {
		let message = `Preview build failed (${response.status})`;
		try {
			const data = JSON.parse(text);
			if (typeof data.error === "string") message = data.error.slice(0, 2000);
		} catch {
			// Do not display arbitrary HTML returned by an upstream proxy.
		}
		throw new Error(message);
	}
	const preview = JSON.parse(text) as GenUiPreview;
	if (
		!preview ||
		typeof preview.js !== "string" ||
		typeof preview.css !== "string" ||
		typeof preview.directory !== "string" ||
		typeof preview.entry !== "string" ||
		(preview.kit && (typeof preview.kit.hash !== "string" || !preview.kit.hash)) ||
		!Array.isArray(preview.files) ||
		preview.files.length > GEN_UI_FILE_LIMITS.files ||
		!preview.files.every((path) => typeof path === "string" && path.length <= 4096) ||
		new TextEncoder().encode(preview.js + preview.css).byteLength > GEN_UI_FILE_LIMITS.outputBytes
	)
		throw new Error("Invalid preview build response");
	let runtime: UiRuntime;
	if (!preview.kit) {
		runtime = await loadBuiltinRuntime(signal);
	} else if ("bundle" in preview.kit) {
		// Historical previews carry the original workspace's kit. Never substitute the current one.
		const { bundle } = preview.kit;
		const encoder = new TextEncoder();
		if (
			!bundle ||
			typeof bundle.hash !== "string" ||
			!bundle.hash ||
			typeof bundle.js !== "string" ||
			typeof bundle.css !== "string" ||
			encoder.encode(bundle.js).byteLength > GEN_UI_KIT_LIMITS.bundleJsBytes ||
			encoder.encode(bundle.css).byteLength > GEN_UI_KIT_LIMITS.bundleCssBytes
		)
			throw new Error("Invalid component kit bundle");
		runtime = { runtimeJs: bundle.js, runtimeCss: bundle.css, kit: true, id: `kit:${bundle.hash}` };
	} else {
		runtime = await loadUiRuntime(narratorId, signal);
	}
	ensureCurrent();
	if (preview.kit && !runtime.kit)
		throw new Error("The component kit this preview was built against is unavailable");
	if (preview.kit && runtime.id !== `kit:${preview.kit.hash}`)
		throw new Error("The component kit changed after this preview was built; rebuild the preview");
	return {
		...preview,
		runtimeJs: runtime.runtimeJs,
		runtimeCss: runtime.runtimeCss,
		kitRuntime: runtime.kit,
	};
}
