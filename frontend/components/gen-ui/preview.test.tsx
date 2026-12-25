import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { NarratorPanelVisibilityProvider } from "@frontend/components/narrator/narrator-panel-visibility";
import { useGenUI } from "@frontend/hooks/useGenUI";
import { clearToken } from "@frontend/lib/api/client";
import { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import { GEN_UI_KIT_LIMITS } from "@shared/gen-ui-kit";
import { createInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { CanvasIdentityChanged, loadGenUiPreview, type PreviewBundle } from "./preview-loader";
import { createIsolatedAppShell, createPreviewShell } from "./preview-shell";
import { PREVIEW_DEBOUNCE_MS } from "./preview-updates";
import { fileReference, previewResult } from "./test-fixtures";

const originalFetch = globalThis.fetch;
const saved = new Map<string, PropertyDescriptor | undefined>();
let root: Root;
let current: ReturnType<typeof useGenUI>;
let requests: { url: string; init?: RequestInit }[];
let nextResponse: ((signal: AbortSignal) => Promise<Response>) | undefined;
let build: number;
const i18n = createInstance();
await i18n.init({
	lng: "en",
	resources: {
		en: {
			narrator: {
				access: { denied: "Access denied" },
				genUi: { identityChanged: "Reopen this canvas" },
			},
		},
	},
});
type ProbeProps = { narratorId?: string; file?: typeof fileReference };
function Probe(props: ProbeProps) {
	return (
		<I18nextProvider i18n={i18n}>
			<MountedProbe {...props} />
		</I18nextProvider>
	);
}
function MountedProbe({ narratorId = "narrator/id", file = fileReference }: ProbeProps) {
	current = useGenUI(narratorId, file);
	return current.bundle ? <iframe title="preview" /> : null;
}
function putGlobal(key: string, value: unknown) {
	if (!saved.has(key)) saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
	Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

beforeEach(() => {
	const { window } = parseHTML("<html><head></head><body><div id='root'></div></body></html>");
	for (const [key, value] of Object.entries({
		window,
		document: window.document,
		HTMLElement: window.HTMLElement,
		localStorage: { getItem: () => "private-login-token", removeItem: () => {} },
		IS_REACT_ACT_ENVIRONMENT: true,
	}))
		putGlobal(key, value);
	root = createRoot(document.getElementById("root") as HTMLElement);
	requests = [];
	build = 0;
	nextResponse = undefined;
	globalThis.fetch = (async (input, init) => {
		const url = String(input);
		requests.push({ url, init });
		if (url.includes("/api/")) {
			build++;
			return nextResponse
				? nextResponse(init?.signal as AbortSignal)
				: Response.json(previewResult(`Build ${build}`));
		}
		return new Response(url.endsWith(".js") ? "trustedRuntime()" : ".button{color:blue}");
	}) as typeof fetch;
});
afterEach(async () => {
	await act(async () => root.unmount());
	globalThis.fetch = originalFetch;
	for (const [key, descriptor] of saved) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	saved.clear();
});

test("loads a bounded current build with authorization only on the API and refreshes from files", async () => {
	expect(requests).toHaveLength(0);
	await act(async () => root.render(<Probe />));
	expect(current.bundle?.js).toContain("Build 1");
	expect(document.querySelectorAll("iframe")).toHaveLength(1);
	expect(requests[0].url).toBe(
		"/api/narrators/narrator%2Fid/gen-ui/preview/tool%2F1?toolCallId=call%2F1",
	);
	expect(new Headers(requests[0].init?.headers).get("Authorization")).toBe(
		"Bearer private-login-token",
	);
	for (const request of requests.slice(1)) {
		expect(request.init?.credentials).toBe("omit");
		expect(new Headers(request.init?.headers).has("Authorization")).toBe(false);
	}
	await act(async () => current.reload());
	expect(current.bundle?.js).toContain("Build 2");
	expect(build).toBe(2);
});

function change(path?: string, narratorId = "narrator/id") {
	narratorWSManager.dispatchLocalFrame({
		type: "workspace_paths_changed",
		narratorId,
		changes: path ? [{ path, kind: "updated" }] : [],
		truncated: !path,
	});
}

const advance = (ms = PREVIEW_DEBOUNCE_MS) =>
	act(async () => {
		jest.advanceTimersByTime(ms);
	});

test("coalesces relevant writes, revalidates the exact view and preserves unchanged UI state", async () => {
	const sourceHash = "a".repeat(64);
	nextResponse = async () => Response.json({ ...previewResult(), sourceHash });
	await act(async () => root.render(<Probe />));
	const { bundle, revision } = current;
	jest.useFakeTimers();
	try {
		change(`${fileReference.directory}-other/App.tsx`);
		change(`${fileReference.directory}/App.tsx`, "another-session");
		await advance(60_000);
		expect(build).toBe(1);
		nextResponse = async () => new Response(null, { status: 304 });
		for (let i = 0; i < 20; i++) change(`${fileReference.directory}/parts/button.tsx`);
		await advance(PREVIEW_DEBOUNCE_MS - 1);
		expect(build).toBe(1);
		await advance(1);
		expect(build).toBe(2);
		expect(new Headers(requests.at(-1)?.init?.headers).get("If-None-Match")).toBe(
			`"${sourceHash}"`,
		);
		expect(current.bundle).toBe(bundle);
		expect(current.revision).toBe(revision);
		nextResponse = async () => Response.json({ ...previewResult(), sourceHash });
		change();
		await advance();
		expect(current.bundle).toBe(bundle);
		expect(current.revision).toBe(revision);
		nextResponse = async () =>
			Response.json({ ...previewResult("edited"), sourceHash: "b".repeat(64) });
		change();
		await advance();
		expect(build).toBe(4);
		expect(current.bundle?.js).toContain("edited");
		expect(current.revision).toBe(revision + 1);
	} finally {
		jest.useRealTimers();
	}
});

test("hidden views queue one read, edits during it are not lost and an access failure removes the frame", async () => {
	await act(async () => root.render(<Probe />));
	const gate = Promise.withResolvers<Response>();
	nextResponse = () => gate.promise;
	jest.useFakeTimers();
	try {
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
		change();
		change();
		await advance(60_000);
		expect(build).toBe(1);
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
		document.dispatchEvent(new window.Event("visibilitychange"));
		await advance();
		expect(build).toBe(2);
		expect(current.bundle?.js).toContain("Build 1");
		change();
		change();
		await advance();
		expect(build).toBe(2);
		nextResponse = async () => Response.json({ error: "Read denied" }, { status: 403 });
		await act(async () => gate.resolve(Response.json(previewResult("intermediate"))));
		await advance();
		expect(build).toBe(3);
		expect(current.error).toBe("Read denied");
		expect(current.bundle).toBeNull();
		nextResponse = undefined;
		change();
		await advance();
		expect(current.error).toBeNull();
		expect(current.bundle?.js).toContain("Build 4");
		change();
		await act(async () => root.render(null));
		await advance(60_000);
		expect(build).toBe(4);
	} finally {
		jest.useRealTimers();
	}
});

const canvasFile = { ...fileReference, canvasId: "canvas-1" };
function canvasChanged(narratorId = "narrator/id", canvasId = canvasFile.canvasId) {
	narratorWSManager.dispatchLocalFrame({ type: "canvas_changed", narratorId, canvasId });
}

function showPanel(visible: boolean) {
	return act(async () => {
		root.render(
			<NarratorPanelVisibilityProvider value={visible}>
				<Probe file={canvasFile} />
			</NarratorPanelVisibilityProvider>,
		);
	});
}

function completedWrite(
	toolName: string,
	executionTarget?: Record<string, unknown>,
	dryRun = false,
) {
	narratorWSManager.dispatchLocalFrame({
		type: "tool_completed",
		narratorId: "narrator/id",
		toolName,
		status: "success",
		metadata: { executionTarget, dryRun },
	});
}

test("completed writes refresh only the matching device, workspace and app or its kit", async () => {
	const directory = `${canvasFile.cwd}/${canvasFile.directory}`;
	const target = { deviceId: "local", canonicalPath: `${directory}/parts/view.tsx` };
	await showPanel(true);
	jest.useFakeTimers();
	try {
		await showPanel(false);
		// The local tree hook sends this before every write, including unrelated edits.
		narratorWSManager.dispatchLocalFrame({
			type: "workspace_paths_changed",
			narratorId: "narrator/id",
			toolUseId: "",
			changes: [],
			truncated: true,
		});
		completedWrite("Write", { ...target, canonicalPath: "/workspace/src/index.ts" });
		completedWrite("Edit", { ...target, canonicalPath: `${directory}-other/App.tsx` });
		completedWrite("Edit", { ...target, deviceId: "other" });
		completedWrite("Write", {
			...target,
			lexicalPath: target.canonicalPath,
			canonicalPath: `/other/${canvasFile.directory}/App.tsx`,
		});
		completedWrite("Write", { deviceId: "local", canonicalPath: "/other/.narrafork/gen_ui/kit/x" });
		completedWrite("Write");
		completedWrite("StructSed", target, true);
		completedWrite("Read", target);
		await showPanel(true);
		await advance(5000);
		expect(build).toBe(1);
		await showPanel(false);
		completedWrite("Edit", target);
		await advance(5000);
		expect(build).toBe(1);
		await showPanel(true);
		await advance();
		expect(build).toBe(2);
		completedWrite("Write", {
			deviceId: "local",
			lexicalPath: "/workspace/.narrafork/gen_ui/kit/x",
		});
		await advance();
		expect(build).toBe(3);
	} finally {
		jest.useRealTimers();
	}
});

test("a knowledge/ canvas loads by path and reloads for its own files or a moved parent", async () => {
	const directory = "/workspace/knowledge/git/graph";
	const file = {
		...fileReference,
		knowledge: true as const,
		toolUseId: "",
		toolCallId: "",
		cwd: "",
		directory,
	};
	await act(async () => root.render(<Probe file={file} />));
	expect(requests[0].url).toBe(
		"/api/narrators/narrator%2Fid/gen-ui/knowledge?deviceId=local&path=%2Fworkspace%2Fknowledge%2Fgit%2Fgraph",
	);
	jest.useFakeTimers();
	try {
		const before = build;
		change("knowledge/git/index.md");
		change("knowledge/git/graph-old/App.tsx");
		await advance(5000);
		expect(build).toBe(before);
		change("knowledge/git/graph/App.tsx");
		await advance();
		expect(build).toBe(before + 1);
		change("knowledge/git");
		await advance();
		expect(build).toBe(before + 2);
		completedWrite("Edit", { deviceId: "local", canonicalPath: `${directory}/view.tsx` });
		await advance();
		expect(build).toBe(before + 3);
	} finally {
		jest.useRealTimers();
	}
});

test("remote Windows writes use the target's case and separator semantics", async () => {
	const file = {
		...canvasFile,
		deviceId: "remote",
		cwd: "C:\\Work",
		directory: "C:\\Work\\.narrafork\\gen_ui\\Demo",
	};
	const target = {
		deviceId: file.deviceId,
		pathFlavor: "windows",
		canonicalPath: "c:/work/.narrafork/gen_ui/demo/App.tsx",
	};
	await act(async () => root.render(<Probe file={file} />));
	jest.useFakeTimers();
	try {
		completedWrite("StructSed", { ...target, deviceId: "local" });
		await advance();
		expect(build).toBe(1);
		completedWrite("StructSed", target);
		await advance();
		expect(build).toBe(2);
	} finally {
		jest.useRealTimers();
	}
});

test("background workspace panels defer the first load and coalesce only their own canvas hints", async () => {
	jest.useFakeTimers();
	try {
		await showPanel(false);
		canvasChanged();
		await advance(5000);
		expect(build).toBe(0);
		await showPanel(true);
		expect(build).toBe(1);
		const frame = document.querySelector("iframe");
		canvasChanged("different-tree");
		canvasChanged("narrator/id", "different-canvas");
		await advance();
		expect(build).toBe(1);
		await showPanel(false);
		for (let i = 0; i < 5; i++) canvasChanged();
		await advance(5000);
		expect(document.querySelector("iframe")).toBe(frame);
		expect(build).toBe(1);
		await showPanel(true);
		await advance();
		expect(current.bundle?.js).toContain("Build 2");
		expect(build).toBe(2);
		await showPanel(false);
		await showPanel(true);
		await advance(5000);
		expect(build).toBe(2);
	} finally {
		jest.useRealTimers();
	}
});

test("source changes stop stale actions and always reauthorize with the new receipt", async () => {
	const sourceHash = "a".repeat(64);
	nextResponse = async () => Response.json({ ...previewResult(), sourceHash });
	await act(async () => root.render(<Probe file={canvasFile} />));
	const gate = Promise.withResolvers<Response>();
	nextResponse = () => gate.promise;
	const next = { ...canvasFile, toolUseId: "next", toolCallId: "new-call" };
	await act(async () => root.render(<Probe file={next} narratorId="child" />));
	expect(current.bundle).toBeNull();
	expect(requests.at(-1)?.url).toBe("/api/narrators/child/gen-ui/preview/next?toolCallId=new-call");
	expect(new Headers(requests.at(-1)?.init?.headers).has("If-None-Match")).toBe(false);
	await act(async () => gate.resolve(Response.json({ ...previewResult("new"), sourceHash })));
	expect(current.bundle?.js).toContain("new");
	expect(current.bundle?.sourceHash).toBe(sourceHash);
});

test("a child subscription denial removes even a hidden iframe and cancels obsolete reads", async () => {
	await showPanel(true);
	jest.useFakeTimers();
	try {
		const deny = () =>
			act(async () => {
				narratorWSManager.dispatchLocalFrame({
					type: "subscribe_denied",
					narratorId: "narrator/id",
				});
			});
		const gate = Promise.withResolvers<Response>();
		nextResponse = () => gate.promise;
		canvasChanged();
		await advance();
		const signal = requests.at(-1)?.init?.signal;
		expect(signal?.aborted).toBe(false);
		await deny();
		expect(signal?.aborted).toBe(true);
		expect(current.error).toBeTruthy();
		expect(current.bundle).toBeNull();
		await act(async () => gate.resolve(Response.json(previewResult("obsolete"))));
		expect(document.querySelector("iframe")).toBeNull();
		nextResponse = undefined;
		await act(async () => current.reload());
		await showPanel(false);
		expect(current.bundle).not.toBeNull();
		canvasChanged();
		await deny();
		expect(document.querySelector("iframe")).toBeNull();
		await showPanel(true);
		canvasChanged();
		await advance(5000);
		expect(current.bundle).toBeNull();
		expect(build).toBe(3);
	} finally {
		jest.useRealTimers();
	}
});

test("access hints clear hidden content before reauthorization, without reusing its ETag", async () => {
	nextResponse = async () => Response.json({ ...previewResult(), sourceHash: "a".repeat(64) });
	await showPanel(true);
	await showPanel(false);
	jest.useFakeTimers();
	try {
		await act(async () => {
			narratorWSManager.dispatchLocalFrame({
				type: "narrator_access_changed",
				narratorId: "narrator/id",
			});
		});
		expect(current.bundle).toBeNull();
		await advance(5000);
		expect(build).toBe(1);
		nextResponse = async () => Response.json({ error: "Read denied" }, { status: 403 });
		await showPanel(true);
		await advance();
		expect(new Headers(requests.at(-1)?.init?.headers).has("If-None-Match")).toBe(false);
		expect(current.error).toBe("Read denied");
		expect(current.bundle).toBeNull();
	} finally {
		jest.useRealTimers();
	}
});

test("logout drops the hidden frame even before a subscription denial arrives", async () => {
	let token: string | null = "private-login-token";
	putGlobal("localStorage", {
		getItem: () => token,
		removeItem: () => {
			token = null;
		},
	});
	await showPanel(true);
	await showPanel(false);
	expect(current.bundle).not.toBeNull();
	await act(async () => clearToken());
	expect(current.bundle).toBeNull();
	expect(current.error).toBe("Access denied");
	await showPanel(true);
	expect(build).toBe(1);
});

test("identical generated JS cannot carry a stale action version across legacy responses", async () => {
	const read = (previous?: PreviewBundle) =>
		loadGenUiPreview("n", fileReference, new AbortController().signal, previous);
	const sourceHash = "a".repeat(64);
	nextResponse = async () => Response.json(previewResult());
	const legacy = await read();
	nextResponse = async () => Response.json({ ...previewResult(), sourceHash });
	const versioned = await read(legacy);
	expect(versioned.sourceHash).toBe(sourceHash);
	nextResponse = async () => Response.json(previewResult());
	expect((await read(versioned)).sourceHash).toBeUndefined();
});

test("a legacy preview can acquire the published ID on 304 without accepting a replacement identity", async () => {
	const read = (previous?: PreviewBundle) =>
		loadGenUiPreview("n", fileReference, new AbortController().signal, previous);
	const sourceHash = "b".repeat(64);
	nextResponse = async () => Response.json({ ...previewResult(), sourceHash });
	const legacy = await read();
	nextResponse = async () =>
		new Response(null, { status: 304, headers: { "X-Canvas-Id": "published" } });
	const canonical = await read(legacy);
	expect(canonical.canvasId).toBe("published");
	expect(canonical.sourceHash).toBe(sourceHash);
	expect(await read(canonical)).toBe(canonical);
	const repaired = await read({ ...canonical, publicationPending: true });
	expect(repaired.publicationPending).toBe(false);
	expect(repaired.canvasId).toBe(canonical.canvasId);
	nextResponse = async () =>
		Response.json({ ...previewResult(), sourceHash, canvasId: "different" });
	await expect(read(canonical)).rejects.toThrow(CanvasIdentityChanged);
});

test("an identity mismatch clears the frame and shows the localized recovery action", async () => {
	await showPanel(true);
	expect(current.bundle).not.toBeNull();
	nextResponse = async () => Response.json({ ...previewResult(), canvasId: "another-canvas" });
	jest.useFakeTimers();
	try {
		canvasChanged();
		await advance();
		expect(current.bundle).toBeNull();
		expect(current.error).toBe("Reopen this canvas");
	} finally {
		jest.useRealTimers();
	}
});

test("a busy server preserves the mounted frame during backoff, then retries without another edit", async () => {
	const sourceHash = "a".repeat(64);
	nextResponse = async () => Response.json({ ...previewResult(), sourceHash });
	await showPanel(true);
	const initial = current.bundle;
	jest.useFakeTimers();
	try {
		nextResponse = async () => new Response(null, { status: 429 });
		canvasChanged();
		await advance();
		expect(build).toBe(2);
		expect(current.bundle).toBe(initial);
		expect(current.error).toBeNull();
		nextResponse = async () =>
			Response.json({ ...previewResult("changed"), sourceHash: "b".repeat(64) });
		await advance(500);
		expect(build).toBe(3);
		expect(new Headers(requests.at(-1)?.init?.headers).get("If-None-Match")).toBe(
			`"${sourceHash}"`,
		);
		expect(current.bundle?.js).toContain("changed");
		nextResponse = async () => new Response(null, { status: 429 });
		canvasChanged();
		await advance();
		await showPanel(false);
		await advance(60_000);
		expect(build).toBe(4);
		expect(current.bundle?.js).toContain("changed");
	} finally {
		jest.useRealTimers();
	}
});

test("429 retry count is bounded and denial during backoff prevents any retry", async () => {
	jest.useFakeTimers();
	try {
		nextResponse = async () => Response.json({ error: "Busy" }, { status: 429 });
		await showPanel(true);
		for (let i = 0; i < 6; i++) await advance(3000);
		expect(current.error).toBe("Busy");
		expect(build).toBe(5);
		await act(async () => current.reload());
		await act(async () => {
			narratorWSManager.dispatchLocalFrame({ type: "subscribe_denied", narratorId: "narrator/id" });
		});
		await advance(60_000);
		expect(build).toBe(6);
		expect(current.bundle).toBeNull();
	} finally {
		jest.useRealTimers();
	}
});

test("closing/unmounting aborts a pending build and discards a late successful response", async () => {
	let resolve: (response: Response) => void = () => {};
	let signal: AbortSignal | undefined;
	nextResponse = (value) => {
		signal = value;
		return new Promise((done) => {
			resolve = done;
		});
	};
	await act(async () => root.render(<Probe />));
	expect(signal?.aborted).toBe(false);
	await act(async () => root.render(null));
	expect(signal?.aborted).toBe(true);
	await act(async () => resolve(Response.json(previewResult("late"))));
	expect(requests).toHaveLength(1);
	expect(document.querySelector("iframe")).toBeNull();
});

test("visible history shares the build limit and discards recycled cards still in the queue", async () => {
	const gate = Promise.withResolvers<void>();
	nextResponse = async () => {
		await gate.promise;
		return Response.json(previewResult());
	};
	const cards = [0, 1, 2, 3].map((index) => {
		const controller = new AbortController();
		const result = loadGenUiPreview(
			"n",
			{ ...fileReference, toolUseId: `card${index}`, toolCallId: `id${index}` },
			controller.signal,
		);
		return { controller, result };
	});
	expect(build).toBe(2);
	cards[2].controller.abort();
	await expect(cards[2].result).rejects.toThrow();
	gate.resolve();
	await Promise.all([cards[0].result, cards[1].result, cards[3].result]);
	expect(build).toBe(3);
	expect(requests.some(({ url }) => url.includes("card2"))).toBe(false);
	expect(requests.some(({ url }) => url.includes("card3"))).toBe(true);
});
test("switching credentials before the response cannot fetch a kit or install the previous build", async () => {
	const gate = Promise.withResolvers<Response>();
	nextResponse = () => gate.promise;
	const read = loadGenUiPreview("n", fileReference, new AbortController().signal);
	putGlobal("localStorage", { getItem: () => "second-account" });
	gate.resolve(Response.json({ ...previewResult("old"), kit: { hash: "private" } }));
	await expect(read).rejects.toThrow("Session changed");
	expect(requests).toHaveLength(1);
});

test("refresh drops the old iframe immediately and aborts any obsolete request", async () => {
	await act(async () => root.render(<Probe />));
	let signal: AbortSignal | undefined;
	nextResponse = (value) => {
		signal = value;
		return new Promise((_resolve, reject) =>
			value.addEventListener("abort", () => reject(new Error("aborted"))),
		);
	};
	await act(async () => current.reload());
	expect(current.bundle).toBeNull();
	expect(document.querySelector("iframe")).toBeNull();
	const previous = signal;
	await act(async () => current.reload());
	expect(previous?.aborted).toBe(true);
	expect(signal?.aborted).toBe(false);
});

test("API build diagnostics are visible and malformed/oversize responses are rejected", async () => {
	nextResponse = async () =>
		Response.json({ error: "App.tsx:7: Expected closing tag" }, { status: 422 });
	await act(async () => root.render(<Probe />));
	expect(current.error).toContain("App.tsx:7");
	expect(current.bundle).toBeNull();
	await act(async () => root.render(null));
	nextResponse = async () => Response.json({ error: "Preview permission denied" }, { status: 401 });
	await expect(loadGenUiPreview("n", fileReference, new AbortController().signal)).rejects.toThrow(
		"Preview permission denied",
	);
	nextResponse = async () => Response.json({ js: "bad" });
	await expect(loadGenUiPreview("n", fileReference, new AbortController().signal)).rejects.toThrow(
		"Invalid preview",
	);
	nextResponse = async () => new Response("x", { headers: { "content-length": "999999999" } });
	await expect(loadGenUiPreview("n", fileReference, new AbortController().signal)).rejects.toThrow(
		"size limit",
	);
});

test("rejects a kit changed between compilation and runtime loading", async () => {
	globalThis.fetch = (async (input) => {
		const url = String(input);
		if (url.endsWith("/bundle"))
			return Response.json({ hash: "new-runtime", js: "runtime()", css: "" });
		if (url.endsWith("/kit")) return Response.json({ status: { hash: "new-runtime" } });
		return Response.json({ ...previewResult(), kit: { hash: "compiled-runtime" } });
	}) as typeof fetch;
	await expect(
		loadGenUiPreview("kit-mismatch", fileReference, new AbortController().signal),
	).rejects.toThrow("component kit changed");
});

test("accepts the exact kit used by the compilation", async () => {
	globalThis.fetch = (async (input) => {
		const url = String(input);
		if (url.endsWith("/bundle"))
			return Response.json({ hash: "same-runtime", js: "runtime()", css: "" });
		if (url.endsWith("/kit")) return Response.json({ status: { hash: "same-runtime" } });
		return Response.json({ ...previewResult(), kit: { hash: "same-runtime" } });
	}) as typeof fetch;
	const preview = await loadGenUiPreview("kit-match", fileReference, new AbortController().signal);
	expect(preview.kitRuntime).toBe(true);
	expect(preview.runtimeJs).toBe("runtime()");
});

const originalKit = {
	hash: "original",
	js: "original()",
	css: ".original{}",
	components: [],
	hasSetup: false,
};

function loadHistoricalPreview(bundle: unknown) {
	nextResponse = async () =>
		Response.json({ ...previewResult(), kit: { hash: "original", bundle } });
	return loadGenUiPreview("narrator/id", fileReference, new AbortController().signal);
}

test("a historical preview uses its embedded kit without querying the current workspace", async () => {
	const preview = await loadHistoricalPreview(originalKit);
	expect(preview).toMatchObject({
		kitRuntime: true,
		runtimeJs: "original()",
		runtimeCss: ".original{}",
	});
	expect(requests.map(({ url }) => url)).toEqual([
		"/api/narrators/narrator%2Fid/gen-ui/preview/tool%2F1?toolCallId=call%2F1",
	]);
});

test("a mismatched or malformed embedded kit fails without fallback", async () => {
	await expect(loadHistoricalPreview({ ...originalKit, hash: "other" })).rejects.toThrow(
		"component kit changed",
	);
	for (const bundle of [
		null,
		{ ...originalKit, hash: undefined },
		{ ...originalKit, hash: ["original"] },
		{ ...originalKit, js: 42 },
		{ ...originalKit, css: null },
	]) {
		await expect(loadHistoricalPreview(bundle)).rejects.toThrow("Invalid component kit bundle");
	}
	expect(requests.every(({ url }) => url.includes("/gen-ui/preview/"))).toBe(true);
});

for (const [field, limit] of [
	["js", GEN_UI_KIT_LIMITS.bundleJsBytes],
	["css", GEN_UI_KIT_LIMITS.bundleCssBytes],
] as const) {
	test(`embedded kit ${field} has its own UTF-8 byte limit`, async () => {
		const oversized = { ...originalKit, [field]: "é".repeat(limit / 2 + 1) };
		await expect(loadHistoricalPreview(oversized)).rejects.toThrow("Invalid component kit bundle");
		expect(requests).toHaveLength(1);
	});
}

test("the file app navigation guard keeps kit code and restored values outside its own document", () => {
	const value = '</script><img src="https://example.invalid/escape">';
	const html = createIsolatedAppShell(
		{ runtimeJs: value, runtimeCss: "", js: value },
		{ colorScheme: "dark", tokenCss: "" },
		"Render failed",
		{ kit: true, restored: { note: value } },
	);
	expect(html.match(/<script>/g)).toHaveLength(1);
	expect(html.match(/<\/script>/g)).toHaveLength(1);
	expect(html).not.toContain("<img");
	const guard = html.slice(0, html.indexOf("app.srcdoc ="));
	expect(guard).toContain("frame-src 'none'");
	expect(guard).toContain("connect-src 'none'");
	expect(guard).not.toContain("example.invalid");
	expect(guard).toContain("event.source === app.contentWindow");
});
test("shell safely embeds JS/CSS with no host credentials and restricted resource connections", () => {
	const js = 'globalThis.test = "</script><script>parent.stolen=1</script>"';
	const css = '/* </style><img src="https://example.invalid/leak"> */';
	const html = createPreviewShell(
		{ ...previewResult(), js, css, runtimeJs: "runtime()", runtimeCss: css },
		{ colorScheme: "dark", tokenCss: ":root{--mantine-color-body:#000}" },
		"Render failed",
	);
	expect(html.match(/<script>/g)).toHaveLength(1);
	expect(html.match(/<\/script>/g)).toHaveLength(1);
	expect(html).not.toContain('<img src="https://example.invalid/leak">');
	expect(html).toContain("\\u003c/script\\u003e");
	expect(html).toContain("default-src 'none'");
	expect(html).toContain("connect-src 'none'");
	expect(html).not.toMatch(/MantineCore\.v[89]CssVariablesResolver/);
	expect(html).toContain("theme: builtin.theme");
	expect(html).toContain("event.source !== parent");
	expect(html).not.toContain("private-login-token");
	expect(html).not.toContain("narrafork:ui-connect");
});
