import { afterEach, describe, expect, mock, test } from "bun:test";
import { z } from "zod/v4";
import type { ExecutionBackend } from "../execution/backend";
import { posixPathSemantics } from "../execution/path-semantics";
import type { AgentConfig, ToolDefinition } from "../types";

const { executeTool } = await import("../tool-executor");
const { toolRegistry } = await import("../tool-registry");
const { createExecutionTargetContext } =
	await import("@server/services/execution-policy/target-context");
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

	test("a fresh lookup after the approval reaches final authorization and the tool", async () => {
		register("__IdentityPropagate", writeRouting);
		setExecutorBackendResolver(backendResolution);
		const identity = (canonicalPath: string, size: number) => async (path: string) => ({
			lexicalPath: path,
			canonicalPath,
			exists: true,
			runtimeGeneration: 1,
			stat: { isFile: true, isDirectory: false, size },
		});
		pathIdentity.mockImplementationOnce(identity("/work/file", 12));
		let permissionIdentity: string | undefined;
		let finalIdentity: string | undefined;
		const cfg = config();
		cfg.permissionHandler = async (_name, _input, _id, options) => {
			permissionIdentity = options?.executionIdentity?.canonicalPath;
			// The path is replaced while a person looks at the approval.
			pathIdentity.mockImplementationOnce(identity("/elsewhere/file", 34));
			return { behavior: "allow" };
		};
		cfg.onToolExecutionFinalAuthorization = async (context) => {
			finalIdentity = context.executionIdentity?.canonicalPath;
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
		expect(finalIdentity).toBe("/elsewhere/file");
		expect(pathIdentity).toHaveBeenCalledTimes(2);
		const context = (executed.mock.calls.at(-1) as unknown[] | undefined)?.[1] as
			{ executionStat?: unknown } | undefined;
		expect(context?.executionStat).toEqual({ isFile: true, isDirectory: false, size: 34 });
	});

	test("a path replaced while the approval waits never reaches the tool", async () => {
		register("__IdentitySwap", writeRouting);
		setExecutorBackendResolver(backendResolution);
		const cfg = config();
		cfg.permissionHandler = async () => {
			pathIdentity.mockImplementationOnce(async (path: string) => ({
				lexicalPath: path,
				canonicalPath: "/elsewhere/file",
				exists: true,
				runtimeGeneration: 1,
			}));
			return { behavior: "allow" };
		};
		// The same comparison the production gate makes.
		cfg.onToolExecutionFinalAuthorization = async (context) => {
			if (!context.executionBackend || !context.executionTarget) throw new Error("missing target");
			await createExecutionTargetContext({
				backend: context.executionBackend,
				target: context.executionTarget,
				identity: context.executionIdentity,
			});
			return { assertStillCurrent() {} };
		};
		const result = await executeTool(
			{
				name: "__IdentitySwap",
				toolUseId: "swap",
				input: { file_path: "/work/file", device: "remote-test" },
			},
			cfg,
		);
		expect(result.isError).toBe(true);
		expect(result.output).toContain("canonical path drifted");
		expect(executed).not.toHaveBeenCalled();
	});
});
