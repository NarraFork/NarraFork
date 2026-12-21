import { expect, test } from "bun:test";
import { createContext, runInContext } from "node:vm";
import { createPreviewShell, type PreviewShellEvent } from "./gen-ui-preview-shell";

const theme = { colorScheme: "light" as const, tokenCss: "" };

test("inspection enforces offline CSP even for a project kit", () => {
	const source = { runtimeJs: "", runtimeCss: "" };
	const offline = createPreviewShell(source, theme, "failed", { kit: true, inspection: true });
	expect(offline).toContain("connect-src 'none'");
	expect(offline).toContain("worker-src 'none'");
	expect(offline).toContain("font-src 'none'");
	expect(offline).not.toContain("connect-src *");
	const normal = createPreviewShell(source, theme, "failed", { kit: true });
	expect(normal).toContain("connect-src *");
	expect(normal).toContain("worker-src blob:");
});

test("input requests are never allowed to execute project kits or applications", () => {
	const source = { runtimeJs: "", runtimeCss: "" };
	const request = { mode: "markup", request: true } as const;
	expect(createPreviewShell(source, theme, "failed", request)).toContain("connect-src 'none'");
	expect(() => createPreviewShell(source, theme, "failed", { ...request, kit: true })).toThrow();
	expect(() => createPreviewShell(source, theme, "failed", { request: true })).toThrow();
});

/** Exercise the emitted bootstrap, holding commits and animation frames explicitly. */
function harness(inspection = false, markup = false, interactive = true) {
	const messages: PreviewShellEvent[] = [];
	const actions: unknown[] = [];
	let active: unknown;
	const listeners = new Map<string, ((event: Record<string, unknown>) => void)[]>();
	const frames: (() => void)[] = [];
	const effects: (() => void)[] = [];
	const components = new Map<string, () => unknown>();
	const states: unknown[] = [];
	let cursor = 0;
	const parent = {
		postMessage(event: PreviewShellEvent | { type: "narrafork:canvas-port" }) {
			if (event.type !== "narrafork:canvas-port") messages.push(event);
		},
	};
	class TestTarget {
		listener?: (event: unknown) => unknown;
		addEventListener(_name: string, listener: (event: unknown) => unknown) {
			this.listener = listener;
		}
		removeEventListener() {
			this.listener = undefined;
		}
	}
	class TestElement extends TestTarget {
		matches() {
			return false;
		}
		closest() {
			return this;
		}
	}
	const listen = (name: string, fn: (event: Record<string, unknown>) => void) => {
		listeners.set(name, [...(listeners.get(name) ?? []), fn]);
	};
	const context = createContext({
		parent,
		TextEncoder,
		Element: TestElement,
		EventTarget: TestTarget,
		Event: class {
			get target(): unknown {
				return (this as unknown as { buttonElement: TestElement }).buttonElement;
			}
		},
		KeyboardEvent: class {
			get key() {
				return "Enter";
			}
		},
		MessageChannel: class {
			port1 = { postMessage: (data: unknown) => actions.push(data) };
			port2 = {};
		},
		performance: { now: () => 100 },
		requestAnimationFrame: (fn: () => void) => frames.push(fn),
		document: {
			getElementById: () => ({}),
			createElement: () => ({ remove() {} }),
			head: { appendChild() {} },
			documentElement: { dataset: {} },
			addEventListener: listen,
		},
		addEventListener: listen,
		__nfGenUiApp: () => null,
		__nfKit: {
			React: {
				Component: class {},
				createElement(type: string | (() => unknown), ...args: unknown[]) {
					if (typeof type === "function") components.set(type.name, type);
					return { type, args };
				},
				useEffect: (fn: () => void) => effects.push(fn),
				useState(initial: unknown) {
					const index = cursor++;
					if (!(index in states)) states[index] = initial;
					return [
						states[index],
						(next: unknown) => {
							states[index] = typeof next === "function" ? next(states[index]) : next;
						},
					];
				},
			},
			ReactDOMClient: { createRoot: () => ({ render() {} }) },
			components: {},
		},
	});
	context.window = context;
	Object.defineProperty(context, "event", { get: () => active });
	const html = createPreviewShell({ runtimeJs: "", runtimeCss: "" }, theme, "failed", {
		kit: true,
		inspection,
		interactive,
		restored: { draft: "preview-only" },
		mode: markup ? "markup" : "app",
	});
	const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1];
	if (!script) throw new Error("Missing shell bootstrap");
	runInContext(script, context);
	return {
		messages,
		actions,
		context,
		click(code: string, isTrusted = true) {
			const buttonElement = new TestElement();
			const event = { isTrusted, button: 0, buttonElement };
			active = event;
			try {
				for (const type of ["pointerdown", "pointerup", "click"])
					for (const listener of listeners.get(type) ?? []) listener(event);
				buttonElement.addEventListener("click", () => runInContext(code, context));
				return buttonElement.listener?.(event);
			} finally {
				active = undefined;
			}
		},
		emit(name: string, event: Record<string, unknown>) {
			for (const listener of listeners.get(name) ?? []) listener(event);
		},
		tree(nodes: unknown[]) {
			for (const listener of listeners.get("message") ?? [])
				listener({ source: parent, data: { type: "narrafork:ui-tree", nodes } });
		},
		commit() {
			cursor = 0;
			components.get(markup ? "Markup" : "AppCommitted")?.();
			for (const effect of effects.splice(0)) effect();
		},
		frame() {
			for (const fn of frames.splice(0)) fn();
		},
	};
}

