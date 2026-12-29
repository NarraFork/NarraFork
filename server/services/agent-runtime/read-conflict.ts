import type { narrators } from "../../db/schema";
import { AppError } from "../../lib/errors";
import { logger } from "../../lib/logger";

export type RuntimeSourceObservation = Pick<
	typeof narrators.$inferSelect,
	"runtimeRegistrationJson" | "ownerUserId" | "policySourceNarratorId"
>;

export function assertRuntimeSourceUnchanged(
	expected: RuntimeSourceObservation,
	current:
		| (Omit<RuntimeSourceObservation, "runtimeRegistrationJson"> & {
				runtimeRegistrationJson: unknown;
		  })
		| undefined,
): void {
	if (
		!current ||
		current.ownerUserId !== expected.ownerUserId ||
		current.policySourceNarratorId !== expected.policySourceNarratorId ||
		JSON.stringify(current.runtimeRegistrationJson) !==
			JSON.stringify(expected.runtimeRegistrationJson)
	)
		throw new RuntimeReadConflictError();
}

export class RuntimeReadConflictError extends AppError {
	/**
	 * `fields` names what differed between the read and the write. Names only: values can hold
	 * permission rules and paths, and this ends up in logs and tool results.
	 */
	constructor(public readonly fields: readonly string[] = []) {
		super(
			fields.length
				? `Runtime state changed while reading (${fields.join(", ")})`
				: "Runtime state changed while reading",
			409,
			"RUNTIME_READ_CONFLICT",
		);
	}
}

/** First try included. */
const READ_CONFLICT_ATTEMPTS = 4;

/**
 * Runs a read-then-write section again when what it read changed before the write. `section`
 * must read everything it decides on itself and write only in the transaction that compares, so
 * a conflict left nothing behind and the next run decides on the current state. Every conflict
 * is logged with the fields that changed.
 */
export async function retryReadConflict<T>(
	operation: string,
	context: Record<string, unknown>,
	section: () => Promise<T>,
): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await section();
		} catch (error) {
			if (!(error instanceof RuntimeReadConflictError)) throw error;
			const retry = attempt < READ_CONFLICT_ATTEMPTS;
			logger.warn("State changed between read and write", {
				operation,
				...context,
				fields: error.fields,
				attempt,
				retry,
			});
			if (!retry) throw error;
			await Bun.sleep(attempt * 10 + Math.random() * 20);
		}
	}
}
