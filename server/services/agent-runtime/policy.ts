import { isDeepStrictEqual } from "node:util";
import { BASH_TOOL_NAME, canonicalizeToolName } from "@server/lib/agent/tool-name";
import {
	isOutlineTool,
	OUTLINE_EDIT_TOOL,
	OUTLINE_READ_TOOLS,
} from "@server/lib/agent/tools/outline-names";
import { STEPS_TOOL } from "@server/lib/agent/tools/steps-name";
import type { RuntimePolicyTrait } from "@server/lib/runtime-policy-trait";
import {
	AGENT_CAPABILITY_KEYS,
	type AgentCapabilityKey,
	type AgentCapabilityPatch,
	type AgentCapabilityView,
} from "@shared/agent-capabilities";
import { ARTIFACT_TOOL_NAME } from "@shared/artifact-tool";
import { CANVAS_TOOL_NAME } from "@shared/gen-ui-tool-policy";
import { SCRIPT_TOOL_NAME } from "@shared/nested-tool-call";

/**
 * Server-resolved capability ceiling for one narrator. It is derived from traits
 * (see `runtime-policy-trait.ts`) and never names a narrator role: two narrators
 * with the same traits behave the same, however they were created.
 */
export interface RuntimePolicy {
	/**
	 * Delegation levels below a primary narrator: 0 for a narrator that declares none, 1 for a
	 * primary's subagent, 2 for a subagent's subagent. At {@link MAX_DELEGATION_DEPTH} the
	 * ceiling never allows spawning agents.
	 */
	readonly delegationDepth: number;
	/** Search tools may only call the selected provider directly, never the channel router. */
	readonly searchOnly: boolean;
	/** Shell may only run the constrained local read-only Git policy. */
	readonly readOnlyGitShell: boolean;
	readonly continuation: {
		readonly promoteTodo: boolean;
		/** Null is unbounded. Each declaring layer may only lower a finite limit. */
		readonly maxPasses: number | null;
	};
	readonly tools: {
		readonly builtin: "all" | readonly string[];
		/** Legacy overlays can deny a tool without introducing a new allowlist. */
		readonly excluded?: readonly string[];
		readonly mcp: "none" | "readOnly" | "nonDenied";
		readonly mcpNames: "all" | readonly string[];
		readonly readOnly: boolean;
	};
	readonly capabilities: {
		readonly spawnAgent: boolean;
		/** Legacy capability slot; independent sessions do not expose run observations. */
		readonly watchAgent: false;
		readonly askUserQuestion: "sync-or-async" | "disabled";
		readonly planApproval: boolean;
		readonly stopHooks: boolean;
		readonly switchWorkingDirectory: boolean;
	};
}

const READ_TOOLS = Object.freeze([
	"Read",
	"Glob",
	"Grep",
	"StructView",
	"WebSearch",
	"WebFetch",
	BASH_TOOL_NAME,
	"TeamStatus",
	"Watch",
	"Stop",
	"Question",
	"ContextBrief",
	"Send",
	"LiveCompact",
	// Only list and read pass; saving and changing stay gated.
	ARTIFACT_TOOL_NAME,
	...OUTLINE_READ_TOOLS,
]);
const GENERAL_TOOLS = Object.freeze([
	...READ_TOOLS,
	"Write",
	"Edit",
	"StructSed",
	"Skill",
	OUTLINE_EDIT_TOOL,
]);
/** Tools that create or continue another agent; hidden wherever spawning is not allowed. */
const SPAWN_TOOLS: readonly string[] = Object.freeze([
	"Agent",
	"Task",
	"ContinueTask",
	"ForkNarrator",
]);
/**
 * Optional tools a delegation template may preload (`enabledTools` at creation), the way a
 * knowledge steward gets its knowledge tools. Each still needs its template's ceiling to allow
 * it, and its own permission prompts and caps (`agent-resource-caps.ts`) apply as for anyone.
 */
export const TERMINAL_TOOL = "Terminal";
export const BROWSER_TOOL = "Browser";
/**
 * A worker does the `general` work, may hand parts of it to helpers it waits for, and runs
 * long-lived things itself: an interactive terminal (dev server, REPL) and a browser.
 */
