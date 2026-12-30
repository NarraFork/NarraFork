/**
 * sidecar-body.test.ts — the two projections of a structured side-car.
 *
 * ## Why the byte-parity half of this file exists
 *
 * `content` (the model-facing text) used to be hand-assembled at each of ~12
 * injection points. It is now produced by `renderSideCarBodyToText` from a
 * structured `SideCarBody`. That text goes straight into the model's context, so the
 * migration must not change ONE CHARACTER of it — a reworded reminder is a silent
 * behaviour change in every session that receives it.
 *
 * So the first half below reproduces each predecessor formatter as a local literal
 * (copied from the pre-refactor source) and asserts the new renderer matches it
 * exactly, in both locales. Local copies rather than imports on purpose: importing
 * the live formatter would make the test tautological the moment someone "fixes"
 * both sides together, which is exactly the drift it is here to catch.
 *
 * The second half covers `presentSideCarBody`, the UI projection — which is
 * deliberately NOT the same text (it drops the model-facing instruction boilerplate;
 * see the module header in sidecar-body.ts).
 */

import { describe, expect, it } from "bun:test";
import { TEAM_WORK_ITEM_FINISHED_STATES, TEAM_WORK_ITEM_STATES } from "../project-teams";
import {
	boundTeamStatusBody,
	coerceSideCarBody,
	rawSideCarToMarkdown,
	readSideCarBody,
	renderSideCarBodyToText,
	SIDECAR_PROJECTION_MAX_LINES,
	type SideCarBody,
	sideCarBodyToMarkdown,
	sideCarBodyToPlainText,
	type SideCarModelTemplates,
	TEAM_STATUS_BODY_COUNT_MAX,
	TEAM_STATUS_BODY_STATES,
	TEAM_STATUS_COUNT_CAP,
	teamStatusCountText,
} from "../sidecar-body";

// ─────────────────────────────────────────────────────────────────────────────
// The real server templates, inlined.
//
// `getSideCarModelTemplates` reads them out of `server/lib/i18n.ts`, which this
// (shared, server-free) test must not import. Keeping a copy here is the point: if
// someone edits a template in the message table, the parity assertions below keep
// passing while THIS map goes stale — and the stale-map failure is what tells us a
// model-facing string moved.
// ─────────────────────────────────────────────────────────────────────────────

const EN: SideCarModelTemplates = {
	noticeSilentProgress: `<progress_update_request>
You have completed {count} tool call(s) since your last visible text reply. Before calling any more tools, briefly tell the user in one sentence what you are working on right now, then continue.
</progress_update_request>`,
	noticeRelaxedPlan: `<relaxed_plan_reminder>
You are still in relaxed plan mode, and this tool call modified something outside your plan file. Non-read-only tools are available only so planning can continue with full context — they are not permission to start implementing. Do not write or change implementation code yet.
Your plan belongs in: {planFile}
Continue investigating or refining the plan there, then call ExitPlanMode to submit the complete plan for approval.
</relaxed_plan_reminder>`,
	noticePipelineExit:
		"[SYSTEM: Pipeline has already been used to extract captured output and is still active. Before making more tool calls, confirm whether you still need Pipeline. If not, stop using Pipeline so its captures can be cleaned up by the inactivity limit instead of continuing to accumulate.]",
	noticeTurnNudge:
		"[SYSTEM: You have used {turnIndex} of {maxTurns} turns. Please wrap up your work soon — summarize remaining steps if you cannot finish in time.]",
	noticeContinue: "Continue.",
	noticeOutputRuleRetry:
		"[SYSTEM: Your previous reply contained content matching the configured output retry rule ({keyword}) and was discarded. Regenerate your reply without that content.]",
	behavior_fenceHeading:
		"Behavior fence (durable behavior constraints set by the user — you must obey them):",
	tasksCurrentHeading:
		"Dynamic Spec — excerpt of open tasks (not the full list; read spec://tasks.json for all of it):",
	tasksCurrentUpdateNote:
		"Update spec://tasks.json if any state changed. Edit it in place; do not rewrite the file from this excerpt.",
	tasksEmptyHeading: "Dynamic Spec — no open tasks.",
	tasksEmptyNeverCreate:
		"- Multi-step work? Write a task list to spec://tasks.json (one doing plus a few todo).",
	tasksEmptyNeverSkip: "- Simple work needs no list; ignore this if so.",
	tasksEmptyDoneReorganize:
		"- Previous phase is done. Reorganize spec://tasks.json for the next one: drop completed ordinary tasks, keep a concise doing/todo/blocked set, preserve protected-task intent.",
	tasksEmptyDoneContinue: "- Refresh the list before continuing.",
	tasksTooManyHeading:
		"Dynamic Spec — {count} tasks in spec://tasks.json, over the {threshold} threshold.",
	tasksTooManyReorganize:
		"- Reorganize before continuing: merge duplicates, drop obsolete ordinary tasks, split oversized ones, keep only this phase's doing/todo/blocked. Preserve protected-task intent.",
	knowledgeHeading: "Relevant knowledge-base entries were found based on the latest tool output:",
	knowledgeReadHint: "(Use KnowledgeRead with an id for full content.)",
	bgAgentEntry: `[System] Background agent "{title}" (ID: {id}) {status}.
Result preview: {preview}
Use Await({ type: "agent", id: "{id}" }) to see the full result, or Send({ id: "{id}", message }) to continue.`,
	bgBashEntry: `[System] Background bash "{title}" (ID: {id}) {status}.
Result preview: {preview}`,
	emptyResult: "(empty)",
	subagentMessageEntry: `[Progress report from subagent "{name}" ({type})]:
{text}`,
	teamMessageEntry: "[Team {channel} from {name} ({type})]: {text}",
	teamBroadcast: "broadcast",
	teamDirect: "message",
	specUpdateHeading:
		"[System] The user updated the following spec files via the Spec panel — align your plan accordingly:",
	specUpdateEntry: "User updated {uri} via UI ({timestamp}).",
	specUpdatePreview: "Content preview:",
	asyncQuestionAnsweredHeading:
		"[System] The user answered your asynchronous question(s). Adjust your work accordingly — do not ask again:",
	asyncQuestionEntry: "Q: {header}\nA: {answer}",
	asyncQuestionNotes: "Note: {notes}",
	asyncQuestionDismissedHeading:
		"[System] The user chose not to answer your asynchronous question(s) — use your own best judgement and continue. Do not ask again:",
};

