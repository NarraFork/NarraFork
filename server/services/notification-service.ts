import { db } from "@server/db";
import { narrators, userPreferences, users } from "@server/db/schema";
import { ForbiddenError } from "@server/lib/errors";
import { eventBus, type NarraForkEvent } from "@server/lib/event-bus";
import { hotSafe } from "@server/lib/hot-safe";
import { logger } from "@server/lib/logger";
import { isPlanModeTrait } from "@server/lib/narrator-utils";
import { resolveEffectiveRelaxedPlan } from "@server/lib/permission-modes";
import { and, eq, inArray, sql } from "drizzle-orm";
import { readQuery } from "../db/worker-read";
import {
	judgeNarratorAccessBatch,
	listNarratorAudience,
	type NarratorAclRow,
} from "./narrator-acl";
import {
	deliverNotification,
	type NotificationChannel,
	type NotificationDeliveryResult,
} from "./notification-delivery";
import {
	getRecentTabUserIdsForNarrator,
	getRecentTabUserIdsForNarratorByRecency,
} from "./recent-tabs-service";
import { readTeamMemberIds } from "./teams/team-members";
import { teamIdOfNarrator } from "./teams/team-membership";

export type NotificationTarget = { user_id?: string; username?: string };
const CHANNELS: readonly NotificationChannel[] = ["dingtalk", "feishu"];

async function findNotificationUser(target: NotificationTarget, credentials: boolean) {
	if ((target.user_id !== undefined) === (target.username !== undefined)) {
		throw new Error("Specify exactly one of user_id or username");
	}
	if (!(target.user_id ?? target.username)?.trim()) throw new Error("User identifier is required");
	const [user] = await readQuery(
		db
			.select({
				user_id: users.id,
				username: users.username,
				dingtalkEnabled: userPreferences.notifyDingtalkEnabled,
				dingtalkConfigured: sql<boolean>`coalesce(length(trim(${userPreferences.notifyDingtalkWebhook})), 0) > 0`,
				feishuEnabled: userPreferences.notifyFeishuEnabled,
				feishuConfigured: sql<boolean>`coalesce(length(trim(${userPreferences.notifyFeishuWebhook})), 0) > 0`,
				...(credentials
					? {
							dingtalkWebhook: userPreferences.notifyDingtalkWebhook,
							dingtalkSecret: userPreferences.notifyDingtalkSecret,
							feishuWebhook: userPreferences.notifyFeishuWebhook,
							feishuSecret: userPreferences.notifyFeishuSecret,
						}
					: {}),
			})
			.from(users)
			.leftJoin(userPreferences, eq(users.id, userPreferences.userId))
			.where(
				target.user_id !== undefined
					? eq(users.id, target.user_id)
					: eq(users.username, target.username as string),
			)
			.limit(1),
		{ executionPolicy: "worker-required" },
	);
	if (!user) throw new Error("User not found");
	return user;
}

function channelStates(user: Awaited<ReturnType<typeof findNotificationUser>>) {
	return CHANNELS.map((channel) => {
		const configured = Boolean(
			channel === "dingtalk" ? user.dingtalkConfigured : user.feishuConfigured,
		);
		const enabled = Boolean(channel === "dingtalk" ? user.dingtalkEnabled : user.feishuEnabled);
		return { channel, configured, enabled, available: configured && enabled };
	});
}

/** Exact, single-user lookup. Credentials are not even selected for this operation. */
export async function listNotificationChannels(target: NotificationTarget) {
	const user = await findNotificationUser(target, false);
	return { user_id: user.user_id, username: user.username, channels: channelStates(user) };
}

export class NotificationSendForbiddenError extends ForbiddenError {
	constructor() {
		super(
			"Notification sending is prohibited in read-only or strict plan mode, or when the narrator no longer exists.",
		);
	}
}

