import { expect, test } from "bun:test";
import { getSummary } from "./tool-display";

test("a ComputerUse row names the action and app, and how many steps a call has", () => {
	expect(getSummary("ComputerUse", { action: "click", app: "Notepad" })).toBe("click: Notepad");
	expect(getSummary("ComputerUse", { action: "list_apps" })).toBe("list_apps");
	const steps = [{ action: "click" }, { action: "press_key", key: "ctrl+a" }];
	expect(getSummary("ComputerUse", { action: "run_steps", app: "Notepad", steps })).toBe(
		"run_steps ×2: Notepad",
	);
});