const ZH: SideCarModelTemplates = {
	...EN,
	noticeSilentProgress: `<progress_update_request>
你已经连续 {count} 次工具调用没有向用户输出可见文本。继续调用更多工具前，请先用一句话简短告诉用户你当前正在做什么，然后继续。
</progress_update_request>`,
	noticeRelaxedPlan: `<relaxed_plan_reminder>
你仍处于宽松计划模式，而这次工具调用改动了计划文件以外的内容。非只读工具只是为了让规划能带着完整上下文继续进行，并不表示可以开始实现。现在不要编写或修改实现代码。
你的计划应写入：{planFile}
请继续在该文件中调查或完善计划，然后调用 ExitPlanMode 提交完整计划供用户批准。
</relaxed_plan_reminder>`,
	noticePipelineExit:
		"[系统提示：Pipeline 已经执行过一次提取，目前仍处于活动状态。继续调用工具前，请确认是否仍需要 Pipeline；如果不再需要，请停止使用 Pipeline，让系统按闲置阈值清理捕获内容，避免继续累积。]",
	noticeTurnNudge:
		"[系统提示：你已使用 {turnIndex}/{maxTurns} 轮。请尽快收尾——如果无法及时完成，请总结剩余步骤。]",
	noticeContinue: "继续。",
	noticeOutputRuleRetry:
		"[系统提示：你上一次的回复包含命中输出重试规则的内容（{keyword}），该回复已删除。请重新生成回复，不要再输出该内容。]",
	behavior_fenceHeading: "行为护栏（用户设定的行为约束，务必遵守）：",
	tasksCurrentHeading: "Dynamic Spec 当前任务节选（非完整列表，完整内容见 spec://tasks.json）：",
	tasksCurrentUpdateNote:
		"状态有变化就更新 spec://tasks.json。请就地修改，不要按本节选重写整个文件。",
	tasksEmptyHeading: "Dynamic Spec 当前没有开放任务。",
	tasksEmptyNeverCreate:
		"- 如果是多步骤工作，请在 spec://tasks.json 建立任务清单（一条 doing + 若干 todo）。",
	tasksEmptyNeverSkip: "- 工作简单则无需拆分，可忽略本提醒。",
	tasksEmptyDoneReorganize:
		"- 上一阶段已完成。请为下一阶段整理 spec://tasks.json：清理已完成的普通任务，只保留精简的 doing/todo/blocked，并保留 protected task 的用户意图。",
	tasksEmptyDoneContinue: "- 整理完再继续。",
	tasksTooManyHeading:
		"Dynamic Spec 当前有 {count} 条任务（spec://tasks.json），超过 {threshold} 条。",
	tasksTooManyReorganize:
		"- 请先整理再继续：合并重复项，删除过期的普通任务，拆分过大的任务，只保留当前阶段的 doing/todo/blocked。protected task 的用户意图必须保留。",
	subagentMessageEntry: `[来自子代理"{name}"（{type}）的进展汇报]：
{text}`,
	specUpdateHeading: "[系统] 用户通过 Spec 面板更新了以下文件，请注意同步你的工作计划：",
	specUpdateEntry: "用户通过 UI 更新了 {uri}（{timestamp}）。",
	specUpdatePreview: "内容预览：",
	asyncQuestionAnsweredHeading:
		"[系统] 用户回答了你此前异步提交的问题。请据此调整工作，不要重复提问：",
	asyncQuestionEntry: "问：{header}\n答：{answer}",
	asyncQuestionNotes: "备注：{notes}",
	asyncQuestionDismissedHeading:
		"[系统] 用户选择不回答你此前异步提交的问题 —— 请按你自己的最佳判断继续，不要重复提问：",
};

const THRESHOLD = 30;

// ─────────────────────────────────────────────────────────────────────────────
// Byte parity against the pre-refactor formatters
// ─────────────────────────────────────────────────────────────────────────────

