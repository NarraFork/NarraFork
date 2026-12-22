import { expect, spyOn, test } from "bun:test";
import { setupGenUiDom } from "@frontend/components/gen-ui/test-dom";
import { api } from "@frontend/lib/api";
import { confirmAuthUser, setToken } from "@frontend/lib/api/client";
import type { HumanAttentionItem } from "@shared/human-attention";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { InlinePermission } from "../permission/InlinePermission";
import { HumanAttentionDecisionCard } from "./GlobalQuestionInbox";

function gate(id: string, plan = false): HumanAttentionItem {
	return {
		id: `permission:${id}`,
		requestId: id,
		toolCallId: `row-${id}`,
		narratorId: "owner",
		source: "permission",
		kind: plan ? "plan_approval" : "permission",
		toolName: plan ? "ExitPlanMode" : "Bash",
		narratorTitle: "Owner",
		parentNarratorId: null,
		rootNarratorId: null,
		createdAt: "2026-01-01T00:00:00Z",
		blocking: true,
		canAct: true,
		summary: id,
	};
}

const waitUntil = async (ready: () => boolean) => {
	for (let n = 0; n < 30 && !ready(); n++)
		await act(async () => {
			await Bun.sleep(2);
		});
	expect(ready()).toBe(true);
};
const fieldset = (surface: string) =>
	document.querySelector(`[data-surface="${surface}"] fieldset`);
function click(surface: string, label: string) {
	const action = [
		...document.querySelectorAll(`[data-surface="${surface}"] [data-perm-button]`),
	].find((button) => button.textContent === label);
	if (!action) throw new Error(`Missing ${label} on ${surface}: ${fieldset(surface)?.textContent}`);
	(action as HTMLButtonElement).click();
}

