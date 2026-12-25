import { describe, expect, spyOn, test } from "bun:test";
import * as spawn from "../../lib/spawn";
import { buildReferencedUploadOwnerIds, storageService } from "../storage-service";

describe("buildReferencedUploadOwnerIds", () => {
	test("preserves active narrators and deleted owners with surviving image messages", () => {
		const ownerIds = buildReferencedUploadOwnerIds(
			["active-narrator"],
			[
				{
					narratorId: "deleted-image-owner",
					contentJson: [
						{ type: "image", imageId: "img_1", filename: "shot.png", mediaType: "image/png" },
					],
				},
				{
					narratorId: "deleted-text-owner",
					contentJson: [{ type: "text", text: "no images here" }],
				},
			],
		);

		expect([...ownerIds].sort()).toEqual(["active-narrator", "deleted-image-owner"]);
	});
});

describe("local snapshot maintenance disabled", () => {
	test("startup preserves legacy file snapshots while keeping message-prefix maintenance", async () => {
		const startup = await Bun.file(new URL("../../main.ts", import.meta.url)).text();
		expect(startup).not.toContain('getNarraforkPath("snapshots")');
		expect(startup).toContain("startPrefixSnapshotMaintenance()");
	});

	test("independent container maintenance still executes", async () => {
		const run = spyOn(spawn, "safeSpawn").mockResolvedValue({
			exitCode: 0,
			stdout: "pruned dangling image",
			stderr: "",
		});
		try {
			expect(await storageService.pruneContainerImages()).toEqual({
				success: true,
				output: "pruned dangling image",
			});
			expect(run).toHaveBeenCalledWith({
				cmd: ["podman", "image", "prune", "-f"],
				timeout: 60_000,
			});
		} finally {
			run.mockRestore();
		}
	});
});
