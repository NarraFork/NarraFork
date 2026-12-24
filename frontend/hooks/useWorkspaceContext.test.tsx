import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { WorkspaceContext } from "@shared/workspace-context";
import { parseHTML } from "linkedom";
import type { Root } from "react-dom/client";

const keys = ["window", "document", "navigator", "IS_REACT_ACT_ENVIRONMENT"] as const;
const originals = keys.map(
	(key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
);
const { window } = parseHTML("<!doctype html><html><body></body></html>");
Object.assign(globalThis, {
	window,
	document: window.document,
	navigator: window.navigator,
	IS_REACT_ACT_ENVIRONMENT: true,
});
const listeners = mock((_filter: unknown, _callback: (event: Record<string, unknown>) => void) => ({
	_id: 1,
}));
mock.module("./useNarrator", () => ({
	useFileTreeStatus: () => ({ data: { files: [] }, refetch: async () => {} }),
}));
mock.module("./useNarratorWS", () => ({ useNarratorWS: () => {} }));
mock.module("../components/narrator/file-tree/FileTreeContent", () => ({
	FileTreeContent: ({ root }: { root: string }) => <div data-tree-root={root}>{root}</div>,
}));
mock.module("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module("@mantine/core", () => ({
	Center: ({ children }: { children?: import("react").ReactNode }) => <div>{children}</div>,
	Text: ({ children }: { children?: import("react").ReactNode }) => <span>{children}</span>,
}));
mock.module("../lib/narrator-ws-manager", () => ({
	narratorWSManager: { addListener: listeners, removeListener: () => {} },
}));
const { act } = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createRoot } = await import("react-dom/client");
const { api } = await import("../lib/api");
const {
	applyWorkspaceContext,
	latestWorkspaceContext,
	useCachedWorkspaceScope,
	useWorkspaceContext,
	workspaceContextKey,
	useSwitchWorkspaceContext,
	useUpdateExecutionDevice,
	workspaceDirectoryRequiredDeviceId,
	workspaceFileTarget,
	isWorkspaceContextIdentity,
	currentWorkspaceContext,
} = await import("./useWorkspaceContext");
const { FileTreePanel } = await import("../components/narrator/file-tree/FileTreePanel");
const old: WorkspaceContext = {
	revision: 2,
	deviceId: "local",
	cwd: "/old",
	pathFlavor: "posix",
	contextKey: "old",
	capabilities: { switchDirectory: true },
	git: { workspaceKey: "old-wk", rootPath: "/old", repositoryKey: "repo" },
};
const next: WorkspaceContext = {
	...old,
	revision: 3,
	cwd: "/new",
	contextKey: "new",
	git: { workspaceKey: "new-wk", rootPath: "/new", repositoryKey: "repo" },
};
const remote: WorkspaceContext = {
	...next,
	revision: 4,
	deviceId: "remote",
	cwd: "D:\\remote\\project",
	pathFlavor: "windows",
	contextKey: "remote",
	git: undefined,
	capabilities: { switchDirectory: false, reason: "remote directory unsupported" },
};
function DeviceProbe() {
	const { data } = useWorkspaceContext("n");
	const update = useUpdateExecutionDevice("n");
	const target = workspaceFileTarget(data);
	return (
		<>
			<output data-references>{target ? `${target.deviceId}:${target.cwd}` : "pending"}</output>
			<button type="button" onClick={() => update.mutate("remote")}>
				device
			</button>
			{update.error && <span>{update.error.message}</span>}
			<FileTreePanel narratorId="n" onOpenFile={() => {}} />
		</>
	);
}
async function mountDevices() {
	client.setQueryData(workspaceContextKey("n"), old);
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<DeviceProbe />
			</QueryClientProvider>,
		);
	});
	await act(async () => {
		await flush();
	});
}
let root: Root;
let container: HTMLElement;
let client: InstanceType<typeof QueryClient>;
function Probe() {
	const { data } = useWorkspaceContext("n");
	return <output>{data?.contextKey ?? "pending"}</output>;
}
async function flush() {
	for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}
beforeEach(() => {
	listeners.mockClear();
	client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});