async function assertNotificationSendAllowed(narratorId: string): Promise<void> {
	// Explicit retry approval can bypass permissionHandler. Re-read the live hard
	// ceiling here instead of trusting the authorization or mode of the first attempt.
	const [narrator] = await readQuery(
		db
			.select({
				permissionMode: narrators.permissionMode,
				traits: narrators.traits,
				relaxedPlan: narrators.relaxedPlan,
			})
			.from(narrators)
			.where(eq(narrators.id, narratorId))
			.limit(1),
		{ executionPolicy: "worker-required" },
	);
	if (
		!narrator ||
		narrator.permissionMode === "readOnly" ||
		(isPlanModeTrait(narrator.traits) &&
			!resolveEffectiveRelaxedPlan(narrator.permissionMode, narrator.relaxedPlan))
	) {
		throw new NotificationSendForbiddenError();
	}
}
/** Explicit sends deliberately do not consult notifyOnDone / notifyOnWaiting or recent tabs. */
export async function sendUserNotification(
	input: NotificationTarget & {
		title: string;
		message: string;
		channels?: NotificationChannel[];
	},
	context: { narratorId: string; signal?: AbortSignal },
) {
	if (
		!input.title?.trim() ||
		input.title.length > 120 ||
		!input.message?.trim() ||
		input.message.length > 4000
	) {
		throw new Error("title must contain 1-120 characters and message 1-4000 characters");
	}
	if (
		input.channels &&
		(input.channels.length < 1 ||
			input.channels.length > 2 ||
			input.channels.some((channel) => !CHANNELS.includes(channel)))
	) {
		throw new Error("channels must contain 1-2 dingtalk/feishu entries");
	}
	await assertNotificationSendAllowed(context.narratorId);
	const user = await findNotificationUser(input, true);
	const states = channelStates(user);
	const requested = input.channels
		? [...new Set(input.channels)]
		: states.filter((state) => state.available).map((state) => state.channel);
	const results = await Promise.all(
		requested.map(async (channel): Promise<NotificationDeliveryResult> => {
			const state = states.find((state) => state.channel === channel);
			if (!state?.available) {
				const result: NotificationDeliveryResult = {
					channel,
					status: "not_sent",
					reason: state?.configured ? "disabled" : "not_configured",
				};
				logger.info("Webhook notification delivery", {
					source: "narrator",
					narratorId: context.narratorId,
					userId: user.user_id,
					channel,
					durationMs: 0,
					status: result.status,
					reason: result.reason,
				});
				return result;
			}
			return deliverNotification({
				channel,
				webhook: (channel === "dingtalk" ? user.dingtalkWebhook : user.feishuWebhook) ?? "",
				secret: (channel === "dingtalk" ? user.dingtalkSecret : user.feishuSecret) ?? "",
				title: input.title,
				message: input.message,
				signal: context.signal,
				source: "narrator",
				narratorId: context.narratorId,
				userId: user.user_id,
			});
		}),
	);
	const successes = results.filter((result) => result.status === "success").length;
	return {
		user_id: user.user_id,
		username: user.username,
		status:
			successes === results.length && results.length > 0
				? "success"
				: successes > 0
					? "partial_failure"
					: results.some((result) => result.status === "failed")
						? "failed"
						: "not_sent",
		...(results.length === 0 ? { reason: "no_available_channels" } : {}),
		results,
	};
}

async function sendDingtalk(
	webhook: string,
	secret: string,
	title: string,
	message: string,
): Promise<void> {
	const result = await deliverNotification({
		channel: "dingtalk",
		webhook,
		secret,
		title,
		message,
		source: "test",
	});
	if (result.status !== "success") throw new Error(`Notification failed: ${result.reason}`);
}

async function sendFeishu(
	webhook: string,
	secret: string,
	title: string,
	message: string,
): Promise<void> {
	const result = await deliverNotification({
		channel: "feishu",
		webhook,
		secret,
		title,
		message,
		source: "test",
	});
	if (result.status !== "success") throw new Error(`Notification failed: ${result.reason}`);
}

// --- Test helpers ---

export async function sendTestDingtalk(webhook: string, secret: string): Promise<void> {
	await sendDingtalk(
		webhook,
		secret,
		"NarraFork: Test",
		"**Test Notification**\n\nDingTalk webhook is working.",
	);
}

export async function sendTestFeishu(webhook: string, secret: string): Promise<void> {
	await sendFeishu(
		webhook,
		secret,
		"NarraFork Notification",
		"**Test Notification**\n\nFeishu webhook is working.",
	);
}

