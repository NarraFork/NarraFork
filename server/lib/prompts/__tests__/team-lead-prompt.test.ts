/**
 * The team coordinator protocol (docs/PROJECT_TEAMS-PLAN.md §二.2 / §二.14): present for a
 * narrator with the `team` trait, after its own prompt, in both locales, and byte-identical
 * across builds so the system prompt stays prompt-cache stable.
 */
import { describe, expect, test } from "bun:test";
import { DEFAULT_COORDINATOR_LIMITS } from "@shared/project-teams";
import { TEAM_TRAIT } from "../../narrator-utils";
import {
	getTeamBriefSection,
	getTeamLeadPrompt,
	teamDisbandNote,
	teamUpgradeNote,
} from "../team-lead";

const { runtimeBasePrompt } = await import("../../../services/agent-runtime/orchestrator");
const { resolveRuntimePolicy, runtimeInteractionHint } = await import(
	"../../../services/agent-runtime/policy"
);

describe("team lead prompt", () => {
	test("both locales, deterministic, no numbers or settings interpolated", () => {
		for (const locale of ["en", "zh-CN"] as const) {
			const first = getTeamLeadPrompt(locale);
			expect(getTeamLeadPrompt(locale)).toBe(first);
			expect(first).toContain("AskUserQuestion");
			// The limits are per-team settings (P2 reminders carry the numbers): none here.
			for (const value of Object.values(DEFAULT_COORDINATOR_LIMITS))
				expect(first).not.toContain(String(value));
			expect(first).not.toMatch(/\d{4}-\d{2}-\d{2}/);
		}
		expect(getTeamLeadPrompt("en")).toContain("Team coordinator");
		expect(getTeamLeadPrompt("zh-CN")).toContain("团队协调者");
	});

	test("the practices that apply in phase 1 are stated", () => {
		const en = getTeamLeadPrompt("en");
		for (const phrase of [
			"sends a task receipt",
			"fresh subagent",
			"back to the subagent that wrote the change",
			"never retried through another agent",
			"recommended option first",
			"say so in your report",
			"Never stop, restart or take over",
			"never commit there directly",
			"worktree of the work item",
			// M1: several people in one conversation.
			"in the order they were sent",
			"address people by name",
			"never merge two people's instructions",
			"When members' instructions conflict, ask before acting",
			"do not choose between people yourself",
			"Onlookers can read this conversation but cannot speak, approve or answer",
			"Any member may answer, and the team records who did",
		])
			expect(en).toContain(phrase);
		const zh = getTeamLeadPrompt("zh-CN");
		for (const phrase of ["称呼人时用名字", "成员之间的指令有冲突时先问再做", "推荐项放第一个"])
			expect(zh).toContain(phrase);
		// P1a (deliberately changed): merging moved to the agents. The coordinator (or the item's
		// worker) merges in the item's worktree, through a pull request on GitHub or locally only
		// into a clean checkout on the base, then records it with work.merged.
		expect(en).not.toContain("NarraFork pushes the item's branch");
		expect(en).not.toContain("Never merge an item, push a branch or open a pull request yourself.");
		expect(zh).not.toContain("不要自己去合并工作项、推送分支或发起 PR。");
		for (const phrase of [
			"bring the base in with a merge commit (never a rebase)",
			"git merge origin/<base> (a fetch does not move the local <base>)",
			"A commit the branch already had when the item was created is refused the same way",
			"git push -u origin <branch>, then gh pr create --base <base>",
			"gh pr merge with the method the repository uses or the person asked for",
			"only if the checkout that has the base branch checked out is clean and on the base branch, run git merge --no-ff <branch> there. Otherwise stop and ask the person.",
			'Team({ action: "work.merged", item })',
			"pass the squash commit",
			"TEAM_WORK_ITEM_NOT_IN_BASE",
			"no stash, no reset",
			"Never force-push and never delete a branch.",
			"A checkout must be clean before you merge into it.",
		])
			expect(en).toContain(phrase);
		for (const phrase of [
			"用合并提交把基线合进来（永远不 rebase）",
			"git merge origin/<基线>",
			"gh pr create --base <基线>",
			"git merge --no-ff <分支>",
			"否则停下来问人",
			'Team({ action: "work.merged", item })',
			"不 stash、不 reset",
			"永远不强推、不删分支",
		])
			expect(zh).toContain(phrase);
		// No CI or integration-branch instructions.
		expect(en).not.toMatch(/\bCI\b|integration branch/i);
	});

	test("P2: reviews by risk, advisory, at most two rounds; knowledge is a warning", () => {
		const en = getTeamLeadPrompt("en");
		for (const phrase of [
			"Decide on a review by risk: documentation, configuration, mechanical changes and small fixes need none",
			"data, concurrency, permissions, migrations or a public interface gets one review",
			"a blocker is only what leads to a wrong result, data loss, a security problem or a clear regression",
			"At most two review rounds per item",
			"put the disagreement and each side's reasons to the members",
			"A review is advisory",
			"it never changes the item's state",
			"returns warnings.knowledge",
			"no drive-by refactors",
			"Findings outside the scope go into its report",
			"run the tests related to its change in its worktree",
			"bun scripts/knowledge.ts affected",
		])
			expect(en).toContain(phrase);
		// Deliberately removed: review rounds until clear, and ready refused on a stale tree.
		expect(en).not.toContain("Repeat review rounds until no blocking issue is left");
		expect(en).not.toContain("once a review round is clear");
		const zh = getTeamLeadPrompt("zh-CN");
		for (const phrase of [
			"按风险决定要不要评审",
			"最多两轮评审",
			"没有第三轮",
			"评审只是建议",
			"warnings.knowledge",
			"不顺手重构",
		])
			expect(zh).toContain(phrase);
		expect(zh).not.toContain("一轮轮评审，直到没有阻塞问题");
	});

	test("the context rules are actionable and do not claim nothing is cut off", () => {
		const en = getTeamLeadPrompt("en");
		expect(en).not.toContain("nothing is refused or cut off");
		expect(en).toContain("Read about two hundred lines at a time at most");
		expect(en).toContain("a large output then shows only its beginning and end");
		expect(en).toContain("do not edit files there, switch its branch, stash, reset");
		const zh = getTeamLeadPrompt("zh-CN");
		expect(zh).not.toContain("不会被拒绝或截断");
		expect(zh).toContain("一次最多读两百行左右");
		expect(zh).toContain("只显示开头和结尾");
	});

	test("G: the pull request notes name the pull request, the files and what needs the worker", async () => {
		const { pullRequestMergedNote, pullRequestConflictNote, pullRequestBlockedNote } = await import(
			"../team-lead"
		);
		const base = {
			itemId: "w1",
			title: "Parse\nthe CSV",
			branch: "team/csv",
			base: "main",
			pr: 7,
			url: "https://github.com/acme/app/pull/7",
		};
		expect(pullRequestMergedNote("en", { ...base, by: "alice", method: "squash" })).toBe(
			'"Parse the CSV" was merged into main through pull request #7\nalice merged it from the team panels: work item w1 (team/csv), https://github.com/acme/app/pull/7. Its worktree can be cleaned up with Team cleanup (a person approves it).',
		);
		expect(pullRequestMergedNote("zh-CN", { ...base, by: null, method: null })).toContain(
			"有人在 GitHub 上合并了工作项 w1",
		);
		const conflict = pullRequestConflictNote("en", {
			...base,
			by: null,
			conflicts: ["a.ts", "b\nc.ts"],
			more: true,
		});
		expect(conflict.split("\n")).toHaveLength(2);
		expect(conflict).toContain("Conflicting files: a.ts, b c.ts, and more.");
		// P1a: no 「更新 PR」 button any more; the coordinator pushes and finishes the merge itself.
		const conflictZh = pullRequestConflictNote("zh-CN", {
			...base,
			by: null,
			conflicts: [],
			more: false,
		});
		expect(conflictZh).toContain("推送它的分支来更新这个 PR");
		expect(conflictZh).not.toContain("「更新 PR」");
		expect(conflict).toContain("finish the merge as under Merging");
		expect(conflict).not.toContain("team panels");
		const blocked = pullRequestBlockedNote("en", {
			...base,
			by: null,
			failures: ["CI / test"],
			changesRequested: true,
		});
		expect(blocked).toContain("failing checks: CI / test; a review on GitHub asked for changes");
		expect(blocked).toContain("push its branch to update the pull request");
		expect(blocked).not.toContain("team panels");
		expect(
			pullRequestBlockedNote("zh-CN", { ...base, by: null, failures: [], changesRequested: true }),
		).toContain("GitHub 上的评审要求修改");
	});

	test("D: dependencies between work items are explained in both locales, as reminders", () => {
		const en = getTeamLeadPrompt("en");
		for (const phrase of [
			'Team({ action: "work.create", title, dependsOn: [item ids] })',
			"work.update while it is still queued",
			"Dependencies are a reminder, not a gate: you may start the item at any time",
			"a cancelled one is no longer waited for",
			"for one not started, run work.sync before delegating it to pick the merge up from its base",
			"for one in progress, consider syncing its base",
			"work.sync brings in the item's own base only",
		])
			expect(en).toContain(phrase);
		const zh = getTeamLeadPrompt("zh-CN");
		for (const phrase of [
			"dependsOn: [工作项 id]",
			"依赖只是提醒，不是闸门：这一项随时可以开始",
			"已取消的依赖不再等待",
			"先对它跑 work.sync",
			"进行中的可以考虑同步基线",
			"work.sync 只合进这一项自己的基线",
		])
			expect(zh).toContain(phrase);
		for (const prompt of [en, zh]) expect(prompt).not.toContain("TEAM_WORK_ITEM_BLOCKED");
		expect(en).not.toMatch(/dependenc[^.]*refused/i);
	});

	test("Q4: exclusive paths are write-time locks the coordinator assigns", () => {
		const en = getTeamLeadPrompt("en");
		for (const phrase of [
			"Exclusive paths (Team lock.*):",
			'Team({ action: "lock.assign", path, holder })',
			"with no holder, every agent's write there is refused",
			"TEAM_PATH_LOCK_HELD",
			"never taken over",
		])
			expect(en).toContain(phrase);
		const zh = getTeamLeadPrompt("zh-CN");
		for (const phrase of ["独占路径（Team lock.*）：", "TEAM_PATH_LOCK_HELD", "永远不能抢"])
			expect(zh).toContain(phrase);
		// Workers: one sentence, Send the holder and never write the file another way.
		expect(getTeamBriefSection("en", "brief")).toContain(
			"When an exclusive path lock refuses your write, Send the change you need to the holder",
		);
		expect(getTeamBriefSection("zh-CN", "brief")).toContain(
			"不要绕过：永远不用别的方式写同一个文件",
		);
		// The old ready-time lock is gone.
		expect(en).not.toContain("exclusive lock");
	});

	test("the working directory is described for created and upgraded coordinators alike", () => {
		const en = getTeamLeadPrompt("en");
		// Deliberately changed: an upgraded coordinator may work in a linked worktree.
		expect(en).not.toContain("Your working directory is the project's main checkout");
		expect(en).toContain(
			"Your working directory is a checkout of this project's repository: the main checkout for a team created on the project page, or the checkout this session already worked in when it became the coordinator. Either way, never commit there directly.",
		);
		const zh = getTeamLeadPrompt("zh-CN");
		expect(zh).not.toContain("你的工作目录是项目的主检出");
		expect(zh).toContain("由已有会话升级来的团队是升级时会话所在的检出");
	});

	test("the upgrade and disband notes: both locales, deterministic, naming the facts", () => {
		const input = {
			name: "Payments",
			convertedBy: "alice",
			cwd: "/work/repo-feature",
			mainCheckout: false,
			mainCheckoutPath: "/work/repo",
		};
		for (const locale of ["en", "zh-CN"] as const) {
			expect(teamUpgradeNote(locale, input)).toBe(teamUpgradeNote(locale, input));
			const note = teamUpgradeNote(locale, input);
			for (const fact of ["Payments", "alice", "/work/repo-feature", "/work/repo", "Team"])
				expect(note).toContain(fact);
			const disband = teamDisbandNote(locale, { name: "Payments", disbandedBy: "bob" });
			expect(disband).toBe(teamDisbandNote(locale, { name: "Payments", disbandedBy: "bob" }));
			expect(disband).toContain("Payments");
			expect(disband).toContain("bob");
		}
		expect(teamUpgradeNote("en", input)).toContain("other than its main checkout");
		expect(teamUpgradeNote("en", { ...input, mainCheckout: true })).toContain(
			"in the project's main checkout",
		);
		expect(teamUpgradeNote("zh-CN", { ...input, mainCheckout: true })).toContain(
			"在项目的主检出里",
		);
		expect(teamUpgradeNote("en", { ...input, convertedBy: null })).not.toContain(" by ");
		expect(teamDisbandNote("en", { name: "P", disbandedBy: null })).toContain(
			"no longer a team coordinator",
		);
		expect(teamDisbandNote("zh-CN", { name: "P", disbandedBy: null })).toContain(
			"不再是团队协调者",
		);
	});

	test("a coordinator gets it after its own prompt; other narrators do not", () => {
		const policy = resolveRuntimePolicy([]);
		const lead = runtimeBasePrompt({ systemPrompt: "PERSONA", traits: [TEAM_TRAIT] }, "en", policy);
		expect(lead?.startsWith("PERSONA")).toBe(true);
		expect(lead).toContain(getTeamLeadPrompt("en"));
		expect(runtimeBasePrompt({ systemPrompt: "PERSONA", traits: [TEAM_TRAIT] }, "en", policy)).toBe(
			lead,
		);
		expect(
			runtimeBasePrompt({ systemPrompt: "PERSONA", traits: [TEAM_TRAIT] }, "zh-CN", policy),
		).toContain("团队协调者");
		const ordinary = runtimeBasePrompt({ systemPrompt: "PERSONA", traits: [] }, "en", policy);
		expect(ordinary).toBe(`PERSONA\n\n${runtimeInteractionHint(policy, "en")}`);
		expect(ordinary).not.toContain(getTeamLeadPrompt("en"));
	});
});

describe("P3a: an item based on origin/<branch> in the merge instructions", () => {
	test("<base> is the branch name: never origin/origin/…, gh pr create --base without origin/", () => {
		for (const locale of ["en", "zh-CN"] as const) {
			const prompt = getTeamLeadPrompt(locale);
			expect(prompt).toContain("gh pr create --base release");
			expect(prompt).toContain("git merge origin/release");
			expect(prompt).not.toMatch(/gh pr create --base origin\//);
			expect(prompt).toMatch(/(not|不是) origin\/origin\/release/);
		}
	});
});