afterEach(async () => {
	await act(async () => root.unmount());
	client.clear();
	container.remove();
	mock.restore();
});
afterAll(() => {
	for (const [key, value] of originals) {
		if (value) Object.defineProperty(globalThis, key, value);
		else Reflect.deleteProperty(globalThis, key);
	}
});
test("decision surfaces observe cached identity and never read a workspace on their own", async () => {
	function Scope() {
		const scope = useCachedWorkspaceScope("n");
		return <output>{scope ?? "switching"}</output>;
	}
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<Scope />
			</QueryClientProvider>,
		),
	);
	// Only a local event listener: no tab subscription and no workspace fetch.
	expect(listeners).toHaveBeenCalledTimes(1);
	expect(
		client
			.getQueryCache()
			.getAll()
			.every((q) => q.state.fetchStatus === "idle" && !q.isActive()),
	).toBe(true);
	expect(container.textContent).toBe("");
	await act(async () => {
		client.setQueryData(workspaceContextKey("n"), old);
	});
	expect(container.textContent).toBe(""); // First hydration is not a switch.
	expect(currentWorkspaceContext(client, "n")).toEqual(old);
	await act(async () => {
		listeners.mock.calls[0]?.[1]({
			type: "workspace_context_changed",
			narratorId: "n",
			current: next,
		});
	});
	expect(container.textContent).toBe(
		JSON.stringify([next.deviceId, next.contextKey, next.revision]),
	);
	const transition = ["workspaceContextTransition", "n"];
	await act(async () => {
		client.setQueryData(transition, true);
		client.setQueryData(workspaceContextKey("n"), remote);
	});
	expect(container.textContent).toBe("switching");
	expect(currentWorkspaceContext(client, "n")).toBeUndefined();
	await act(async () => {
		client.setQueryData(transition, false);
	});
	expect(container.textContent).toBe(
		JSON.stringify([remote.deviceId, remote.contextKey, remote.revision]),
	);
});
test("a refused switch keeps the draft scope; an unread context is retried until it is known", async () => {
	const { spyOn } = await import("bun:test");
	let change!: ReturnType<typeof useSwitchWorkspaceContext>;
	function Scope() {
		change = useSwitchWorkspaceContext("n");
		const scope = useCachedWorkspaceScope("n");
		return <output>{scope ?? "switching"}</output>;
	}
	const read = spyOn(api, "getWorkspaceContext").mockResolvedValue(old);
	spyOn(api, "switchWorkspaceContext").mockRejectedValue(new Error("busy"));
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<Scope />
			</QueryClientProvider>,
		),
	);
	await act(async () => {
		client.setQueryData(workspaceContextKey("n"), old);
	});
	const attempt = () =>
		act(async () => {
			change.mutate({
				expectedRevision: old.revision,
				requestId: "switch",
				target: { deviceId: "local", cwd: "/new" },
			});
			await flush();
		});
	expect(container.textContent).toBe("");
	await attempt();
	expect(container.textContent).toBe("");
	read.mockRejectedValueOnce(new Error("offline"));
	await attempt();
	expect(container.textContent).toBe("switching");
	await act(async () => {
		await Bun.sleep(2_100);
	});
	expect(container.textContent).toBe("");
	// The same retry reports a switch that did land.
	read.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(next);
	await attempt();
	await act(async () => {
		await Bun.sleep(2_100);
	});
	expect(container.textContent).toBe(
		JSON.stringify([next.deviceId, next.contextKey, next.revision]),
	);
}, 10_000);
test("a refused switch reports which device still needs a directory", () => {
	// What the device picker needs to turn the server's 409 into the directory dialog
	// instead of a red toast — and to know WHICH device to ask about.
	expect(
		workspaceDirectoryRequiredDeviceId({
			data: { code: "WORKSPACE_DIRECTORY_REQUIRED", details: { deviceId: "box-a" } },
		}),
	).toBe("box-a");
	// Unrelated failures and payloads from older servers must not open a dialog.
	expect(
		workspaceDirectoryRequiredDeviceId({ data: { code: "WORKSPACE_CONTEXT_BUSY" } }),
	).toBeNull();
	expect(
		workspaceDirectoryRequiredDeviceId({
			data: { code: "WORKSPACE_DIRECTORY_REQUIRED" },
		}),
	).toBeNull();
	expect(workspaceDirectoryRequiredDeviceId(new Error("boom"))).toBeNull();
	expect(workspaceDirectoryRequiredDeviceId(null)).toBeNull();
});
test.each([undefined, null, "", "  ", 4])(
	"unverified device identity %s stays unresolved in cache and incoming contexts",
	(deviceId) => {
		const invalid = { ...old, deviceId } as unknown as WorkspaceContext;
		expect(isWorkspaceContextIdentity(invalid)).toBe(false);
		expect(() => latestWorkspaceContext(old, invalid)).toThrow(
			"Invalid workspace context identity",
		);
		client.setQueryData(workspaceContextKey("n"), invalid);
		expect(currentWorkspaceContext(client, "n")).toBeUndefined();
		expect(workspaceFileTarget(invalid)).toBeNull();
	},
);