const WORKER_TOOLS = Object.freeze([...GENERAL_TOOLS, "Agent", TERMINAL_TOOL, BROWSER_TOOL]);
/**
 * Optional tools a read-only ceiling may still list. Browser is one: under a read-only ceiling
 * the permission gate allows only its page-reading actions (`isBrowserReadAction`), so a
 * reviewer can look at a page but never click, type, run scripts or write files with it.
 */
const READ_ONLY_OPTIONAL_TOOLS = Object.freeze([BROWSER_TOOL]);
/** The tools a read-only ceiling narrows built-ins to. */
const READ_ONLY_CEILING_TOOLS = Object.freeze([
	...READ_TOOLS,
	// Subagents are not given Canvas, but a primary made read-only keeps it. Only show passes a
	// read-only execution policy; create remains gated.
	CANVAS_TOOL_NAME,
	...READ_ONLY_OPTIONAL_TOOLS,
]);
/** Tools the built-in templates gained or lost since sessions were first stamped with them. */
const TEMPLATE_CHANGED_TOOLS: readonly string[] = [
	CANVAS_TOOL_NAME,
	ARTIFACT_TOOL_NAME,
	"StructSed",
];

/**
 * Browser actions that only look at a page: open or move to a web URL, read it, capture it
 * without writing a file, and close it. Clicking, typing, form filling, script evaluation,
 * tracing and memory profiles (which write files and share links) are not reads. `hover` and
 * `scroll` are kept as reads although they fire the page's own handlers (hover menus, lazy
 * loading, infinite scroll): they are how a person looks at a page, and they submit nothing.
 */
const BROWSER_READ_ACTIONS: ReadonlySet<string> = new Set([
	"launch",
	"navigate",
	"screenshot",
	"get_text",
	"get_attribute",
	"get_console",
	"get_network",
	"network_start",
	"network_stop",
	"wait",
	"scroll",
	"hover",
	"dom",
	"close",
	"set_ttl",
	"set_viewport",
	"list_sessions",
]);

/**
 * Whether a URL is a web page a read-only reader may open: http(s) only, or `about:blank`.
 * `data:` carries its own script, `file:` reads the host's files, and `chrome:`, `devtools:`,
 * `view-source:` and `javascript:` reach the browser itself; none of them is looking at a page.
 */
export function isReadOnlyBrowserUrl(url: unknown): boolean {
	if (typeof url !== "string") return false;
	if (url.trim().toLowerCase() === "about:blank") return true;
	try {
		const protocol = new URL(url).protocol;
		return protocol === "http:" || protocol === "https:";
	} catch {
		return false;
	}
}

/**
 * Whether a Browser call only reads pages. A screenshot saved to a file writes; a headed
 * launch may open a tab in the person's own browser with their sign-ins; a launch or
 * navigation to anything but a web URL (`isReadOnlyBrowserUrl`) is not looking at a page.
 * `navigate` without a URL moves back or forward through pages already opened this way.
 */
export function isBrowserReadAction(input: Record<string, unknown>): boolean {
	const action = typeof input.action === "string" ? input.action : "";
	if (!BROWSER_READ_ACTIONS.has(action)) return false;
	if (action === "screenshot" && input.file_path !== undefined) return false;
	if (action === "launch" && (input.headless === false || !isReadOnlyBrowserUrl(input.url)))
		return false;
	if (action === "navigate" && input.url !== undefined && !isReadOnlyBrowserUrl(input.url))
		return false;
	return true;
}

/**
 * ComputerUse controls the NarraFork host's real desktop. It is deliberately in no template
 * tool list and not among the read-only optional tools: a delegate never gets it by default.
 */
export const COMPUTER_USE_TOOL = "ComputerUse";

/** Whether a ComputerUse call never reaches the desktop: the status probe and stopping the process. */
export function isComputerUseLocalAction(input: Record<string, unknown>): boolean {
	return input.action === "status" || input.action === "close";
}

const COMPUTER_USE_VIEW_ACTIONS: ReadonlySet<unknown> = new Set([
	"list_apps",
	"list_windows",
	"get_app_state",
]);

/** Whether a ComputerUse call only looks at the desktop, which a read-only session may do. */
export function isComputerUseViewAction(input: Record<string, unknown>): boolean {
	return COMPUTER_USE_VIEW_ACTIONS.has(input.action);
}

