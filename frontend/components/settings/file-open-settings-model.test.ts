import { describe, expect, test } from "bun:test";
import {
	addOrUpdateOpener,
	removeCustomOpener,
	validateFileOpenerDraft,
	withCategoryDefault,
} from "./file-open-settings-model";

describe("file-open-settings-model", () => {
	test("validates label, command shell safety and quoted args", () => {
		expect(
			validateFileOpenerDraft({ label: "Code", command: "code-insiders", args: "{path}" }, true, 0),
		).toBeNull();
		expect(validateFileOpenerDraft({ label: " ", command: "code", args: "{path}" }, true, 0)).toBe(
			"label",
		);
		expect(
			validateFileOpenerDraft({ label: "x", command: "code; rm -rf /", args: "{path}" }, true, 0),
		).toBe("command");
		expect(
			validateFileOpenerDraft({ label: "x", command: "code", args: '"unclosed' }, true, 0),
		).toBe("args");
		expect(validateFileOpenerDraft({ label: "x", command: "code", args: "{path}" }, true, 32)).toBe(
			"limit",
		);
	});

	test("adds, edits and removes custom openers and cleans dangling defaults", () => {
		const base = { defaults: {}, openers: [] };
		const added = addOrUpdateOpener(
			base,
			{ label: " VS Code ", command: " code ", args: "{path}" },
			null,
			() => "custom-fixed",
		);
		expect(added.openers[0]).toEqual({
			id: "custom-fixed",
			label: "VS Code",
			command: "code",
			args: "{path}",
		});
		const withDefault = withCategoryDefault(added, "text", "custom-fixed");
		expect(withDefault.defaults.text).toBe("custom-fixed");

		const edited = addOrUpdateOpener(
			withDefault,
			{ label: "Code Insiders", command: "code-insiders", args: "--line {line} {path}" },
			"custom-fixed",
		);
		expect(edited.openers[0]?.command).toBe("code-insiders");
		expect(edited.defaults.text).toBe("custom-fixed");

		const removed = removeCustomOpener(edited, "custom-fixed");
		expect(removed.openers).toEqual([]);
		expect(removed.defaults).toEqual({});
	});
});