describe("renderSideCarBodyToText — byte parity with the original formatters", () => {
	it("silent_progress reproduces getToolMessageWithParams('silentToolCallProgressReminder')", () => {
		const body: SideCarBody = { kind: "notice", params: { count: 20 } };
		// Original: server/lib/i18n.ts "tool.silentToolCallProgressReminder".
		expect(renderSideCarBodyToText("silent_progress", body, EN)).toBe(
			`<progress_update_request>
You have completed 20 tool call(s) since your last visible text reply. Before calling any more tools, briefly tell the user in one sentence what you are working on right now, then continue.
</progress_update_request>`,
		);
		expect(renderSideCarBodyToText("silent_progress", body, ZH)).toBe(
			`<progress_update_request>
你已经连续 20 次工具调用没有向用户输出可见文本。继续调用更多工具前，请先用一句话简短告诉用户你当前正在做什么，然后继续。
</progress_update_request>`,
		);
	});

	it("relaxed_plan and pipeline_exit_confirmation reproduce their tool messages", () => {
		const body: SideCarBody = {
			kind: "notice",
			params: { planFile: ".narrafork/plans/plan-abc.md" },
		};
		expect(renderSideCarBodyToText("relaxed_plan", body, EN)).toContain("<relaxed_plan_reminder>");
		expect(renderSideCarBodyToText("relaxed_plan", body, EN)).toBe(
			(EN.noticeRelaxedPlan as string).replace("{planFile}", ".narrafork/plans/plan-abc.md"),
		);
		expect(renderSideCarBodyToText("pipeline_exit_confirmation", { kind: "notice" }, ZH)).toBe(
			ZH.noticePipelineExit as string,
		);
	});

	it("relaxed_plan names the designated plan file so the model knows where to write", () => {
		// The reminder's whole job is to say "keep planning" — which is useless if the
		// model then has to rediscover WHERE the plan goes from an EnterPlanMode result
		// many turns back. Both locales must interpolate the path, not print `{planFile}`.
		const body: SideCarBody = {
			kind: "notice",
			params: { planFile: ".narrafork/plans/plan-xyz.md" },
		};
		for (const templates of [EN, ZH]) {
			const text = renderSideCarBodyToText("relaxed_plan", body, templates);
			expect(text).toContain(".narrafork/plans/plan-xyz.md");
			expect(text).not.toContain("{planFile}");
		}
	});

	it("loop-control notices keep the wording the loop used to send inline", () => {
		// Was: "tool.turnNudge" appended to the last tool result (minus its leading "\n\n")
		// and "tool.userContinue" as the next turn's text.
		const nudge: SideCarBody = { kind: "notice", params: { turnIndex: 9, maxTurns: 10 } };
		expect(renderSideCarBodyToText("turn_nudge", nudge, EN)).toBe(
			"[SYSTEM: You have used 9 of 10 turns. Please wrap up your work soon — summarize remaining steps if you cannot finish in time.]",
		);
		expect(renderSideCarBodyToText("turn_nudge", nudge, ZH)).toBe(
			"[系统提示：你已使用 9/10 轮。请尽快收尾——如果无法及时完成，请总结剩余步骤。]",
		);
		expect(renderSideCarBodyToText("continue_prompt", { kind: "notice" }, EN)).toBe("Continue.");
		expect(renderSideCarBodyToText("continue_prompt", { kind: "notice" }, ZH)).toBe("继续。");
		// The reader sees a short headline, not the instruction.
		expect(sideCarBodyToMarkdown("turn_nudge", nudge)).toContain("Turn 9 of 10");
		expect(
			sideCarBodyToMarkdown("broken_call", { kind: "notice", params: { toolNames: "Write" } }),
		).toContain("Invalid Write call removed from context");
	});

	it("an unmapped notice source renders empty rather than a wrong reminder", () => {
		expect(renderSideCarBodyToText("something_new", { kind: "notice" }, EN)).toBe("");
	});

	it("output_rule_retry interpolates the matched keyword in both locales", () => {
		const body: SideCarBody = { kind: "notice", params: { keyword: "</｜DSML｜ parameter>" } };
		for (const templates of [EN, ZH]) {
			const text = renderSideCarBodyToText("output_rule_retry", body, templates);
			expect(text).toContain("</｜DSML｜ parameter>");
			expect(text).not.toContain("{keyword}");
		}
		expect(sideCarBodyToMarkdown("output_rule_retry", body)).toContain("</｜DSML｜ parameter>");
	});

	it("interpolates dollar-sign params literally in model text and reader projection", () => {
		for (const keyword of ["$&", "$$"]) {
			const body: SideCarBody = { kind: "notice", params: { keyword } };
			for (const templates of [EN, ZH]) {
				const text = renderSideCarBodyToText("output_rule_retry", body, templates);
				expect(text).toContain(keyword);
				expect(text).not.toContain("{keyword}");
			}
			expect(sideCarBodyToMarkdown("output_rule_retry", body)).toContain(keyword);
		}
	});

	it("behavior_fence reproduces buildBehaviorFenceReminder", () => {
		const fence = "Never touch the auth module without approval.";
		const body: SideCarBody = { kind: "prose", text: fence };
		// Original: `${heading}\n${content}`.
		expect(renderSideCarBodyToText("behavior_fence", body, EN)).toBe(
			`Behavior fence (durable behavior constraints set by the user — you must obey them):\n${fence}`,
		);
		expect(renderSideCarBodyToText("behavior_fence", body, ZH)).toBe(
			`行为护栏（用户设定的行为约束，务必遵守）：\n${fence}`,
		);
	});

	it("buffered_user prose is emitted bare (the user's own words)", () => {
		const text = "please also update the changelog";
		expect(renderSideCarBodyToText("buffered_user", { kind: "prose", text }, EN)).toBe(text);
	});

	// ⚠️ The four `tasks` variants are injected MID-TURN on a tool-call cadence, so their
	// LENGTH is part of the contract, not just their content. Each one is: heading, the
	// task lines, and at most two action lines. The rules they used to repeat
	// (`tasksFieldsNote`, `tasksSemanticsNote`, `tasksProtectedOnlyOnUserDemand`, the
	// blocked-task rule) are in the system prompt of every request — asserted absent
	// below so a future edit cannot quietly put them back.
	it("tasks/current is the heading, the tasks, and one update line", () => {
		const body: SideCarBody = {
			kind: "tasks",
			variant: "current",
			tasks: [
				{ role: "doing", text: "Implement the parser" },
				{ role: "blocked", text: "Collect missing trace evidence", protected: true },
				{ role: "todo", text: "Write the tests" },
			],
		};
		expect(renderSideCarBodyToText("living_work_spec", body, EN)).toBe(
			[
				"Dynamic Spec — excerpt of open tasks (not the full list; read spec://tasks.json for all of it):",
				"- doing: Implement the parser",
				"- blocked: Collect missing trace evidence [protected]",
				"- todo: Write the tests",
				EN.tasksCurrentUpdateNote,
			].join("\n"),
		);
		expect(renderSideCarBodyToText("living_work_spec", body, ZH)).toBe(
			[
				"Dynamic Spec 当前任务节选（非完整列表，完整内容见 spec://tasks.json）：",
				"- doing: Implement the parser",
				"- blocked: Collect missing trace evidence [protected]",
				"- todo: Write the tests",
				ZH.tasksCurrentUpdateNote,
			].join("\n"),
		);
	});

	it("tasks/current does not repeat what the system prompt already says", () => {
		const body: SideCarBody = {
			kind: "tasks",
			variant: "current",
			tasks: [{ role: "blocked", text: "Collect missing trace evidence" }],
		};
		const out = renderSideCarBodyToText("living_work_spec", body, EN);
		// The blocked-task rule: in the system prompt, not in a per-cadence digest.
		expect(out).not.toContain("Blocked-task rule");
		expect(out).not.toContain("unblock task");
		// tasks.json's shape and the protected/finite-task semantics: likewise.
		expect(out).not.toContain("text/status/protected");
		expect(out).not.toContain("finite, executable");
		expect(out).not.toContain("Do not add protected yourself");
		// Four lines total: heading + one task + one action line is three, so this is a
		// cheap guard against the digest growing again.
		expect(out.split("\n").length).toBeLessThanOrEqual(4);
	});

	it("tasks/emptyNever and emptyDone keep their two distinct tones", () => {
		expect(
			renderSideCarBodyToText("living_work_spec", { kind: "tasks", variant: "emptyNever" }, EN),
		).toBe([EN.tasksEmptyHeading, EN.tasksEmptyNeverCreate, EN.tasksEmptyNeverSkip].join("\n"));
		expect(
			renderSideCarBodyToText("living_work_spec", { kind: "tasks", variant: "emptyDone" }, EN),
		).toBe(
			[EN.tasksEmptyHeading, EN.tasksEmptyDoneReorganize, EN.tasksEmptyDoneContinue].join("\n"),
		);
		// The all-done branch must not reuse the never-created phrasing (asserted
		// upstream in spec-reminder.test.ts too).
		expect(
			renderSideCarBodyToText("living_work_spec", { kind: "tasks", variant: "emptyDone" }, EN),
		).not.toContain("Multi-step work?");
	});

	it("tasks/tooMany states both numbers in one line plus one action line", () => {
		const body: SideCarBody = {
			kind: "tasks",
			variant: "tooMany",
			taskCount: 31,
			threshold: THRESHOLD,
		};
		expect(renderSideCarBodyToText("living_work_spec", body, EN)).toBe(
			[
				`Dynamic Spec — 31 tasks in spec://tasks.json, over the ${THRESHOLD} threshold.`,
				EN.tasksTooManyReorganize,
			].join("\n"),
		);
		expect(renderSideCarBodyToText("living_work_spec", body, ZH)).toContain(`超过 ${THRESHOLD} 条`);
	});

	it("knowledge reproduces formatInjectionsBare", () => {
		const body: SideCarBody = {
			kind: "knowledge",
			hits: [
				{ entryId: "k1", title: "SQLite WAL", summary: "why WAL is on" },
				{ scope: "personal", entryId: "k2", title: "FTS5 trigram", summary: "CJK search" },
			],
		};
		// Each scope names the exact KnowledgeRead argument; missing scope is legacy global.
		expect(renderSideCarBodyToText("knowledge_base_hint", body, EN)).toBe(
			"Relevant knowledge-base entries were found based on the latest tool output:\n" +
				'- [global:k1] SQLite WAL: why WAL is on (KnowledgeRead {"entryId":"k1"})\n' +
				'- [personal:k2] FTS5 trigram: CJK search (KnowledgeRead {"personalEntryId":"k2"})',
		);
	});

	// The agent flavour's id slot is an Await/Send selector, so — like bash below —
	// it prints `alias ?? id`. A raw narrator nanoid there is what taught the model
	// to keep addressing agents by gibberish.
	it("tasksDone/agent prefers the alias in the selector slot", () => {
		const body: SideCarBody = {
			kind: "tasksDone",
			flavor: "agent",
			items: [
				{
					id: "UscgG1vLFnxzyKyaUOIfR",
					alias: "read-the-two-paths",
					title: "read the two paths",
					status: "done",
					preview: "both read",
				},
			],
		};
		const text = renderSideCarBodyToText("bg_agent", body, EN);
		expect(text).toContain("(ID: read-the-two-paths)");
		expect(text).not.toContain("UscgG1vLFnxzyKyaUOIfR");
		expect(text).toContain('Await({ type: "agent", id: "read-the-two-paths" })');
	});

	it("tasksDone/agent reproduces formatBackgroundCompletionNotifications", () => {
		const body: SideCarBody = {
			kind: "tasksDone",
			flavor: "agent",
			items: [
				{ id: "a1", title: "read the two paths", status: "done", preview: "both read" },
				{ id: "a2", title: "empty one", status: "done", preview: "" },
			],
		};
		expect(renderSideCarBodyToText("bg_agent", body, EN)).toBe(
			`[System] Background agent "read the two paths" (ID: a1) done.
Result preview: both read
Use Await({ type: "agent", id: "a1" }) to see the full result, or Send({ id: "a1", message }) to continue.

[System] Background agent "empty one" (ID: a2) done.
Result preview: (empty)
Use Await({ type: "agent", id: "a2" }) to see the full result, or Send({ id: "a2", message }) to continue.`,
		);
	});

	it("tasksDone/bash reproduces the inline bash notification formatter", () => {
		// Original used `t.alias ?? t.id` for the ID slot and `t.title || t.id` for the name.
		const body: SideCarBody = {
			kind: "tasksDone",
			flavor: "bash",
			items: [
				{
					id: "b1",
					alias: "run-tests",
					title: "bun test",
					status: "completed",
					preview: "12 pass",
				},
			],
		};
		expect(renderSideCarBodyToText("bg_bash", body, EN)).toBe(
			`[System] Background bash "bun test" (ID: run-tests) completed.
Result preview: 12 pass`,
		);
		// No alias → the id fills the slot.
		expect(
			renderSideCarBodyToText(
				"bg_bash",
				{
					kind: "tasksDone",
					flavor: "bash",
					items: [{ id: "b2", title: "", status: "failed", preview: "" }],
				},
				EN,
			),
		).toBe(`[System] Background bash "b2" (ID: b2) failed.
Result preview: (empty)`);
	});

	it("messages/subagent reproduces formatParentInboundMessages (8-char id fallback)", () => {
		const body: SideCarBody = {
			kind: "messages",
			items: [
				{
					fromId: "abcdefghij0123",
					fromTitle: "explore-sidecar",
					fromType: "explore",
					text: "done",
				},
				// No title → the original used `fromId.slice(0, 8)`.
				{ fromId: "zyxwvutsrq", fromType: "general", text: "also done" },
			],
		};
		expect(renderSideCarBodyToText("subagent_message", body, EN)).toBe(
			`[Progress report from subagent "explore-sidecar" (explore)]:
done

[Progress report from subagent "zyxwvuts" (general)]:
also done`,
		);
		expect(renderSideCarBodyToText("subagent_message", body, ZH)).toContain(
			'[来自子代理"explore-sidecar"（explore）的进展汇报]：',
		);
	});

	/**
	 * The reader's navigation targets must never reach the model.
	 *
	 * `fromMessageId` / `resultMessageId` exist so a UI row can open the right session at
	 * the right place. Leaking them into the model-facing text would (a) change bytes
	 * this file exists to freeze and (b) teach the model to quote internal ids back at
	 * us — the same failure the alias work fixed for narrator ids.
	 */
	it("never prints a reader-only message id in the model-facing text", () => {
		const message = renderSideCarBodyToText(
			"subagent_message",
			{
				kind: "messages",
				items: [
					{
						fromId: "abcdefghij0123",
						fromTitle: "explore-sidecar",
						fromType: "explore",
						fromMessageId: "msg-SECRET-1",
						text: "done",
					},
				],
			},
			EN,
		);
		expect(message).not.toContain("msg-SECRET-1");
		// And the bytes are exactly what they were without the field.
		expect(message).toBe(`[Progress report from subagent "explore-sidecar" (explore)]:
done`);

		const done = renderSideCarBodyToText(
			"bg_agent",
			{
				kind: "tasksDone",
				flavor: "agent",
				items: [
					{
						id: "a1",
						title: "read the two paths",
						status: "done",
						preview: "both read",
						resultMessageId: "msg-SECRET-2",
					},
				],
			},
			EN,
		);
		expect(done).not.toContain("msg-SECRET-2");
		expect(done).toBe(`[System] Background agent "read the two paths" (ID: a1) done.
Result preview: both read
Use Await({ type: "agent", id: "a1" }) to see the full result, or Send({ id: "a1", message }) to continue.`);
	});

	it("messages/team reproduces the inline team formatter (FULL id fallback, newline joined)", () => {
		// Two divergences from the subagent shape, both deliberate parity details:
		// the id fallback is NOT truncated, and entries join with a single newline.
		const body: SideCarBody = {
			kind: "messages",
			items: [
				{
					fromId: "full-id-here",
					fromTitle: null,
					fromType: "general",
					isBroadcast: true,
					text: "hi all",
				},
				{ fromId: "x2", fromTitle: "reviewer", fromType: "review", text: "one nit" },
			],
		};
		expect(renderSideCarBodyToText("team_message", body, EN)).toBe(
			"[Team broadcast from full-id-here (general)]: hi all\n" +
				"[Team message from reviewer (review)]: one nit",
		);
	});

	// An untitled sender used to be named by its id — truncated on the parent-report
	// channel, in FULL on the team channel. Both are injected into the recipient's
	// prompt, so a readable alias takes precedence when the producer supplies one.
	it("messages prefer the sender's alias over its id when untitled", () => {
		const body: SideCarBody = {
			kind: "messages",
			items: [
				{
					fromId: "UscgG1vLFnxzyKyaUOIfR",
					fromTitle: null,
					fromLabel: "trace-providers",
					fromType: "explore",
					text: "found it",
				},
			],
		};
		for (const source of ["subagent_message", "team_message"]) {
			const text = renderSideCarBodyToText(source, body, EN);
			expect(text).toContain("trace-providers");
			expect(text).not.toContain("UscgG1vLFnxzyKyaUOIfR");
		}
	});

	it("a title still outranks the alias, and the id fallback survives for old rows", () => {
		const titled: SideCarBody = {
			kind: "messages",
			items: [
				{
					fromId: "UscgG1vLFnxzyKyaUOIfR",
					fromTitle: "Explorer",
					fromLabel: "trace-providers",
					fromType: "explore",
					text: "found it",
				},
			],
		};
		expect(renderSideCarBodyToText("subagent_message", titled, EN)).toContain("Explorer");

		// Rows persisted before `fromLabel` existed keep their historical rendering.
		const legacy: SideCarBody = {
			kind: "messages",
			items: [{ fromId: "zyxwvutsrq", fromType: "general", text: "also done" }],
		};
		expect(renderSideCarBodyToText("subagent_message", legacy, EN)).toContain("zyxwvuts");
	});

	it("specUpdates reproduces formatSpecUpdateSideCars (heading, blank line, blocks)", () => {
		const body: SideCarBody = {
			kind: "specUpdates",
			items: [
				{
					uri: "spec://tasks.json",
					timestamp: "2026-04-01T00:00:00.000Z",
					updatedBy: "user",
					taskSummary: "- [doing] ship it",
				},
				{
					uri: "spec://index.md",
					timestamp: "2026-04-01T00:01:00.000Z",
					updatedBy: "user",
					preview: "some notes",
				},
			],
		};
		expect(renderSideCarBodyToText("spec_update", body, EN)).toBe(
			"[System] The user updated the following spec files via the Spec panel — align your plan accordingly:\n\n" +
				"User updated spec://tasks.json via UI (2026-04-01T00:00:00.000Z).\n" +
				"- [doing] ship it\n\n" +
				"User updated spec://index.md via UI (2026-04-01T00:01:00.000Z).\n" +
				"Content preview:\n" +
				"some notes",
		);
	});
});
// ─────────────────────────────────────────────────────────────────────────────
// Bounded projection
//
// A projection's cost must be proportional to what can ever be PAINTED, not to the
// size of the record. The measure layer caps what it draws, but it only gets to decide
// that after the projection has built its output — so an unbounded projection turns
// one pathological row into a per-measure-pass cost of its full length.
//
// Asserted through `sideCarBodyToMarkdown` (the only public entry point) by counting
// emitted lines: the internal line array is a private staging form, and pinning the
// bound on the public output is what actually protects the caller.
// ─────────────────────────────────────────────────────────────────────────────