for (const mode of ["allow", "deny", "planReflect", "planExecute"] as const) {
	test(`${mode} is exclusive across transcript, panel and inbox after remount`, async () => {
		const dom = setupGenUiDom("gate-lock", async () => new Response(null, { status: 404 }));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const router = createRouter({
			routeTree: createRootRoute(),
			history: createMemoryHistory({ initialEntries: ["/"] }),
		});
		const first = gate("current", mode === "planReflect" || mode === "planExecute");
		if (mode === "deny") first.kind = "reflection";
		const other = gate("another");
		const pending = Promise.withResolvers<{ ok: boolean; started: boolean }>();
		const details = spyOn(api, "getHumanAttentionDetail").mockImplementation(async (id) => {
			const item = id === first.id ? first : other;
			return {
				item,
				permission: {
					id: item.requestId,
					ownerNarratorId: item.narratorId,
					toolName: item.toolName,
					inputJson: {},
					planReflectionAvailable: true,
				},
			};
		});
		const allow = spyOn(api, "approvePermission").mockReturnValue(pending.promise);
		const deny = spyOn(api, "denyPermission").mockReturnValue(pending.promise);
		const reflect = spyOn(api, "reflectPlan").mockReturnValue(pending.promise);
		const decided: string[] = [];
		const card = (surface: string, item: HumanAttentionItem) => (
			<div data-surface={surface}>
				<HumanAttentionDecisionCard
					item={item}
					inSession={surface !== "inbox"}
					onBusyChange={() => {}}
					onDecided={() => decided.push(surface)}
				/>
			</div>
		);
		const show = async (open: boolean) => {
			await act(async () =>
				dom.render(
					<QueryClientProvider client={client}>
						<RouterContextProvider router={router}>
							{open && (
								<>
									<div data-surface="transcript">
										<InlinePermission
											permission={{
												id: first.requestId,
												ownerNarratorId: first.narratorId,
												toolName: first.toolName,
												inputJson: {},
												planReflectionAvailable: true,
											}}
											onDecision={(id, action) =>
												action === "allow" ? api.approvePermission(id) : api.denyPermission(id)
											}
											onPlanReflect={api.reflectPlan}
										/>
									</div>
									{card("panel", first)}
									{card("inbox", first)}
									{card("other", other)}
								</>
							)}
						</RouterContextProvider>
					</QueryClientProvider>,
				),
			);
			if (open) await waitUntil(() => document.querySelectorAll("fieldset").length === 3);
		};
		try {
			await show(true);
			const competing = mode === "deny" ? "allow" : "deny";
			await act(async () => {
				const fromTranscript = mode === "planExecute" || mode === "planReflect";
				click(fromTranscript ? "transcript" : "panel", mode);
				// No render between these events: a disabled attribute alone cannot protect this.
				click(fromTranscript ? "panel" : "transcript", competing);
				click("inbox", competing);
			});
			expect(client.isMutating()).toBe(1);
			await show(false);
			await show(true);
			expect(fieldset("panel")?.hasAttribute("disabled")).toBe(true);
			expect(fieldset("inbox")?.hasAttribute("disabled")).toBe(true);
			expect(fieldset("other")?.hasAttribute("disabled")).toBe(false);
			for (const selector of ["[data-perm-button]", "textarea"]) {
				expect(
					document
						.querySelector(`[data-surface="transcript"] ${selector}`)
						?.hasAttribute("disabled"),
				).toBe(true);
			}
			await act(async () => {
				click("transcript", competing);
				click("panel", mode);
				click("inbox", competing);
			});
			expect([allow.mock.calls.length, deny.mock.calls.length, reflect.mock.calls.length]).toEqual([
				Number(mode === "allow" || mode === "planExecute"),
				Number(mode === "deny"),
				Number(mode === "planReflect"),
			]);
			if (mode === "deny") {
				await act(async () => confirmAuthUser(setToken("renewed"), "reader"));
				await waitUntil(() => !!fieldset("panel") && !fieldset("panel")?.hasAttribute("disabled"));
			}
			await act(async () => pending.resolve({ ok: mode !== "planExecute", started: true }));
			await waitUntil(() => !client.isMutating() && !fieldset("panel")?.hasAttribute("disabled"));
			if (mode === "planExecute") {
				// A failed approval can be retried deliberately; it must never replay on its own.
				expect(allow).toHaveBeenCalledTimes(1);
				await act(async () => click("inbox", "planExecute"));
				await waitUntil(() => !!document.querySelector('[data-surface="inbox"] [role="alert"]'));
				expect(allow).toHaveBeenCalledTimes(2);
			}
			// A reflection is not a decision, nor may a previous login advance this one.
			expect(decided).toEqual(mode === "allow" ? ["panel"] : []);
		} finally {
			pending.resolve({ ok: false, started: false });
			await dom.dispose();
			client.clear();
			for (const spy of [details, allow, deny, reflect]) spy.mockRestore();
		}
	});
}

test("a directory or device switch locks the approval and says why", async () => {
	const dom = setupGenUiDom("gate-switch", async () => new Response(null, { status: 404 }));
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const decisions: string[] = [];
	const allow = () => document.querySelector<HTMLButtonElement>("[data-perm-button]");
	try {
		await act(async () =>
			dom.render(
				<QueryClientProvider client={client}>
					<InlinePermission
						permission={{
							id: "gate",
							ownerNarratorId: "owner",
							toolName: "Bash",
							inputJson: { command: "ls" },
						}}
						onDecision={async (_id, decision) => {
							decisions.push(decision);
							return { ok: true };
						}}
					/>
				</QueryClientProvider>,
			),
		);
		expect(allow()?.hasAttribute("disabled")).toBe(false);
		const transition = ["workspaceContextTransition", "owner"];
		await act(async () => client.setQueryData(transition, true));
		expect(allow()?.hasAttribute("disabled")).toBe(true);
		expect(allow()?.parentElement?.getAttribute("title")).toBeTruthy();
		await act(async () => client.setQueryData(transition, false));
		expect(allow()?.hasAttribute("disabled")).toBe(false);
		await act(async () => allow()?.click());
		expect(decisions).toEqual(["allow"]);
	} finally {
		await dom.dispose();
		client.clear();
	}
});