test("invalid WS device identity cannot overwrite the cache or release a pending transition", async () => {
	(await import("bun:test")).spyOn(api, "getWorkspaceContext").mockResolvedValue(old);
	await mountDevices();
	await act(async () => {
		client.setQueryData(["workspaceContextTransition", "n"], true);
		listeners.mock.calls[0]?.[1]({
			type: "workspace_context_changed",
			current: { ...remote, deviceId: undefined },
		});
		await flush();
	});
	expect(client.getQueryData(workspaceContextKey("n"))).toEqual(old);
	expect(client.getQueryData(["workspaceContextTransition", "n"])).toBe(true);
	expect(container.querySelector("[data-references]")?.textContent).toBe("pending");
	await act(async () => {
		listeners.mock.calls[0]?.[1]({ type: "workspace_context_changed", current: remote });
		await flush();
	});
	expect(client.getQueryData(["workspaceContextTransition", "n"])).toBe(false);
	expect(container.querySelector("[data-references]")?.textContent).toBe(
		"remote:D:\\remote\\project",
	);
});

test("action-boundary context reads revoke an already captured device as soon as switching starts", () => {
	client.setQueryData(workspaceContextKey("n"), old);
	expect(currentWorkspaceContext(client, "n")).toEqual(old);
	client.setQueryData(["workspaceContextTransition", "n"], true);
	expect(currentWorkspaceContext(client, "n")).toBeUndefined();
});

