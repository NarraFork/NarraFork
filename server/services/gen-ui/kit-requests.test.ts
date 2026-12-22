import { beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import {
	approveKitRequest,
	consumeKitApproval,
	dismissKitRequest,
	getKitRequest,
	hasKitApproval,
	requestKitBuild,
	resetKitRequestsForTest,
} from "./kit-requests";

beforeEach(() => resetKitRequestsForTest());

describe("component kit confirmation gate", () => {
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
