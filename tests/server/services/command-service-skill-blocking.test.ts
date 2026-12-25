import { describe, expect, test } from "bun:test";
import {
	getAvailableOptionalToolIds,
	resolveCommand,
} from "../../../server/services/command-service";

// These commands short-circuit inside resolveCommand's /load and /unload branches
// before any DB access, so they can be exercised without a database fixture.
const NARRATOR = "narrator-test";
const USER = "user-test";

describe("resolveCommand save_dump", () => {
	test.each(["/save_dump", " /SAVE_DUMP \n"])(
		"%s resolves locally without database access",
		async (prompt) => {
			expect(await resolveCommand(prompt, NARRATOR, USER)).toEqual({
				resolved: true,
				saveDump: true,
				rawCommand: prompt,
			});
		},
	);
	test("arguments are rejected instead of becoming a model prompt", async () => {
		await expect(resolveCommand("/save_dump extra", NARRATOR, USER)).rejects.toThrow(
			"/save_dump does not accept arguments",
		);
	});
});

describe("Canvas command compatibility", () => {
	test("only the public name is advertised", () => {
		const ids = getAvailableOptionalToolIds();
		expect(ids).toContain("canvas");
		expect(ids).not.toContain("gen_ui");
	});

	test.each(["canvas", "Canvas", "gen_ui"])("%s uses the same registered tool", async (id) => {
		const load = `/load ${id}`;
		const unload = `/unload ${id}`;
		expect(await resolveCommand(load, NARRATOR, USER)).toEqual({
			resolved: true,
			loadTool: "Canvas",
			rawCommand: load,
		});
		expect(await resolveCommand(unload, NARRATOR, USER)).toEqual({
			resolved: true,
			unloadTool: "Canvas",
			rawCommand: unload,
		});
	});
});

describe("resolveCommand skill blocking", () => {
	test("/load pipeline resolves to both Pipeline tools", async () => {
		const result = await resolveCommand("/load pipeline", NARRATOR, USER);
		expect(result).toMatchObject({
			resolved: true,
			loadTool: "StartPipeline",
			loadTools: ["StartPipeline", "ExtractPipeline"],
			loadToolId: "pipeline",
		});
	});

	test("/unload pipeline resolves to both Pipeline tools", async () => {
		const result = await resolveCommand("/unload pipeline", NARRATOR, USER);
		expect(result).toMatchObject({
			resolved: true,
			unloadTool: "StartPipeline",
			unloadTools: ["StartPipeline", "ExtractPipeline"],
			unloadToolId: "pipeline",
		});
	});
	test("/unload all_skills → blockAllSkills", async () => {
		const result = await resolveCommand("/unload all_skills", NARRATOR, USER);
		expect(result).toMatchObject({ resolved: true, blockAllSkills: true });
	});

	test("/unload skill <name> → blockSkill (preserves original casing)", async () => {
		const result = await resolveCommand("/unload skill PDF-Export", NARRATOR, USER);
		expect(result).toMatchObject({ resolved: true, blockSkill: "PDF-Export" });
	});

	test("/unload skill with no name is not resolved", async () => {
		const result = await resolveCommand("/unload skill", NARRATOR, USER);
		expect(result).toEqual({ resolved: false });
	});

	test("/load all_skills → unblockAllSkills", async () => {
		const result = await resolveCommand("/load all_skills", NARRATOR, USER);
		expect(result).toMatchObject({ resolved: true, unblockAllSkills: true });
	});

	test("/load skill <name> → unblockSkill", async () => {
		const result = await resolveCommand("/load skill commit", NARRATOR, USER);
		expect(result).toMatchObject({ resolved: true, unblockSkill: "commit" });
	});

	test("multi-word skill names are captured after the skill keyword", async () => {
		const result = await resolveCommand("/unload skill my custom skill", NARRATOR, USER);
		expect(result).toMatchObject({ resolved: true, blockSkill: "my custom skill" });
	});

	test("skill keyword matching is case-insensitive", async () => {
		const result = await resolveCommand("/UNLOAD SKILL pdf", NARRATOR, USER);
		expect(result).toMatchObject({ resolved: true, blockSkill: "pdf" });
	});
});
