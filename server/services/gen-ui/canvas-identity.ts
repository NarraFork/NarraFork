import { db } from "@server/db";
import { artifacts } from "@server/db/schema";
import { resolveBackend } from "@server/lib/agent/execution/registry";
import type { StoredArtifact } from "@server/services/artifacts-store";
import type { GenUiFileReference } from "@shared/gen-ui-files";
import { and, eq } from "drizzle-orm";

/** Preserve the original key format: this locates an existing publication, it is not a public ID. */
export function canvasResourceKey(rootId: string, ref: GenUiFileReference): string {
	const directory = resolveBackend({ requested: ref.deviceId }).paths.identityKey(ref.directory);
	return new Bun.CryptoHasher("sha256")
		.update(JSON.stringify(["app", rootId, ref.deviceId, ref.workspaceKey, directory]))
		.digest("hex");
}

export function markupResourceKey(rootId: string, narratorId: string, toolCallId: string): string {
	return new Bun.CryptoHasher("sha256")
		.update(JSON.stringify(["markup", rootId, narratorId, toolCallId]))
		.digest("hex");
}

type Reader = Pick<typeof db, "select">;

/** Provenance lookup only. Callers must separately check the live ACL and source receipt. */
export function getCanvasById(canvasId: string, tx: Reader = db): StoredArtifact | undefined {
	return tx
		.select()
		.from(artifacts)
		.where(and(eq(artifacts.id, canvasId), eq(artifacts.format, "canvas")))
		.limit(1)
		.get();
}

/** A legacy link can be upgraded only from a previously authorized, server-issued file reference. */
export function resolveCanvasArtifact(
	{ rootId }: { rootId: string },
	ref: GenUiFileReference,
	tx: Reader = db,
): StoredArtifact | undefined {
	const key = canvasResourceKey(rootId, ref);
	return tx
		.select()
		.from(artifacts)
		.where(
			and(
				eq(artifacts.resourceKey, key),
				eq(artifacts.rootId, rootId),
				eq(artifacts.format, "canvas"),
				ref.canvasId !== undefined ? eq(artifacts.id, ref.canvasId) : undefined,
			),
		)
		.limit(1)
		.get();
}
