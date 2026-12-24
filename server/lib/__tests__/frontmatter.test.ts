import { describe, expect, test } from "bun:test";
import { parseFrontmatter, stringifyFrontmatter } from "../frontmatter";

describe("parseFrontmatter", () => {
	test("reads a YAML header and leaves the body alone", () => {
		expect(parseFrontmatter("---\nname: A\ntags: [x, y]\n---\n\nbody\n")).toEqual({
			data: { name: "A", tags: ["x", "y"] },
			content: "\nbody\n",
		});
		expect(parseFrontmatter("\uFEFF--- \r\nname: A\r\n---\r\nbody").data).toEqual({ name: "A" });
		expect(parseFrontmatter("---yaml\nname: A\n---\nbody").data).toEqual({ name: "A" });
	});

	test("a file without a header is all body", () => {
		for (const text of ["", "plain\n", "text\n---\nname: A\n---\n", "----\nrule\n"]) {
			expect(parseFrontmatter(text)).toEqual({ data: {}, content: text });
		}
	});

	test("only YAML headers are accepted", () => {
		for (const text of [
			"---toml\nname = 1\n---\nbody",
			'---json\n{"name":"A"}\n---\nbody',
			"---",
		]) {
			expect(() => parseFrontmatter(text)).toThrow(/must be YAML/);
		}
	});

	test("the same broken file fails every time", () => {
		const broken = "---\nname: [\n---\nbody";
		expect(() => parseFrontmatter(broken)).toThrow();
		expect(() => parseFrontmatter(broken)).toThrow();
	});
});

describe("stringifyFrontmatter", () => {
	test("round-trips a body that opens like a header", () => {
		for (const content of [
			"---\nname: B\n---\nbody\n",
			"---toml\nx = 1\n---\nbody\n",
			"\nbody\n",
		]) {
			expect(parseFrontmatter(stringifyFrontmatter(content, { name: 'A: "q"' }))).toEqual({
				data: { name: 'A: "q"' },
				content,
			});
		}
	});
});