/** Non-blank lines of the emitted Markdown, excluding the `######` title row. */
function bodyLineCount(md: string): number {
	return md
		.split("\n")
		.filter((line) => line.trim() !== "")
		.filter((line) => !line.startsWith("###### ")).length;
}

describe("projection is bounded", () => {
	it("caps prose lines instead of emitting one per line of a huge body", () => {
		const text = Array.from({ length: 50_000 }, (_, i) => `line ${i}`).join("\n");
		const md = sideCarBodyToMarkdown("buffered_user", { kind: "prose", text });
		expect(bodyLineCount(md)).toBe(SIDECAR_PROJECTION_MAX_LINES);
		// The cap is a prefix, not a sample: the reader sees the start of the body.
		expect(md).toContain("line 0");
		expect(md).not.toContain("line 49999");
	});

	it("caps a raw fallback body the same way", () => {
		// The raw path is deliberately verbatim (no parsing), so its bound is the
		// caller's: nothing is exploded into per-line structure at all.
		const content = Array.from({ length: 10_000 }, () => "x").join("\n");
		expect(rawSideCarToMarkdown(content)).toBe(content);
	});

	it("shares ONE budget across items rather than capping each item separately", () => {
		// The failure this pins: a per-item cap lets N items each contribute the maximum,
		// so the total still scales with N.
		const items = Array.from({ length: 40 }, (_, i) => ({
			id: `t${i}`,
			title: `task ${i}`,
			status: "completed",
			preview: Array.from({ length: 100 }, (_, j) => `out ${j}`).join("\n"),
		}));
		const md = sideCarBodyToMarkdown("bg_agent", { kind: "tasksDone", flavor: "agent", items });
		// Headings can push one line past the budget (a heading is emitted before its
		// prose run is budgeted), which is why this is <= budget + 1 rather than exact.
		expect(bodyLineCount(md)).toBeLessThanOrEqual(SIDECAR_PROJECTION_MAX_LINES + 1);
	});

	it("caps messages, spec updates, tasks and knowledge hits too", () => {
		const longText = Array.from({ length: 500 }, (_, i) => `m ${i}`).join("\n");
		const messages = sideCarBodyToMarkdown("team_message", {
			kind: "messages",
			items: Array.from({ length: 30 }, (_, i) => ({ fromTitle: `u${i}`, text: longText })),
		});
		expect(bodyLineCount(messages)).toBeLessThanOrEqual(SIDECAR_PROJECTION_MAX_LINES + 1);

		const specUpdates = sideCarBodyToMarkdown("spec_update", {
			kind: "specUpdates",
			items: Array.from({ length: 30 }, (_, i) => ({
				uri: `spec://f${i}`,
				timestamp: "2026-01-01T00:00:00.000Z",
				updatedBy: "narrator",
				preview: longText,
			})),
		});
		expect(bodyLineCount(specUpdates)).toBeLessThanOrEqual(SIDECAR_PROJECTION_MAX_LINES + 1);

		const tasks = sideCarBodyToMarkdown("living_work_spec", {
			kind: "tasks",
			variant: "current",
			tasks: Array.from({ length: 5_000 }, (_, i) => ({ role: "todo" as const, text: `t${i}` })),
		});
		expect(bodyLineCount(tasks)).toBe(SIDECAR_PROJECTION_MAX_LINES);

		const knowledge = sideCarBodyToMarkdown("knowledge_base_hint", {
			kind: "knowledge",
			hits: Array.from({ length: 5_000 }, (_, i) => ({
				entryId: `k${i}`,
				title: `hit ${i}`,
				summary: "",
			})),
		});
		expect(bodyLineCount(knowledge)).toBe(SIDECAR_PROJECTION_MAX_LINES);
	});

	it("leaves a normal-sized body completely untouched", () => {
		// The cap must be invisible at real sizes, or it is a behaviour change.
		const md = sideCarBodyToMarkdown("buffered_user", { kind: "prose", text: "a\nb\nc" });
		expect(md.split("\n\n").slice(1)).toEqual(["a", "b", "c"]);
	});
});

