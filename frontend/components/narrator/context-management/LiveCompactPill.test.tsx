import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

mock.module("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module("@tabler/icons-react", () => ({ IconFold: () => null }));

let queryData: unknown;
mock.module("@tanstack/react-query", () => ({
	useQuery: () => ({ data: queryData }),
	useMutation: (options: { mutationFn: (value: boolean | null) => unknown }) => ({
		isPending: false,
		mutate: (value: boolean | null) => {
			mutations.push(value);
			options.mutationFn(value);
		},
	}),
	useQueryClient: () => ({ setQueryData: () => {} }),
}));
const mutations: Array<boolean | null> = [];
mock.module("@frontend/lib/api/live-compact", () => ({
	getLiveCompactStats: () => Promise.resolve(queryData),
	setLiveCompactOverride: (_narratorId: string, value: boolean | null) => {
		mutations.push(value);
		return Promise.resolve(queryData);
	},
}));

function element({
	children,
	component,
	opened: _opened,
	onChange: _onChange,
	middlewares: _middlewares,
	position: _position,
	width: _width,
	...props
}: {
	children?: ReactNode;
	component?: string;
	[key: string]: unknown;
}) {
	return createElement(component ?? "div", props, children);
}
mock.module("@mantine/core", () => ({
	Box: element,
	Group: element,
	Text: ({ children, ...props }: { children?: ReactNode }) =>
		createElement("span", props, children),
	UnstyledButton: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) =>
		createElement("button", { ...props, type: "button" }, children),
	Switch: ({
		checked,
		onChange,
		disabled,
	}: {
		checked: boolean;
		onChange: (event: { currentTarget: { checked: boolean } }) => void;
		disabled?: boolean;
	}) =>
		createElement("button", {
			type: "button",
			"data-testid": "live-compact-switch",
			"data-checked": String(checked),
			disabled,
			onClick: () => onChange({ currentTarget: { checked: !checked } }),
		}),
	Menu: Object.assign(element, {
		Target: element,
		Dropdown: element,
		Divider: () => createElement("hr"),
		Label: ({ children, ...props }: { children?: ReactNode }) =>
			createElement("div", props, children),
		Item: ({
			children,
			onClick,
			...props
		}: {
			children?: ReactNode;
			onClick?: () => void;
			[key: string]: unknown;
		}) => createElement("button", { ...props, type: "button", onClick }, children),
	}),
}));

const { LiveCompactPill } = await import("./LiveCompactPill");

let root: Root;
let container: HTMLElement;
const savedGlobals = new Map<string, PropertyDescriptor | undefined>();

function stats(overrides: Record<string, unknown> = {}) {
	return {
		enabled: true,
		globalEnabled: true,
		overrideEnabled: null,
		preset: "latest",
		step: 3,
		folds: 2,
		counters: { l1Folds: 1, l2Folds: 2, l3Folds: 3, reads: 4, savedTokens: 12_000 },
		tau: 10,
		offloadPrior: 0.1,
		rent: { done: 0, active: 0, summary: 0 },
		lastDecision: { mode: "done", urgent: false, authorizedCount: 0 },
		...overrides,
	};
}

async function render() {
	await act(() =>
		root.render(createElement(LiveCompactPill, { narratorId: "narrator-1" })),
	);
}

beforeEach(() => {
	const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
	for (const [key, value] of Object.entries({
		window,
		document: window.document,
		HTMLElement: window.HTMLElement,
		IS_REACT_ACT_ENVIRONMENT: true,
	})) {
		savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	container = window.document.getElementById("root") as unknown as HTMLElement;
	root = createRoot(container);
	queryData = stats();
	mutations.length = 0;
});

afterEach(async () => {
	await act(() => root.unmount());
	for (const [key, descriptor] of savedGlobals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	savedGlobals.clear();
});

test("is hidden while the global switch is off and no session override turns it on", async () => {
	queryData = stats({ enabled: false, globalEnabled: false, overrideEnabled: null });
	await render();
	expect(container.textContent).toBe("");
});

test("shows the fold count and menu counters when active, and the switch overrides the session", async () => {
	await render();
	expect(container.textContent).toContain("liveCompactPill");
	expect(container.textContent).toContain("· 2");
	expect(container.textContent).toContain("liveCompactPreset");
	expect(container.textContent).toContain("liveCompactCounters");
	const toggle = container.querySelector('[data-testid="live-compact-switch"]') as HTMLElement;
	expect(toggle.getAttribute("data-checked")).toBe("true");
	await act(() => {
		toggle.click();
	});
	// Turning it off differs from the global switch, so the override is explicit `false`.
	expect(mutations).toContain(false);
	expect(mutations).not.toContain(null);
});

test("a session override shows even while the global switch is off, with a follow-global action", async () => {
	queryData = stats({ enabled: true, globalEnabled: false, overrideEnabled: true });
	await render();
	expect(container.textContent).toContain("liveCompactPill");
	expect(container.textContent).toContain("liveCompactGlobalOff");
	const follow = [...container.querySelectorAll("button")].find(
		(node) => node.textContent === "liveCompactFollowGlobal",
	) as HTMLElement | undefined;
	expect(follow).toBeDefined();
	await act(() => {
		follow!.click();
	});
	expect(mutations).toContain(null);
});
