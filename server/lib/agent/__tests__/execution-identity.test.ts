import { afterEach, describe, expect, mock, test } from "bun:test";
import { z } from "zod/v4";
import type { ExecutionBackend } from "../execution/backend";
import { posixPathSemantics } from "../execution/path-semantics";
import type { AgentConfig, ToolDefinition } from "../types";

const { executeTool } = await import("../tool-executor");
const { toolRegistry } = await import("../tool-registry");
const { setExecutorBackendResolver } = await import("../execution/registry");

const permission = mock(async () => ({ behavior: "allow" as const }));
const executed = mock(async () => ({ output: "done" }));
const pathIdentity = mock(async (path: string) => ({
	lexicalPath: path,
	canonicalPath: path,
	exists: true,
	runtimeGeneration: 1,
}));
const remote = {
	deviceId: "remote-test",
	kind: "remote",
	paths: posixPathSemantics,
	defaultCwd: "/work",
	runtimeGeneration: 1,
	resolvePathIdentity: pathIdentity,
} as unknown as ExecutionBackend;
const backendResolution = mock(() => remote);

function config(): AgentConfig {
	return {
		narratorId: "execution-identity-test",
		conversationId: "execution-identity-test",
		provider: "codex",
		model: "test",
		cwd: "/work",
		signal: new AbortController().signal,
		permissionHandler: permission,
		availableDevices: [
			{ id: "remote-test", name: "Remote", slug: "remote", online: true, scope: "global" },
		],
	};
}

const names = new Set<string>();
function register(name: string, routing: ToolDefinition["executionRouting"]) {
	names.add(name);
	toolRegistry.register({
		name,
		description: "test",
		parameters: z.record(z.string(), z.unknown()),
		executionRouting: routing,
		execute: executed,
	});
}

const writeRouting: ToolDefinition["executionRouting"] = {
	kind: "single",
	resolve: (input) => ({
		key: "primary",
		operation: "write",
		deviceId: typeof input.device === "string" ? input.device : undefined,
		path: input.file_path as string,
	}),
};

afterEach(() => {
	for (const name of names) toolRegistry.unregister(name);
	names.clear();
	setExecutorBackendResolver(null);
	for (const fn of [permission, executed, pathIdentity, backendResolution]) fn.mockClear();
});

describe("routed execution identity", () => {
	test("re-resolving an unchanged input reuses the routing identity", async () => {
		register("__IdentityReuse", writeRouting);
		setExecutorBackendResolver(backendResolution);
		const cfg = config();
		cfg.permissionHandler = async (_name, input, _id, options) => {
			await options?.onInputResolved?.(input);
			return { behavior: "allow", updatedInput: input };
		};
		const result = await executeTool(
			{
				name: "__IdentityReuse",
				toolUseId: "reuse",
				input: { file_path: "/work/file", device: "remote-test" },
			},
			cfg,
		);
		expect(result.isError).toBeFalsy();
		expect(pathIdentity).toHaveBeenCalledTimes(1);
		expect(executed).toHaveBeenCalledTimes(1);
	});

	test("the frozen identity and stat reach permission, final authorization and the tool", async () => {
		register("__IdentityPropagate", writeRouting);
		setExecutorBackendResolver(backendResolution);
		const stat = { isFile: true, isDirectory: false, size: 12 };
		pathIdentity.mockImplementationOnce(async (path: string) => ({
			lexicalPath: path,
			canonicalPath: path,
			exists: true,
			runtimeGeneration: 1,
			stat,
		}));
		let permissionIdentity: string | undefined;
		let finalIdentity: string | undefined;
		const cfg = config();
		cfg.permissionHandler = async (_name, _input, _id, options) => {
			permissionIdentity = options?.executionIdentity?.lexicalPath;
			return { behavior: "allow" };
		};
		cfg.onToolExecutionFinalAuthorization = async (context) => {
			finalIdentity = context.executionIdentity?.lexicalPath;
			return { assertStillCurrent() {} };
		};
		const result = await executeTool(
			{
				name: "__IdentityPropagate",
				toolUseId: "propagate",
				input: { file_path: "/work/file", device: "remote-test" },
			},
			cfg,
		);
		expect(result.isError).toBeFalsy();
		expect(permissionIdentity).toBe("/work/file");
		expect(finalIdentity).toBe("/work/file");
		const context = (executed.mock.calls.at(-1) as unknown[] | undefined)?.[1] as
			{ executionStat?: unknown } | undefined;
		expect(context?.executionStat).toEqual(stat);
	});
});
