import { describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import type { NarratorSubmissionReceipt } from "./api/narrators";
import {
	MAX_SUBMISSION_FINGERPRINT_BYTES,
	NarratorSubmissionReconciler,
	SUBMISSION_DEDUPE_WINDOW_MS,
	SubmissionOutcomeUnknown,
	submissionFingerprint,
} from "./narrator-submission";

const accepted: NarratorSubmissionReceipt = {
	status: "accepted",
	id: "buffer",
	bufferedAt: "2026-01-01",
	state: "queued",
	messageId: null,
	dedupeExpiresAt: "2026-01-08",
};
const absent = () =>
	Object.assign(new Error("Not found"), {
		status: 404,
		data: { status: "not_found", dedupeWindowMs: SUBMISSION_DEDUPE_WINDOW_MS },
	});
const unknown = () => new Error("Response lost");
function storage() {
	const data = new Map<string, string>();
	return {
		getItem: (key: string) => data.get(key) ?? null,
		setItem: (key: string, value: string) => {
			data.set(key, value);
		},
		removeItem: (key: string) => {
			data.delete(key);
		},
	};
}
function setup() {
	const store = storage();
	const reconciler = new NarratorSubmissionReconciler(store);
	const send = mock(async (_id: string) => "sent");
	const receipt = mock(async (_id: string) => accepted);
	const options = {
		scope: "user/source",
		fingerprint: "body",
		send,
		receipt,
		accepted: (_value: NarratorSubmissionReceipt) => "reconciled",
		canRetry: () => true,
	};
	return { store, reconciler, send, receipt, options };
}

describe("user submission receipt reconciliation", () => {
	test("LAN HTTP without randomUUID/subtle preserves SHA-256, initial send and same-ID receipt retry", async () => {
		const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
		const entropy = mock(globalThis.crypto.getRandomValues.bind(globalThis.crypto));
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: { getRandomValues: entropy },
		});
		try {
			const body = {
				message: "private metadata 中文",
				narratorId: "precise-target",
				document: { version: 1 },
			};
			const fingerprint = await submissionFingerprint(body);
			expect(fingerprint).toBe(createHash("sha256").update(JSON.stringify(body)).digest("hex"));
			const { reconciler, options, store, send, receipt } = setup();
			options.fingerprint = fingerprint;
			expect(await reconciler.submit(options)).toBe("sent");
			const initialId = send.mock.calls[0][0];
			expect(initialId).toMatch(/^submission-[a-f0-9]{32}$/u);
			send.mockRejectedValueOnce(unknown());
			receipt.mockRejectedValue(absent());
			await expect(reconciler.submit(options)).rejects.toBeInstanceOf(SubmissionOutcomeUnknown);
			const retryId = send.mock.calls[1][0];
			expect(retryId).not.toBe(initialId);
			const persisted = store.getItem("nf:pending-submission:user/source");
			expect(persisted).toContain(fingerprint);
			expect(persisted).not.toContain(body.message);
			expect(await new NarratorSubmissionReconciler(store).submit(options)).toBe("sent");
			expect(send.mock.calls[2][0]).toBe(retryId);
			expect(receipt.mock.calls[1][0]).toBe(retryId);
			expect(entropy).toHaveBeenCalledTimes(2);
		} finally {
			if (descriptor) Object.defineProperty(globalThis, "crypto", descriptor);
			else Reflect.deleteProperty(globalThis, "crypto");
		}
	});
	test("ordinary correlation-ID fallback remains unique when the entire Crypto object is unavailable", async () => {
		const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
		Object.defineProperty(globalThis, "crypto", { configurable: true, value: undefined });
		try {
			const { reconciler, options, send } = setup();
			options.fingerprint = await submissionFingerprint({ message: "fallback" });
			expect(options.fingerprint).toBe(
				createHash("sha256").update('{"message":"fallback"}').digest("hex"),
			);
			await reconciler.submit(options);
			await reconciler.submit(options);
			expect(send.mock.calls[0][0]).toMatch(/^submission-[A-Za-z0-9_-]+$/u);
			expect(send.mock.calls[0][0]).not.toBe(send.mock.calls[1][0]);
		} finally {
			if (descriptor) Object.defineProperty(globalThis, "crypto", descriptor);
			else Reflect.deleteProperty(globalThis, "crypto");
		}
	});
	test("metadata budget counts UTF-8 bytes and never substitutes a weaker fingerprint", async () => {
		await expect(
			submissionFingerprint("a".repeat(MAX_SUBMISSION_FINGERPRINT_BYTES)),
		).rejects.toThrow("metadata");
		await expect(
			submissionFingerprint("中".repeat(Math.ceil(MAX_SUBMISSION_FINGERPRINT_BYTES / 3))),
		).rejects.toThrow("metadata");
		expect(await submissionFingerprint({ message: "" })).toMatch(/^[a-f0-9]{64}$/u);
	});
	test("successful active sends allocate a fresh ID each time", async () => {
		const { reconciler, options, send, receipt } = setup();
		await reconciler.submit(options);
		await reconciler.submit(options);
		expect(send.mock.calls[0][0]).not.toBe(send.mock.calls[1][0]);
		expect(receipt).not.toHaveBeenCalled();
	});
	test("lost POST response checks GET and never reposts when accepted", async () => {
		const { reconciler, options, send, receipt } = setup();
		send.mockRejectedValue(unknown());
		expect(await reconciler.submit(options)).toBe("reconciled");
		expect(send).toHaveBeenCalledTimes(1);
		expect(receipt).toHaveBeenCalledWith(send.mock.calls[0][0]);
	});
	test("unknown survives reload and explicit retry GETs before reusing the exact same ID", async () => {
		const { reconciler, options, store, send, receipt } = setup();
		send.mockRejectedValue(unknown());
		receipt.mockRejectedValue(absent());
		await expect(reconciler.submit(options)).rejects.toBeInstanceOf(SubmissionOutcomeUnknown);
		const id = send.mock.calls[0][0];
		send.mockResolvedValue("sent");
		expect(await new NarratorSubmissionReconciler(store).submit(options)).toBe("sent");
		expect(receipt.mock.calls[1][0]).toBe(id);
		expect(send.mock.calls[1][0]).toBe(id);
	});
	test("unproven 404, receipt outage, changed body and canceled upload never blindly POST", async () => {
		for (const failure of [Object.assign(new Error("404"), { status: 404 }), unknown()]) {
			const { reconciler, options, send, receipt } = setup();
			send.mockRejectedValue(unknown());
			receipt.mockRejectedValue(failure);
			await expect(reconciler.submit(options)).rejects.toBeInstanceOf(SubmissionOutcomeUnknown);
			await expect(reconciler.submit(options)).rejects.toBeInstanceOf(SubmissionOutcomeUnknown);
			expect(send).toHaveBeenCalledTimes(1);
		}
		const { reconciler, options, send, receipt } = setup();
		send.mockRejectedValue(unknown());
		receipt.mockRejectedValue(absent());
		await expect(reconciler.submit(options)).rejects.toBeInstanceOf(SubmissionOutcomeUnknown);
		await expect(reconciler.submit({ ...options, fingerprint: "edited" })).rejects.toMatchObject({
			reason: "changed",
		});
		await expect(reconciler.submit({ ...options, canRetry: () => false })).rejects.toBeInstanceOf(
			SubmissionOutcomeUnknown,
		);
		expect(send).toHaveBeenCalledTimes(1);
	});
	test("seven-day expiry never automatically reposts, definitive refusal allows a new ID", async () => {
		const { store, options, send, receipt } = setup();
		let now = 1_000;
		const reconciler = new NarratorSubmissionReconciler(store, () => now);
		send.mockRejectedValue(unknown());
		receipt.mockRejectedValue(absent());
		await expect(reconciler.submit(options)).rejects.toBeInstanceOf(SubmissionOutcomeUnknown);
		expect(reconciler.startNewSubmission(options.scope)).toBe(false);
		now += SUBMISSION_DEDUPE_WINDOW_MS;
		await expect(reconciler.submit(options)).rejects.toMatchObject({ reason: "expired" });
		expect(send).toHaveBeenCalledTimes(1);
		expect(reconciler.startNewSubmission(options.scope)).toBe(true);
		send.mockResolvedValue("sent");
		await reconciler.submit(options);
		expect(send.mock.calls[0][0]).not.toBe(send.mock.calls[1][0]);
		const other = setup();
		other.send.mockRejectedValueOnce(Object.assign(new Error("forbidden"), { status: 403 }));
		await expect(other.reconciler.submit(other.options)).rejects.toThrow("forbidden");
		await other.reconciler.submit(other.options);
		expect(other.send.mock.calls[0][0]).not.toBe(other.send.mock.calls[1][0]);
	});
	test("a server error whose receipt proves non-admission is reported, not looped as unknown", async () => {
		const { reconciler, options, store, send, receipt } = setup();
		const serverError = Object.assign(new Error("Database read worker queue is full"), {
			status: 503,
			data: { error: "Database read worker queue is full", code: "DATABASE_READ_UNAVAILABLE" },
		});
		send.mockRejectedValue(serverError);
		receipt.mockRejectedValue(absent());
		// Every click used to say "result unknown" forever while the server kept refusing.
		await expect(reconciler.submit(options)).rejects.toBe(serverError);
		await expect(new NarratorSubmissionReconciler(store).submit(options)).rejects.toBe(serverError);
		const id = send.mock.calls[0][0];
		// Same content keeps its ID and still checks the receipt before POSTing again.
		expect(send.mock.calls[1][0]).toBe(id);
		expect(receipt.mock.calls.map(([value]) => value)).toEqual([id, id, id]);
		// Edited content is not blocked as "changed": the refused ID can never arrive.
		send.mockResolvedValue("sent");
		expect(await reconciler.submit({ ...options, fingerprint: "edited" })).toBe("sent");
		expect(send.mock.calls[2][0]).not.toBe(id);
		expect(store.getItem("nf:pending-submission:user/source")).toBeNull();
	});
	test("a retry of a refused ID is unresolved again until its own receipt proves refusal", async () => {
		const { options, store, send, receipt } = setup();
		send.mockRejectedValueOnce(
			Object.assign(new Error("busy"), { status: 503, data: { code: "DB_BUSY" } }),
		);
		receipt.mockRejectedValue(absent());
		await expect(new NarratorSubmissionReconciler(store).submit(options)).rejects.toThrow("busy");
		const id = send.mock.calls[0][0];
		// The retry may be admitted while both its response and receipt are lost.
		send.mockRejectedValueOnce(unknown());
		receipt.mockRejectedValueOnce(absent()).mockRejectedValueOnce(unknown());
		await expect(new NarratorSubmissionReconciler(store).submit(options)).rejects.toMatchObject({
			reason: "unknown",
		});
		expect(send.mock.calls[1][0]).toBe(id);
		// Edited content must check the original ID first, not start a second message.
		receipt.mockResolvedValueOnce(accepted);
		await expect(
			new NarratorSubmissionReconciler(store).submit({ ...options, fingerprint: "edited" }),
		).rejects.toMatchObject({ reason: "changed" });
		expect(receipt.mock.calls.at(-1)?.[0]).toBe(id);
		expect(send).toHaveBeenCalledTimes(2);
	});
	test("a refused send that the receipt finds accepted is still reconciled, never reposted", async () => {
		const { reconciler, options, send } = setup();
		send.mockRejectedValue(
			Object.assign(new Error("Internal error"), {
				status: 500,
				data: { error: "Internal error", code: "INTERNAL_ERROR" },
			}),
		);
		expect(await reconciler.submit(options)).toBe("reconciled");
		expect(send).toHaveBeenCalledTimes(1);
	});
	test("gateway errors and cut connections stay unknown and carry the failure as the cause", async () => {
		for (const failure of [
			Object.assign(new Error("Bad gateway"), { status: 502, data: { error: "<html>" } }),
			unknown(),
		]) {
			const { reconciler, options, send, receipt } = setup();
			send.mockRejectedValue(failure);
			receipt.mockRejectedValue(absent());
			const error = await reconciler.submit(options).catch((value: unknown) => value);
			expect(error).toBeInstanceOf(SubmissionOutcomeUnknown);
			expect((error as SubmissionOutcomeUnknown).reason).toBe("unknown");
			expect((error as Error).cause).toBe(failure);
			// Still unknown: other content stays blocked until the user abandons the old ID.
			await expect(reconciler.submit({ ...options, fingerprint: "edited" })).rejects.toMatchObject({
				reason: "changed",
			});
			expect(send).toHaveBeenCalledTimes(1);
		}
	});
	test("an unreadable receipt is reported as the cause of an unknown outcome", async () => {
		const { reconciler, options, send, receipt } = setup();
		send.mockRejectedValue(unknown());
		receipt.mockRejectedValue(absent());
		await expect(reconciler.submit(options)).rejects.toBeInstanceOf(SubmissionOutcomeUnknown);
		const outage = Object.assign(new Error("unavailable"), { status: 503 });
		receipt.mockRejectedValue(outage);
		const error = await reconciler.submit(options).catch((value: unknown) => value);
		expect((error as SubmissionOutcomeUnknown).reason).toBe("unknown");
		expect((error as Error).cause).toBe(outage);
		expect(send).toHaveBeenCalledTimes(1);
	});
	test("unconfirmed content can be abandoned only by the user's explicit new send", async () => {
		const { reconciler, options, send, receipt } = setup();
		send.mockRejectedValue(unknown());
		receipt.mockRejectedValue(absent());
		await expect(reconciler.submit(options)).rejects.toBeInstanceOf(SubmissionOutcomeUnknown);
		expect(reconciler.startNewSubmission(options.scope)).toBe(false);
		const edited = { ...options, fingerprint: "edited" };
		await expect(reconciler.submit(edited)).rejects.toMatchObject({ reason: "changed" });
		expect(reconciler.startNewSubmission(options.scope)).toBe(true);
		send.mockResolvedValue("sent");
		expect(await reconciler.submit(edited)).toBe("sent");
		expect(send.mock.calls[1][0]).not.toBe(send.mock.calls[0][0]);
		// With nothing pending there is nothing to abandon.
		expect(reconciler.startNewSubmission(options.scope)).toBe(true);
	});
	test("fingerprints bind content and reference identity, not just display labels", async () => {
		expect(await submissionFingerprint({ text: "@same", narratorId: "a" })).not.toBe(
			await submissionFingerprint({ text: "@same", narratorId: "b" }),
		);
	});
});
