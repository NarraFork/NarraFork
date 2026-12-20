import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import en from "@frontend/locales/en/narrator.json";
import zh from "@frontend/locales/zh-CN/narrator.json";
import type { WorktreeRemovalPlan, WorktreeRemovalResult } from "@shared/narrator-worktrees";
import { createInstance, type TFunction } from "i18next";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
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

const blockedPlan = (): WorktreeRemovalPlan => ({
	status: "blocked",
	digest: "a".repeat(64),
	expectedRevision: 3,
	worktree: {
		path: "/repo/.worktrees/feature",
		branch: "refs/heads/feature",
		head: null,
		detached: false,
		locked: false,
		prunable: true,
		mode: "prune",
		pruneSiblings: 0,
		present: false,
		registered: true,
		registrationId: "registration",
		state: "ready",
		dirty: false,
		dirtyFileCount: 0,
		dirtyExact: true,
		unreachableCommits: 0,
	},
	dependents: [
		{ id: "other", title: "Other task", status: "idle", kind: "primary", running: false },
		{ id: "sub", title: "Sub", status: "archived", kind: "subagent", running: false },
	],
	inventory: {
		backgroundTasks: 0,
		browserSessions: 0,
		terminals: 0,
		containers: 0,
		volumeSnapshots: 0,
		treeSnapshots: 0,
	},
	blockers: [
		{
			code: "WORKTREE_REMOVAL_DEPENDENT_NOT_ARCHIVED",
			params: { count: 1 },
			dependents: [
				{ id: "other", title: "Other task", status: "idle", kind: "primary", running: false },
			],
		},
	],
	confirmations: [],
	relocateTo: "/repo",
});
const readyPlan = (): WorktreeRemovalPlan => ({
	...blockedPlan(),
	status: "ready",
	blockers: [],
	dependents: [
		{ id: "other", title: "Other task", status: "archived", kind: "primary", running: false },
	],
	confirmations: ["force"],
});
const removed = (): WorktreeRemovalResult => ({
	outcome: "removed",
	worktree: null,
	effects: {
		relocated: 1,
		archivedSubagents: 0,
		cancelledTasks: 0,
		closedBrowsers: 0,
		closedTerminals: 0,
		prunedRegistrations: 1,
		removedTreeSnapshots: 0,
	},
	relocatedTo: "/repo",
});

const plans = mock(
	async (_id: string, _input: unknown): Promise<WorktreeRemovalPlan> => blockedPlan(),
);
const remove = mock(
	async (_id: string, _input: unknown): Promise<WorktreeRemovalResult> => removed(),
);
const archive = mock(async (_id: string) => ({}));
const reconcile = mock(async (_id: string, _input: unknown) => ({ outcome: "restored" }));
class FakeApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly data?: Record<string, unknown>,
	) {
		super(message);
	}
}
mock.module("@frontend/lib/api", () => ({
	api: {
		planNarratorWorktreeRemoval: plans,
		removeNarratorWorktree: remove,
		reconcileNarratorWorktreeRemoval: reconcile,
		archiveNarrator: archive,
	},
	ApiError: FakeApiError,
}));
let localize: TFunction | undefined;
mock.module("react-i18next", () => ({
	useTranslation: () => ({ t: localize ?? ((key: string) => key) }),
}));
mock.module("@tabler/icons-react", () => ({
	IconTrash: () => null,
	IconAlertTriangle: () => null,
}));
type Children = { children?: ReactNode };
const Wrapper = ({ children }: Children) => <div>{children}</div>;
mock.module("@mantine/core", () => ({
	Group: Wrapper,
	Stack: Wrapper,
	TextInput: Wrapper,
	Text: ({ children }: Children) => <span>{children}</span>,
	Alert: Wrapper,
	Badge: ({ children }: Children) => <span>{children}</span>,
	Divider: () => <hr />,
	Loader: () => <span>loader</span>,
	Modal: ({ opened, children }: Children & { opened: boolean }) =>
		opened ? <div data-modal>{children}</div> : null,
	Button: ({
		children,
		onClick,
		disabled,
	}: Children & { onClick?: () => void; disabled?: boolean }) => (
		<button type="button" disabled={disabled} onClick={onClick}>
			{children}
		</button>
	),
	Checkbox: ({
		label,
		checked,
		onChange,
		disabled,
	}: {
		label: string;
		checked: boolean;
		onChange: (event: { currentTarget: { checked: boolean } }) => void;
		disabled?: boolean;
	}) => (
		<label>
			<input
				type="checkbox"
				checked={checked}
				disabled={disabled}
				onChange={(event) => onChange({ currentTarget: { checked: event.currentTarget.checked } })}
			/>
			{label}
		</label>
	),
}));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { WorktreeRemovalDialog } = await import("./WorktreeRemovalDialog");
let root: Root;
let container: HTMLElement;
let removedResults: WorktreeRemovalResult[];
async function flush() {
	for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}
