import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import type { PluginDockPanelParams, UiRpcNotification } from "./protocol";
import { PluginUiSession } from "./runtime";
import type { PluginUiContribution } from "./types";

const params: PluginDockPanelParams = {
	panelType: "plugin",
	schemaVersion: 1,
	pluginId: "com.example.review",
	contributionId: "dashboard",
	panelInstanceId: "pui_review",
	binding: { kind: "global" },
};

const contribution: PluginUiContribution = {
	pluginId: params.pluginId,
	contributionId: params.contributionId,
	version: "1.0.0",
	title: "Review Dashboard",
	entryUrl: "/api/plugin-assets/com.example.review/1/hash/entry.js",
};

interface BootstrapMessage {
	nonce: string;
	pluginId: string;
	contributionId: string;
	panelInstanceId: string;
}

function fakeIframe(
	onBootstrap: (message: BootstrapMessage, port: MessagePort) => void,
): HTMLIFrameElement {
	return {
		contentWindow: {
			postMessage(message: unknown, _targetOrigin: string, transfer: MessagePort[]) {
				const port = transfer.at(0);
				if (!port) throw new Error("Missing transferred MessagePort");
				onBootstrap(message as BootstrapMessage, port);
			},
		},
	} as unknown as HTMLIFrameElement;
}

/** Execute the generated bridge, connected to the real session through MessageChannel. */
function shellIframe(session: PluginUiSession) {
	const { document, window } = parseHTML(session.getSrcdoc());
	const parent = {};
	const listeners = new Map<string, (event: unknown) => void>();
	const shellWindow = {
		parent,
		addEventListener: (type: string, listener: (event: unknown) => void) =>
			listeners.set(type, listener),
		removeEventListener: (type: string) => listeners.delete(type),
	};
	const script = document.querySelector("script[nonce]")?.textContent;
	if (!script) throw new Error("Shell has no inline bridge");
	new Function("window", "document", "globalThis", script)(shellWindow, document, {});
	let pluginPort: MessagePort | undefined;
	return {
		document,
		iframe: fakeIframe((bootstrap, port) => {
			pluginPort = port;
			listeners.get("message")?.({ source: parent, data: bootstrap, ports: [port] });
		}),
		post: (message: unknown) => pluginPort?.postMessage(message),
		fire: (src: string, type: "load" | "error") => {
			const asset = document.querySelector(`script[src="${src}"]`);
			if (!asset) throw new Error(`Asset was not loaded: ${src}`);
			asset.dispatchEvent(new window.Event(type));
		},
		close: () => pluginPort?.close(),
	};
}

function waitFor(predicate: () => boolean): Promise<void> {
	return new Promise((resolve, reject) => {
		const started = Date.now();
		const check = () => {
			if (predicate()) return resolve();
			if (Date.now() - started > 1_000)
				return reject(new Error("Timed out waiting for plugin session"));
			setTimeout(check, 1);
		};
		check();
	});
}

