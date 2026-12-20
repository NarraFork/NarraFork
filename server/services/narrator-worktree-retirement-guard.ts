import { and, eq, or } from "drizzle-orm";
import { db } from "../db";
import { narratorWorktreeRetirements as pending } from "../db/schema";
import { readQuery } from "../db/worker-read";
import { localPathSemantics as paths } from "../lib/agent/execution/path-semantics";
import { AppError } from "../lib/errors";

const MAX_PENDING = 128;

/** The live owner is absent between prepare and completion. Check the journal independently
 * of the asynchronously rebuilt claims index. The caller has canonicalized the target. */
export async function hasPendingRetirementConflict(target: {
	deviceId?: string;
	path?: string;
	repositoryKey?: string;
	scopeProjectId?: string | null;
	retiringOperationId?: string;
}): Promise<boolean> {
	const device = eq(pending.deviceId, target.deviceId ?? "local");
	const predicate = target.path
		? device
		: or(
				target.scopeProjectId ? eq(pending.scopeProjectId, target.scopeProjectId) : undefined,
				target.repositoryKey
					? and(device, eq(pending.repositoryKey, target.repositoryKey))
					: undefined,
			);
	if (!predicate) return false;
	// A finite candidate set permits native path comparison (including Windows case folding)
	// without LIKE escaping, an unindexed global scan or projecting the recovery payload.
	const limit = target.path ? MAX_PENDING + 1 : 1;
	const rows = await readQuery(
		db
			.select({
				operationId: pending.operationId,
				path: pending.worktreePath,
				repositoryKey: pending.repositoryKey,
			})
			.from(pending)
			.where(predicate)
			.limit(limit),
		{ executionPolicy: "worker-required", maxRows: limit, timeoutMs: 5000 },
	);
	if (rows.length > MAX_PENDING)
		throw new AppError(
			"Too many pending worktree removals to check. Reconcile them first.",
			409,
			"RESOURCE_PROTECTION_UNAVAILABLE",
		);
	const path = target.path;
	if (!path) return rows.length > 0;
	return rows.some((row) => {
		if (
			target.retiringOperationId === row.operationId &&
			paths.equals(row.path, path) &&
			(!target.repositoryKey || target.repositoryKey === row.repositoryKey)
		)
			return false;
		return paths.contains(path, row.path) || paths.contains(row.path, path);
	});
}
