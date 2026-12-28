// The model-facing texts of a session's steps and goals (`services/task-source/steps.ts`). They
// take the place of the Dynamic Spec section and prompts while the file outline replaces it.
import type { AgentStep } from "@shared/agent-steps";
import type { ContinuationPromptInput } from "../../services/task-source/types";
import type { Locale } from "../i18n";

const goalFinish = {
	en: '`Steps({ steps, finished: [{ goal: "<id>", result: "what was reached, and how you checked it" }] })`',
	"zh-CN": '`Steps({ steps, finished: [{ goal: "<编号>", result: "达成了什么，怎么验证的" }] })`',
};

const stepRules = {
	en: `- For work of several steps, list them with \`Steps\` and keep the list true: people and the session that assigned the work read it to see how far you are. Simple work needs no list.
- A step is one line that names a result, with \`todo\`, \`doing\` or \`done\`. One step is \`doing\` at a time. An open step does not keep you running.
- List only what you do yourself. Work you give to another agent shows up under you by its dispatch; do not also write it as a step. \`TeamStatus\` says how far it is.`,
	"zh-CN": `- 要分几步做的工作，用 \`Steps\` 列出来，并随时保持准确：人和派活的会话靠它看你做到哪了。简单的工作不用列。
- 一步就是一句话，写清要做出什么，状态是 \`todo\`、\`doing\` 或 \`done\`。同一时刻只有一步是 \`doing\`。没做完的步骤不会让你自动接着跑。
- 只列你自己做的。派给别的代理的活会按派单自动显示在你下面，不要再写成步骤，它做到哪了用 \`TeamStatus\` 看。`,
};

const goalRules = {
	en: `- A goal is what a person told you to reach (\`/goal\`). It has an id. Once it is really reached, finish it: ${goalFinish.en}. While one is open the system may continue you; if only the person can move it, ask them.
- You may edit goals with the \`goals\` of \`Steps\`: \`{ goal, text, reason }\` rewords one, \`{ text, reason }\` adds one, \`{ goal, reason }\` drops one; to split a goal, reword it and add the rest. Reword one when the person's request changed, or when its words do not say what would make it reached. Drop one only when the person no longer wants it, never because it is hard. Both are reviewed before they happen. Add one only when the person explicitly demanded that something be guaranteed; anything else is a step.`,
	"zh-CN": `- 目标是人用 \`/goal\` 要你达成的事，带编号。确实达成后用 ${goalFinish["zh-CN"]} 办结。目标没办结时系统可能让你接着做；只有人能推进时，就问他。
- 你可以用 \`Steps\` 的 \`goals\` 改目标：\`{ goal, text, reason }\` 改写，\`{ text, reason }\` 新加，\`{ goal, reason }\` 撤掉；要拆开就改写一个、再加上其余的。人的要求变了，或原话说不清做到什么算达成，才改写。人不再要了才撤掉，不能因为难做。改写和撤掉都要先经过检查才生效。只有人明确要求保证做到的事才新加成目标，其他的写成步骤。`,
};

const sections = {
	primary: {
		en: `<system-reminder>
# Your work

${goalRules.en}
${stepRules.en}
- Knowledge worth keeping goes into files of the repository, on the branch of the work: into its \`knowledge/\` directory where there is one (.md for text; .html or .tsx where a picture or something to try says it better), next to what it is about, with relative links to related files. Plans and notes of this task alone stay in the conversation.
- What you may and may not do here (the behavior rules) is written by people; the system repeats it to you. There is no \`spec://\` in this session.
</system-reminder>`,
		"zh-CN": `<system-reminder>
# 你的工作

${goalRules["zh-CN"]}
${stepRules["zh-CN"]}
- 值得长期留下的知识写进仓库里的文件，跟着这份工作的分支走：有 \`knowledge/\` 目录就写到那里（文字用 .md；画出来或能动手试更清楚的用 .html 或 .tsx），放在相关内容旁边，用相对链接连到有关的文件。只跟眼前任务有关的计划和笔记留在对话里。
- 行为规则（这里能做什么、不能做什么）由人来写，系统会反复告诉你。本会话没有 \`spec://\`。
</system-reminder>`,
	},
	subagent: {
		en: `<system-reminder>
# Your steps

${stepRules.en}
- Steps report progress and nothing else. Finished steps do not finish the task you were given: the receipt does, \`Send({ resolve: sourceMessageId, message: "result" })\`.
${goalRules.en}
- There is no \`spec://\` in this session.
</system-reminder>`,
		"zh-CN": `<system-reminder>
# 你的步骤

${stepRules["zh-CN"]}
- 步骤只用来报告进度。步骤都做完也不等于派给你的任务办结：办结要发回单，\`Send({ resolve: sourceMessageId, message: "结果" })\`。
${goalRules["zh-CN"]}
- 本会话没有 \`spec://\`。
</system-reminder>`,
	},
};

/** The system-prompt section in place of the Dynamic Spec section. */
export function getStepsSystemReminder(role: keyof typeof sections, locale: Locale): string {
	return locale === "zh-CN" ? sections[role]["zh-CN"] : sections[role].en;
}

