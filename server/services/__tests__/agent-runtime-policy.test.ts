import { describe, expect, test } from "bun:test";
import { zodToJsonSchema } from "@server/lib/agent/tool-registry";
import { awaitTool, listRunningAwaits } from "@server/lib/agent/tools/await";
import { sendTool } from "@server/lib/agent/tools/send";
import { watchTool } from "@server/lib/agent/tools/watch";
import type { ToolContext } from "@server/lib/agent/types";
import {
	compileDelegationPolicy,
	type DelegationTemplateInput,
	editDelegationPolicy,
	isRuntimeToolAllowed,
	resolveRuntimePolicy,
	runtimeInteractionHint,
	runtimeWatchTargets,
} from "../agent-runtime/policy";
import {
	assertRuntimeCanAwaitAgent,
	SUBAGENT_AGENT_AWAIT_FORBIDDEN_ERROR,
} from "../subagent-communication-policy";
import { resolveToolFilter, runtimeToolFilter } from "../subagent-tools";

/** null = an ordinary narrator that declares no ceiling. */
type Profile = DelegationTemplateInput | null;
const policyOf = (input: Profile) =>
	resolveRuntimePolicy(input ? [compileDelegationPolicy(input)] : []);
const template = (name: string, customDefinition?: DelegationTemplateInput["customDefinition"]) =>
	({ template: name, customDefinition }) satisfies DelegationTemplateInput;

const profiles: Profile[] = [
	null,
	...["general", "explore", "plan", "review", "search", "missing-custom"].map((name) =>
		template(name),
	),
	template("custom", { toolAccess: "readOnly", customTools: [] }),
	template("custom", { toolAccess: "general", customTools: [] }),
	{
		template: "custom",
		customDefinition: {
			toolAccess: "custom",
			customTools: [
				"Send",
				"Watch",
				"AskUserQuestion",
				"Agent",
				"Task",
				"ContinueTask",
				"ForkNarrator",
				"EnterPlanMode",
				"ExitPlanMode",
				"Write",
			],
		},
	},
];