// --- Core notification logic ---

type AttentionReason = "waiting_permission" | "done" | "error";

/**
 * Narrow a candidate recipient list to the users who may still read the narrator.
 *
 * Short-circuits on a broadly visible narrator so the common case costs nothing.
 * Otherwise the audience is resolved once (owner + grants) and intersected, rather
 * than running one authorization check per candidate.
 */
async function filterUsersWhoCanRead(
	narrator: NarratorAclRow,
	candidateUserIds: string[],
): Promise<string[]> {
	const audience = await listNarratorAudience(narrator);
	if (audience.everyone) return candidateUserIds;
	const allowed = new Set(audience.userIds);
	const admins = await readQuery(
		db
			.select({ id: users.id })
			.from(users)
			.where(and(eq(users.role, "admin"), inArray(users.id, candidateUserIds))),
		{ executionPolicy: "worker-required" },
	);
	for (const admin of admins) allowed.add(admin.id);
	return candidateUserIds.filter((userId) => allowed.has(userId));
}

/** The candidates who may drive the narrator (write access; admins always), judged as one batch. */
async function filterUsersWhoCanWrite(
	narrator: NarratorAclRow,
	candidateUserIds: string[],
): Promise<string[]> {
	if (candidateUserIds.length === 0) return [];
	const admins = new Set(
		(
			await readQuery(
				db
					.select({ id: users.id })
					.from(users)
					.where(and(eq(users.role, "admin"), inArray(users.id, candidateUserIds))),
				{ executionPolicy: "worker-required", maxRows: candidateUserIds.length },
			)
		).map((admin) => admin.id),
	);
	const verdicts = await judgeNarratorAccessBatch(
		narrator,
		candidateUserIds.map((userId) => ({ userId, isAdmin: admins.has(userId) })),
	);
	return candidateUserIds.filter((userId) => verdicts.get(userId)?.write === true);
}

/** Candidates of each source the team's members are read from for a "waiting" alert (M1). */
const TEAM_ATTENTION_MEMBERS = 50;
/** Recent-tab holders a team session's "waiting" alert also looks at (M1). */
const TEAM_ATTENTION_TAB_HOLDERS = 200;

export async function handleAttention(narratorId: string, reason: AttentionReason): Promise<void> {
	// Server-side IM only alerts on done / waiting-for-permission. Errors are
	// surfaced elsewhere (in-app + gateway); keep behavior as before and skip.
	if (reason === "error") return;

	const narrator = await readQuery(
		db.query.narrators.findFirst({
			where: eq(narrators.id, narratorId),
		}),
		{ executionPolicy: "worker-required" },
	);
	if (!narrator) return;

	const narratorTitle = narrator.title || narratorId;
	const displayStatus = reason === "done" ? "done" : "waiting";
	// Team sessions (M1): the members-only "waiting" alert is the one IM signal a team session
	// sends. No "done" (or any other) alert for a coordinator or its subagents, whoever can read
	// them; the IM gateway sends nothing of team sessions either.
	const teamId = teamIdOfNarrator(narrator.id);
	if (teamId && reason !== "waiting_permission") return;
	const teamWaiting = !!teamId;
	const markdownText = teamWaiting
		? `**${narratorTitle}** status: **waiting** for a team member. Decide in NarraFork.`
		: `**${narratorTitle}** status: **${displayStatus}**`;

	// Recipients are everyone with this narrator in a recent tab, minus anyone who
	// may no longer read it. Access can be revoked after a tab was opened, and a
	// webhook carrying the narrator's title and status would otherwise keep
	// delivering to them — a notification must never outlive the permission.
	// A call waiting in a team tree waits for a member: onlookers (read only) are not told. As in
	// the notification center: the team's members (`readTeamMemberIds`, bounded per source) and the
	// most recent recent-tab holders (at most 200: admins, role-grant and public-audience writers,
	// members past the per-source cut), then one batch write judgement.
	const recentTabUserIds = teamId
		? [
				...new Set([
					...(await readTeamMemberIds(teamId, TEAM_ATTENTION_MEMBERS)),
					...(await getRecentTabUserIdsForNarratorByRecency(
						narratorId,
						TEAM_ATTENTION_TAB_HOLDERS,
					)),
				]),
			]
		: await getRecentTabUserIdsForNarrator(narratorId);
	if (recentTabUserIds.length === 0) return;
	let relevantUserIds = await filterUsersWhoCanRead(narrator, recentTabUserIds);
	if (teamWaiting) relevantUserIds = await filterUsersWhoCanWrite(narrator, relevantUserIds);
	if (relevantUserIds.length === 0) return;

	const notificationPrefs: Array<
		ChannelPrefs & { notifyOnDone: boolean; notifyOnWaiting: boolean }
	> = [];
	for (let offset = 0; offset < relevantUserIds.length; offset += 500) {
		notificationPrefs.push(
			...(await readQuery(
				db
					.select({
						...channelPrefColumns,
						notifyOnDone: userPreferences.notifyOnDone,
						notifyOnWaiting: userPreferences.notifyOnWaiting,
					})
					.from(userPreferences)
					.where(inArray(userPreferences.userId, relevantUserIds.slice(offset, offset + 500))),
				{ executionPolicy: "worker-required" },
			)),
		);
	}

	for (const pref of notificationPrefs) {
		if (reason === "done" && !pref.notifyOnDone) continue;
		if (reason === "waiting_permission" && !pref.notifyOnWaiting) continue;
		await deliverToEnabledChannels(pref, {
			title: narratorTitle,
			message: markdownText,
			narratorId,
		});
	}
}