/**
 * The optional tools a template's subagent starts with loaded. Only what its ceiling (and the
 * delegator's, `isRuntimeToolAllowed` on the merged policy) allows is kept by the caller.
 */
export const DELEGATION_OPTIONAL_TOOLS = [TERMINAL_TOOL, BROWSER_TOOL] as const;

/**
 * Subagents nest at most this many levels below a primary narrator: a primary's subagent
 * (level 1) may spawn and await its own helpers (level 2); a level-2 subagent never spawns.
 * Every backstop (visibility here, creation in `narrator-service`, control in
 * `narrator-control`) reads this one number.
 */
export const MAX_DELEGATION_DEPTH = 2;
const SEARCH_TOOLS = Object.freeze([
	"WebSearch",
	"WebFetch",
	"TeamStatus",
	"Watch",
	"Question",
	"ContextBrief",
	"Send",
]);

/** Delegated work coordinates through its delegator; it never orchestrates or asks the user. */
const DELEGATED_DENY: NonNullable<RuntimePolicyTrait["deny"]> = [
	"spawnAgent",
	"watchAgent",
	"askUserQuestion",
	"planApproval",
	"stopHooks",
	"switchWorkingDirectory",
];
/**
 * A worker coordinates its own helpers (spawns and stops them) but, like every
 * delegate, never asks the user, approves plans or leaves its delegator's directory.
 */
const WORKER_DENY: NonNullable<RuntimePolicyTrait["deny"]> = DELEGATED_DENY.filter(
	(key) => key !== "spawnAgent",
);

/**
 * A bot's ceiling, stored on it at creation. Nobody reads a bot's transcript, so
 * nothing may wait there for a person: a question or a plan up for approval would
 * stall it in front of people who can't see either. It asks through Send instead.
 */
export const BOT_RUNTIME_CEILING: RuntimePolicyTrait = {
	version: 1,
	deny: ["askUserQuestion", "planApproval"],
};

/** Template names with a built-in ceiling; any other name is a custom definition. */
export const BUILTIN_DELEGATION_TEMPLATES: ReadonlySet<string> = new Set([
	"general",
	"worker",
	"explore",
	"plan",
	"review",
	"search",
]);

export interface DelegationTemplateInput {
	template: string;
	inheritCapabilities?: boolean;
	customDefinition?: {
		toolAccess: "readOnly" | "general" | "custom";
		customTools: readonly string[];
	} | null;
	/**
	 * The delegating session keeps its tasks in the outline (task backend `outline`): its
	 * subagents get no outline tools by default (design §4.4, R16) — they work from a plain
	 * description and their report is filed for them. A custom template that names outline tools
	 * in its own tool list keeps them ("when needed"). Spec sessions' subagents are unchanged.
	 */
	outlineSession?: boolean;
}

/**
 * Compile a delegation template into an ordinary capability ceiling. This is the
 * only place template names mean anything; the result is stored in the created
 * narrator's traits. Missing/invalid custom definitions fail closed to read-only.
 */
export function compileDelegationPolicy(input: DelegationTemplateInput): RuntimePolicyTrait {
	const base = {
		version: 1 as const,
		deny: [...DELEGATED_DENY],
		continuation: { promoteTodo: false, maxPasses: 6 },
	};
	// A template's built-in list, without the outline tools for an outline session's subagent.
	const builtin = (tools: readonly string[]) =>
		input.outlineSession ? tools.filter((name) => !isOutlineTool(name)) : [...tools];
	// No preset: use the full delegable surface, independently of the historical model pool name.
	switch (input.inheritCapabilities ? "worker" : input.template) {
		case "general":
			return { ...base, tools: builtin(GENERAL_TOOLS), mcp: "nonDenied" };
		case "worker":
			return { ...base, deny: [...WORKER_DENY], tools: builtin(WORKER_TOOLS), mcp: "nonDenied" };
		case "search":
			return { ...base, tools: [...SEARCH_TOOLS], mcp: "none", readOnly: true, searchOnly: true };
		case "review":
			// Review may inspect Git synchronously and look at pages, never control running tasks.
			return {
				...base,
				tools: builtin([...READ_TOOLS.filter((name) => name !== "Stop"), BROWSER_TOOL]),
				mcp: "readOnly",
				readOnly: true,
				readOnlyGitShell: true,
			};
		case "explore":
		case "plan":
			return { ...base, tools: builtin(READ_TOOLS), mcp: "readOnly", readOnly: true };
	}
	const custom = input.customDefinition;
	if (custom?.toolAccess === "general")
		return { ...base, tools: builtin(GENERAL_TOOLS), mcp: "nonDenied" };
	if (custom?.toolAccess === "custom")
		return {
			...base,
			tools: [...custom.customTools],
			mcpNames: [...custom.customTools],
			mcp: "nonDenied",
		};
	return { ...base, tools: builtin(READ_TOOLS), mcp: "readOnly", readOnly: true };
}

