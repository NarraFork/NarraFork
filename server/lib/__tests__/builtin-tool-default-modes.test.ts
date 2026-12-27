import { describe, expect, test } from "bun:test";
import { resolveEffectiveToolRoutineMode, type RoutineModeConfig } from "@shared/routine-modes";
import { getBuiltinRoutine, getBuiltinToolRoutines } from "../builtin-routines";

const ON_DEMAND = [
	"browser",
	"gen_ui",
	"image_gen",
	"recall",
	"scheduled_task",
	"share_file",
	"terminal",
];

function modeOf(id: string, global?: RoutineModeConfig, project?: RoutineModeConfig) {
	const routine = getBuiltinRoutine(id);
	if (!routine) throw new Error(`Missing routine ${id}`);
	return resolveEffectiveToolRoutineMode(routine, global, project).mode;
}

describe("default modes of the optional tools", () => {
	test("everyday tools can be found by the model without configuration", () => {
		for (const id of ON_DEMAND) expect(modeOf(id), id).toBe("auto");
	});

	test("administration tools stay with the user", () => {
		for (const { id } of getBuiltinToolRoutines())
			if (/_admin$|^plugin_install$/.test(id)) expect(modeOf(id), id).toBe("manual");
	});

	test("a choice someone already made wins, in both the current and the old format", () => {
		for (const id of ON_DEMAND) {
			expect(modeOf(id, { toolModes: { [id]: "manual" } }), id).toBe("manual");
			expect(modeOf(id, { toolModes: { [id]: "resident" } }), id).toBe("resident");
			expect(modeOf(id, { disabledRoutines: [id] }), id).toBe("manual");
			expect(modeOf(id, { enabledRoutines: [id] }), id).toBe("resident");
			expect(modeOf(id, undefined, { toolModes: { [id]: "manual" } }), id).toBe("manual");
		}
	});
});