/** What a tool call naming a `spec://` path gets. */
export function getStepsSpecUnavailableHint(locale: Locale): string {
	return locale === "zh-CN"
		? "本会话不用 spec://。步骤和目标用 Steps，值得留下的知识写进仓库里的文件（有 knowledge/ 就写到那里），行为规则由人来写、系统会告诉你。本次没有读写任何内容。"
		: "This session does not use spec://. Use Steps for steps and goals, write knowledge worth keeping into files of the repository (into knowledge/ where there is one), and leave the behavior rules to people: the system repeats them to you. Nothing was read or written.";
}

/** The goals and steps as the compact summarizer reads them; null without any. */
export function getStepsCompactContext(
	goals: readonly string[],
	steps: readonly AgentStep[],
	locale: Locale,
): string | null {
	const isZh = locale === "zh-CN";
	const parts: string[] = [];
	if (goals.length > 0)
		parts.push(
			`${isZh ? "还没办结的目标（用 Steps 办结或修改）：" : "Open goals (finished or edited with Steps):"}\n${goals.map((goal) => `- ${goal}`).join("\n")}`,
		);
	if (steps.length > 0)
		parts.push(
			`${isZh ? "当前步骤清单（用 Steps 更新）：" : "Current step list (updated with Steps):"}\n${steps.map((step) => `- [${step.status}] ${step.text}`).join("\n")}`,
		);
	return parts.length > 0 ? parts.join("\n\n") : null;
}

/** After an interrupt with goals still open. */
export function getGoalInterruptNote(goals: readonly string[], locale: Locale): string {
	const list = goals.map((goal) => `- ${goal}`).join("\n");
	return locale === "zh-CN"
		? `刚才的运行被用户中断，这通常意味着方向有变化。这些目标还没有办结：\n\n${list}\n\n它们可能已经和用户最新的意图不一致。用户下一条消息为准：按它继续、调整，或先问清楚，不要无视新指令直接恢复原来的工作。`
		: `The run was just interrupted by the user, which usually means the direction changed. These goals are still open:\n\n${list}\n\nThey may no longer match what the user wants. Take the user's next message as the source of truth: go on, adjust or ask, but do not resume the old work over a new instruction.`;
}

/** Another pass: for an open goal, or after one spent its turn budget before the final reply. */
export function getStepsContinuationPrompt(input: ContinuationPromptInput): string {
	const isZh = input.locale === "zh-CN";
	const canAsk = input.form === "open" || input.canAskUserQuestion;
	const left =
		input.form === "open" || input.maxPasses === null
			? null
			: Math.max(0, input.maxPasses - input.passes);
	const budget =
		left === null
			? ""
			: isZh
				? `\n\n剩余自动续跑次数：${left}。用完后本次运行会结束，不要把结果留到最后一趟。`
				: `\n\nSelf-continuations left: ${left}. When they run out this run ends, so do not leave the result for the last pass.`;
	const head = isZh
		? "自动续跑（系统消息，不是用户发言）。"
		: "Auto-continuation (system message, not the user speaking).";
	if (input.form === "bounded" && input.turnBudgetOnly)
		return isZh
			? `${head}\n\n上一趟用完了单趟的回合预算，还没有给出最终回复，所以系统又给你一趟。这不代表你做错了什么。\n\n接着做你收到的工作。做完就发回单；做不下去，也用回单说明卡在哪。${budget}`
			: `${head}\n\nThe previous pass spent its turn budget before a final reply, so the system granted another one. That is no judgement on your work.\n\nGo on with the work you were given. When it is done, send the receipt; if you cannot finish it, send the receipt too and say what blocked you.${budget}`;
	const ask = canAsk
		? isZh
			? "- 只有用户能推进（信息、权限、决定，或要他亲自操作）：先做完不受阻的部分，再用 AskUserQuestion 提一个精确的问题并结束回合。"
			: "- Only the user can move it (information, permission, a decision, or something they must do): finish what is not blocked, then ask one precise question with AskUserQuestion and end the turn."
		: isZh
			? "- 你推进不了：把卡在哪、需要谁做什么写进最终回复，然后结束。"
			: "- You cannot move it: say in your final reply what blocks it and who has to do what, then end.";
	return isZh
		? `${head}\n\n这个目标还没有办结：${input.task.text}\n\n这只说明它没有被标为办结，不代表系统判断你没做完。先看它的真实状态，再选其一：\n- 已经达成：用 ${goalFinish["zh-CN"]} 办结。这就是本回合的有效结果，不要因为这条提醒去返工已经正确的改动。\n- 还没达成而你能推进：接着做。\n- 人的要求已经变了，或它说不清做到什么算达成：用 \`Steps\` 的 \`goals\` 改写或撤掉。\n${ask}${budget}`
		: `${head}\n\nThis goal is still open: ${input.task.text}\n\nIt only means the goal is not marked finished, not that the system judged your work incomplete. Look at its real state, then take one of these paths:\n- Reached: finish it with ${goalFinish.en}. That is a valid result for this turn; do not rework a change that was already correct.\n- Not reached and you can move it: keep working.\n- The person's request changed, or its words do not say what would make it reached: reword or drop it with the \`goals\` of \`Steps\`.\n${ask}${budget}`;
}