/**
 * Whether a stored ceiling is this compiled template, as it is now or as it was before its
 * default tools changed. The stored list stays what the session was created with.
 */
export function isStampedTemplate(stored: RuntimePolicyTrait, template: RuntimePolicyTrait) {
	const comparable = (trait: RuntimePolicyTrait) => ({
		...trait,
		...(trait.tools && {
			tools: trait.tools.filter((name) => !TEMPLATE_CHANGED_TOOLS.includes(name)),
		}),
	});
	return isDeepStrictEqual(comparable(stored), comparable(template));
}

const capabilityTools = {
	terminal: TERMINAL_TOOL,
	browser: BROWSER_TOOL,
	delegate: "Agent",
} as const;

/** The stored delegation is already compiled. Never reload a mutable template during an edit. */
export function delegationSettings(
	trait: RuntimePolicyTrait,
): Pick<AgentCapabilityView, "capabilities" | "locked"> {
	if (trait.agent) return trait.agent;
	const mode = (key: AgentCapabilityKey) => {
		if (key === "write")
			return trait.readOnly ||
				(trait.tools && !trait.tools.includes("Write") && !trait.tools.includes("Edit"))
				? "deny"
				: "inherit";
		if (key === "delegate" && trait.deny?.includes("spawnAgent")) return "deny";
		return trait.tools && !trait.tools.includes(capabilityTools[key]) ? "deny" : "inherit";
	};
	return {
		capabilities: {
			write: mode("write"),
			terminal: mode("terminal"),
			browser: mode("browser"),
			delegate: mode("delegate"),
		},
		locked: [],
	};
}

/** Edit only the child's own declaration. All other ceilings still intersect it at resolution. */
export function editDelegationPolicy(
	trait: RuntimePolicyTrait,
	patch: AgentCapabilityPatch,
): RuntimePolicyTrait {
	const next = { ...trait };
	const tools = trait.tools && new Set(trait.tools);
	const deny = new Set(trait.deny);
	const settings = delegationSettings(trait);
	const locked = new Set(settings.locked);
	for (const key of AGENT_CAPABILITY_KEYS) {
		const lock = patch.locks?.[key];
		if (lock !== undefined) {
			if (lock) locked.add(key);
			else locked.delete(key);
		}
		const mode = patch.capabilities?.[key];
		if (mode === undefined) continue;
		if (key === "write") {
			// Use the strict executable read-only shell, not just a prompt or a Write filter.
			next.readOnly = mode === "deny";
			next.readOnlyGitShell = next.readOnly;
			if (mode !== "deny") {
				for (const tool of ["Write", "Edit", "StructSed", BASH_TOOL_NAME]) tools?.add(tool);
				if (next.mcp === "readOnly") next.mcp = "nonDenied";
			}
		} else {
			const name = capabilityTools[key];
			if (mode === "deny") tools?.delete(name);
			else tools?.add(name);
			if (key === "delegate") {
				if (mode === "deny") deny.add("spawnAgent");
				else deny.delete("spawnAgent");
			}
		}
	}
	if (tools) next.tools = [...tools];
	next.deny = [...deny];
	next.agent = {
		capabilities: { ...settings.capabilities, ...patch.capabilities },
		locked: [...locked],
	};
	return next;
}

/**
 * Stamp a compiled ceiling with the level it is created at. At the deepest level the
 * ceiling itself also removes spawning and agent waits, so the stored row says what the
 * resolved policy enforces even when read without its source chain.
 */