test("app painted waits for commit and two frames, never root.render return", () => {
	const shell = harness();
	expect(shell.messages).toEqual([]);
	shell.commit();
	expect(shell.messages).toEqual([{ type: "narrafork:ui-ready" }]);
	shell.frame();
	expect(shell.messages).toHaveLength(1);
	shell.frame();
	expect(shell.messages.at(-1)?.type).toBe("narrafork:preview-painted");
});

test("markup handshake precedes host tree, initial empty commit is not painted", () => {
	const shell = harness(true, true);
	shell.commit();
	shell.frame();
	shell.frame();
	expect(shell.messages).toEqual([{ type: "narrafork:ui-ready" }]);
	shell.tree([]);
	shell.commit();
	shell.frame();
	shell.frame();
	expect(shell.messages.at(-1)?.type).toBe("narrafork:preview-painted");
});

test("runtime errors suppress successful paint even after offline warnings", () => {
	const shell = harness(true);
	shell.commit();
	shell.emit("securitypolicyviolation", {
		effectiveDirective: "connect-src",
		blockedURI: "https://invalid",
	});
	for (let index = 0; index < 30; index++)
		shell.emit("error", { error: new Error("x".repeat(4000)) });
	shell.frame();
	shell.frame();
	const diagnostics = shell.messages.filter(
		(event) => event.type === "narrafork:preview-diagnostic",
	);
	expect(diagnostics.length).toBeLessThanOrEqual(20);
	expect(diagnostics[0].kind).toBe("csp");
	expect(diagnostics[0].severity).toBe("warning");
	expect(diagnostics[1].severity).toBe("error");
	expect(diagnostics.every((event) => Buffer.byteLength(event.message) <= 2048)).toBe(true);
	expect(
		diagnostics.reduce((sum, event) => sum + Buffer.byteLength(event.message), 0),
	).toBeLessThanOrEqual(16384);
	expect(shell.messages.some((event) => event.type === "narrafork:preview-painted")).toBe(false);
});

test("offline resource warnings preserve painted success and reserve error reporting capacity", () => {
	const shell = harness(true);
	shell.commit();
	for (let index = 0; index < 100; index++)
		shell.emit("securitypolicyviolation", {
			effectiveDirective: "img-src",
			blockedURI: "错误😀".repeat(1000),
		});
	shell.frame();
	shell.frame();
	expect(shell.messages.some((event) => event.type === "narrafork:preview-painted")).toBe(true);
	shell.emit("unhandledrejection", { reason: new Error("actual runtime failure") });
	const diagnostics = shell.messages.filter(
		(event) => event.type === "narrafork:preview-diagnostic",
	);
	expect(diagnostics.at(-1)).toMatchObject({
		severity: "error",
		message: "actual runtime failure",
	});
	expect(diagnostics.length).toBeLessThanOrEqual(20);
	expect(diagnostics.every((event) => Buffer.byteLength(event.message) <= 2048)).toBe(true);
	expect(
		diagnostics.reduce((sum, event) => sum + Buffer.byteLength(event.message), 0),
	).toBeLessThanOrEqual(16384);
});