function buttons() {
	return [...container.querySelectorAll("button")];
}
async function click(text: string) {
	const button = buttons().find((node) => node.textContent === text);
	expect(button).toBeDefined();
	await act(async () => {
		button?.click();
		await flush();
	});
}
async function render(opened = true, path = "/repo/.worktrees/feature") {
	await act(async () => {
		root.render(
			<WorktreeRemovalDialog
				opened={opened}
				narratorId="narrator"
				worktreePath={path}
				workspaceKey="workspace"
				onClose={() => {}}
				onRemoved={(result) => removedResults.push(result)}
			/>,
		);
		await flush();
	});
}
beforeEach(async () => {
	localize = undefined;
	plans.mockClear();
	remove.mockClear();
	archive.mockClear();
	reconcile.mockClear();
	plans.mockImplementation(async () => blockedPlan());
	remove.mockImplementation(async () => removed());
	removedResults = [];
	container = window.document.createElement("div");
	window.document.body.appendChild(container);
	root = createRoot(container);
});
afterEach(async () => {
	await act(async () => {
		root.unmount();
	});
	container.remove();
});
afterAll(() => {
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
	}
});

test("shows the prunable state, dependents and the blocking reason, and refuses to submit", async () => {
	await render();
	expect(plans).toHaveBeenCalledTimes(1);
	const text = container.textContent ?? "";
	expect(text).toContain("worktree.removePruneOnly");
	expect(text).toContain("Other task");
	expect(text).toContain("worktree.removeDependentSubagent");
	// With a key-echoing `t`, an untranslated blocker falls back to its stable code.
	expect(text).toContain("WORKTREE_REMOVAL_DEPENDENT_NOT_ARCHIVED");
	// The archive action exists exactly once: only the unarchived root conversation needs it.
	expect(buttons().filter((node) => node.textContent === "worktree.removeArchive")).toHaveLength(1);
	const confirm = buttons().find((node) => node.textContent === "worktree.removeConfirm");
	expect(confirm?.disabled).toBe(true);
});

test("archiving the blocker re-reads the plan, then a confirmation unlocks the removal", async () => {
	// The dialog opens on the blocked plan; the archive-triggered re-read returns a ready one.
	plans.mockImplementation(async () => readyPlan());
	plans.mockImplementationOnce(async () => blockedPlan());
	await render();
	await click("worktree.removeArchive");
	expect(archive).toHaveBeenCalledWith("other");
	expect(plans).toHaveBeenCalledTimes(2);
	const confirm = () => buttons().find((node) => node.textContent === "worktree.removeConfirm");
	expect(confirm()?.disabled).toBe(true);
	const checkbox = container.querySelector("input[type=checkbox]") as HTMLInputElement;
	await act(async () => {
		// React derives a checkbox's change from the click event's current `checked`.
		checkbox.checked = true;
		checkbox.dispatchEvent(new window.Event("click", { bubbles: true }));
		await flush();
	});
	expect(confirm()?.disabled).toBe(false);
	await click("worktree.removeConfirm");
	expect(remove).toHaveBeenCalledTimes(1);
	expect(remove.mock.calls[0]?.[1]).toMatchObject({
		expectedRevision: 3,
		workspaceKey: "workspace",
		path: "/repo/.worktrees/feature",
		force: true,
		confirmedLoss: { head: null, dirtyFileCount: 0, unreachableCommits: 0 },
	});
	expect(removedResults).toHaveLength(1);
	expect(removedResults[0]?.outcome).toBe("removed");
});

