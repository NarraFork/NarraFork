import { describe, expect, test } from "bun:test";
import { locateElement, parseElementTree } from "../tree";

const WINDOWS = [
	"App=notepad (pid 42)",
	'Window: "a.txt - Notepad", App: notepad.',
	"\t0 window a.txt - Notepad Frame: {x: 0, y: 0, width: 800, height: 600}",
	"\t\t1 edit Text editor Value: 3 apples\\n4 pears Secondary Actions: SetValue Frame: {x: 0, y: 30, width: 800, height: 500}",
	"\t\t2 menu item File Secondary Actions: Expand Frame: {x: 0, y: 0, width: 40, height: 20}",
	"\t\t3 button Save (1) Secondary Actions: Invoke Frame: {x: 0, y: 0, width: 40, height: 20}",
	"",
	"Selected text: [first",
	"4 looks like an element]",
].join("\n");

describe("parseElementTree", () => {
	test("keeps what names an element on Windows", () => {
		expect(parseElementTree(WINDOWS)).toEqual([
			"window a.txt - Notepad",
			"edit Text editor",
			"menu item File",
			"button Save (1)",
		]);
	});

	test("reads macOS and Linux lines, and skips the lines of an element's own text", () => {
		const text = [
			"App=com.apple.TextEdit (pid 7)",
			"0 standard window Untitled, ID: main, Secondary Actions: Raise",
			"\t1 text entry area (settable, string) Dear Sir",
			"9 bottles",
			"\t2 search text field (selected, settable, string) Search, Placeholder: Find",
			"\t3 check box Wrap (checked) Secondary Actions: click",
			"\t4",
			"",
			"The focused UI element is 5 button OK.",
		].join("\n");
		expect(parseElementTree(text)).toEqual([
			"standard window Untitled, ID: main",
			"text entry area Dear Sir",
			"search text field Search",
			"check box Wrap",
			"",
		]);
	});

	test("finds nothing in a result without a tree", () => {
		expect(parseElementTree("ok")).toEqual([]);
		expect(parseElementTree('{"windows":[]}')).toEqual([]);
	});
});

describe("locateElement", () => {
	const seen = ["window", "edit Name", "button OK", "button Cancel"];

	test("follows an element whose index moved", () => {
		expect(locateElement(seen, seen, 2)).toBe(2);
		expect(locateElement(seen, ["window", "text Required", ...seen.slice(1)], 2)).toBe(3);
	});

	test("is unsure when the element is gone or was never seen", () => {
		expect(locateElement(seen, ["window", "progress bar"], 2)).toBeUndefined();
		expect(locateElement(seen, [...seen, "menu item Copy"], 4)).toBeUndefined();
		expect(locateElement(seen, seen, Number.NaN)).toBeUndefined();
	});

	test("tells alike elements apart only while none came or went", () => {
		const rows = ["list", "button Delete", "text b", "button Delete", "text c"];
		expect(locateElement(rows, ["list", "text new", ...rows.slice(1)], 3)).toBe(4);
		expect(locateElement(rows, ["list", "text b", "button Delete", "text c"], 3)).toBeUndefined();
	});

	test("accepts an element that only changed its own text", () => {
		const typed = ["window", "edit Name Ann", "button OK", "button Cancel"];
		expect(locateElement(seen, typed, 1)).toBe(1);
		// Another dialog of the same shape is not the same element.
		expect(locateElement(seen, ["window", "edit Name", "button Yes", "button No"], 2)).toBe(
			undefined,
		);
	});
});