const channelPrefColumns = {
	userId: userPreferences.userId,
	notifyDingtalkEnabled: userPreferences.notifyDingtalkEnabled,
	notifyDingtalkWebhook: userPreferences.notifyDingtalkWebhook,
	notifyDingtalkSecret: userPreferences.notifyDingtalkSecret,
	notifyFeishuEnabled: userPreferences.notifyFeishuEnabled,
	notifyFeishuWebhook: userPreferences.notifyFeishuWebhook,
	notifyFeishuSecret: userPreferences.notifyFeishuSecret,
};
type ChannelPrefs = Pick<typeof userPreferences.$inferSelect, keyof typeof channelPrefColumns>;

async function deliverToEnabledChannels(
	pref: ChannelPrefs,
	alert: { title: string; message: string; narratorId?: string },
): Promise<void> {
	const promises: Promise<NotificationDeliveryResult>[] = [];
	const context = {
		source: "automatic" as const,
		narratorId: alert.narratorId,
		userId: pref.userId,
		message: alert.message,
	};
	if (pref.notifyDingtalkEnabled && pref.notifyDingtalkWebhook) {
		promises.push(
			deliverNotification({
				...context,
				channel: "dingtalk",
				webhook: pref.notifyDingtalkWebhook,
				secret: pref.notifyDingtalkSecret,
				title: `NarraFork: ${alert.title}`,
			}),
		);
	}
	if (pref.notifyFeishuEnabled && pref.notifyFeishuWebhook) {
		promises.push(
			deliverNotification({
				...context,
				channel: "feishu",
				webhook: pref.notifyFeishuWebhook,
				secret: pref.notifyFeishuSecret,
				title: "NarraFork Notification",
			}),
		);
	}
	await Promise.all(promises);
}

/** An alert that follows from something the users own; the caller names a bounded set of them. */
export async function sendAutomaticAlert(
	userIds: string[],
	alert: { title: string; message: string },
): Promise<void> {
	if (userIds.length === 0) return;
	const prefs = await readQuery(
		db
			.select(channelPrefColumns)
			.from(userPreferences)
			.where(inArray(userPreferences.userId, userIds)),
		{ executionPolicy: "worker-required", maxRows: userIds.length },
	);
	for (const pref of prefs) await deliverToEnabledChannels(pref, alert);
}

// --- Register event listener (side-effect on import) ---
//
// Listens to the semantic `narrator:attention` intent instead of re-deriving
// "should I notify?" from raw status/substatus. Reflection mid-states and
// takeover fallbacks never emit attention, so they can never leak an IM.