test("file APIs require the dispatching native click and allow a single action per click", () => {
	const shell = harness();
	expect(runInContext('canvas.sendPrompt("startup")', shell.context)).toBe(false);
	expect(shell.click('canvas.sendPrompt("synthetic")', false)).toBe(false);
	shell.click("void 0");
	expect(runInContext('canvas.sendPrompt("after click")', shell.context)).toBe(false);
	expect(shell.click('canvas.sendPrompt("send", "team"); canvas.submit({x:1})')).toBe(false);
	expect(shell.click('canvas.submit({size:"XL", notes:[false, null, 3]}, "Chosen")')).toBe(true);
	for (const method of ["fillPrompt", "openNarrator", "openFile", "openLink", "openCanvas"])
		expect(shell.click(`canvas.${method}("example")`)).toBe(true);
	expect(shell.actions).toEqual([
		{ action: "sendPrompt", value: "send", targetNarratorId: "team" },
		{
			action: "submit",
			fields: { size: "XL", notes: [false, null, 3] },
			message: "Chosen",
			value: "Chosen",
		},
		{ action: "fillPrompt", value: "example" },
		{ action: "openNarrator", value: "example" },
		{ action: "openFile", value: "example" },
		{ action: "openLink", value: "example" },
		{ action: "openCanvas", value: "example" },
	]);
	expect(shell.messages).toEqual([]);
});

test("oversized action text is rejected, not truncated or routed to a different target", () => {
	const shell = harness();
	for (const code of [
		'canvas.sendPrompt("a".repeat(2001))',
		'canvas.sendPrompt("send", "")',
		'canvas.sendPrompt("send", "not a recipient")',
		'canvas.sendPrompt("  /new do not run")',
		'canvas.openCanvas("a".repeat(2049))',
		'canvas.fillPrompt("a".repeat(4097))',
	])
		expect(shell.click(code)).toBe(false);
	expect(shell.actions).toEqual([]);
});

test("invalid direct answers are not silently truncated or converted into chat", () => {
	const shell = harness();
	for (const args of [
		"{}",
		"null",
		"{constructor:true}",
		"{__nf1:1}",
		"{nested:{x:1}}",
		"{x:Infinity}",
		"{x:Array(201).fill(1)}",
		"{x:'t'.repeat(2001)}",
		"{x:Array(4).fill('字'.repeat(2000))}",
		"{x:1}, 't'.repeat(2001)",
	])
		expect(shell.click(`canvas.submit(${args})`)).toBe(false);
	expect(shell.actions).toEqual([]);
	expect(shell.messages).toEqual([]);
});

test("inspection and public apps do not expose drafts, allow persistence or emit session actions", () => {
	for (const shell of [harness(true), harness(false, false, false)]) {
		expect(runInContext("canvas.interactive", shell.context)).toBe(false);
		expect(runInContext("canvas.restored", shell.context)).toBeNull();
		expect(runInContext("genUI.restored", shell.context)).toBeNull();
		shell.click(
			'genUI.persist({draft:1}); canvas.submit({a:"yes"}); canvas.sendPrompt("no"); genUI.submit({})',
		);
		expect(shell.messages).toEqual([]);
		expect(shell.actions).toEqual([]);
	}
});

test("inspection never forwards actions even following a trusted gesture", () => {
	for (const inspection of [false, true]) {
		const shell = harness(inspection);
		shell.emit("click", { isTrusted: true });
		runInContext('genUI.sendPrompt("hello")', shell.context);
		expect(
			shell.messages.some((event) => (event as { type: string }).type === "narrafork:ui-action"),
		).toBe(!inspection);
	}
});
