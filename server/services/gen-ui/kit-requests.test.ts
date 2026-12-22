import { beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { eventBus } from "@server/lib/event-bus";
import type { WorkspaceContext } from "@shared/workspace-context";
import {
	approveKitRequest,
	consumeKitApproval,
	dismissKitRequest,
	getKitRequest,
	getSessionKitAttention,
	hasKitApproval,
	requestKitBuild,
	resetKitRequestsForTest,
} from "./kit-requests";

beforeEach(() => resetKitRequestsForTest());

describe("component kit confirmation gate", () => {
	test("only an explicit request in the current workspace is a session decision", async () => {
		let lookups = 0;
		const workspace = async (): Promise<WorkspaceContext> => {
			lookups++;
			return {
				contextKey: "context",
				revision: 1,
				deviceId: "local",
				cwd: "/project",
				pathFlavor: "posix",
				git: { workspaceKey: "w", repositoryKey: "repo", rootPath: "/project" },
				capabilities: { switchDirectory: true },
			};
		};
		const changes: unknown[] = [];
		const changed = (event: unknown) => {
			changes.push(event);
		};
		eventBus.on("human_attention:changed", changed);
		const pending = () => getSessionKitAttention("n", workspace);
		try {
			requestKitBuild("other", "w", "build", "another narrator");
			expect(await pending()).toBeNull();
			expect(lookups).toBe(0);
			requestKitBuild("n", "other", "build", "another workspace");
			expect(await pending()).toBeNull();
			const req = requestKitBuild("n", "w", "update", "private detail");
			requestKitBuild("n", "w", "build", "duplicate");
			expect(changes).toHaveLength(3);
			const item = await pending();
			expect(item).toMatchObject({
				id: `kit:${req.id}`,
				requestId: req.id,
				source: "permission",
				narratorId: "n",
				blocking: false,
				canAct: true,
			});
			expect(JSON.stringify(item)).not.toContain("private detail");
			const gate = Promise.withResolvers<void>();
			const attempt = approveKitRequest("n", req.id, () => gate.promise);
			expect(await pending()).toEqual(item);
			gate.reject(new Error("delivery failed"));
			await expect(attempt?.notification).rejects.toThrow("delivery failed");
			expect(await pending()).toEqual(item);
			expect(changes).toHaveLength(4);
			await approveKitRequest("n", req.id, async () => {})?.notification;
			expect(await pending()).toBeNull();
			expect(changes).toHaveLength(5);
			consumeKitApproval("n", "w");
			const next = requestKitBuild("n", "w", "update", "stale");
			expect(dismissKitRequest("n", next.id)).toBe(true);
			expect(await pending()).toBeNull();
			expect(changes).toHaveLength(7);
			requestKitBuild("n", "w", "update", "expire");
			setSystemTime(new Date(Date.now() + 25 * 60 * 60_000));
			expect(await pending()).toBeNull();
			expect(changes).toEqual(Array(9).fill({ type: "human_attention:changed" }));
		} finally {
			setSystemTime();
			eventBus.off("human_attention:changed", changed);
		}
	});

	test("a build is approved only by an explicit confirmation of this narrator's request", () => {
		expect(hasKitApproval("n", "w")).toBe(false);
		const request = requestKitBuild("n", "w", "build", "no kit yet");
		expect(request?.state).toBe("pending");
		// Asking is not approving.
		expect(hasKitApproval("n", "w")).toBe(false);
		// Another narrator cannot approve with a known id.
		expect(approveKitRequest("other", request?.id ?? "")).toBeNull();
		expect(approveKitRequest("n", "wrong-id")).toBeNull();
		expect(hasKitApproval("n", "w")).toBe(false);
		expect(approveKitRequest("n", request?.id ?? "")).toMatchObject({
			newlyApproved: true,
			request: { state: "approved" },
		});
		expect(hasKitApproval("n", "w")).toBe(true);
		// The approval is scoped to the workspace it was requested for.
		expect(hasKitApproval("n", "other-workspace")).toBe(false);
	});

	test("repeated asks reuse the open request; a second confirmation does not re-notify", () => {
		const first = requestKitBuild("n", "w", "update", "stale");
		const again = requestKitBuild("n", "w", "build", "different reason");
		expect(again?.id).toBe(first?.id);
		expect(again?.kind).toBe("update");
		approveKitRequest("n", first?.id ?? "");
		expect(approveKitRequest("n", first?.id ?? "")?.newlyApproved).toBe(false);
		expect(getKitRequest("n", "w")?.state).toBe("approved");
	});

	test("a successful build spends the approval", () => {
		const request = requestKitBuild("n", "w", "build", "r");
		approveKitRequest("n", request?.id ?? "");
		consumeKitApproval("n", "w");
		expect(hasKitApproval("n", "w")).toBe(false);
		expect(getKitRequest("n", "w")).toBeNull();
		// The next build needs a new request with a new id.
		expect(requestKitBuild("n", "w", "update", "r")?.id).not.toBe(request?.id);
	});

	test("a late notification failure cannot restore a spent approval or change its replacement", async () => {
		const request = requestKitBuild("n", "w", "build", "r");
		const attempt = approveKitRequest("n", request.id, async () => {
			// A busy agent may have already acted on this approval before delivery failed.
			consumeKitApproval("n", "w");
			const replacement = requestKitBuild("n", "w", "update", "stale");
			approveKitRequest("n", replacement.id);
			throw new Error("delivery failed");
		});
		await expect(attempt?.notification).rejects.toThrow("delivery failed");
		expect(approveKitRequest("n", request.id)).toBeNull();
		expect(getKitRequest("n", "w")).toMatchObject({ kind: "update", state: "approved" });
	});

	test("joining an in-flight confirmation does not renew its approval", async () => {
		const now = Date.now();
		const request = requestKitBuild("n", "w", "build", "r");
		const delivery = Promise.withResolvers<void>();
		const first = approveKitRequest("n", request.id, () => delivery.promise);
		try {
			setSystemTime(new Date(now + 23 * 60 * 60_000));
			const second = approveKitRequest("n", request.id);
			expect(second?.notification).toBe(first?.notification);
			delivery.resolve();
			await first?.notification;
			expect(hasKitApproval("n", "w")).toBe(true);
			setSystemTime(new Date(now + 25 * 60 * 60_000));
			expect(approveKitRequest("n", request.id)).toBeNull();
		} finally {
			setSystemTime();
		}
	});

	test("failed delivery does not extend the original request lifetime", async () => {
		const now = Date.now();
		const request = requestKitBuild("n", "w", "build", "r");
		try {
			setSystemTime(new Date(now + 23 * 60 * 60_000));
			const attempt = approveKitRequest("n", request.id, () => {
				throw new Error("delivery failed");
			});
			await expect(attempt?.notification).rejects.toThrow("delivery failed");
			expect(getKitRequest("n", "w")).toEqual(request);
			setSystemTime(new Date(now + 25 * 60 * 60_000));
			expect(approveKitRequest("n", request.id)).toBeNull();
			expect(getKitRequest("n", "w")).toBeNull();
		} finally {
			setSystemTime();
		}
	});

	test("dismissing a request invalidates it; another explicit build needs fresh approval", () => {
		const request = requestKitBuild("n", "w", "build", "r");
		expect(dismissKitRequest("n", request?.id ?? "")).toBe(true);
		expect(getKitRequest("n", "w")).toBeNull();
		expect(approveKitRequest("n", request?.id ?? "")).toBeNull();
		// The agent called kit_build itself: ask again, with a fresh request.
		const explicit = requestKitBuild("n", "w", "build", "r");
		expect(explicit?.state).toBe("pending");
		expect(explicit?.id).not.toBe(request?.id);
	});

	test("an approved request cannot be dismissed out from under the agent", () => {
		const request = requestKitBuild("n", "w", "build", "r");
		approveKitRequest("n", request?.id ?? "");
		expect(dismissKitRequest("n", request?.id ?? "")).toBe(false);
		expect(hasKitApproval("n", "w")).toBe(true);
	});
});