describe("shared capability projections", () => {
	for (const [index, input] of profiles.entries()) {
		test(`${index}: ${input?.template ?? "undeclared"}: tools, schemas, hints and service guards agree`, () => {
			const policy = policyOf(input);
			const child = input !== null;
			const custom = input?.customDefinition
				? {
						...input.customDefinition,
						customTools: [...input.customDefinition.customTools],
						name: "custom",
						description: "test",
						defaultModel: "",
						prompt: "test",
						location: "test",
					}
				: undefined;
			const filter = input ? resolveToolFilter(input.template, custom) : runtimeToolFilter(policy);
			expect(filter?.(sendTool)).toBe(true);
			expect(filter?.(watchTool)).toBe(true);
			expect(filter?.(awaitTool)).toBe(false);
			for (const name of [
				"Agent",
				"Task",
				"ContinueTask",
				"ForkNarrator",
				"EnterPlanMode",
				"ExitPlanMode",
			]) {
				const tool = { ...sendTool, name };
				expect(filter?.(tool)).toBe(!child);
				expect(filter?.(tool)).toBe(isRuntimeToolAllowed(policy, name));
			}
			const sendProperties = sendTool.rawJsonSchema?.properties as Record<string, unknown>;
			const watchProperties = zodToJsonSchema(watchTool.parameters).properties as {
				type: { enum: string[] };
			};
			expect(sendProperties.await).toBeUndefined();
			expect(watchProperties.type.enum).toEqual(["terminal", "bash"]);
			for (const target of runtimeWatchTargets(policy)) {
				expect(watchProperties.type.enum).toContain(target);
			}
			expect(watchProperties.type.enum).not.toContain("question");
			const awaitGuard = () => assertRuntimeCanAwaitAgent(policy);
			expect(awaitGuard).toThrow(SUBAGENT_AGENT_AWAIT_FORBIDDEN_ERROR);
			expect(runtimeInteractionHint(policy, "en")).toContain("explicitly with Send");
			if (child) {
				// Subagents cannot ask the user at all — even a custom definition that
				// explicitly lists AskUserQuestion (the last profile) is gated off.
				expect(policy.capabilities.askUserQuestion).toBe("disabled");
				expect(filter?.({ ...sendTool, name: "AskUserQuestion" })).toBe(false);
				expect(policy.capabilities.spawnAgent).toBe(false);
				expect(policy.capabilities.planApproval).toBe(false);
				expect(policy.capabilities.stopHooks).toBe(false);
				expect(runtimeInteractionHint(policy, "en")).toContain("AskUserQuestion is unavailable");
				expect(runtimeInteractionHint(policy, "zh-CN")).toContain("不可调用 AskUserQuestion");
			} else {
				expect(runtimeInteractionHint(policy, "en")).not.toContain(
					"AskUserQuestion is unavailable",
				);
			}
		});
	}

	test("Stop preserves owned Bash cancellation visibility without enabling review or search control", () => {
		for (const subagentType of [
			"general",
			"explore",
			"plan",
			"missing-custom",
			"review",
			"search",
		]) {
			const policy = policyOf(template(subagentType));
			expect(isRuntimeToolAllowed(policy, "Stop")).toBe(
				subagentType !== "review" && subagentType !== "search",
			);
		}
		expect(isRuntimeToolAllowed(policyOf(null), "Stop")).toBe(true);
	});

	test("outline reads go to every reading delegate, outline writes only to general ones", () => {
		for (const subagentType of ["general", "explore", "plan", "review", "missing-custom"]) {
			const policy = policyOf(template(subagentType));
			expect(isRuntimeToolAllowed(policy, "OutlineRead")).toBe(true);
			expect(isRuntimeToolAllowed(policy, "OutlineSearch")).toBe(true);
			expect(isRuntimeToolAllowed(policy, "OutlineEdit")).toBe(subagentType === "general");
		}
		const search = policyOf(template("search"));
		expect(isRuntimeToolAllowed(search, "OutlineRead")).toBe(false);
		expect(isRuntimeToolAllowed(policyOf(null), "OutlineEdit")).toBe(true);
	});

	test("delegates get no Canvas; StructSed goes to the ones that may edit", () => {
		const canvas = (policy: ReturnType<typeof policyOf>) => isRuntimeToolAllowed(policy, "Canvas");
		for (const name of ["general", "worker", "explore", "plan", "review", "missing-custom"]) {
			const policy = policyOf(template(name));
			expect(canvas(policy), name).toBe(false);
			expect(isRuntimeToolAllowed(policy, "StructSed"), name).toBe(
				name === "general" || name === "worker",
			);
		}
		// A definition that names Canvas keeps it, and so does a primary made read-only.
		const custom = template("custom", { toolAccess: "custom", customTools: ["Canvas"] });
		expect(canvas(policyOf(custom))).toBe(true);
		expect(canvas(resolveRuntimePolicy([{ version: 1, readOnly: true }]))).toBe(true);
		// Turning writes on for a read-only delegate hands it every editing tool.
		const writer = editDelegationPolicy(compileDelegationPolicy(template("explore")), {
			capabilities: { write: "allow" },
		});
		expect(isRuntimeToolAllowed(resolveRuntimePolicy([writer]), "StructSed")).toBe(true);
	});

	test("inherited readOnly narrows custom MCP and file access without widening its allowlist", () => {
		// The read-only ceiling may come from any layer (here: a policy source).
		const policy = resolveRuntimePolicy([
			compileDelegationPolicy(
				template("custom", {
					toolAccess: "custom",
					customTools: ["Read", "Write", "mcp__test__read"],
				}),
			),
			{ version: 1, readOnly: true },
		]);
		expect(policy.tools.readOnly).toBe(true);
		expect(isRuntimeToolAllowed(policy, "Read")).toBe(true);
		expect(isRuntimeToolAllowed(policy, "Write")).toBe(false);
		expect(isRuntimeToolAllowed(policy, "Grep")).toBe(false);
		expect(isRuntimeToolAllowed(policy, "mcp__test__read", "readOnly")).toBe(true);
		for (const behavior of ["readWrite", "allow", "ask", "deny", null, undefined]) {
			expect(isRuntimeToolAllowed(policy, "mcp__test__read", behavior)).toBe(false);
		}
		expect(isRuntimeToolAllowed(policy, "mcp__test__other", "readOnly")).toBe(false);
	});

	test("missing custom definition and built-in readOnly cannot be upgraded by a custom override", () => {
		for (const subagentType of ["missing", "explore", "plan", "review"]) {
			const policy = policyOf(
				template(
					subagentType,
					subagentType === "missing" ? null : { toolAccess: "general", customTools: [] },
				),
			);
			expect(policy.tools.readOnly).toBe(true);
			expect(isRuntimeToolAllowed(policy, "Write")).toBe(false);
			expect(isRuntimeToolAllowed(policy, "mcp__test__write", "readWrite")).toBe(false);
			expect(isRuntimeToolAllowed(policy, "mcp__test__read", "readOnly")).toBe(true);
		}
	});

	test("policy snapshots custom tool names rather than sharing mutable configuration", () => {
		const customTools = ["Read"];
		const policy = policyOf(template("custom", { toolAccess: "custom", customTools }));
		customTools.push("Write");
		expect(isRuntimeToolAllowed(policy, "Write")).toBe(false);
		expect(Object.isFrozen(policy.capabilities)).toBe(true);
		expect(Object.isFrozen(policy.tools.builtin)).toBe(true);
	});

	test("direct tool execution rejects legacy synchronous child inputs before service work or wait registration", async () => {
		const ctx = {
			narratorId: "child",
			currentToolUseId: "policy-denied",
			runtimePolicy: policyOf(template("general")),
			signal: new AbortController().signal,
		} as ToolContext;
		expect(awaitTool.parameters.safeParse({ type: "agent", id: "sibling" }).success).toBe(true);
		const result = await awaitTool.execute({ type: "agent", id: "sibling" }, ctx);
		expect(result.isError).toBe(true);
		expect(result.output).toContain("Await is retired");
		expect(listRunningAwaits().some((entry) => entry.toolUseId === ctx.currentToolUseId)).toBe(
			false,
		);
	});
});