test("an older revision can never undo a completed switch", () => {
	expect(latestWorkspaceContext(next, old)).toBe(next);
	expect(latestWorkspaceContext(old, next)).toBe(next);
});
test("late context read is rejected even if it began before the switch", async () => {
	let resolve: ((value: WorkspaceContext) => void) | undefined;
	const deferred = new Promise<WorkspaceContext>((done) => {
		resolve = done;
	});
	const spy = (await import("bun:test"))
		.spyOn(api, "getWorkspaceContext")
		.mockReturnValue(deferred);
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<Probe />
			</QueryClientProvider>,
		);
		await flush();
	});
	expect(container.textContent).toBe("pending");
	await act(async () => {
		applyWorkspaceContext(client, "n", next);
		await flush();
	});
	expect(container.textContent).toBe("new");
	await act(async () => {
		resolve?.(old);
		await flush();
	});
	expect(client.getQueryData<WorkspaceContext>(workspaceContextKey("n"))).toEqual(next);
	expect(container.textContent).toBe("new");
	spy.mockRestore();
});
test("switch invalidates narrator, Git facts and worktree list, without mutating their roots", () => {
	for (const key of [
		["narrators", "n"],
		["gitWorkspace", "n"],
		["gitStatus", "new-wk"],
		["narratorWorktrees", "n"],
	])
		client.setQueryData(key, { path: "/old-file" });
	applyWorkspaceContext(client, "n", next);
	for (const key of [
		["narrators", "n"],
		["gitWorkspace", "n"],
		["gitStatus", "new-wk"],
		["narratorWorktrees", "n"],
	]) {
		expect(client.getQueryState(key)?.isInvalidated).toBe(true);
		expect(client.getQueryData<{ path: string }>(key)).toEqual({ path: "/old-file" });
	}
});
test("HTTP UI Local→remote refreshes references and tree from the same authorized revision", async () => {
	const { spyOn } = await import("bun:test");
	let resolve:
		((result: { defaultDeviceId: string; current: WorkspaceContext }) => void) | undefined;
	const response = new Promise<{ defaultDeviceId: string; current: WorkspaceContext }>((done) => {
		resolve = done;
	});
	const read = spyOn(api, "getWorkspaceContext").mockResolvedValue(old);
	const patch = spyOn(api, "updateNarratorDefaultDevice").mockReturnValue(response);
	await mountDevices();
	expect(container.querySelector("[data-references]")?.textContent).toBe("local:/old");
	expect(container.querySelector("[data-tree-root]")?.getAttribute("data-tree-root")).toBe("/old");
	await act(async () => {
		container.querySelector("button")?.click();
		await flush();
	});
	expect(container.querySelector("[data-references]")?.textContent).toBe("pending");
	expect(container.querySelector("[data-tree-root]")).toBeNull();
	read.mockResolvedValue(remote);
	await act(async () => {
		resolve?.({ defaultDeviceId: "remote", current: remote });
		await flush();
	});
	expect(patch).toHaveBeenCalledWith("n", "remote");
	expect(container.querySelector("[data-references]")?.textContent).toBe(
		"remote:D:\\remote\\project",
	);
	expect(container.querySelector("[data-tree-root]")).toBeNull();
	expect(container.textContent).toContain("fileTree.remoteUnsupported");
});
test("model WS SwitchDevice updates references/tree and late local response cannot resurrect old target", async () => {
	const { spyOn } = await import("bun:test");
	let resolve: ((value: WorkspaceContext) => void) | undefined;
	const late = new Promise<WorkspaceContext>((done) => {
		resolve = done;
	});
	spyOn(api, "getWorkspaceContext").mockReturnValue(late);
	client.setQueryData(workspaceContextKey("n"), old);
	await mountDevices();
	await act(async () => {
		listeners.mock.calls[0]?.[1]({ type: "workspace_context_changed", current: remote });
		await flush();
	});
	expect(container.querySelector("[data-references]")?.textContent).toBe(
		"remote:D:\\remote\\project",
	);
	expect(container.querySelector("[data-tree-root]")).toBeNull();
	await act(async () => {
		resolve?.(old);
		await flush();
	});
	expect(container.querySelector("[data-references]")?.textContent).toBe(
		"remote:D:\\remote\\project",
	);
	expect(client.getQueryData<WorkspaceContext>(workspaceContextKey("n"))).toEqual(remote);
});
test.each(["busy", "offline", "unsupported"])(
	"HTTP device %s failure leaves original identity and surfaces reason",
	async (reason) => {
		const { spyOn } = await import("bun:test");
		spyOn(api, "getWorkspaceContext").mockResolvedValue(old);
		spyOn(api, "updateNarratorDefaultDevice").mockRejectedValue(new Error(reason));
		await mountDevices();
		await act(async () => {
			container.querySelector("button")?.click();
			await flush();
		});
		expect(container.textContent).toContain(reason);
		expect(container.querySelector("[data-references]")?.textContent).toBe("local:/old");
	},
);
test("legacy HTTP response must get authoritative context, never infer remote cwd from local", async () => {
	const { spyOn } = await import("bun:test");
	const read = spyOn(api, "getWorkspaceContext").mockResolvedValue(old);
	spyOn(api, "updateNarratorDefaultDevice").mockImplementation(async () => {
		read.mockResolvedValue(remote);
		return { defaultDeviceId: "remote" };
	});
	await mountDevices();
	await act(async () => {
		container.querySelector("button")?.click();
		await flush();
	});
	expect(container.querySelector("[data-references]")?.textContent).toBe(
		"remote:D:\\remote\\project",
	);
	expect(container.querySelector("[data-tree-root]")).toBeNull();
});
test("acknowledged device patch with failed context read keeps references/tree disabled", async () => {
	const { spyOn } = await import("bun:test");
	const read = spyOn(api, "getWorkspaceContext").mockResolvedValue(old);
	spyOn(api, "updateNarratorDefaultDevice").mockImplementation(async () => {
		read.mockRejectedValue(new Error("context unavailable"));
		return { defaultDeviceId: "remote" };
	});
	await mountDevices();
	await act(async () => {
		container.querySelector("button")?.click();
		await flush();
	});
	expect(container.querySelector("[data-references]")?.textContent).toBe("pending");
	expect(container.querySelector("[data-tree-root]")).toBeNull();
	expect(container.textContent).toContain("context unavailable");
});
test("multiple context consumers share a single WS listener", async () => {
	(await import("bun:test")).spyOn(api, "getWorkspaceContext").mockResolvedValue(old);
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<Probe />
				<Probe />
			</QueryClientProvider>,
		);
	});
	// The initial query starts at commit. Drain its notifications before restoring window.
	await act(flush);
	expect(Array.from(container.querySelectorAll("output"), (node) => node.textContent)).toEqual([
		old.contextKey,
		old.contextKey,
	]);
	expect(listeners).toHaveBeenCalledTimes(1);
});
