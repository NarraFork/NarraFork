import { type Locale, type LocalizedValue, pickLocalizedValue } from "@shared/i18n-locales";

// ─── Exclusive paths with holders: write-time locks (Project Teams Q4) ───
//
// Model-facing text only, a pure function of its arguments: the same lock state gives the same
// bytes. `<path>` is the repository-relative path the call tried to write, `<glob>` the project's
// exclusive path it falls under, `<label>` and `<id>` the holder's alias and narrator id.

/** How a refused write names the lock (each case is its own sentence; see the guard). */
export interface TeamPathLockDenyLabels {
	/** The holder is in the writer's team and Send reaches it. */
	sameTeam: (path: string, glob: string, label: string, id: string) => string;
	/** The holder is in the writer's team, but Send from this session does not reach it. */
	sameTeamUnreachable: (path: string, glob: string, label: string, id: string) => string;
	/** The holder works for another team (or the writer is in no team). */
	otherTeam: (path: string, glob: string) => string;
	/** Nobody holds the exclusive path. */
	unassigned: (path: string, glob: string) => string;
	/**
	 * The lock state could not be read for a write that may fall under an exclusive path (`glob`
	 * when known; `path` then as the call named it).
	 */
	unavailable: (path: string, glob: string | null) => string;
}

const denyLabels: LocalizedValue<TeamPathLockDenyLabels> = {
	en: {
		sameTeam: (path, glob, label, id) =>
			`Path ${path} is an exclusive path of this project (${glob}), and its lock is held by ${label} (${id}). Do not change it yourself and do not work around the lock (no shell command writing it either). Contact the holder directly with Send, say exactly which change you need and why, and let it make the change: Send({ id: "${id}", message: "<the change to ${path} and why>" })`,
		sameTeamUnreachable: (path, glob, label, id) =>
			`Path ${path} is an exclusive path of this project (${glob}), and its lock is held by ${label} (${id}) of your team, which Send from this session cannot reach. Do not change it yourself and do not work around the lock (no shell command writing it either); stop changing this path and put the change you need, and why, in your report so the coordinator or a person passes it on.`,
		otherTeam: (path, glob) =>
			`Path ${path} is an exclusive path of this project (${glob}), and its lock is held by an agent of another team. Do not change it yourself and do not work around the lock (no shell command writing it either); stop changing this path and put the change you need, and why, in your delivery notes or report, so a person or the coordinator passes it on.`,
		unassigned: (path, glob) =>
			`Path ${path} is an exclusive path of this project (${glob}) and nobody holds its lock, so no agent may change it. Ask the team coordinator to assign it with Team({ action: "lock.assign", path: "${glob}", holder }) (it may assign it to you), then try again. Do not work around the lock (no shell command writing it either).`,
		unavailable: (path, glob) =>
			`The write to ${path} was refused: it may fall under an exclusive path of a project${glob ? ` (${glob})` : ""}, and who holds that lock could not be read just now. Try again shortly; do not work around the lock (no shell command writing it either).`,
	},
	"zh-CN": {
		sameTeam: (path, glob, label, id) =>
			`路径 ${path} 是本项目的独占路径（${glob}），锁由 ${label}（${id}）持有。不要自己改，也不要绕过锁（也不要改用 shell 命令写它）。请直接用 Send 联系持有者，说明你要的修改和原因，由它来改：Send({ id: "${id}", message: "<对 ${path} 的修改和原因>" })`,
		sameTeamUnreachable: (path, glob, label, id) =>
			`路径 ${path} 是本项目的独占路径（${glob}），锁由你所在团队的 ${label}（${id}）持有，但这个会话的 Send 联系不到它。不要自己改，也不要绕过锁（也不要改用 shell 命令写它）；停止修改这个路径，把需要的修改和原因写进汇报，由协调者或人来转达。`,
		otherTeam: (path, glob) =>
			`路径 ${path} 是本项目的独占路径（${glob}），锁由另一个团队的代理持有。不要自己改，也不要绕过锁（也不要改用 shell 命令写它）；停止修改这个路径，把需要的修改和原因写进交付说明或汇报，由人或协调者转达。`,
		unassigned: (path, glob) =>
			`路径 ${path} 是本项目的独占路径（${glob}），还没有指定持有者，任何代理都不能改它。请让团队协调者用 Team({ action: "lock.assign", path: "${glob}", holder }) 指定持有者（可以指定你自己），之后再试。不要绕过锁（也不要改用 shell 命令写它）。`,
		unavailable: (path, glob) =>
			`对 ${path} 的写入被拒绝：它可能属于某个项目的独占路径${glob ? `（${glob}）` : ""}，但现在读不到这把锁的持有者。请稍后重试；不要绕过锁（也不要改用 shell 命令写它）。`,
	},
};

export function getTeamPathLockDenyLabels(locale: Locale): TeamPathLockDenyLabels {
	return pickLocalizedValue(denyLabels, locale);
}

/** The exclusive paths section of the coordinator's team status. */
export interface TeamPathLockStatusLabels {
	heading: string;
	/** Held by this coordinator itself. */
	self: (glob: string) => string;
	/** Held by a member of this team (a subagent). */
	member: (glob: string, label: string, id: string) => string;
	/** Held by another team: named when this conversation may name it. */
	other: (glob: string, team: string | null) => string;
	unassigned: (glob: string) => string;
}

