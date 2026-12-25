// The model-facing texts of a subagent's step list (`services/task-source/steps.ts`). They take the
// place of the Dynamic Spec section and prompts, which stay with the main session.
import type { AgentStep } from "@shared/agent-steps";
import type { Locale } from "../i18n";

const section = {
	en: `<system-reminder>
# Your steps

For work of several steps, list them with \`Steps\` and keep the list true: the session that assigned the work reads it to see how far you are. Simple work needs no list.

- A step is one line that names a result, with \`todo\`, \`doing\` or \`done\`. One step is \`doing\` at a time.
- List only what you do yourself. Work you give to another agent shows up under you by its dispatch; do not also write it as a step.
- Steps report progress and nothing else. An open step does not keep you running, and finished steps do not finish the task: the receipt does, \`Send({ resolve: sourceMessageId, message: "result" })\`.
</system-reminder>`,
	"zh-CN": `<system-reminder>
# 你的步骤

要分几步做的工作，用 \`Steps\` 列出来，并随时保持准确：派活的会话靠它看你做到哪了。简单的工作不用列。

- 一步就是一句话，写清要做出什么，状态是 \`todo\`、\`doing\` 或 \`done\`。同一时刻只有一步是 \`doing\`。
- 只列你自己做的。派给别的代理的活会按派单自动显示在你下面，不要再写成步骤。
- 步骤只用来报告进度。没做完的步骤不会让你自动接着跑，步骤都做完也不等于任务办结：办结要发回单，\`Send({ resolve: sourceMessageId, message: "结果" })\`。
</system-reminder>`,
};

/** The system-prompt section of a subagent, in place of the Dynamic Spec section. */
export function getStepsSystemReminder(locale: Locale): string {
	return locale === "zh-CN" ? section["zh-CN"] : section.en;
}

/** The steps as the compact summarizer reads them; null without any. */
export function getStepsCompactContext(steps: readonly AgentStep[], locale: Locale): string | null {
	if (steps.length === 0) return null;
	const heading =
		locale === "zh-CN"
			? "当前步骤清单（用 Steps 更新）："
			: "Current step list (updated with Steps):";
	return `${heading}\n${steps.map((step) => `- [${step.status}] ${step.text}`).join("\n")}`;
}

/** Another pass after one spent its turn budget before the final reply. */
export function getStepsContinuationPrompt(input: {
	passes: number;
	maxPasses: number | null;
	locale: Locale;
}): string {
	const left = input.maxPasses === null ? null : Math.max(0, input.maxPasses - input.passes);
	if (input.locale === "zh-CN")
		return `自动续跑（系统消息，不是用户发言）。\n\n上一趟用完了单趟的回合预算，还没有给出最终回复，所以系统又给你一趟。这不代表你做错了什么。\n\n接着做你收到的工作。做完就发回单；做不下去，也用回单说明卡在哪。${left === null ? "" : `\n\n剩余自动续跑次数：${left}。用完后本次运行会结束，不要把回单留到最后一趟。`}`;
	return `Auto-continuation (system message, not the user speaking).\n\nThe previous pass spent its turn budget before a final reply, so the system granted another one. That is no judgement on your work.\n\nGo on with the work you were given. When it is done, send the receipt; if you cannot finish it, send the receipt too and say what blocked you.${left === null ? "" : `\n\nSelf-continuations left: ${left}. When they run out this run ends, so do not leave the receipt for the last pass.`}`;
}