test("retry after a failed preflight cannot reuse the prior ready plan", async () => {
	plans.mockImplementationOnce(async () => {
		throw new Error("offline");
	});
	await render();
	expect(container.textContent).toContain("offline");
	expect(buttons().some((node) => node.textContent === "worktree.removeConfirm")).toBe(false);
	await click("worktree.removeReload");
	expect(plans).toHaveBeenCalledTimes(2);
	expect(container.textContent).toContain("worktree.removePruneOnly");
});

test("shows the original error, actual effects and refresh failure instead of a success or spinner", async () => {
	plans.mockImplementationOnce(async () => ({ ...readyPlan(), confirmations: [] }));
	plans.mockImplementationOnce(async () => {
		throw new Error("lost connection");
	});
	remove.mockImplementationOnce(async () => {
		throw new FakeApiError("Git refused removal", 409, { details: { effects: removed().effects } });
	});
	await render();
	await click("worktree.removeConfirm");
	expect(removedResults).toHaveLength(0);
	expect(container.textContent).toContain("Git refused removal");
	expect(container.textContent).toContain("worktree.removeActualEffects");
	expect(container.textContent).toContain("worktree.removeRefreshFailed");
	expect(container.textContent).not.toContain("loader");
	expect(buttons().some((node) => node.textContent === "worktree.removeConfirm")).toBe(false);
	await click("worktree.removeReload");
	expect(remove).toHaveBeenCalledTimes(1);
	expect(plans).toHaveBeenCalledTimes(3);
});

for (const [language, translation] of Object.entries({ en, "zh-CN": zh })) {
	test(`${language}: blocker counts and completed actions are localized without zero actions`, async () => {
		const i18n = createInstance();
		await i18n.init({ lng: language, resources: { [language]: { translation } } });
		localize = i18n.t.bind(i18n);
		const effects = { ...removed().effects, closedTerminals: 2 };
		plans.mockImplementationOnce(async () => ({ ...readyPlan(), confirmations: [] }));
		remove.mockImplementationOnce(async () => {
			throw new FakeApiError("Git refused removal", 409, { details: { effects } });
		});
		await render();
		await click(translation.worktree.removeConfirm);
		const text = container.textContent ?? "";
		expect(text).toContain(
			translation.worktree.removeBlocker_WORKTREE_REMOVAL_DEPENDENT_NOT_ARCHIVED.replace(
				"{{count}}",
				"1",
			),
		);
		expect(text).toContain(
			translation.worktree.removeApplied_closedTerminals.replace("{{count}}", "2"),
		);
		expect(text).not.toContain(
			translation.worktree.removeApplied_cancelledTasks.replace("{{count}}", "0"),
		);
		expect(text).not.toContain("{{");
		expect(text).not.toContain("worktree.remove");
	});
}

test("pending registration verification is explicit and does not replay removal", async () => {
	plans.mockImplementationOnce(async () => ({
		...blockedPlan(),
		recovery: "unknown",
		blockers: [{ code: "WORKTREE_REMOVAL_RECOVERY_REQUIRED" }],
	}));
	plans.mockImplementationOnce(async () => readyPlan());
	await render();
	expect(reconcile).not.toHaveBeenCalled();
	expect(buttons().some((node) => node.textContent === "worktree.removeConfirm")).toBe(false);
	await click("worktree.removeReconcile");
	expect(reconcile).toHaveBeenCalledWith("narrator", {
		path: "/repo/.worktrees/feature",
		workspaceKey: "workspace",
		expectedRevision: 3,
	});
	expect(container.textContent).toContain("worktree.removeRestored");
	expect(plans).toHaveBeenCalledTimes(2);
	expect(remove).not.toHaveBeenCalled();
	expect(removedResults).toHaveLength(0);
});