const statusLabels: LocalizedValue<TeamPathLockStatusLabels> = {
	en: {
		heading:
			"Exclusive paths (only the holder's file writes, and those of helper subagents it starts that are no work item's worker, may change them; a lock you hold does not let your workers write; assign holders with Team lock.assign):",
		self: (glob) => `- ${glob}: held by you`,
		member: (glob, label, id) => `- ${glob}: held by ${label} (${id})`,
		other: (glob, team) =>
			team === null ? `- ${glob}: held by another team` : `- ${glob}: held by team "${team}"`,
		unassigned: (glob) => `- ${glob}: no holder (every agent write is refused)`,
	},
	"zh-CN": {
		heading:
			"独占路径（只有持有者和它派出的、不是工作项 worker 的辅助子代理能用文件工具改它们；你持有的锁不会让你的 worker 能写；用 Team lock.assign 指定持有者）：",
		self: (glob) => `- ${glob}：由你持有`,
		member: (glob, label, id) => `- ${glob}：由 ${label}（${id}）持有`,
		other: (glob, team) =>
			team === null ? `- ${glob}：由另一个团队持有` : `- ${glob}：由团队「${team}」持有`,
		unassigned: (glob) => `- ${glob}：未指定持有者（任何代理写入都会被拒绝）`,
	},
};

export function getTeamPathLockStatusLabels(locale: Locale): TeamPathLockStatusLabels {
	return pickLocalizedValue(statusLabels, locale);
}

/** Notes the server writes into a holder's or a worker's conversation (never woken). */
export interface TeamPathLockNoticeLabels {
	/** A person released the lock this session held. */
	forced: (glob: string, reason: string | null) => string;
	/** To the worker whose branch changed paths under a lock it does not hold. */
	violationWorker: (title: string, paths: string, glob: string, holder: string | null) => string;
	/** To the holder: another agent's branch changed paths under its lock. */
	violationHolder: (paths: string, glob: string, who: string, title: string | null) => string;
	/** An agent of another team, as a notice names it (the team when it may be named). */
	otherTeamAgent: (team: string | null) => string;
	separator: string;
}

const noticeLabels: LocalizedValue<TeamPathLockNoticeLabels> = {
	en: {
		forced: (glob, reason) =>
			`[Team lock] A person released your lock on the exclusive path ${glob}${reason ? ` (${reason})` : ""}. You no longer hold it: do not change paths under it unless the coordinator assigns it to you again. Written by the system, not by a person.`,
		violationWorker: (title, paths, glob, holder) =>
			holder === null
				? `[Team lock] The branch of work item "${title}" changed ${paths}, under the exclusive path ${glob}, which nobody holds. Only a holder may change it: undo that change in your branch, or ask the coordinator to assign the lock (it may assign it to you) and say why. Written by the system, not by a person.`
				: `[Team lock] The branch of work item "${title}" changed ${paths}, under the exclusive path ${glob}, whose lock ${holder} holds. Agree the change with the holder (Send it when you can reach it): undo it in your branch and let the holder make it, or have the holder confirm it. Written by the system, not by a person.`,
		violationHolder: (paths, glob, who, title) =>
			`[Team lock] ${who}${title ? ` (work item "${title}")` : ""} changed ${paths} in its branch, under the exclusive path ${glob} you hold. Check the change with it: make it yourself or confirm it. Written by the system, not by a person.`,
		otherTeamAgent: (team) =>
			team === null ? "an agent of another team" : `an agent of team "${team}"`,
		separator: ", ",
	},
	"zh-CN": {
		forced: (glob, reason) =>
			`[团队锁] 有人释放了你持有的独占路径 ${glob} 的锁${reason ? `（${reason}）` : ""}。你不再持有它：除非协调者再次指定给你，不要再改它下面的路径。由系统写入，不是人发的消息。`,
		violationWorker: (title, paths, glob, holder) =>
			holder === null
				? `[团队锁] 工作项「${title}」的分支改了 ${paths}，属于独占路径 ${glob}，而它还没有持有者。只有持有者能改它：在你的分支里撤销这处改动，或者请协调者指定持有者（可以指定你自己）并说明原因。由系统写入，不是人发的消息。`
				: `[团队锁] 工作项「${title}」的分支改了 ${paths}，属于独占路径 ${glob}，锁由 ${holder} 持有。请和持有者商定（能联系到时用 Send）：在你的分支里撤销并由持有者来改，或者让持有者确认这处改动。由系统写入，不是人发的消息。`,
		violationHolder: (paths, glob, who, title) =>
			`[团队锁] ${who}${title ? `（工作项「${title}」）` : ""}在它的分支里改了 ${paths}，属于你持有的独占路径 ${glob}。请和它核对：由你来改，或者确认这处改动。由系统写入，不是人发的消息。`,
		otherTeamAgent: (team) => (team === null ? "另一个团队的代理" : `团队「${team}」的代理`),
		separator: "，",
	},
};

export function getTeamPathLockNoticeLabels(locale: Locale): TeamPathLockNoticeLabels {
	return pickLocalizedValue(noticeLabels, locale);
}
