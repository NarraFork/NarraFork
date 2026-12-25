import { dirname, join } from "node:path";
import { z } from "zod/v4";
import {
	getSkillContextCacheKey,
	loadSkillByNameForContext,
	loadSkillSummariesForContext,
	type SkillContext,
	type SkillSummaryInfo,
} from "../../../services/skill-service";
import type { AgentConfig, ToolDefinition, ToolResult } from "../types";

/** Escape characters that would break XML attribute values or text content. */
function escapeXml(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

interface SkillSummaryCacheEntry {
	name: string;
	description: string;
	source?: string;
}

// In-memory cache of skill summaries keyed by resolved skill context/scope.
const skillSummaryCache = new Map<string, SkillSummaryCacheEntry[]>();

function summarize(skills: SkillSummaryInfo[]): SkillSummaryCacheEntry[] {
	return (
		skills
			.filter((s) => !s.disabled)
			// Codex-compatible: skills with `policy.allow_implicit_invocation: false`
			// stay out of the auto-injected list but remain explicitly invocable.
			.filter((s) => s.allowImplicitInvocation !== false)
			.map((s) => ({
				name: s.name,
				// Prefer the shorter Codex `short_description` for the injected list.
				description: s.shortDescription || s.description,
				source: s.source,
			}))
	);
}

function contextFromConfig(
	config: Pick<AgentConfig, "projectGitPath" | "skillRoot" | "cwd">,
): SkillContext {
	return {
		projectGitPath: config.projectGitPath ?? config.skillRoot ?? null,
		cwd: config.cwd ?? config.skillRoot ?? null,
	};
}

function contextFromToolContext(ctx: {
	projectGitPath?: string | null;
	skillRoot?: string | null;
	cwd?: string | null;
}): SkillContext {
	return {
		projectGitPath: ctx.projectGitPath ?? ctx.skillRoot ?? null,
		cwd: ctx.cwd ?? ctx.skillRoot ?? null,
	};
}

/**
 * Pre-populate the skill summary cache for a given narrator/workspace context.
 * Called during narrator creation so prompt context includes the skill list
 * from the very first turn.
 */
export async function warmSkillCacheForContext(
	context: SkillContext,
	options: { forceRefresh?: boolean } = {},
): Promise<string> {
	const fallbackKey = getSkillContextCacheKey(context);
	try {
		const result = await loadSkillSummariesForContext(context, options);
		skillSummaryCache.set(result.scopeKey, summarize(result.skills));
		return result.scopeKey;
	} catch {
		// Non-fatal — cache will be populated on first tool execution
		return fallbackKey;
	}
}

/** Backward-compatible wrapper for callers that still pass a single project root. */
export async function warmSkillCache(skillRoot: string): Promise<void> {
	await warmSkillCacheForContext({ projectGitPath: skillRoot, cwd: skillRoot });
}

const SKILL_DESCRIPTION = `Load a skill: instructions for a specific kind of task. Available skills are listed under <available_skills>.

- When a skill matches the request, or the user writes /<name>, load it before doing anything else on the task.
- Do not mention a skill without loading it, load one that is already running, or use this for built-in commands such as /help and /clear.
- If the turn already contains a <command-name> tag, the skill is loaded: follow it.`;

/** Dynamic prompt context, separate from the static Skill tool declaration. */
export function buildSkillsContext(
	config: Pick<
		AgentConfig,
		"cwd" | "skillRoot" | "projectGitPath" | "skillScopeKey" | "blockedSkills"
	>,
): string {
	const key = config.skillScopeKey ?? getSkillContextCacheKey(contextFromConfig(config));
	const summaries = skillSummaryCache.get(key);

	const blocked = config.blockedSkills;
	if (blocked?.all) {
		return `<available_skills>\n(No skills are available — skills are disabled for this narrator by a custom trait.)\n</available_skills>`;
	}

	const blockedNames = blocked?.names?.length ? new Set(blocked.names) : null;
	const visibleSummaries = blockedNames
		? (summaries ?? []).filter((s) => !blockedNames.has(s.name))
		: summaries;

	if (!visibleSummaries || visibleSummaries.length === 0) {
		return "";
	}

	const lines = [`<available_skills>`];
	for (const s of [...visibleSummaries].sort((a, b) => a.name.localeCompare(b.name))) {
		lines.push(`<skill name="${escapeXml(s.name)}">${escapeXml(s.description)}</skill>`);
	}
	lines.push("</available_skills>");
	return lines.join("\n");
}

export const skillTool: ToolDefinition = {
	name: "Skill",
	description: SKILL_DESCRIPTION,
	rawJsonSchema: {
		type: "object",
		properties: {
			name: {
				description: "Skill name",
				type: "string",
			},
			args: {
				description: "Arguments",
				type: "string",
			},
		},
		additionalProperties: false,
	},
	parameters: z.object({
		name: z.string().optional(),
		skill: z.string().optional(),
		args: z.string().optional(),
	}),
	async execute(args, ctx): Promise<ToolResult> {
		const {
			name,
			skill,
			args: skillArgs,
		} = args as {
			name?: string;
			skill?: string;
			args?: string;
		};
		const skillName = skill ?? name;

		if (!skillName) {
			return {
				output: "No skill name provided. Please specify a skill name.",
				isError: true,
			};
		}

		const blocked = ctx.blockedSkills;
		if (blocked?.all) {
			return {
				output: "Skills are disabled for this narrator by a custom trait.",
				isError: true,
			};
		}
		if (blocked?.names?.includes(skillName)) {
			return {
				output: `Skill "${skillName}" is blocked for this narrator by a custom trait.`,
				isError: true,
			};
		}

		const context = contextFromToolContext(ctx);
		if (!context.cwd && !context.projectGitPath) {
			return {
				output: "No working directory available. Skills require a project or working directory.",
				isError: true,
			};
		}

		try {
			const summaryResult = await loadSkillSummariesForContext(context);
			skillSummaryCache.set(summaryResult.scopeKey, summarize(summaryResult.skills));

			const found = await loadSkillByNameForContext(context, skillName);

			if (!found) {
				const available = summaryResult.skills
					.filter((s) => !s.disabled)
					.map((s) => s.name)
					.join(", ");
				return {
					output: `Skill "${skillName}" not found. Available skills: ${available || "(none)"}`,
					isError: true,
				};
			}

			const skillDir = dirname(found.location);
			const lines = [`<skill_content name="${escapeXml(found.name)}">`];
			lines.push(`# Skill: ${found.name}`);
			lines.push("");
			if (found.content) {
				lines.push(found.content);
				lines.push("");
			}

			// Codex-compatible: surface the sidecar `interface.default_prompt` when the
			// caller did not provide explicit args, as a suggested starting point.
			if (found.defaultPrompt && !skillArgs) {
				lines.push(
					`<skill_default_prompt>${escapeXml(found.defaultPrompt)}</skill_default_prompt>`,
				);
				lines.push("");
			}

			lines.push(`Base directory for this skill: ${skillDir}`);

			if (skillArgs) {
				lines.push("");
				lines.push(`<skill_args>${escapeXml(skillArgs)}</skill_args>`);
			}

			if (found.files.length > 0) {
				lines.push("");
				lines.push("<skill_files>");
				for (const f of found.files) {
					lines.push(`<file>${join(skillDir, f)}</file>`);
				}
				lines.push("</skill_files>");
			}

			lines.push("</skill_content>");

			return { output: lines.join("\n"), title: `Skill: ${found.name}` };
		} catch (err) {
			return {
				output: `Failed to load skill "${skillName}": ${err instanceof Error ? err.message : String(err)}`,
				isError: true,
			};
		}
	},
};
