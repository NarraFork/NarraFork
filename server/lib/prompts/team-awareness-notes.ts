import { type Locale, type LocalizedValue, pickLocalizedValue } from "@shared/i18n-locales";

// ─── Team awareness: what workers learn about the rest of the project (Project Teams P6b) ───
//
// Model-facing text only, a pure function of its arguments: the same state gives the same bytes.
// Titles, names and branches arrive already put on one line (`oneLine`), so they cannot forge
// lines of their own. Two texts reach a worker: the start briefing appended to its first task
// (`teams/team-work-briefing.ts`) and the overlap notice (`teams/team-overlap.ts`, never waking
// it); the coordinator gets the same-team lines of an overlap notice from here too.

/** Another open item as a worker reads it: its team (`team` null when not named), title, branch. */
export type AwarenessItem =
	| {
			kind: "mine";
			title: string;
			branch: string | null;
			/** Its worker as `label (id)`, or null when it has none that is active. */
			worker: string | null;
			/** It has a worker, archived (`worker` null) or not. */
			hadWorker: boolean;
	  }
	| { kind: "other"; team: string; title: string; branch: string | null }
	| { kind: "hidden" };

/** The holder of an exclusive path as a worker of the team reads it. */
export type AwarenessLockHolder =
	| { kind: "coordinator" }
	| { kind: "member"; label: string; id: string }
	| { kind: "other"; team: string | null }
	| { kind: "none" };

export interface TeamAwarenessLabels {
	briefingHeading: string;
	itemsHeading: string;
	noItems: string;
	/** `dirs`: the item's top-level changed entries, already joined; empty when none yet. */
	item: (item: AwarenessItem, dirs: string) => string;
	locksHeading: string;
	lock: (pattern: string, holder: AwarenessLockHolder) => string;
	briefingAdvice: string;
	/** `atLeast`: more exist than were read, so `count` is a lower bound. */
	more: (count: number, atLeast?: boolean) => string;
	moreDirs: (count: number) => string;
	/** Overlaps a notice leaves out; `seeStatus` for a coordinator, whose team status lists all. */
	moreOverlaps: (count: number, seeStatus: boolean) => string;
	separator: string;
	/** The overlap notice to a worker. */
	workerHeading: string;
	/** `mine`: the worker's own item; `other`: the item it overlaps; paths already joined. */
	workerLine: (mine: string, other: AwarenessItem, paths: string) => string;
	workerAdvice: string;
	/** The same-team part of a coordinator's overlap notice. */
	teamHeading: string;
	teamLine: (a: string, b: string, paths: string) => string;
	/** `workersTold`: a worker of some listed pair was told too (not when none or one shared). */
	teamAdvice: (workersTold: boolean) => string;
}

const branchEn = (branch: string | null) => (branch ? ` (branch ${branch})` : "");
const branchZh = (branch: string | null) => (branch ? `（分支 ${branch}）` : "");

