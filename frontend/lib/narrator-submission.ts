import { sha256 } from "@noble/hashes/sha2.js";
import type { NarratorSubmissionReceipt } from "./api/narrators";

export const SUBMISSION_DEDUPE_WINDOW_MS = 604_800_000;
/** Text plus its bounded document sidecar; attachment bytes are never fingerprinted here. */
export const MAX_SUBMISSION_FINGERPRINT_BYTES = 4 * 1024 * 1024;
let submissionSequence = 0;
/** Correlation only, never an authorization token. getRandomValues also works on LAN HTTP. */
function createSubmissionId(): string {
	if (globalThis.crypto?.getRandomValues) {
		const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
		return `submission-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
	}
	// Match ordinary composer draft IDs on older runtimes with no Crypto object at all.
	return `submission-${Date.now().toString(36)}-${++submissionSequence}-${Math.random().toString(36).slice(2)}`;
}
interface PendingSubmission {
	id: string;
	startedAt: number;
	fingerprint: string;
	/**
	 * The server itself answered this ID with an error and its receipt then proved the
	 * message was not admitted. Same content still retries under this ID; other content
	 * may start a new ID, since nothing of this one can arrive later.
	 */
	refused?: boolean;
}
export class SubmissionOutcomeUnknown extends Error {
	constructor(
		public readonly reason: "unknown" | "expired" | "changed" = "unknown",
		options?: { cause?: unknown },
	) {
		super(`submissionReceipt_${reason}`, options);
		this.name = "SubmissionOutcomeUnknown";
	}
}
/**
 * An error body only NarraFork's own handler writes (every app error carries a `code`).
 * A gateway 502/504 or a cut connection has none: the request may still be running there.
 */
function isServerAnswer(error: unknown): boolean {
	const failure = error as ReceiptError | undefined;
	return (
		typeof failure?.status === "number" &&
		failure.status >= 500 &&
		typeof failure.data?.code === "string" &&
		failure.data.code.length > 0
	);
}
interface ReceiptError {
	status?: number;
	data?: { status?: string; dedupeWindowMs?: number; code?: string };
}
interface SubmissionStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}

/** Only unresolved IDs survive reloads. No body, title, credential, or file bytes are stored. */
export class NarratorSubmissionReconciler {
	private pending = new Map<string, PendingSubmission>();
	/** IDs whose expiry or unconfirmed earlier content the user was shown. */
	private abandonable = new Map<string, string>();
	/**
	 * Called only by an explicit user action after the user was told the previous
	 * submission expired or is unconfirmed with other content; never a retry.
	 */
	startNewSubmission(scope: string): boolean {
		const pending = this.read(scope);
		if (!pending) return true;
		if (this.abandonable.get(scope) !== pending.id) return false;
		this.abandonable.delete(scope);
		this.write(scope);
		return true;
	}
	constructor(
		private storage?: SubmissionStorage,
		private now = Date.now,
	) {}
	private key(scope: string) {
		return `nf:pending-submission:${scope}`;
	}
	private read(scope: string): PendingSubmission | undefined {
		try {
			const raw = this.storage?.getItem(this.key(scope));
			if (raw) {
				const value = JSON.parse(raw) as PendingSubmission;
				if (
					typeof value.id === "string" &&
					typeof value.fingerprint === "string" &&
					Number.isFinite(value.startedAt) &&
					(value.refused === undefined || typeof value.refused === "boolean")
				)
					return value;
			}
		} catch {
			/* Memory remains a safe guard when storage is unavailable. */
		}
		return this.pending.get(scope);
	}
	private write(scope: string, value?: PendingSubmission) {
		if (value) this.pending.set(scope, value);
		else this.pending.delete(scope);
		try {
			if (value) this.storage?.setItem(this.key(scope), JSON.stringify(value));
			else this.storage?.removeItem(this.key(scope));
		} catch {
			/* Do not drop the in-memory unresolved ID. */
		}
	}
	async submit<T>(options: {
		scope: string;
		fingerprint: string;
		send(id: string): Promise<T>;
		receipt(id: string): Promise<NarratorSubmissionReceipt>;
		accepted(receipt: NarratorSubmissionReceipt): T;
		canRetry(): boolean;
	}): Promise<T> {
		let pending = this.read(options.scope);
		if (pending?.refused && pending.fingerprint !== options.fingerprint) {
			this.write(options.scope);
			pending = undefined;
		}
		const reconcile = async (value: PendingSubmission): Promise<T | undefined> => {
			try {
				const receipt = await options.receipt(value.id);
				if (receipt.status !== "accepted") throw new SubmissionOutcomeUnknown();
				this.write(options.scope);
				// A newer body is never silently treated as the already accepted old body.
				if (value.fingerprint !== options.fingerprint)
					throw new SubmissionOutcomeUnknown("changed");
				return options.accepted(receipt);
			} catch (error) {
				if (error instanceof SubmissionOutcomeUnknown) throw error;
				const failure = error as ReceiptError;
				const elapsed = this.now() - value.startedAt;
				if (
					failure.status === 410 ||
					(failure.status === 404 &&
						failure.data?.status === "not_found" &&
						elapsed >= SUBMISSION_DEDUPE_WINDOW_MS)
				) {
					this.abandonable.set(options.scope, value.id);
					throw new SubmissionOutcomeUnknown("expired");
				}
				// Reserve a minute so a request near the boundary cannot arrive after dedupe expiry.
				if (
					failure.status !== 404 ||
					failure.data?.status !== "not_found" ||
					failure.data.dedupeWindowMs !== SUBMISSION_DEDUPE_WINDOW_MS ||
					elapsed < 0 ||
					elapsed >= SUBMISSION_DEDUPE_WINDOW_MS - 60_000
				)
					throw new SubmissionOutcomeUnknown("unknown", { cause: error });
				if (value.fingerprint !== options.fingerprint) {
					this.abandonable.set(options.scope, value.id);
					throw new SubmissionOutcomeUnknown("changed");
				}
				if (!options.canRetry()) throw new SubmissionOutcomeUnknown();
				return undefined;
			}
		};
		if (pending) {
			const accepted = await reconcile(pending);
			if (accepted !== undefined) return accepted;
			// This POST may be admitted with its response lost: until a receipt proves
			// otherwise again, the ID is unresolved, not refused.
			if (pending.refused) {
				pending = {
					id: pending.id,
					startedAt: pending.startedAt,
					fingerprint: pending.fingerprint,
				};
				this.write(options.scope, pending);
			}
		} else {
			pending = {
				id: createSubmissionId(),
				startedAt: this.now(),
				fingerprint: options.fingerprint,
			};
			this.write(options.scope, pending);
		}
		try {
			const result = await options.send(pending.id);
			this.write(options.scope);
			return result;
		} catch (error) {
			const status = (error as ReceiptError)?.status;
			if (status && status < 500 && status !== 408 && status !== 409) {
				this.write(options.scope);
				throw error;
			}
			if (status === 409) throw error;
			// Lost response: read once now. A later explicit retry reads again before POST.
			let accepted: T | undefined;
			try {
				accepted = await reconcile(pending);
			} catch (reconcileError) {
				// The POST's own failure is what the user can act on, not the receipt read.
				if (
					reconcileError instanceof SubmissionOutcomeUnknown &&
					reconcileError.reason === "unknown"
				)
					throw new SubmissionOutcomeUnknown("unknown", { cause: error });
				throw reconcileError;
			}
			if (accepted !== undefined) return accepted;
			// The server answered and its receipt proves nothing was admitted: the outcome is
			// known. Report the server's own error instead of hiding it behind "unknown".
			if (isServerAnswer(error)) {
				this.write(options.scope, { ...pending, refused: true });
				throw error;
			}
			throw new SubmissionOutcomeUnknown("unknown", { cause: error });
		}
	}
}

export async function submissionFingerprint(value: unknown): Promise<string> {
	const serialized = JSON.stringify(value);
	if (serialized === undefined || serialized.length > MAX_SUBMISSION_FINGERPRINT_BYTES)
		throw new Error("Submission metadata exceeds fingerprint budget");
	const bytes = new TextEncoder().encode(serialized);
	if (bytes.byteLength > MAX_SUBMISSION_FINGERPRINT_BYTES)
		throw new Error("Submission metadata exceeds fingerprint budget");
	// Same browser-safe SHA-256 as worktree receipt metadata, including plaintext HTTP.
	const digest = sha256(bytes);
	return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
