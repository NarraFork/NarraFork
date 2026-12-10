import { type Locale, type LocalizedValue, pickLocalizedValue } from "@shared/i18n-locales";
import type { CoordinatorOverrunKind, TeamWorkItemState } from "@shared/project-teams";

// ─── Team coordinator: reminders and team status (Project Teams P2) ───
//
// Model-facing text only. Everything here is a pure function of its arguments: no dates
// computed here, no relative times, so the same state always gives the same bytes (the rows
// stay in the history and a rebuilt request sends what the first one sent).

/** A title or name on one line, at most `max` characters (an ellipsis marks a cut). */
export function oneLine(value: string, max = 80): string {
	const flat = value.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

interface ReminderFacts {
	kind: CoordinatorOverrunKind;
	tool: string;
	size: number;
	limit: number;
}

const reminderLead: LocalizedValue<string> = {
	en: "[Coordinator limit]",
	"zh-CN": "[协调者建议上限]",
};

const reminderBody: LocalizedValue<(facts: ReminderFacts) => string> = {
	en: ({ kind, tool, size, limit }) => {
		switch (kind) {
			case "editLines":
				return `This ${tool} changed ${size} lines; the team's suggested limit for the coordinator is ${limit} lines per edit.`;
			case "newFileLines":
				return `This ${tool} wrote a new file of ${size} lines; the team's suggested limit for a new file is ${limit} lines.`;
			case "filesPerTurn":
				return `This turn has now changed ${size} files; the team's suggested limit is ${limit} files per turn.`;
			case "readLines":
				return `This ${tool} returned ${size} lines; the team's suggested limit for one read is ${limit} lines.`;
			case "searchLines":
				return `This ${tool} returned ${size} lines; the team's suggested limit for one search is ${limit} lines.`;
			case "bashOutputBytes":
				return `This ${tool} output is ${size} bytes; the team's suggested limit for one command's output is ${limit} bytes.`;
		}
	},
	"zh-CN": ({ kind, tool, size, limit }) => {
		switch (kind) {
			case "editLines":
				return `这次 ${tool} 改了 ${size} 行，团队给协调者的建议是每次改动不超过 ${limit} 行。`;
			case "newFileLines":
				return `这次 ${tool} 新建的文件有 ${size} 行，团队对新文件的建议是不超过 ${limit} 行。`;
			case "filesPerTurn":
				return `这一轮已经改了 ${size} 个文件，团队的建议是每轮不超过 ${limit} 个。`;
			case "readLines":
				return `这次 ${tool} 返回了 ${size} 行，团队对一次读取的建议是不超过 ${limit} 行。`;
			case "searchLines":
				return `这次 ${tool} 返回了 ${size} 行，团队对一次搜索的建议是不超过 ${limit} 行。`;
			case "bashOutputBytes":
				return `这次 ${tool} 输出了 ${size} 字节，团队对一条命令输出的建议是不超过 ${limit} 字节。`;
		}
	},
};

const reminderAdvice: LocalizedValue<Record<"change" | "output", string>> = {
	en: {
		change: "It ran as usual; hand work like this to a subagent.",
		output: "Hand reading large files and long commands to a subagent.",
	},
	"zh-CN": {
		change: "已照常执行；这类工作请交给子代理。",
		output: "读大文件、跑长命令请交给子代理。",
	},
};

/** Where the complete result of a shortened output is. */
export type SavedOutputNote =
	| { kind: "saved"; paths: string[]; keptMegabytes: number }
	| { kind: "existing"; path: string };

const savedNote: LocalizedValue<(note: SavedOutputNote) => string> = {
	en: (note) => {
		const lead = "Only the beginning and the end are shown above.";
		if (note.kind === "existing")
			return `${lead} The complete output was saved at ${note.path}; page through it with Read (offset and limit) or search it with Grep.`;
		const kept = `(kept while available: each session keeps its latest ${note.keptMegabytes} MB of saved results)`;
		if (note.paths.length === 1)
			return `${lead} The complete result is saved at ${note.paths[0]}; Read that file with limit: -1 to get all of it ${kept}.`;
		return `${lead} The complete result is saved in ${note.paths.length} consecutive parts (joined without separators): ${note.paths.join(", ")}; Read each with limit: -1 to get all of it ${kept}.`;
	},
	"zh-CN": (note) => {
		const lead = "上面只显示了开头和结尾。";
		if (note.kind === "existing")
			return `${lead}完整输出已存到 ${note.path}；用 Read（offset 和 limit）分段读，或用 Grep 搜索。`;
		const kept = `（在可用期间保留：每个会话保留最近 ${note.keptMegabytes} MB 的已存结果）`;
		if (note.paths.length === 1)
			return `${lead}完整结果已存到 ${note.paths[0]}；用 Read 读这个文件、limit 设为 -1 就能拿到全文${kept}。`;
		return `${lead}完整结果分 ${note.paths.length} 段依次存放（直接首尾相接）：${note.paths.join("、")}；每段用 Read、limit 设为 -1 读全${kept}。`;
	},
};

const omittedMarker: LocalizedValue<(lines: number, bytes: number) => string> = {
	en: (lines, bytes) => `[… ${lines} lines (${bytes} bytes) not shown here …]`,
	"zh-CN": (lines, bytes) => `[… 这里省略了 ${lines} 行（${bytes} 字节）…]`,
};

const OUTPUT_KINDS: ReadonlySet<CoordinatorOverrunKind> = new Set([
	"readLines",
	"searchLines",
	"bashOutputBytes",
]);

/** One reminder line for one overrun kind. `saved` only for an output shown head + tail. */
export function getCoordinatorReminder(
	facts: ReminderFacts & { saved?: SavedOutputNote },
	locale: Locale,
): string {
	const advice = pickLocalizedValue(reminderAdvice, locale)[
		OUTPUT_KINDS.has(facts.kind) ? "output" : "change"
	];
	const saved = facts.saved ? ` ${pickLocalizedValue(savedNote, locale)(facts.saved)}` : "";
	return `${pickLocalizedValue(reminderLead, locale)} ${pickLocalizedValue(reminderBody, locale)(facts)}${saved} ${advice}`;
}

/** The line standing between the head and the tail of a saved output. */
export function getCoordinatorOmittedMarker(lines: number, bytes: number, locale: Locale): string {
	return pickLocalizedValue(omittedMarker, locale)(lines, bytes);
}

// ─── Team status ───

export interface TeamStatusLabels {
	heading: (name: string, baseBranch: string) => string;
	workItems: (counts: string) => string;
	noWorkItems: string;
	state: Record<TeamWorkItemState, string>;
	finished: (count: string) => string;
	item: (
		state: string,
		title: string,
		branch: string | null,
		/** The item's own base, when it is not the team's. */
		base: string | null,
		worker: string | null,
		pullRequest: string | null,
	) => string;
	moreItems: (count: number) => string;
	approvals: (count: string) => string;
	noApprovals: string;
	approval: (tool: string, who: string, summary: string) => string;
	coordinatorSelf: string;
	unnamedAgent: string;
	moreApprovals: (count: number) => string;
	overruns: (weekStart: string, total: string, byKind: string) => string;
	noOverruns: (weekStart: string) => string;
	overrunKind: Record<CoordinatorOverrunKind, string>;
	decisions: string;
	decision: (date: string, summary: string) => string;
	moreDecisions: (count: number) => string;
	context: (limit: number) => string;
	listCut: string;
	separator: string;
	/**
	 * M1: the team's people on one line: how many members and onlookers were found (`more`: there
	 * may be more), the names listed, and how many are not named.
	 */
	people: (
		members: string,
		onlookers: string,
		more: boolean,
		names: string,
		unnamed: number,
		audience: TeamStatusAudience,
	) => string;
	person: (name: string, role: "member" | "onlooker", owner: boolean) => string;
	nameSeparator: string;
}

/** Who else may speak beyond the named people: the coordinator's broad write audience. */
export type TeamStatusAudience = "project" | "public" | null;

const statusLabels: LocalizedValue<TeamStatusLabels> = {
	en: {
		heading: (name, base) =>
			`[Team status] Team "${name}", base branch ${base}. Written by the system, not by a person.`,
		workItems: (counts) => `Work items: ${counts}.`,
		noWorkItems: "Work items: none yet.",
		state: {
			queued: "queued",
			in_progress: "in progress",
			in_review: "in review",
			ready: "ready",
			merged: "merged",
			cancelled: "cancelled",
		},
		finished: (count) => `${count} finished`,
		item: (state, title, branch, base, worker, pullRequest) =>
			`- [${state}] ${title}${branch ? ` — branch ${branch}` : ""}${base ? ` — base ${base}` : ""}${worker ? ` — ${worker}` : ""}${pullRequest ? ` — PR ${pullRequest}` : ""}`,
		moreItems: (count) => `- … and ${count} more open work items`,
		approvals: (count) => `Waiting for a person's approval: ${count}.`,
		noApprovals: "Waiting for a person's approval: nothing.",
		approval: (tool, who, summary) => `- ${tool} by ${who}${summary ? `: ${summary}` : ""}`,
		coordinatorSelf: "you",
		unnamedAgent: "a subagent",
		moreApprovals: (count) => `- … and ${count} more`,
		overruns: (week, total, byKind) =>
			`Your suggested limits were exceeded ${total} times this week (since ${week}, UTC): ${byKind}.`,
		noOverruns: (week) => `Your suggested limits were not exceeded this week (since ${week}, UTC).`,
		overrunKind: {
			editLines: "edit size",
			newFileLines: "new file size",
			filesPerTurn: "files per turn",
			readLines: "Read size",
			searchLines: "search size",
			bashOutputBytes: "command output",
		},
		decisions: "Recent decisions you took on people's behalf (they can overturn them):",
		decision: (date, summary) => `- ${date}: ${summary}`,
		moreDecisions: (count) => `- … and ${count} more`,
		context: (limit) =>
			`Context use is above the team's suggested ${limit}%: compact when the work allows.`,
		listCut: "[… list cut here to fit the status …]",
		separator: ", ",
		people: (members, onlookers, more, names, unnamed, audience) =>
			`People (members ${members}, onlookers ${onlookers}${more ? ", maybe more" : ""}): ${
				names
					? `${names}${unnamed > 0 ? `, and ${unnamed} more not named here` : ""}`
					: unnamed > 0
						? `${unnamed} not named here`
						: "nobody found"
			}${
				audience === "project"
					? "; everyone with write access to the project is a member"
					: audience === "public"
						? "; anyone signed in may also speak"
						: ""
			}.`,
		person: (name, role, owner) =>
			`${name}${owner ? " (owner)" : role === "onlooker" ? " (onlooker)" : ""}`,
		nameSeparator: ", ",
	},
	"zh-CN": {
		heading: (name, base) =>
			`[团队状态] 团队「${name}」，基线分支 ${base}。由系统写入，不是人发的消息。`,
		workItems: (counts) => `工作项：${counts}。`,
		noWorkItems: "工作项：还没有。",
		state: {
			queued: "排队",
			in_progress: "进行中",
			in_review: "评审中",
			ready: "就绪",
			merged: "已合回",
			cancelled: "已取消",
		},
		finished: (count) => `已结束 ${count}`,
		item: (state, title, branch, base, worker, pullRequest) =>
			`- [${state}] ${title}${branch ? ` — 分支 ${branch}` : ""}${base ? ` — 基线 ${base}` : ""}${worker ? ` — ${worker}` : ""}${pullRequest ? ` — PR ${pullRequest}` : ""}`,
		moreItems: (count) => `- … 另有 ${count} 个未结束的工作项`,
		approvals: (count) => `等人审批：${count} 个。`,
		noApprovals: "等人审批：没有。",
		approval: (tool, who, summary) => `- ${who} 的 ${tool}${summary ? `：${summary}` : ""}`,
		coordinatorSelf: "你",
		unnamedAgent: "某个子代理",
		moreApprovals: (count) => `- … 另有 ${count} 个`,
		overruns: (week, total, byKind) =>
			`本周（自 ${week} 起，UTC）超出建议上限 ${total} 次：${byKind}。`,
		noOverruns: (week) => `本周（自 ${week} 起，UTC）没有超出建议上限。`,
		overrunKind: {
			editLines: "单次改动",
			newFileLines: "新文件",
			filesPerTurn: "每轮文件数",
			readLines: "Read 行数",
			searchLines: "搜索行数",
			bashOutputBytes: "命令输出",
		},
		decisions: "最近替人做的决定（他们可以推翻）：",
		decision: (date, summary) => `- ${date}：${summary}`,
		moreDecisions: (count) => `- … 另有 ${count} 条`,
		context: (limit) => `上下文用量已超过团队建议的 ${limit}%：方便时请压缩。`,
		listCut: "[… 为了放进状态，列表在这里截断 …]",
		separator: "，",
		people: (members, onlookers, more, names, unnamed, audience) =>
			`团队里的人（成员 ${members} 人，旁观者 ${onlookers} 人${more ? "，可能更多" : ""}）：${
				names
					? `${names}${unnamed > 0 ? `，另有 ${unnamed} 人没有列出` : ""}`
					: unnamed > 0
						? `${unnamed} 人，这里不列名字`
						: "没有找到"
			}${
				audience === "project"
					? "；对项目有写权限的人也都是成员"
					: audience === "public"
						? "；任何登录的人也都可以说话"
						: ""
			}。`,
		person: (name, role, owner) =>
			`${name}${owner ? "（所有者）" : role === "onlooker" ? "（旁观者）" : ""}`,
		nameSeparator: "、",
	},
};

export function getTeamStatusLabels(locale: Locale): TeamStatusLabels {
	return pickLocalizedValue(statusLabels, locale);
}

// ─── Team overlaps (Project Teams X; exclusive paths: `team-path-locks.ts`) ───

export interface TeamOverlapLabels {
	/** Status section heading: overlaps of this team's open items with other open items. */
	heading: (total: string) => string;
	none: string;
	/** One overlap: the path (a top-level directory ends in `/`), this team's items, the others. */
	line: (path: string, dir: boolean, mine: string, others: string) => string;
	/** Another team's item: its team and title, or `null`s when this conversation may not name it. */
	other: (team: string | null, title: string | null) => string;
	more: (count: number) => string;
	/** Ready items whose branch no longer contains the head recorded at ready (reset). */
	rewound: (titles: string) => string;
	noticeHeading: string;
	noticeLine: (mine: string, team: string | null, title: string | null, paths: string) => string;
	noticeAdvice: string;
	separator: string;
}

const overlapLabels: LocalizedValue<TeamOverlapLabels> = {
	en: {
		heading: (total) => `Files your open work items share with other open work items: ${total}.`,
		none: "Files your open work items share with other open work items: none.",
		line: (path, dir, mine, others) =>
			`- ${path}${dir ? " (compared by top-level directory)" : ""}: ${mine}${mine && others ? "; " : ""}${others}`,
		other: (team, title) =>
			team === null ? "another team's work item" : `team "${team}": "${title ?? ""}"`,
		more: (count) => `- … and ${count} more`,
		rewound: (titles) =>
			`Ready work items whose branch no longer contains the commit recorded when they were marked ready (reset or rewritten): ${titles}. They keep that recorded commit until cancelled; have the worker restore the branch, or cancel the item.`,
		noticeHeading:
			"[Team overlap] New overlaps with another team's work (written by the system, not by a person):",
		noticeLine: (mine, team, title, paths) =>
			`- your work item "${mine}" and ${team === null ? "another team's work item" : `team "${team}"'s work item "${title ?? ""}"`} both change: ${paths}`,
		noticeAdvice:
			'Decide whether this matters (e.g. who merges first, or split the change) and record what you decide with Team({ action: "decision" }). The team status lists every overlap.',
		separator: ", ",
	},
	"zh-CN": {
		heading: (total) => `你的未结束工作项和其他未结束工作项同时改动的文件：${total} 处。`,
		none: "你的未结束工作项和其他未结束工作项同时改动的文件：没有。",
		line: (path, dir, mine, others) =>
			`- ${path}${dir ? "（按顶层目录比较）" : ""}：${mine}${mine && others ? "；" : ""}${others}`,
		other: (team, title) =>
			team === null ? "另一个 team 的工作项" : `team「${team}」的「${title ?? ""}」`,
		more: (count) => `- … 另有 ${count} 处`,
		rewound: (titles) =>
			`这些已就绪的工作项，分支里已经没有标记就绪时记下的提交（被重置或改写过）：${titles}。它们仍按那个提交记账，直到取消；请让 worker 把分支恢复，或者取消它。`,
		noticeHeading: "[团队重叠] 和另一个 team 的工作出现了新的重叠（由系统写入，不是人发的消息）：",
		noticeLine: (mine, team, title, paths) =>
			`- 你的工作项「${mine}」和${team === null ? "另一个 team 的工作项" : ` team「${team}」的「${title ?? ""}」`}都改了：${paths}`,
		noticeAdvice:
			'判断这是否要紧（比如谁先合、要不要拆开改），决定后用 Team({ action: "decision" }) 记下来。团队状态里列着全部重叠。',
		separator: "，",
	},
};

export function getTeamOverlapLabels(locale: Locale): TeamOverlapLabels {
	return pickLocalizedValue(overlapLabels, locale);
}