describe("headline flattening is bounded", () => {
	it("does not collapse whitespace across a whole megabyte to keep 160 chars", () => {
		// Regression guard for the allocation, not just the output: the old version ran
		// `replace(/\s+/g, " ")` over the entire input first. A 4MB input completing fast
		// (and correctly) is the observable proxy for not materializing it.
		const huge = `${"word ".repeat(800_000)}TAIL`;
		const started = Date.now();
		const md = sideCarBodyToMarkdown("buffered_user", { kind: "prose", text: huge });
		expect(Date.now() - started).toBeLessThan(500);
		const headline = md.split("\n")[0] ?? "";
		expect(headline.startsWith("###### ")).toBe(true);
		// Subtract the `"###### "` prefix (7 chars) to measure the text itself.
		expect(headline.length - 7).toBeLessThanOrEqual(161); // 160 + the ellipsis
		expect(headline.endsWith("…")).toBe(true);
		expect(headline).not.toContain("TAIL");
	});

	it("still flattens and returns short text unchanged", () => {
		const md = sideCarBodyToMarkdown("buffered_user", {
			kind: "prose",
			text: "  hello \n  world  ",
		});
		expect(md.split("\n")[0]).toBe("###### hello world");
	});

	it("ellipsizes exactly when real text survives past the cut", () => {
		// A body just over the flatten window whose tail is only whitespace collapses to
		// something short — and must NOT claim there is more.
		const padded = `${"a".repeat(10)}${" ".repeat(500)}`;
		expect(
			sideCarBodyToMarkdown("buffered_user", { kind: "prose", text: padded }).split("\n")[0],
		).toBe(`###### ${"a".repeat(10)}`);
		// The same length of padding followed by a real character does have more.
		const withTail = `${"a".repeat(10)}${" ".repeat(500)}z`;
		expect(
			sideCarBodyToMarkdown("buffered_user", { kind: "prose", text: withTail }).split("\n")[0],
		).toBe(`###### ${"a".repeat(10)}…`);
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// Wire coercion
// ─────────────────────────────────────────────────────────────────────────────

describe("coerceSideCarBody / readSideCarBody", () => {
	it("accepts each valid shape", () => {
		expect(coerceSideCarBody({ kind: "notice" })?.kind).toBe("notice");
		expect(coerceSideCarBody({ kind: "prose", text: "x" })?.kind).toBe("prose");
		expect(coerceSideCarBody({ kind: "tasks", variant: "current", tasks: [] })?.kind).toBe("tasks");
		expect(coerceSideCarBody({ kind: "tasks", variant: "emptyNever" })?.kind).toBe("tasks");
		expect(coerceSideCarBody({ kind: "knowledge", hits: [] })?.kind).toBe("knowledge");
		expect(coerceSideCarBody({ kind: "messages", items: [] })?.kind).toBe("messages");
		expect(
			coerceSideCarBody({ kind: "asyncQuestionAnswers", outcome: "answered", items: [] })?.kind,
		).toBe("asyncQuestionAnswers");
	});

	it("mediaOmitted: keeps the ids the history projection reads, and names the media", () => {
		const body: SideCarBody = {
			kind: "mediaOmitted",
			items: [
				{ id: "abc", type: "image", name: "photo.png" },
				{ id: "def", type: "video" },
			],
		};
		expect(coerceSideCarBody(JSON.parse(JSON.stringify(body)))).toEqual(body);
		expect(coerceSideCarBody({ kind: "mediaOmitted", items: [{ type: "image" }] })).toBeUndefined();
		const markdown = sideCarBodyToMarkdown("media_omitted", body);
		expect(markdown).toContain("2 older image(s)");
		expect(markdown).toContain("photo.png");
		expect(markdown).toContain("def");
	});

	it("rejects an unknown kind, a wrong-typed collection, and non-objects", () => {
		expect(coerceSideCarBody({ kind: "whatever" })).toBeUndefined();
		expect(coerceSideCarBody({ kind: "messages", items: "nope" })).toBeUndefined();
		expect(
			coerceSideCarBody({ kind: "asyncQuestionAnswers", outcome: "answered", items: "nope" }),
		).toBeUndefined();
		expect(coerceSideCarBody({ kind: "prose" })).toBeUndefined();
		expect(coerceSideCarBody(null)).toBeUndefined();
		expect(coerceSideCarBody("string")).toBeUndefined();
		expect(coerceSideCarBody([{ kind: "notice" }])).toBeUndefined();
	});

	it.each([undefined, false, true])(
		"preserves optional boolean display intent %s in messages",
		(showToUser) => {
			const item = {
				fromId: "agent",
				text: "Report",
				...(showToUser === undefined ? {} : { showToUser }),
			};
			const body: SideCarBody = { kind: "messages", items: [item] };
			expect(coerceSideCarBody(body)).toEqual(body);
			expect(readSideCarBody({ bodyJson: JSON.parse(JSON.stringify(body)) })).toEqual(body);
			if (showToUser === undefined) expect(item).not.toHaveProperty("showToUser");
		},
	);

	it.each(["false", "true", 0, 1, null, {}, []].map((showToUser) => ({ showToUser })))(
		"rejects non-boolean display intent %j",
		({ showToUser }) => {
			expect(
				coerceSideCarBody({ kind: "messages", items: [{ text: "Report", showToUser }] }),
			).toBeUndefined();
		},
	);

	it("display intent changes neither model-facing text nor the full reader projection", () => {
		const body: SideCarBody = { kind: "messages", items: [{ fromTitle: "Agent", text: "Report" }] };
		for (const showToUser of [false, true]) {
			const marked: SideCarBody = { kind: "messages", items: [{ ...body.items[0], showToUser }] };
			expect(renderSideCarBodyToText("subagent_message", marked, EN)).toBe(
				renderSideCarBodyToText("subagent_message", body, EN),
			);
			expect(sideCarBodyToMarkdown("subagent_message", marked)).toBe(
				sideCarBodyToMarkdown("subagent_message", body),
			);
		}
	});

	it("reads either wire shape: `body` (WS) or `bodyJson` (DB row)", () => {
		expect(readSideCarBody({ body: { kind: "notice" } })?.kind).toBe("notice");
		expect(readSideCarBody({ bodyJson: { kind: "prose", text: "x" } })?.kind).toBe("prose");
		expect(readSideCarBody({ bodyJson: null })).toBeUndefined();
		expect(readSideCarBody({})).toBeUndefined();
	});
});

describe("teamStatus bodies (Project Teams P4)", () => {
	const body: SideCarBody = {
		kind: "teamStatus",
		items: { in_progress: 3, ready: 1 },
		finished: 7,
		approvals: 1,
		overlaps: 2,
		people: 4,
		base: "main",
	};

	it("round-trips through the DB and WS shapes unchanged", () => {
		expect(coerceSideCarBody(body)).toEqual(body);
		expect(readSideCarBody({ bodyJson: JSON.parse(JSON.stringify(body)) })).toEqual(body);
		expect(readSideCarBody({ body })).toEqual(body);
	});

	it("reads back bounded: unknown states, bad counts and a long base never reach the render", () => {
		const read = coerceSideCarBody({
			kind: "teamStatus",
			items: { in_progress: 2.7, merged: 5, ready: -1, queued: "3", bogus: 9 },
			finished: 1e9,
			approvals: "1",
			overlaps: Number.NaN,
			base: `release/${"x".repeat(100)}`,
		});
		expect(read).toEqual({
			kind: "teamStatus",
			items: { in_progress: 2 },
			finished: 1001,
			approvals: 0,
			overlaps: 0,
			people: 0,
			base: `release/${"x".repeat(22)}…`,
		});
		expect(coerceSideCarBody({ kind: "teamStatus", items: [] })?.kind).toBe("teamStatus");
	});

	it("is small: at most 200 bytes as JSON, whatever the counts", () => {
		const largest = boundTeamStatusBody({
			items: { queued: 1e6, in_progress: 1e6, in_review: 1e6, ready: 1e6 },
			finished: 1e6,
			approvals: 1e6,
			overlaps: 1e6,
			people: 1e6,
			base: "b".repeat(500),
		});
		expect(Buffer.byteLength(JSON.stringify(largest), "utf8")).toBeLessThanOrEqual(200);
	});

	it("counts stop one past the shared cap, which reads as 1000+ like the row's text", () => {
		expect(TEAM_STATUS_BODY_COUNT_MAX).toBe(TEAM_STATUS_COUNT_CAP + 1);
		const capped = boundTeamStatusBody({ items: { queued: 5000 }, approvals: 1001, people: 1000 });
		expect(capped.items.queued).toBe(1001);
		expect(teamStatusCountText(capped.items.queued as number)).toBe("1000+");
		expect(teamStatusCountText(capped.approvals)).toBe("1000+");
		expect(teamStatusCountText(capped.people)).toBe("1000");
		expect(teamStatusCountText(3)).toBe("3");
	});

	it("its states are the work item states that are not finished, in the same order", () => {
		expect<string[]>([...TEAM_STATUS_BODY_STATES]).toEqual(
			TEAM_WORK_ITEM_STATES.filter((state) => !TEAM_WORK_ITEM_FINISHED_STATES.includes(state)),
		);
	});

	it("renders no model text (the producer wrote it) and projects only its heading", () => {
		expect(renderSideCarBodyToText("team_status", body, EN)).toBe("");
		expect(sideCarBodyToPlainText("team_status", body)).toBe("Team status");
		expect(sideCarBodyToPlainText("team_status", body, { teamStatusHeading: "团队状态" })).toBe(
			"团队状态",
		);
	});
});
