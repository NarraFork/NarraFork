import { expect, test } from "bun:test";
import type { ContextUsageSnapshot } from "@shared/context-usage";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { useCurrentContextUsage } from "./use-current-context-usage";

const reported: ContextUsageSnapshot = {
	requestId: "last",
	startedAt: "2026-01-01",
	source: "usage",
	percentage: 50,
	contextWindow: 400_000,
	occupiedTokens: 200_000,
	inputCharacters: null,
	composition: null,
};

test("the saved window shows at once and does not flicker while settings are read again", async () => {
	const { window } = parseHTML("<!doctype html><html><body><main></main></body></html>");
	const previous = Object.fromEntries(
		["window", "document", "IS_REACT_ACT_ENVIRONMENT"].map((key) => [
			key,
			Object.getOwnPropertyDescriptor(globalThis, key),
		]),
	);
	Object.assign(globalThis, {
		window,
		document: window.document,
		IS_REACT_ACT_ENVIRONMENT: true,
	});
	const root = createRoot(window.document.querySelector("main") as unknown as Element);
	const shown: unknown[] = [];
	type Props = Parameters<typeof useCurrentContextUsage>;
	function Probe({ args }: { args: Props }) {
		const { snapshot, compactStart } = useCurrentContextUsage(...args);
		shown.push([snapshot?.contextWindow, snapshot?.percentage, compactStart]);
		return null;
	}
	const show = async (...args: Props) => {
		await act(async () => root.render(<Probe args={args} />));
		return shown.at(-1);
	};
	const large = { context: { window: 1_000_000, compactStart: 75 } };
	try {
		expect(await show("a", null, undefined, null)).toEqual([undefined, undefined, 95]);
		expect(await show("a", reported, undefined, 90)).toEqual([400_000, 50, 90]);
		expect(await show("a", reported, large, null)).toEqual([1_000_000, 20, 75]);
		// Any settings change starts a new read; the running request still reports its own window.
		expect(await show("a", { ...reported }, undefined, null)).toEqual([1_000_000, 20, 75]);
		// Another session must not inherit it, nor a selection whose window is unknown.
		expect(await show("b", reported, undefined, null)).toEqual([400_000, 50, 95]);
		expect(await show("b", reported, {}, null)).toEqual([400_000, 50, 95]);
		// A window the upstream named keeps the threshold sent with it.
		expect(await show("b", { ...reported, contextWindowReported: true }, large, 80)).toEqual([
			400_000, 50, 80,
		]);
		const upstream = {
			...reported,
			contextWindow: 800_000,
			percentage: 25,
			contextWindowReported: true as const,
		};
		expect(await show("reloaded", upstream, large, null)).toEqual([800_000, 25, 75]);
		const custom = { standard: { compactStart: 88 }, large: { compactStart: 64 } };
		expect(await show("reloaded", upstream, {}, null, custom)).toEqual([800_000, 25, 64]);
		expect(
			await show("b", { ...reported, contextWindowReported: true }, large, 80, custom),
		).toEqual([400_000, 50, 88]);
	} finally {
		await act(async () => root.unmount());
		for (const [key, descriptor] of Object.entries(previous))
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
	}
});
