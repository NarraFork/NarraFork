import {
	authorizedFetch,
	clearTokenOnSessionFailure,
	getAuthSnapshot,
} from "@frontend/lib/api/client";
import { isCanvasId } from "@shared/canvas";
import {
	GEN_UI_FILE_LIMITS,
	type GenUiFileReference,
	type GenUiPreview,
} from "@shared/gen-ui-files";
import { GEN_UI_KIT_LIMITS } from "@shared/gen-ui-kit";
import {
	boundedText,
	forgetKitOverview,
	loadBuiltinRuntime,
	loadUiRuntime,
	type UiRuntime,
} from "./kit-client";

export class CanvasIdentityChanged extends Error {
	override readonly name = "CanvasIdentityChanged";
}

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
async function fetchBuild(
	url: string,
	signal: AbortSignal,
	ensureCurrent: () => void,
	etag?: string,
) {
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
		const response = await authorizedFetch(url, {
			signal,
			cache: "no-store",
			redirect: "error",
			headers: etag ? { "If-None-Match": etag } : undefined,
		});
		if (response.status === 304 || (!response.ok && !response.body)) return { response, text: "" };
		const text = await boundedText(response, GEN_UI_FILE_LIMITS.outputBytes * 6 + 64 * 1024);
		return { response, text };
	} finally {
		const next = waiting.values().next().value;
		if (next) next();
		else active--;
	}
}

/** Server slots are shared across browser windows. Wait outside the build queue,
 * with jitter and a hard retry budget under the view's original deadline. */
function waitForPreviewSlot(attempt: number, signal: AbortSignal) {
	signal.throwIfAborted();
	return new Promise<void>((resolve, reject) => {
		const cancel = () => {
			clearTimeout(timer);
			reject(signal.reason);
		};
		const timer = setTimeout(
			() => {
				signal.removeEventListener("abort", cancel);
				resolve();
			},
			300 * 2 ** attempt + Math.random() * 200,
		);
		signal.addEventListener("abort", cancel, { once: true });
	});
}

export async function loadGenUiPreview(
	narratorId: string,
	file: Pick<
		GenUiFileReference,
		"canvasId" | "toolUseId" | "toolCallId" | "knowledge" | "deviceId" | "directory"
	>,
	signal: AbortSignal,
	previous?: PreviewBundle,
): Promise<PreviewBundle> {
	const { generation } = getAuthSnapshot();
	// Only revalidate the mounted view. A new view or manual refresh always reads the file.
	const hash = previous?.sourceHash;
	const etag = hash && /^[0-9a-f]{64}$/.test(hash) ? `"${hash}"` : undefined;
	const ensureCurrent = () => {
		signal.throwIfAborted();
		if (generation !== getAuthSnapshot().generation) throw new Error("Session changed");
	};
	const base = `/api/narrators/${encodeURIComponent(narratorId)}/gen-ui`;
	const url = file.knowledge
		? `${base}/knowledge?${new URLSearchParams({ deviceId: file.deviceId, path: file.directory })}`
		: `${base}/preview/${encodeURIComponent(file.toolUseId)}?toolCallId=${encodeURIComponent(file.toolCallId)}`;
	let result = await fetchBuild(url, signal, ensureCurrent, etag);
	for (let attempt = 0; result.response.status === 429 && attempt < 4; attempt++) {
		ensureCurrent();
		await waitForPreviewSlot(attempt, signal);
		result = await fetchBuild(url, signal, ensureCurrent, etag);
	}
	ensureCurrent();
	const { response, text } = result;
	// Identical source bytes do not imply an identical private publication. A legacy
	// receipt can gain a binding, but a mounted frame must never switch resources.
	const checkIdentity = (id?: string) => {
		if (
			(id !== undefined && (!isCanvasId(id) || (file.canvasId && id !== file.canvasId))) ||
			(previous?.canvasId && id !== previous.canvasId)
		)
			throw new CanvasIdentityChanged();
	};
	if (response.status === 304 && etag && previous) {
		const canvasId = response.headers.get("X-Canvas-Id") ?? undefined;
		checkIdentity(canvasId);
		if (previous.publicationPending)
			return { ...previous, canvasId: canvasId ?? previous.canvasId, publicationPending: false };
		return canvasId && !previous.canvasId ? { ...previous, canvasId } : previous;
	}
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
	checkIdentity(preview?.canvasId);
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
		if (previous && previous.kit?.hash !== preview.kit.hash) forgetKitOverview(narratorId);
		runtime = await loadUiRuntime(narratorId, signal);
	}
	ensureCurrent();
	if (preview.kit && !runtime.kit)
		throw new Error("The component kit this preview was built against is unavailable");
	if (preview.kit && runtime.id !== `kit:${preview.kit.hash}`)
		throw new Error("The component kit changed after this preview was built; rebuild the preview");
	// A 200 may be unchanged. Only fall back to byte equality if both builds
	// are legacy: a newly available or withdrawn hash also changes action eligibility.
	if (
		previous &&
		previous.canvasId === preview.canvasId &&
		!!previous.publicationPending === !!preview.publicationPending &&
		previous.kit?.hash === preview.kit?.hash &&
		(hash || preview.sourceHash
			? hash === preview.sourceHash
			: previous.js === preview.js && previous.css === preview.css)
	)
		return previous;
	return {
		...preview,
		runtimeJs: runtime.runtimeJs,
		runtimeCss: runtime.runtimeCss,
		kitRuntime: runtime.kit,
	};
}