type AttentionEvent = Extract<NarraForkEvent, { type: "narrator:attention" }>;
const backgroundWork = hotSafe("notification.automatic-work.v1", () => ({
	stopped: false,
	pending: new Set<Promise<void>>(),
	failed: 0,
	listener: undefined as ((event: AttentionEvent) => void) | undefined,
}));
const BACKGROUND_WORK_FAILED = "Notification background work failed";
const BACKGROUND_WORK_TIMEOUT = "Notification background work did not drain before its deadline";

function notificationAttentionListener(event: AttentionEvent): void {
	if (backgroundWork.stopped) return;
	// A turn that finished while its background work is still running is not
	// worth an IM ping — the wake-up turn after the last background task
	// completes emits a fresh, unflagged "done" which notifies normally. Hooks
	// still observe the flagged event via the attention-hook-bridge.
	// The reason check is defensive — the flag is only produced for done.
	if (event.backgroundWorkActive && event.reason === "done") return;
	const work = handleAttention(event.narratorId, event.reason);
	backgroundWork.pending.add(work);
	void work.then(
		() => backgroundWork.pending.delete(work),
		(error) => {
			backgroundWork.failed = Math.min(backgroundWork.failed + 1, Number.MAX_SAFE_INTEGER);
			backgroundWork.pending.delete(work);
			logger.error("Notification handler error", {
				narratorId: event.narratorId,
				error: error instanceof Error ? error.message : String(error),
			});
		},
	);
}

// Replace the closure on hot reload without discarding in-flight handlers or reopening a stop.
if (backgroundWork.listener) eventBus.off("narrator:attention", backgroundWork.listener);
backgroundWork.listener = notificationAttentionListener;
if (!backgroundWork.stopped) eventBus.on("narrator:attention", notificationAttentionListener);

/** Content-free audit; failed handlers remain visible after their promises have settled. */
export function getNotificationBackgroundWorkSnapshot(): {
	stopped: boolean;
	pending: number;
	failed: number;
} {
	return {
		stopped: backgroundWork.stopped,
		pending: backgroundWork.pending.size,
		failed: backgroundWork.failed,
	};
}

/** Join whole automatic handlers, including reads or deliveries they start after an await. */
export async function drainNotificationBackgroundWork(
	options: { deadlineAt?: number } = {},
): Promise<void> {
	const deadlineAt = options.deadlineAt ?? Date.now() + 30_000;
	if (!Number.isFinite(deadlineAt)) throw new Error("Invalid notification drain deadline");
	while (backgroundWork.pending.size) {
		const remaining = deadlineAt - Date.now();
		if (remaining <= 0) throw new Error(BACKGROUND_WORK_TIMEOUT);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				Promise.allSettled([...backgroundWork.pending]),
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => reject(new Error(BACKGROUND_WORK_TIMEOUT)), remaining);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}
	if (backgroundWork.failed) throw new Error(BACKGROUND_WORK_FAILED);
}

/** Close automatic admission synchronously; manual send APIs remain available. */
export function stopNotificationBackgroundWork(
	options: { deadlineAt?: number } = {},
): Promise<void> {
	backgroundWork.stopped = true;
	if (backgroundWork.listener) eventBus.off("narrator:attention", backgroundWork.listener);
	return drainNotificationBackgroundWork(options);
}

/** Tests may acknowledge exact injected failures, but must really settle all work before rearming. */
export async function resetNotificationBackgroundWorkForTests(
	options: { deadlineAt?: number; expectedFailures?: number } = {},
): Promise<void> {
	if (process.env.NARRAFORK_TEST !== "1") throw new Error("Notification reset is test-only");
	const expectedFailures = options.expectedFailures ?? 0;
	try {
		await stopNotificationBackgroundWork(options);
	} catch (error) {
		if (
			backgroundWork.pending.size ||
			backgroundWork.failed !== expectedFailures ||
			!(error instanceof Error && error.message === BACKGROUND_WORK_FAILED)
		)
			throw error;
	}
	if (backgroundWork.failed !== expectedFailures)
		throw new Error("Unexpected notification background failure count");
	backgroundWork.failed = 0;
	backgroundWork.stopped = false;
	eventBus.on("narrator:attention", notificationAttentionListener);
}
