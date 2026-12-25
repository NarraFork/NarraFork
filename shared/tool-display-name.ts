import { isCanvasToolName } from "./gen-ui-tool-policy";

/** Presentation only. Never use labels to identify a call, select a tool or check permissions. */
export function toolDisplayName(name: string): string {
	if (name === "Task") return "Agent";
	if (isCanvasToolName(name) || name === "gen_ui") return "Canvas";
	return name;
}

/** Public /load and /unload arguments; stored routine IDs remain valid commands. */
export function toolCommandId(routineId: string): string {
	return routineId === "gen_ui" ? "canvas" : routineId;
}
