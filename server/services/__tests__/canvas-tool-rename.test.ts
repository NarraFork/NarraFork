import { afterAll, describe, expect, test } from "bun:test";
import { settings } from "@server/lib/settings";
import { eq } from "drizzle-orm";
import { db } from "../../db";
import { narrators } from "../../db/schema";
import { toolRegistry } from "../../lib/agent/tool-registry";
import "../../lib/agent/tools";
import {
	DISABLED_TOOLS_TRAIT_PREFIX,
	getDisabledToolSet,
	upsertEncodedTrait,
} from "../../lib/narrator-custom-traits";
import { appendRuntimePolicyTrait, parseRuntimePolicyTraits } from "../../lib/runtime-policy-trait";
import { isRuntimeToolAllowed, resolveRuntimePolicy } from "../agent-runtime/policy";
import { hookService } from "../hook-service";
import { narratorService } from "../narrator-service";
import { resolveOptionalToolState } from "../narrator-session";

/** The Canvas tool was called GenUI. Settings saved under that name must keep working,
 * above all the ones that restrict it. */
describe("settings saved before the Canvas rename", () => {
	const originalRoutines = settings.routines;
	afterAll(() => {
		settings.routines = originalRoutines;
	});

	test("the model sees one tool, and an old call still finds it", () => {
		const names = toolRegistry.all().map((tool) => tool.name);
		expect(names).toContain("Canvas");
		expect(names).not.toContain("GenUI");
		expect(toolRegistry.get("GenUI")?.name).toBe("Canvas");
	});

	test("a session that disabled the tool keeps it disabled", () => {
		const traits = upsertEncodedTrait([], DISABLED_TOOLS_TRAIT_PREFIX, {
			version: 1,
			tools: ["GenUI", "Recall"],
		});
		expect([...getDisabledToolSet(traits)].sort()).toEqual(["Canvas", "Recall"]);
	});

	test("a stored capability ceiling allows it under either name, and no more", () => {
		const traits = appendRuntimePolicyTrait([], { version: 1, tools: ["Read", "GenUI"] });
		const policy = resolveRuntimePolicy(parseRuntimePolicyTraits(traits));
		for (const name of ["Canvas", "GenUI", "Read"])
			expect(isRuntimeToolAllowed(policy, name)).toBe(true);
		expect(isRuntimeToolAllowed(policy, "Write")).toBe(false);
		const without = resolveRuntimePolicy([{ version: 1, tools: ["Read"] }]);
		for (const name of ["Canvas", "GenUI"]) expect(isRuntimeToolAllowed(without, name)).toBe(false);
	});

	test("a hook written for the old name still fires, and only for this tool", async () => {
		const hook = await hookService.create({
			event: "PreToolUse",
			matcher: "GenUI",
			type: "command",
			command: "true",
		});
		if (!hook) throw new Error("hook was not saved");
		try {
			const fires = async (name: string) =>
				(await hookService.getMatchingHooks("PreToolUse", undefined, name)).some(
					(row) => row.id === hook.id,
				);
			expect(await fires("Canvas")).toBe(true);
			expect(await fires("GenUI")).toBe(true);
			expect(await fires("Write")).toBe(false);
		} finally {
			await hookService.delete(hook.id);
		}
	});

	test("a session that had loaded the tool still has it", async () => {
		settings.routines = { disabledRoutines: [], enabledRoutines: [], toolModes: {} };
		const row = await narratorService.create({ locale: "en" });
		expect((await resolveOptionalToolState(row.id, "Canvas")).state).toBe("not_loaded");
		db.update(narrators)
			.set({ enabledTools: ["GenUI"] })
			.where(eq(narrators.id, row.id))
			.run();
		expect((await resolveOptionalToolState(row.id, "Canvas")).state).toBe("loaded");
	});
});
