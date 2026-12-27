import { switchWorkingDirectorySchema } from "../../validators/workspace-context";
import type { ToolDefinition } from "../types";

export const switchWorkingDirectoryTool: ToolDefinition = {
	name: "SwitchWorkingDirectory",
	description:
		"Change this primary session's working directory (cwd) to another folder, on this machine or another device. It need not be a Git repository. Take the revision from the current workspace context, which also says whether switching is supported. A successful switch ends the current pass: the next one uses the new directory, skills and permissions. Background tools, subagents and terminals already running stay where they are.",
	parameters: switchWorkingDirectorySchema,
	async execute(args, ctx) {
		if (!ctx.switchWorkingDirectory)
			return {
				isError: true,
				output: "Working-directory switching is unsupported in this runtime.",
			};
		try {
			const result = await ctx.switchWorkingDirectory(switchWorkingDirectorySchema.parse(args));
			return { output: JSON.stringify(result) };
		} catch (error) {
			return { isError: true, output: error instanceof Error ? error.message : String(error) };
		}
	},
};
