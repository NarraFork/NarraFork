/**
 * Keeps shared/executor-protocol the one definition of the executor protocol:
 * method names, parameter and result shapes, stream channels and feature names
 * are declared there, and both sides use what it exports or generates.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import {
	EXECUTOR_METHOD_NAMES,
	executorProtocolModules,
	executorProtocolRegistry,
} from "../../shared/executor-protocol";

const root = resolve(import.meta.dir, "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

function files(pattern: string, cwd: string): string[] {
	return [...new Bun.Glob(pattern).scanSync({ cwd: resolve(root, cwd), absolute: true })].map(
		(file) => relative(root, file),
	);
}

const features = executorProtocolModules.flatMap((module) => Object.values(module.features));
const methods = executorProtocolModules.flatMap((module) =>
	Object.entries(module.methods).map(([name, spec]) => ({ name, ...spec })),
);

/**
 * Copies kept on purpose. remote-session.ts must load while a test partially
 * mocks rpc-types, so it repeats the session feature names; each copy is typed
 * as the shared constant, so the compiler rejects a mismatch.
 */
const FEATURE_LITERAL_ALLOWED = new Set(["server/terminal/remote-session.ts"]);

describe("executor protocol definition", () => {
	test("method names, Go names and feature names are unique", () => {
		const names = methods.map((method) => method.name);
		expect(new Set(names).size).toBe(names.length);
		const goNames = executorProtocolModules.flatMap((module) => Object.keys(module.constants));
		expect(new Set(goNames).size).toBe(goNames.length);
		expect(new Set(features).size).toBe(features.length);
		const registered: string[] = [...EXECUTOR_METHOD_NAMES];
		expect(registered.sort()).toEqual([...names].sort());
	});

	test("every method's parameter and result types are generated", () => {
		const generated = new Set(executorProtocolModules.flatMap((module) => module.types));
		for (const method of methods)
			for (const schema of [method.params, method.result]) {
				if (!schema) continue;
				expect(executorProtocolRegistry.get(schema)?.id, method.name).toBeString();
				expect(generated.has(schema), method.name).toBe(true);
			}
	});

	test("rpc-types.ts and protocol.go re-export the frames and payloads", () => {
		const source = read("server/lib/agent/execution/rpc-types.ts");
		expect(source).not.toMatch(/export interface \w+(Params|Result|Entry|Frame)\b/);
		expect(source).not.toMatch(/export type RpcMethod =\s*\|/);
		expect(features.filter((feature) => source.includes(JSON.stringify(feature)))).toEqual([]);
		// The release scripts read these as numeric literals.
		expect(source).toMatch(/^export const DEVICE_PROTOCOL_VERSION = \d+;$/m);
		const goFrames = read("executor/internal/rpc/protocol.go");
		expect(goFrames).toMatch(/^const ProtocolVersion = \d+$/m);
		expect(goFrames).not.toMatch(/\bstruct\s*\{/);
	});

	test("NarraFork code names features through the shared constants", () => {
		const sources = [
			...files("**/*.{ts,tsx}", "server"),
			...files("**/*.{ts,tsx}", "shared").filter(
				(file) => !file.startsWith("shared/executor-protocol/"),
			),
			...files("**/*.{ts,tsx}", "frontend"),
		].filter(
			(file) =>
				!/(\.test|\.browser-fixture|-fixture|-acceptance)\.tsx?$/.test(file) &&
				!file.includes("/__tests__/") &&
				!FEATURE_LITERAL_ALLOWED.has(file),
		);
		const offenders: string[] = [];
		for (const file of sources) {
			const source = read(file);
			for (const feature of features)
				if (source.includes(JSON.stringify(feature))) offenders.push(`${file}: ${feature}`);
		}
		expect(offenders).toEqual([]);
	});

	test("the executor names features and methods through package protocol", () => {
		const sources = files("**/*.go", "executor").filter(
			(file) => !file.endsWith("_test.go") && !file.startsWith("executor/internal/protocol/"),
		);
		const offenders: string[] = [];
		for (const file of sources) {
			const source = read(file);
			for (const feature of features)
				if (source.includes(JSON.stringify(feature))) offenders.push(`${file}: ${feature}`);
			if (/^\s*case "/m.test(source) && file.endsWith("rpc/dispatch.go"))
				offenders.push(`${file}: method name literal in a case`);
		}
		expect(offenders).toEqual([]);
		const dispatch = read("executor/internal/rpc/dispatch.go");
		for (const method of methods)
			expect(dispatch, method.name).toMatch(new RegExp(`\\bprotocol\\.${method.goName}\\b`));
	});
});