export function withDelegationDepth(trait: RuntimePolicyTrait, depth: number): RuntimePolicyTrait {
	const stamped: RuntimePolicyTrait = { ...trait, delegationDepth: depth };
	if (depth < MAX_DELEGATION_DEPTH) return stamped;
	const deny = new Set(trait.deny ?? []);
	deny.add("spawnAgent");
	deny.add("awaitAgent");
	return {
		...stamped,
		deny: [...deny],
		...(trait.tools ? { tools: trait.tools.filter((name) => !SPAWN_TOOLS.includes(name)) } : {}),
	};
}

const MCP_RANK = { none: 0, readOnly: 1, nonDenied: 2 } as const;

function intersect(current: "all" | string[], declared: readonly string[] | undefined) {
	if (!declared) return current;
	return current === "all" ? [...declared] : current.filter((name) => declared.includes(name));
}

/**
 * Merge ceiling declarations from any number of layers. Every field only narrows,
 * so order does not matter. Read-only from any layer also narrows built-ins to the
 * read tools (plus Browser, gated to its read actions) and MCP to read-only.
 */
function normalizeLegacyBuiltinTools(
	tools: readonly string[] | undefined,
): readonly string[] | undefined {
	if (!tools?.includes("ContextAsk")) return tools;
	return [...new Set(tools.map((name) => (name === "ContextAsk" ? "ContextBrief" : name)))];
}

export function resolveRuntimePolicy(declarations: readonly RuntimePolicyTrait[]): RuntimePolicy {
	let builtin: "all" | string[] = "all";
	const excluded = new Set<string>();
	let mcpNames: "all" | string[] = "all";
	let mcp: RuntimePolicy["tools"]["mcp"] = "nonDenied";
	let readOnly = false;
	let searchOnly = false;
	let readOnlyGitShell = false;
	let promoteTodo = true;
	let maxPasses: number | null = null;
	let delegationDepth = 0;
	const denied = new Set<string>();
	for (const trait of declarations) {
		delegationDepth = Math.max(delegationDepth, trait.delegationDepth ?? 0);
		builtin = intersect(builtin, normalizeLegacyBuiltinTools(trait.tools));
		if (!trait.tools && trait.agent) {
			for (const key of ["browser", "terminal"] as const) {
				if (trait.agent.capabilities[key] === "deny") excluded.add(capabilityTools[key]);
			}
		}
		mcpNames = intersect(mcpNames, trait.mcpNames);
		if (trait.mcp && MCP_RANK[trait.mcp] < MCP_RANK[mcp]) mcp = trait.mcp;
		readOnly ||= trait.readOnly === true;
		searchOnly ||= trait.searchOnly === true;
		readOnlyGitShell ||= trait.readOnlyGitShell === true;
		promoteTodo &&= trait.continuation?.promoteTodo !== false;
		const declaredPasses = trait.continuation?.maxPasses;
		if (declaredPasses !== undefined) maxPasses = Math.min(maxPasses ?? Infinity, declaredPasses);
		for (const key of trait.deny ?? []) denied.add(key);
	}
	if (readOnly) {
		// Keep the stored preference; read-only agents cannot control existing helpers either.
		if (declarations.some((trait) => trait.agent && trait.readOnly)) denied.add("spawnAgent");
		builtin = intersect(builtin, READ_ONLY_CEILING_TOOLS);
		if (mcp === "nonDenied") mcp = "readOnly";
	}
	// The deepest level never orchestrates, whatever its template or any layer allows.
	if (delegationDepth >= MAX_DELEGATION_DEPTH) {
		denied.add("spawnAgent");
		denied.add("awaitAgent");
	}
	if (builtin !== "all" && excluded.size) builtin = builtin.filter((name) => !excluded.has(name));
	const allowed = (key: string) => !denied.has(key);
	return Object.freeze({
		delegationDepth,
		searchOnly,
		readOnlyGitShell,
		continuation: Object.freeze({ promoteTodo, maxPasses }),
		tools: Object.freeze({
			builtin: builtin === "all" ? builtin : Object.freeze(builtin),
			...(builtin === "all" && excluded.size ? { excluded: Object.freeze([...excluded]) } : {}),
			mcp,
			mcpNames: mcpNames === "all" ? mcpNames : Object.freeze(mcpNames),
			readOnly,
		}),
		capabilities: Object.freeze({
			spawnAgent: allowed("spawnAgent"),
			watchAgent: false as const,
			askUserQuestion: allowed("askUserQuestion") ? "sync-or-async" : "disabled",
			planApproval: allowed("planApproval"),
			stopHooks: allowed("stopHooks"),
			switchWorkingDirectory: allowed("switchWorkingDirectory"),
		}),
	});
}

