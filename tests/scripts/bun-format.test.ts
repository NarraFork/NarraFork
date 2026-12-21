import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const options = {
	cwd: root,
	encoding: "utf8",
	timeout: 5000,
	maxBuffer: 24 * 1024 * 1024,
} as const;
const artifacts = "docs/task-call-challenges/results";

function format(source: string, path: string) {
	return execFileSync(process.execPath, ["fmt", `--stdin-filepath=${path}`], {
		...options,
		input: source,
	});
}

describe("frozen artifact formatting", () => {
	test("the entire archive and the pinned model bank are selected and already formatted", () => {
		const files = readdirSync(join(root, artifacts), { recursive: true, encoding: "utf8" })
			.filter((name) => name.endsWith(".json"))
			.map((name) => `${artifacts}/${name.replaceAll("\\", "/")}`);
		expect(files.length).toBeGreaterThan(0);
		const bank = "server/lib/modeltrace/unified_bank.json";
		const inputs = [`${artifacts}/**/*.json`, bank];
		const selected = execFileSync(process.execPath, ["fmt", "--list-files", ...inputs], options);
		expect(selected.trim().replaceAll("\\", "/").split(/\r?\n/).sort()).toEqual(
			[...files, bank].sort(),
		);
		execFileSync(process.execPath, ["fmt", "--check", ...inputs], options);
	});

	test("expands even short arrays and preserves the data", () => {
		const result = format('{"x":1,"items":[2,3]}', `${artifacts}/probe.json`);
		expect(result).toBe('{\n  "x": 1,\n  "items": [\n    2,\n    3\n  ]\n}\n');
		expect(JSON.parse(result)).toEqual({ x: 1, items: [2, 3] });
	});

	test("keeps tab indentation for ordinary JSON", () => {
		expect(format('{\n "x":1\n}', "frontend/locales/en/probe.json")).toBe('{\n\t"x": 1\n}\n');
	});
});

test("native lint rejects missing matchers and unawaited asynchronous assertions", () => {
	const args = ["lint", "--quiet", "--stdin", "--stdin-filename=probe.test.ts"];
	for (const assertion of ["expect(1);", "expect(Promise.resolve(1)).resolves.toBe(1);"]) {
		const result = spawnSync(process.execPath, args, {
			...options,
			input: `import { expect } from "bun:test";\n${assertion}\n`,
		});
		expect(result.status).toBe(1);
		expect(result.stdout + result.stderr).toContain("bun:test/valid-expect");
	}
});
