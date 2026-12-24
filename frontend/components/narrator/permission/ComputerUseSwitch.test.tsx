import { afterEach, expect, spyOn, test } from "bun:test";
import { setupGenUiDom } from "@frontend/components/gen-ui/test-dom";
import { seedCurrentUser } from "@frontend/hooks/useCurrentUser";
import { api } from "@frontend/lib/api";
import { getAuthSnapshot } from "@frontend/lib/api/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { PermEnterHintCtx } from "../tool-call/tool-call-contexts";
import { InlinePermission } from "./InlinePermission";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function show(role: "admin" | "user") {
	const dom = setupGenUiDom("desktop-switch", async () => new Response(null, { status: 404 }));
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
	});
	seedCurrentUser(client, getAuthSnapshot().generation, { id: "reader", role } as never);
	const save = spyOn(api, "updateSettings").mockResolvedValue({ agent: {} } as never);
	cleanups.push(
		() => dom.dispose(),
		() => save.mockRestore(),
	);
	const decisions: string[] = [];
	let enterActions: (() => void)[] = [() => decisions.push("stale")];
	await act(async () =>
		dom.render(
			<QueryClientProvider client={client}>
				<PermEnterHintCtx.Provider
					value={{
						focusIndex: 0,
						setFocusIndex() {},
						setButtonCount() {},
						setHasFeedback() {},
						registerActions: (actions: (() => void)[]) => {
							enterActions = actions;
						},
						activePermissionId: "request",
					}}
				>
					<InlinePermission
						permission={{
							id: "request",
							ownerNarratorId: "owner",
							toolName: "ComputerUse",
							inputJson: { action: "list_apps" },
						}}
						onDecision={async (_id, decision) => {
							decisions.push(decision);
							return { ok: true };
						}}
					/>
				</PermEnterHintCtx.Provider>
			</QueryClientProvider>,
		),
	);
	for (let n = 0; n < 20; n++) await act(async () => void (await Bun.sleep(2)));
	const row = document.querySelector('[data-testid="computer-use-switch"]');
	const input = row?.querySelector("input");
	const button = row?.querySelector("button");
	if (!input || !button) throw new Error("No switch");
	return { save, decisions, input, button, enter: () => enterActions };
}

test("an administrator turns desktop control on with the switch itself, never with Enter", async () => {
	const view = await show("admin");
	expect(view.input.hasAttribute("disabled")).toBe(false);
	// Nothing on this card is an ordinary approval, so Enter has nothing to press.
	expect(view.enter()).toEqual([]);
	expect(document.querySelectorAll("[data-perm-button]")).toHaveLength(0);
	await act(async () => {
		view.input.click();
		await Bun.sleep(5);
	});
	expect(view.save).toHaveBeenCalledWith({ agent: { computerUse: { enabled: true } } });
	expect(view.decisions).toEqual([]);
});

test("someone else sees the switch but cannot press it, and may still decline", async () => {
	const view = await show("user");
	expect(view.input.hasAttribute("disabled")).toBe(true);
	expect(document.body.textContent).toContain("adminOnly");
	await act(async () => {
		view.button.click();
		await Bun.sleep(5);
	});
	expect(view.decisions).toEqual(["deny"]);
	expect(view.save).not.toHaveBeenCalled();
});
