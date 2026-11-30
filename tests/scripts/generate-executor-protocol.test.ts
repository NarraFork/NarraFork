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
	SESSION_METHODS,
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
		expect(goFieldName("outputIncomplete")).toBe("OutputIncomplete");
	});

	test("JSON Schema types map to Go types; optional scalars become pointers", () => {
		expect(goType({ type: "integer" })).toEqual({ type: "int64", scalar: true });
		expect(goType({ type: "integer", goType: "int" })).toEqual({ type: "int", scalar: true });
		expect(goType({ type: "string" })).toEqual({ type: "string", scalar: false });
		expect(goType({ type: "array", items: { type: "string" } }).type).toBe("[]string");
		expect(goType({ type: "object", additionalProperties: { type: "string" } }).type).toBe(
			"map[string]string",
		);
		expect(goType({ $ref: "#/$defs/SessionInfo" }).type).toBe("SessionInfo");
		expect(() => goType({ type: "object", properties: {} })).toThrow(/registered/);
	});

	test("every registered type and method is generated", () => {
		const files = generateExecutorProtocol();
		const source = [...files.values()].join("\n");
		for (const module of executorProtocolModules)
			for (const schema of module.types) {
				const id = executorProtocolRegistry.get(schema)?.id ?? "";
				expect(source).toContain(`type ${goFieldName(id)} struct {`);
			}
		for (const [method, spec] of Object.entries(SESSION_METHODS))
			expect(source).toContain(`${spec.goName} = ${JSON.stringify(method)}`);
		// Optional numbers keep "absent" distinct from 0; required ones do not.
		expect(source).toContain('Cols *int64 `json:"cols,omitempty"`');
		expect(source).toContain('Since int64 `json:"since"`');
		expect(source).toContain('ExitCode *int `json:"exitCode,omitempty"`');
		expect(source).toContain('Sessions []SessionInfo `json:"sessions"`');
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
