import { assetUrl } from "@frontend/lib/base-path";
import {
	PLUGIN_UI_RUNTIME_CSS_URL,
	PLUGIN_UI_RUNTIME_JS_URL,
} from "@frontend/plugin-runtime/paths";

/** Shared by the signed-in client and the public preview. No workspace or session access. */
export interface UiRuntime {
	runtimeJs: string;
	runtimeCss: string;
	/** True when this is the project's own component kit. */
	kit: boolean;
	/** Identity of the runtime; a frame is rebuilt only when it changes. */
	id: string;
}

/** Bound network reads before collecting text, including static runtime assets. */
export async function boundedText(response: Response, maxBytes: number): Promise<string> {
	if (Number(response.headers.get("content-length")) > maxBytes) {
		await response.body?.cancel();
		throw new Error("Preview response exceeds its size limit");
	}
	const reader = response.body?.getReader();
	if (!reader) throw new Error("Empty preview response");
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > maxBytes) throw new Error("Preview response exceeds its size limit");
			text += decoder.decode(value, { stream: true });
		}
		return text + decoder.decode();
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

async function runtimeAsset(path: string): Promise<string> {
	const response = await fetch(assetUrl(path), {
		signal: AbortSignal.timeout(30_000),
		credentials: "omit",
		redirect: "error",
		referrerPolicy: "no-referrer",
	});
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`Shared UI runtime unavailable (${response.status})`);
	}
	return boundedText(response, 8 * 1024 * 1024);
}

/** Resolves with `work`, or rejects as soon as the caller stops waiting for it. */
export function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
	});
}

// The built-in runtime is the same megabyte for every card on the page and only changes
// with a host upgrade (a page load). One fetch is shared; a failure is not remembered.
let builtin: Promise<UiRuntime> | undefined;

export function loadBuiltinRuntime(signal: AbortSignal): Promise<UiRuntime> {
	if (!builtin) {
		const pending = Promise.all([
			runtimeAsset(PLUGIN_UI_RUNTIME_JS_URL),
			runtimeAsset(PLUGIN_UI_RUNTIME_CSS_URL),
		]).then(([runtimeJs, runtimeCss]): UiRuntime => ({
			runtimeJs,
			runtimeCss,
			kit: false,
			id: "builtin",
		}));
		builtin = pending;
		pending.catch(() => {
			if (builtin === pending) builtin = undefined;
		});
	}
	return unlessAborted(builtin, signal);
}

export function resetBuiltinRuntimeForTest() {
	builtin = undefined;
}