const labels: LocalizedValue<TeamAwarenessLabels> = {
	en: {
		briefingHeading:
			"[Team awareness] Other work in this project as your work item starts (written by the system, not by a person; it changes later, and an overlap notice tells you when your paths meet another item's):",
		itemsHeading: "Open work items besides yours (top-level paths each one changes so far):",
		noItems: "Open work items besides yours: none.",
		item: (item, dirs) => {
			const changes = dirs ? ` — changes: ${dirs}` : " — no changes yet";
			if (item.kind === "hidden") return `- another team's work item${changes}`;
			if (item.kind === "other")
				return `- team "${item.team}": "${item.title}"${branchEn(item.branch)}${changes}`;
			return `- your team: "${item.title}"${branchEn(item.branch)}, ${
				item.worker
					? `worker ${item.worker}`
					: item.hadWorker
						? "no active worker"
						: "no worker yet"
			}${changes}`;
		},
		locksHeading: "Exclusive paths (only the holder may write there):",
		lock: (pattern, holder) => {
			if (holder.kind === "coordinator") return `- ${pattern}: held by your coordinator`;
			if (holder.kind === "member") return `- ${pattern}: held by ${holder.label} (${holder.id})`;
			if (holder.kind === "other")
				return `- ${pattern}: held by ${holder.team === null ? "another team" : `team "${holder.team}"`}`;
			return `- ${pattern}: no holder; ask your coordinator to assign it before you write there`;
		},
		briefingAdvice:
			'When your change reaches paths another item changes, agree who changes what: Send that item\'s worker when it is in your team (Send({ id: "<its id>", message })), or tell your coordinator for another team\'s item (Send({ id: "parent", message })).',
		more: (count, atLeast) => `- … and ${atLeast ? "at least " : ""}${count} more`,
		moreDirs: (count) => ` and ${count} more`,
		moreOverlaps: (count, seeStatus) =>
			`- … and ${count} more overlap${count === 1 ? "" : "s"}${seeStatus ? " (see the team status)" : ""}`,
		separator: ", ",
		workerHeading:
			"[Team overlap] Your work item now changes the same files as other open work (written by the system, not by a person):",
		workerLine: (mine, other, paths) => {
			if (other.kind === "hidden")
				return `- "${mine}" and another team's work item both change: ${paths}`;
			if (other.kind === "other")
				return `- "${mine}" and team "${other.team}"'s work item "${other.title}"${branchEn(other.branch)} both change: ${paths}`;
			return `- "${mine}" and your team's work item "${other.title}"${branchEn(other.branch)} both change: ${paths}; ${
				other.worker
					? `its worker: ${other.worker}`
					: other.hadWorker
						? "it has no active worker"
						: "it has no worker yet"
			}`;
		},
		workerAdvice:
			'Agree who changes what before you go on: Send the worker of your team\'s item (Send({ id: "<its id>", message })); for another team\'s item, whose workers you cannot reach, or one with no active worker, tell your coordinator (Send({ id: "parent", message })). Do not undo or work around the other change.',
		teamHeading:
			"[Team overlap] Two of your team's open work items now change the same files (written by the system, not by a person):",
		teamLine: (a, b, paths) => `- "${a}" and "${b}" both change: ${paths}`,
		teamAdvice: (workersTold) =>
			workersTold
				? "Their workers (where they have one) were told and can settle it between them with Send; step in when it matters which merges first. The team status lists every overlap."
				: "No worker was told (the items have no active worker, or share one): decide who changes what and which merges first. The team status lists every overlap.",
	},
	"zh-CN": {
		briefingHeading:
			"[团队概况] 你的工作项开工时，这个项目里的其他工作（由系统写入，不是人发的消息；之后会变化，你的改动路径和别的工作项碰到一起时会另有重叠提醒）：",
		itemsHeading: "除你之外的未结束工作项（各自目前改动的顶层路径）：",
		noItems: "除你之外的未结束工作项：没有。",
		item: (item, dirs) => {
			const changes = dirs ? `——改动：${dirs}` : "——还没有改动";
			if (item.kind === "hidden") return `- 另一个 team 的工作项${changes}`;
			if (item.kind === "other")
				return `- team「${item.team}」的「${item.title}」${branchZh(item.branch)}${changes}`;
			return `- 本团队的「${item.title}」${branchZh(item.branch)}，${
				item.worker ? `工人 ${item.worker}` : item.hadWorker ? "没有在运行的工人" : "还没有工人"
			}${changes}`;
		},
		locksHeading: "独占路径（只有持有者能写）：",
		lock: (pattern, holder) => {
			if (holder.kind === "coordinator") return `- ${pattern}：由你的协调者持有`;
			if (holder.kind === "member") return `- ${pattern}：由 ${holder.label}（${holder.id}）持有`;
			if (holder.kind === "other")
				return `- ${pattern}：由${holder.team === null ? "另一个 team" : ` team「${holder.team}」`}持有`;
			return `- ${pattern}：没有持有者；要写那里之前，先请协调者指定持有者`;
		},
		briefingAdvice:
			'你的改动碰到别的工作项在改的路径时，先商量好谁改什么：本团队的工作项用 Send 联系它的工人（Send({ id: "<它的 id>", message })），别的 team 的工作项告诉你的协调者（Send({ id: "parent", message })）。',
		more: (count, atLeast) => `- … 另有${atLeast ? "至少 " : " "}${count} 项`,
		moreDirs: (count) => ` 等另 ${count} 处`,
		moreOverlaps: (count, seeStatus) =>
			`- … 另有 ${count} 处重叠${seeStatus ? "（见团队状态）" : ""}`,
		separator: "，",
		workerHeading:
			"[团队重叠] 你的工作项和其他未结束的工作改到了同样的文件（由系统写入，不是人发的消息）：",
		workerLine: (mine, other, paths) => {
			if (other.kind === "hidden") return `- 「${mine}」和另一个 team 的工作项都改了：${paths}`;
			if (other.kind === "other")
				return `- 「${mine}」和 team「${other.team}」的「${other.title}」${branchZh(other.branch)}都改了：${paths}`;
			return `- 「${mine}」和本团队的「${other.title}」${branchZh(other.branch)}都改了：${paths}；${
				other.worker
					? `它的工人：${other.worker}`
					: other.hadWorker
						? "它没有在运行的工人"
						: "它还没有工人"
			}`;
		},
		workerAdvice:
			'继续之前先商量好谁改什么：本团队的工作项用 Send 联系它的工人（Send({ id: "<它的 id>", message })）；别的 team 的工作项（你联系不到它的工人）或没有在运行的工人的，告诉你的协调者（Send({ id: "parent", message })）。不要撤销或绕开对方的改动。',
		teamHeading:
			"[团队重叠] 本团队的两个未结束工作项改到了同样的文件（由系统写入，不是人发的消息）：",
		teamLine: (a, b, paths) => `- 「${a}」和「${b}」都改了：${paths}`,
		teamAdvice: (workersTold) =>
			workersTold
				? "它们的工人（有工人的）已收到提醒，可以用 Send 自行商量；谁先合并要紧时再介入。团队状态里列着全部重叠。"
				: "没有工人收到提醒（这些工作项没有在运行的工人，或者是同一个工人）：由你决定谁改什么、谁先合并。团队状态里列着全部重叠。",
	},
};

export function getTeamAwarenessLabels(locale: Locale): TeamAwarenessLabels {
	return pickLocalizedValue(labels, locale);
}
