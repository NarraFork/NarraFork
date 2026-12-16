import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
	generateExecutorProtocol,
	goFieldName,
	goType,
} from "../../scripts/generate-executor-protocol";
import {
	executorProtocolModules,
	executorProtocolRegistry,
	SessionInfo,
	SessionListResult,
} from "../../shared/executor-protocol";

describe("executor protocol generator", () => {
	test("Go names follow exported-name conventions", () => {
		expect(goFieldName("sessionId")).toBe("SessionID");
		expect(goFieldName("writeId")).toBe("WriteID");
		expect(goFieldName("dataB64")).toBe("DataB64");
		expect(goFieldName("timeoutMs")).toBe("TimeoutMs");
		expect(goFieldName("SessionIdParams")).toBe("SessionIDParams");
		expect(goFieldName("ok")).toBe("OK");
		expect(goFieldName("os")).toBe("OS");
		expect(goFieldName("outputIncomplete")).toBe("OutputIncomplete");
	});

	test("JSON Schema types map to Go types; optional scalars become pointers", () => {
		expect(goType({ type: "integer" })).toEqual({ type: "int64", scalar: true });
		expect(goType({ type: "integer", goType: "int" })).toEqual({ type: "int", scalar: true });
		// Types whose zero value already means absent take no pointer.
		expect(goType({ goType: "any" })).toEqual({ type: "any", scalar: false });
		expect(goType({ type: "object", goType: "map[string]any" })).toEqual({
			type: "map[string]any",
			scalar: false,
		});
		expect(goType({ type: "string" })).toEqual({ type: "string", scalar: false });
		expect(goType({ type: "array", items: { type: "string" } }).type).toBe("[]string");
		expect(goType({ type: "object", additionalProperties: { type: "string" } }).type).toBe(
			"map[string]string",
		);
		expect(goType({ $ref: "#/$defs/SessionInfo" }).type).toBe("SessionInfo");
		expect(() => goType({ type: "object", properties: {} })).toThrow(/registered/);
	});

	test("nullable fields become Nullable; other unions are refused", () => {
		const nullable = { scalar: false, nullable: true } as const;
		expect(goType({ type: ["string", "null"] })).toEqual({ type: "Nullable[string]", ...nullable });
		expect(goType({ anyOf: [{ type: "integer", goType: "int" }, { type: "null" }] })).toEqual({
			type: "Nullable[int]",
			...nullable,
		});
		expect(goType({ anyOf: [{ $ref: "#/$defs/GitLineStats" }, { type: "null" }] }).type).toBe(
			"Nullable[GitLineStats]",
		);
		expect(() => goType({ anyOf: [{ type: "string" }, { type: "integer" }] })).toThrow();
	});

	test("every registered type and method is generated", () => {
		const files = generateExecutorProtocol();
		const source = [...files.values()].join("\n");
		for (const module of executorProtocolModules)
			for (const schema of module.types) {
				const id = executorProtocolRegistry.get(schema)?.id ?? "";
				expect(source).toContain(`type ${goFieldName(id)} struct {`);
			}
		for (const module of executorProtocolModules)
			for (const [method, spec] of Object.entries(module.methods))
				expect(source).toMatch(new RegExp(`\\b${spec.goName} += ${JSON.stringify(method)}\n`));
		// Optional numbers keep "absent" distinct from 0; required ones do not.
		expect(source).toContain('Cols *int64 `json:"cols,omitempty"`');
		expect(source).toContain('Since int64 `json:"since"`');
		expect(source).toContain('ExitCode *int `json:"exitCode,omitempty"`');
		expect(source).toContain('Sessions []SessionInfo `json:"sessions"`');
		// Nullable keeps absent, null and a value apart; omitzero leaves out an absent optional.
		expect(source).toContain('ExpectedDataB64 Nullable[string] `json:"expectedDataB64"`');
		expect(source).toContain('Mode Nullable[int64] `json:"mode,omitzero"`');
		expect(source).toContain('Branch Nullable[string] `json:"branch,omitzero"`');
		// Fractional milliseconds from the server must still decode.
		expect(source).toContain('MtimeMs float64 `json:"mtimeMs"`');
	});

	test("the TS schemas accept what the executor sends", () => {
		const info = {
			sessionId: "nf-term-1",
			kind: "pty",
			state: "exited" as const,
			exitCode: 0,
			startedAt: "2026-01-01T00:00:00Z",
			exitedAt: "2026-01-01T00:00:01Z",
			firstSeq: 0,
			endSeq: 42,
		};
		expect(SessionInfo.parse(info)).toEqual(info);
		expect(SessionListResult.parse({ sessions: [info] }).sessions).toHaveLength(1);
		expect(() => SessionInfo.parse({ ...info, state: "zombie" })).toThrow(z.ZodError);
	});
});
