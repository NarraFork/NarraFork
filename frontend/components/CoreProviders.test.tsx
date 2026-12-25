import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { useQuery } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

const Block = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
mock.module("@mantine/core", () => ({
	Button: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
		<button type="button" onClick={onClick}>
			{children}
		</button>
	),
	createTheme: (theme: unknown) => theme,
	Group: Block,
	MantineProvider: Block,
	Modal: ({ opened, title, children }: { opened: boolean; title: string; children?: ReactNode }) =>
		opened ? (
			<section>
				{title}
				{children}
			</section>
		) : null,
	Stack: Block,
	Text: Block,
}));
mock.module("@mantine/dates", () => ({ DatesProvider: Block }));
mock.module("@mantine/notifications", () => ({ notifications: { show: () => {} } }));
mock.module("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module("@frontend/hooks/useAppBackground", () => ({ useAppBackground: () => {} }));
mock.module("@frontend/hooks/usePaletteChoice", () => ({
	usePaletteChoice: () => ({ accentOverride: null }),
}));
mock.module("@frontend/lib/mantine-theme", () => ({ mantineTheme: {}, mantineVariables: {} }));
mock.module("./AppNotifications", () => ({ AppNotifications: () => null }));
mock.module("./common/ImageViewerProvider", () => ({ ImageViewerProvider: Block }));

const { CoreProviders } = await import("./CoreProviders");
const { useConfirmDialog } = await import("./common/confirm-dialog-context");

const globals = new Map<string, PropertyDescriptor | undefined>();
let container: HTMLElement;
let root: Root;

beforeEach(() => {
	const { window } = parseHTML("<html><body></body></html>");
	for (const [key, value] of Object.entries({
		window,
		document: window.document,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		Event: window.Event,
		IS_REACT_ACT_ENVIRONMENT: true,
	})) {
		globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
	}
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	for (const [key, descriptor] of globals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	globals.clear();
});

function LoadedMessage() {
	const { data } = useQuery({
		queryKey: ["confirm-message-test"],
		queryFn: async () => "3 sessions",
		retry: false,
		gcTime: 0,
	});
	return <p>{data ?? "counting"}</p>;
}

function Page() {
	const confirm = useConfirmDialog();
	return (
		<button
			type="button"
			id="open"
			onClick={() => void confirm({ title: "Delete it?", message: <LoadedMessage /> })}
		>
			open
		</button>
	);
}

test("a confirmation message can load data while the dialog is open", async () => {
	await act(async () =>
		root.render(
			<CoreProviders>
				<Page />
			</CoreProviders>,
		),
	);
	await act(async () => {
		container.querySelector("#open")?.dispatchEvent(new Event("click", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	expect(container.textContent).toContain("Delete it?");
	expect(container.textContent).toContain("3 sessions");
	// The page under the dialog is still mounted.
	expect(container.querySelector("#open")).not.toBeNull();
});