test("ignored samples and hidden index warnings require explicit confirmation of the plan digest", async () => {
	const plan = readyPlan();
	plan.worktree = {
		...plan.worktree,
		mode: "remove",
		present: true,
		ignoredCount: 2,
		hiddenCount: 1,
		ignoredSamples: [".env", "data/local.sqlite"],
	};
	plan.confirmations = ["ignored"];
	plans.mockImplementationOnce(async () => plan);
	await render();
	const text = container.textContent ?? "";
	for (const key of [
		"worktree.removeIgnored",
		"worktree.removeHidden",
		"worktree.removeIgnoredConfirm",
		".env",
		"data/local.sqlite",
	])
		expect(text).toContain(key);
	const confirm = buttons().find((node) => node.textContent === "worktree.removeConfirm");
	expect(confirm?.disabled).toBe(true);
	const checkbox = container.querySelector("input[type=checkbox]") as HTMLInputElement;
	await act(async () => {
		checkbox.checked = true;
		checkbox.dispatchEvent(new window.Event("click", { bubbles: true }));
	});
	await click("worktree.removeConfirm");
	expect(remove.mock.calls[0]?.[1]).toMatchObject({
		acknowledgeIgnored: true,
		planDigest: plan.digest,
	});
	expect(remove.mock.calls[0]?.[1]).not.toHaveProperty("force");
});

test("a late plan from the last target cannot overwrite the current dialog", async () => {
	const stale = Promise.withResolvers<WorktreeRemovalPlan>();
	plans.mockImplementationOnce(async () => stale.promise);
	const next = readyPlan();
	next.worktree.path = "/repo/.worktrees/other";
	plans.mockImplementationOnce(async () => next);
	await render();
	await render(true, next.worktree.path);
	await act(async () => {
		stale.resolve(blockedPlan());
		await flush();
	});
	expect(container.textContent).toContain(next.worktree.path);
	expect(container.textContent).not.toContain("worktree.removeDependentSubagent");
	expect(container.textContent).toContain("worktree.removeForce");
});

test("a closed dialog loads nothing", async () => {
	await render(false);
	expect(plans).not.toHaveBeenCalled();
	expect(container.querySelector("[data-modal]")).toBeNull();
});

test("a present checkout says ignored files go with it, and shows loss a branch does not keep", async () => {
	plans.mockImplementation(async () => {
		const plan = readyPlan();
		plan.worktree = {
			...plan.worktree,
			mode: "remove",
			present: true,
			dirty: true,
			dirtyFileCount: 3,
			dirtyExact: false,
			unreachableCommits: 2,
		};
		return plan;
	});
	await render();
	const text = container.textContent ?? "";
	expect(text).toContain("worktree.removeIgnoredNote");
	expect(text).toContain("worktree.removeDirtyAtLeast");
	expect(text).toContain("worktree.removeUnreachable");
});

test("rows mode never offers a force confirmation, whatever an older server sends", async () => {
	plans.mockImplementation(async () => {
		const plan = readyPlan();
		plan.worktree = { ...plan.worktree, mode: "rows", present: true };
		plan.confirmations = ["force"];
		return plan;
	});
	await render();
	expect(container.querySelector("input[type=checkbox]")).toBeNull();
	const confirm = buttons().find((node) => node.textContent === "worktree.removeConfirm");
	expect(confirm?.disabled).toBe(false);
	expect(container.textContent ?? "").not.toContain("worktree.removeIgnoredNote");
});
