import { AppError } from "@server/lib/errors";

/** Snapshot failures alone may leave a private preview usable. Never mask a failed
 * build, a stale reference, lost access, or cancellation as a storage problem. */
export function isArtifactStorageError(error: unknown): boolean {
	return (
		error instanceof AppError &&
		(error.code === "ARTIFACT_BUSY" ||
			error.code === "ARTIFACT_PUBLISH_FAILED" ||
			error.code === "ARTIFACT_CODEC" ||
			error.code === "ARTIFACT_TOO_LARGE")
	);
}