describe("PluginUiSession", () => {
	test.each([
		{ binding: { kind: "global" }, transparent: false },
		{ binding: { kind: "host-surface", surface: "settings" }, transparent: false },
		{ binding: { kind: "host-surface", surface: "overlay" }, transparent: true },
	] satisfies Array<{
		binding: PluginDockPanelParams["binding"];
		transparent: boolean;
	}>)(
		"derives transparent presentation only from the host binding: %j",
		({ binding, transparent }) => {
			const session = new PluginUiSession({
				params: { ...params, binding, viewState: { transparent: true, surface: "overlay" } },
				contribution: { ...contribution, surfaces: ["overlay"] },
			});
			try {
				for (const reload of [false, true]) {
					if (reload) session.reload();
					const { document } = parseHTML(session.getSrcdoc());
					expect(document.getElementById("plugin-shell-splash") === null).toBe(transparent);
					expect(
						document.head.querySelector("style")?.textContent?.includes("background:transparent"),
					).toBe(transparent);
				}
			} finally {
				session.dispose();
			}
		},
	);

	for (const overlay of [false, true]) {
		test.each([false, true])(
			`actual shell asset failure crashes and cancels work (overlay=${overlay}, host runtime=%s)`,
			async (hostRuntime) => {
				const notifications: UiRpcNotification[] = [];
				const states: string[] = [];
				let requestSignal: AbortSignal | undefined;
				const session = new PluginUiSession({
					params: overlay
						? { ...params, binding: { kind: "host-surface", surface: "overlay" } }
						: params,
					contribution: {
						...contribution,
						...(hostRuntime ? { runtime: "host-react" as const } : {}),
					},
					onStateChange: (snapshot) => states.push(snapshot.status),
					onNotification: (_params, notification) => notifications.push(notification),
					onRequest: ({ signal }) => {
						requestSignal = signal;
						return new Promise((_resolve, reject) =>
							signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
						);
					},
				});
				const shell = shellIframe(session);
				try {
					session.attach(shell.iframe);
					await waitFor(() => shell.document.querySelector("script[src]") !== null);
					expect(session.getSnapshot().status).toBe("ready");
					shell.post({
						protocol: "narrafork.ui/1",
						kind: "request",
						id: "in_flight",
						method: "context.get",
					});
					await waitFor(() => requestSignal !== undefined);
					const pending = session.request("slow").catch((error: Error) => error.message);
					const src = shell.document.querySelector("script[src]")?.getAttribute("src");
					if (!src) throw new Error("Shell did not load an asset");
					if (hostRuntime) expect(src).not.toBe(contribution.entryUrl);
					else expect(src).toBe(contribution.entryUrl);
					shell.fire(src, "error");
					await waitFor(() => session.getSnapshot().status === "crashed");
					expect(session.getSnapshot()).toMatchObject({
						status: "crashed",
						error: hostRuntime ? "runtime-load-failed" : "asset-load-failed",
						diagnosticId: expect.stringContaining("pui_"),
					});
					expect(states).toEqual(["connecting", "ready", "crashed"]);
					expect(requestSignal?.aborted).toBe(true);
					expect(await pending).toBe("Plugin UI session disposed");
					expect(notifications).toHaveLength(1);
					expect(notifications[0].method).toBe("plugin.lifecycle");
					await expect(session.request("context.get")).rejects.toThrow("not ready");
					if (overlay) expect(shell.document.getElementById("plugin-shell-splash")).toBeNull();
					if (hostRuntime) {
						expect(
							shell.document.querySelector(`script[src="${contribution.entryUrl}"]`),
						).toBeNull();
					}
					session.reload();
					expect(session.getSnapshot().status).toBe("registered");
					expect(session.getSnapshot().error).toBeUndefined();
				} finally {
					session.dispose();
					shell.close();
				}
			},
		);
	}

	test("normal dock entry load removes its splash and non-crash notifications stay compatible", async () => {
		const notifications: UiRpcNotification[] = [];
		const session = new PluginUiSession({
			params,
			contribution,
			onNotification: (_params, notification) => notifications.push(notification),
		});
		const shell = shellIframe(session);
		try {
			session.attach(shell.iframe);
			await waitFor(() => shell.document.querySelector("script[src]") !== null);
			expect(shell.document.getElementById("plugin-shell-splash")).not.toBeNull();
			shell.fire(contribution.entryUrl, "load");
			expect(shell.document.getElementById("plugin-shell-splash")).toBeNull();
			for (const params of [
				null,
				["crashed"],
				{ state: "ready" },
				{ reason: "asset-load-failed" },
			]) {
				shell.post({
					protocol: "narrafork.ui/1",
					kind: "notification",
					method: "plugin.lifecycle",
					params,
				});
			}
			shell.post({
				protocol: "narrafork.ui/1",
				kind: "notification",
				method: "other",
				params: { state: "crashed" },
			});
			await waitFor(() => notifications.length === 5);
			expect(session.getSnapshot().status).toBe("ready");
			shell.post({
				protocol: "narrafork.ui/1",
				kind: "notification",
				method: "plugin.lifecycle",
				params: { state: "crashed" },
			});
			await waitFor(() => session.getSnapshot().status === "crashed");
			expect(session.getSnapshot().error).toBe("Plugin UI reported a crash");
		} finally {
			session.dispose();
			shell.close();
		}
	});

	test("keeps the latest panel params across reloads", () => {
		const session = new PluginUiSession({ params, contribution });
		const updated = {
			...params,
			viewState: { tab: "details" },
			viewStateVersion: 3,
		} as const;
		session.updateParams(updated);
		expect(session.params).toEqual(updated);
		session.reload();
		expect(session.params).toEqual(updated);
		expect(() => session.updateParams({ ...updated, panelInstanceId: "another-panel" })).toThrow(
			"identity cannot change",
		);
		session.dispose();
	});

	test("binds the nonce, completes handshake, and routes request IDs", async () => {
		let session: PluginUiSession;
		let slowRequestId = "";
		let bootstrapCount = 0;
		const fake = fakeIframe((bootstrap, pluginPort) => {
			bootstrapCount += 1;
			pluginPort.addEventListener("message", (event) => {
				const request = event.data;
				if (request.method === "handshake") {
					pluginPort.postMessage({
						protocol: "narrafork.ui/1",
						kind: "response",
						id: request.id,
						result: { protocolVersion: 1, context: { panelInstanceId: bootstrap.panelInstanceId } },
					});
					return;
				}
				if (request.method === "context.get") {
					pluginPort.postMessage({
						protocol: "narrafork.ui/1",
						kind: "response",
						id: request.id,
						result: { ok: true },
					});
					return;
				}
				if (request.method === "slow") slowRequestId = request.id;
				if (request.method === "rpc.cancel") return;
			});
			pluginPort.start();
			queueMicrotask(() =>
				pluginPort.postMessage({
					protocol: "narrafork.ui/1",
					kind: "request",
					id: "plugin_handshake",
					method: "handshake",
					params: {
						nonce: bootstrap.nonce,
						protocolVersion: 1,
						pluginId: bootstrap.pluginId,
						contributionId: bootstrap.contributionId,
						panelInstanceId: bootstrap.panelInstanceId,
					},
				}),
			);
		});
		session = new PluginUiSession({ params, contribution });
		session.attach(fake);
		await waitFor(() => session.getSnapshot().status === "ready");
		session.attach(fake);
		expect(bootstrapCount).toBe(1);
		expect(session.getSnapshot().status).toBe("ready");
		expect(await session.request("context.get")).toEqual({ ok: true });
		await expect(session.request("slow", undefined, 5)).rejects.toMatchObject({ code: "TIMEOUT" });
		expect(slowRequestId).toMatch(/^ui_/);
		session.dispose();
		expect(session.getSnapshot().status).toBe("disposed");
	});

	test("resyncs presentation changed while connecting before the plugin entry loads", async () => {
		let scheme: "light" | "dark" = "light";
		const session = new PluginUiSession({
			params,
			contribution,
			getPresentation: () => ({
				tokenCss: `:root { --nf-color-body: ${scheme === "light" ? "white" : "black"}; }`,
				colorScheme: scheme,
				locale: scheme === "light" ? "en" : "zh-CN",
				localeChain: scheme === "light" ? ["en"] : ["zh-CN", "en"],
			}),
		});
		const initialShell = session.getSrcdoc();
		const received: Array<{ kind: string; method?: string; params?: unknown }> = [];
		let pluginPort: MessagePort | undefined;
		try {
			scheme = "dark";
			session.setColorScheme(scheme); // No ready port yet; this cannot be delivered.
			session.attach(
				fakeIframe((bootstrap, port) => {
					pluginPort = port;
					port.addEventListener("message", (event) => received.push(event.data));
					port.start();
					port.postMessage({
						protocol: "narrafork.ui/1",
						kind: "request",
						id: "delayed_handshake",
						method: "handshake",
						params: {
							nonce: bootstrap.nonce,
							pluginId: bootstrap.pluginId,
							contributionId: bootstrap.contributionId,
							panelInstanceId: bootstrap.panelInstanceId,
							protocolVersion: 1,
						},
					});
				}),
			);
			await waitFor(() => received.some((event) => event.kind === "response"));
			expect(received.slice(0, 3)).toMatchObject([
				{ method: "host.theme", params: { tokenCss: ":root { --nf-color-body: black; }" } },
				{ method: "host.theme", params: { colorScheme: "dark" } },
				{ method: "host.locale", params: { locale: "zh-CN", localeChain: ["zh-CN", "en"] } },
			]);
			expect(received[3].kind).toBe("response");
			expect(session.getSrcdoc()).toBe(initialShell); // No iframe reload to fix a theme.
		} finally {
			session.dispose();
			pluginPort?.close();
		}
	});

	test("fails closed when the plugin does not complete the handshake", async () => {
		const session = new PluginUiSession({ params, contribution, defaultTimeoutMs: 5 });
		session.attach(
			fakeIframe(() => {
				// Deliberately leave the transferred port silent.
			}),
		);
		await waitFor(() => session.getSnapshot().status === "crashed");
		expect(session.getSnapshot().error).toContain("handshake timed out");
		session.dispose();
	});

	test("returns structured NOT_SUPPORTED errors from an absent host handler", async () => {
		let pluginResponse: unknown;
		let pluginPortRef: MessagePort | undefined;
		const fake = fakeIframe((bootstrap, pluginPort) => {
			pluginPortRef = pluginPort;
			pluginPort.addEventListener("message", (event) => {
				const request = event.data;
				if (request.id === "missing-host") pluginResponse = request;
			});
			pluginPort.start();
			queueMicrotask(() =>
				pluginPort.postMessage({
					protocol: "narrafork.ui/1",
					kind: "request",
					id: "plugin_handshake",
					method: "handshake",
					params: {
						nonce: bootstrap.nonce,
						protocolVersion: 1,
						pluginId: bootstrap.pluginId,
						contributionId: bootstrap.contributionId,
						panelInstanceId: bootstrap.panelInstanceId,
					},
				}),
			);
		});
		const session = new PluginUiSession({ params, contribution });
		session.attach(fake);
		await waitFor(() => session.getSnapshot().status === "ready");
		pluginPortRef?.postMessage({
			protocol: "narrafork.ui/1",
			kind: "request",
			id: "missing-host",
			method: "context.get",
		});
		await waitFor(() => Boolean(pluginResponse));
		expect(pluginResponse).toMatchObject({
			kind: "response",
			error: { code: "NOT_SUPPORTED", retryable: false },
		});
		session.dispose();
	});

	test("rejects an unrecognized method with METHOD_NOT_FOUND, never a fake success", async () => {
		let pluginResponse: unknown;
		let pluginPortRef: MessagePort | undefined;
		const fake = fakeIframe((bootstrap, pluginPort) => {
			pluginPortRef = pluginPort;
			pluginPort.addEventListener("message", (event) => {
				const request = event.data;
				if (request.id === "unknown-method") pluginResponse = request;
			});
			pluginPort.start();
			queueMicrotask(() =>
				pluginPort.postMessage({
					protocol: "narrafork.ui/1",
					kind: "request",
					id: "plugin_handshake",
					method: "handshake",
					params: {
						nonce: bootstrap.nonce,
						protocolVersion: 1,
						pluginId: bootstrap.pluginId,
						contributionId: bootstrap.contributionId,
						panelInstanceId: bootstrap.panelInstanceId,
					},
				}),
			);
		});
		// Provide an onRequest handler; the unknown method must be rejected by the
		// protocol gate before reaching it.
		const session = new PluginUiSession({
			params,
			contribution,
			onRequest: () => ({ ok: true }),
		});
		session.attach(fake);
		await waitFor(() => session.getSnapshot().status === "ready");
		pluginPortRef?.postMessage({
			protocol: "narrafork.ui/1",
			kind: "request",
			id: "unknown-method",
			method: "snapshot_live",
		});
		await waitFor(() => Boolean(pluginResponse));
		expect(pluginResponse).toMatchObject({
			kind: "response",
			error: { code: "METHOD_NOT_FOUND", retryable: false },
		});
		session.dispose();
	});

	test("rejects a handshake with a mismatched nonce", async () => {
		const fake = fakeIframe((_bootstrap, pluginPort) => {
			pluginPort.start();
			pluginPort.postMessage({
				protocol: "narrafork.ui/1",
				kind: "request",
				id: "plugin_handshake",
				method: "handshake",
				params: {
					nonce: "wrong_nonce_wrong_nonce_wrong_nonce_wrong_nonce",
					protocolVersion: 1,
					pluginId: params.pluginId,
					contributionId: params.contributionId,
					panelInstanceId: params.panelInstanceId,
				},
			});
		});
		const session = new PluginUiSession({ params, contribution });
		session.attach(fake);
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(session.getSnapshot().status).not.toBe("ready");
		session.dispose();
	});

	test("injects the shared runtime only for host-react contributions", () => {
		const plain = new PluginUiSession({ params, contribution });
		const plainShell = plain.getSrcdoc();
		expect(plainShell).not.toContain("plugin-runtime/vendor.js");
		expect(plainShell).not.toContain("plugin-runtime/vendor.css");
		plain.dispose();

		const hosted = new PluginUiSession({
			params,
			contribution: { ...contribution, runtime: "host-react" },
		});
		const hostedShell = hosted.getSrcdoc();
		expect(hostedShell).toContain("plugin-runtime/vendor.js");
		expect(hostedShell).toContain("plugin-runtime/vendor.css");
		hosted.dispose();
	});

	test("mirrors the host color scheme into the shell", () => {
		const light = new PluginUiSession({
			params,
			contribution,
			getPresentation: () => ({
				tokenCss: "",
				locale: "en",
				localeChain: ["en"],
				colorScheme: "light",
			}),
		});
		expect(light.getSrcdoc()).toContain('data-mantine-color-scheme="light"');
		light.dispose();

		const dark = new PluginUiSession({ params, contribution });
		expect(dark.getSrcdoc()).toContain('data-mantine-color-scheme="dark"');
		dark.dispose();
	});
});