/** The ceiling of a narrator that declares nothing: every capability. */
export const UNRESTRICTED_RUNTIME_POLICY: RuntimePolicy = resolveRuntimePolicy([]);

/**
 * Capability ceiling attached by server runtime assembly. A context without one
 * was not assembled by the runtime (tests, internal probes) and gets the
 * unrestricted ceiling; execution permission gates still apply.
 */
export function runtimePolicyForContext(context?: {
	runtimePolicy?: RuntimePolicy;
}): RuntimePolicy {
	return context?.runtimePolicy ?? UNRESTRICTED_RUNTIME_POLICY;
}

/** Shared by model schema consumers, the permission gate and the executing service. */
export function assertRuntimeCanAskQuestion(policy: RuntimePolicy): void {
	if (policy.capabilities.askUserQuestion === "disabled") {
		throw new Error("AskUserQuestion is not available under this runtime policy.");
	}
}

/** Visibility is an upper bound; the execution permission/ACL gates remain mandatory. */
export function isRuntimeToolAllowed(
	policy: RuntimePolicy,
	toolName: string,
	mcpBehavior?: string | null,
): boolean {
	const caps = policy.capabilities;
	toolName = canonicalizeToolName(toolName);
	// Frozen provider declarations and stored allowlists never revive the retired tool.
	if (toolName === "Await") return false;
	if (toolName === "Question") return true;
	// Writes nothing but the subagent's own step list; only subagents are offered it.
	if (toolName === STEPS_TOOL) return true;
	// A script reaches only the tools this same ceiling allows.
	if (toolName === SCRIPT_TOOL_NAME) return true;
	if (toolName === "AskUserQuestion" && caps.askUserQuestion === "disabled") return false;
	if (
		SPAWN_TOOLS.includes(toolName) &&
		(!caps.spawnAgent || policy.delegationDepth >= MAX_DELEGATION_DEPTH)
	)
		return false;
	if (["EnterPlanMode", "ExitPlanMode"].includes(toolName) && !caps.planApproval) return false;
	if (toolName === "SwitchWorkingDirectory" && !caps.switchWorkingDirectory) return false;
	if (toolName.startsWith("mcp__")) {
		if (policy.tools.mcp === "none" || mcpBehavior === "deny") return false;
		if (policy.tools.mcpNames !== "all" && !policy.tools.mcpNames.includes(toolName)) return false;
		return policy.tools.mcp !== "readOnly" || mcpBehavior === "readOnly";
	}
	if (policy.tools.excluded?.includes(toolName)) return false;
	return policy.tools.builtin === "all" || policy.tools.builtin.includes(toolName);
}

export const RUNTIME_WATCH_TARGETS = ["terminal", "bash"] as const;
export type RuntimeWatchTarget = (typeof RUNTIME_WATCH_TARGETS)[number];
export function runtimeWatchTargets(policy: RuntimePolicy): readonly RuntimeWatchTarget[] {
	return isRuntimeToolAllowed(policy, "Watch") ? RUNTIME_WATCH_TARGETS : [];
}

/** Interaction instructions are a projection of the same finite capability policy. */
export function runtimeInteractionHint(policy: RuntimePolicy, locale: string): string {
	const lines = [
		locale === "zh-CN"
			? "会话之间通过 Send 显式交换结果；Watch 不能读取其他会话的回复。"
			: "Exchange session results explicitly with Send. Watch cannot read another session's reply.",
	];
	if (policy.capabilities.askUserQuestion === "disabled")
		lines.push(
			locale === "zh-CN"
				? "当前不可调用 AskUserQuestion 发起问题；可用 Question 查询本会话已有问题，回答会自动通知。"
				: "AskUserQuestion is unavailable; use Question to inspect this session's existing questions. Answers notify automatically.",
		);
	return lines.join("\n");
}
