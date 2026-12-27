/** What a person hears when a run of their scheduled task ends, and where. */
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { cleanDb } from "../../../tests/setup";
import { notifications, scheduledTasks, userPreferences, users } from "../../db/schema";

const { db, sqlite } = await import("../../db");
const { shutdownDbWorkerPool } = await import("../../lib/db-worker/pool");
const delivery = await import("../notification-delivery");
const { initNotificationFanout, stopNotificationFanout } = await import("../notification-fanout");
const { getUnreadCounts, listNotifications, markNotificationsRead } =
	await import("../notification-center-service");
const { recordScheduledRun, settleScheduledRun } = await import("../scheduled-task-runs");

const NOW = () => new Date().toISOString();
let alerts: { userId?: string; channel: string; title: string; message: string }[] = [];

beforeEach(() => {
	cleanDb(sqlite);
	db.insert(users)
		.values(
			["owner", "other", "admin"].map((id) => ({
				id,
				username: id,
				passwordHash: "x",
				role: id === "admin" ? ("admin" as const) : ("user" as const),
				createdAt: NOW(),
			})),
		)
		.run();
	db.insert(userPreferences)
		.values(
			["owner", "other", "admin"].map((userId) => ({
				userId,
				id: userId,
				notifyOnDone: false,
				notifyOnWaiting: false,
				notifyDingtalkEnabled: true,
				notifyDingtalkWebhook: "https://example.invalid/hook",
				createdAt: NOW(),
				updatedAt: NOW(),
			})),
		)
		.run();
	db.insert(scheduledTasks)
		.values({
			id: "t",
			name: "Daily digest",
			cronExpr: "0 3 * * *",
			prompt: "sum up",
			locale: "en",
			createdBy: "owner",
			createdAt: NOW(),
			updatedAt: NOW(),
		})
		.run();
	alerts = [];
	spyOn(delivery, "deliverNotification").mockImplementation(async (input) => {
		const { userId, channel, title, message } = input;
		alerts.push({ userId, channel, title, message });
		return { channel, status: "success" };
	});
	initNotificationFanout();
});
afterEach(async () => {
	await stopNotificationFanout();
	mock.restore();
});
afterAll(() => shutdownDbWorkerPool());

function dispatch(id: string) {
	recordScheduledRun({
		id,
		taskId: "t",
		narratorId: "s",
		runContext: "standalone",
		manual: false,
		startedAt: NOW(),
		status: "running",
	});
}
/** The end is announced after its commit; stopping waits for what it started. */
const settled = async () => {
	await stopNotificationFanout();
	initNotificationFanout();
};
const feed = async (userId: string) => (await listNotifications({ userId })).items;

test("a result is one notice for the creator, and stays off the outside channels", async () => {
	dispatch("r1");
	await settled();
	expect(await feed("owner")).toEqual([]);
	settleScheduledRun("r1", { status: "delivered", result: "6 merged, nothing for you" });
	await settled();
	expect(await feed("owner")).toMatchObject([
		{
			kind: "scheduled_run",
			title: "Daily digest",
			preview: "Delivered: 6 merged, nothing for you",
			link: { type: "scheduled_task", taskId: "t" },
			sourceState: "active",
			readAt: null,
		},
	]);
	expect(await getUnreadCounts("owner")).toMatchObject({ hasUnreadScheduledRuns: true });
	expect(await feed("other")).toEqual([]);
	expect(alerts).toEqual([]);
});

test("runs of one task are one group with the latest on top, and a late result is news again", async () => {
	dispatch("r1");
	settleScheduledRun("r1", { status: "undelivered", error: "The session stopped" });
	await settled();
	expect(alerts).toEqual([
		{
			userId: "owner",
			channel: "dingtalk",
			title: "NarraFork: Daily digest",
			message: "**Daily digest**\n\nNot delivered: The session stopped",
		},
	]);
	const [first] = await feed("owner");
	await markNotificationsRead({ userId: "owner", scope: "items", ids: first.notificationIds });
	expect(await getUnreadCounts("owner")).toMatchObject({ unreadActivities: 0 });

	await Bun.sleep(2);
	settleScheduledRun("r1", { status: "delivered", result: "late" });
	await settled();
	expect(await feed("owner")).toMatchObject([
		{ preview: "Delivered: late", groupSize: 2, readAt: null },
	]);
	expect(alerts).toHaveLength(1);
});

test("a paused task says so, inside and outside", async () => {
	for (let i = 0; i < 5; i++) {
		dispatch(`r${i}`);
		settleScheduledRun(`r${i}`, { status: "failed", error: "no quota" });
		await settled();
		await Bun.sleep(2);
	}
	const paused = "Paused after 5 runs in a row without a result. no quota";
	expect((await feed("owner"))[0]).toMatchObject({ preview: paused, groupSize: 5 });
	expect(alerts).toHaveLength(5);
	expect(alerts.at(-1)?.message).toBe(`**Daily digest**\n\n${paused}`);
});

test("a task without a creator is the admins' business", async () => {
	db.update(scheduledTasks).set({ createdBy: null }).run();
	recordScheduledRun({
		id: "r1",
		taskId: "t",
		narratorId: null,
		runContext: "standalone",
		manual: false,
		startedAt: NOW(),
		status: "skipped",
		error: "Its creator is gone",
		pause: true,
	});
	await settled();
	expect(await feed("admin")).toMatchObject([{ preview: "Its creator is gone" }]);
	expect(await feed("owner")).toEqual([]);
	expect(alerts.map((alert) => alert.userId)).toEqual(["admin"]);
});

test("a skipped run is only on the task's page; a notice does not outlive access to its task", async () => {
	recordScheduledRun({
		id: "r1",
		taskId: "t",
		narratorId: null,
		runContext: "standalone",
		manual: false,
		startedAt: NOW(),
		status: "skipped",
		error: "Device offline",
	});
	await settled();
	expect(db.select().from(notifications).all()).toEqual([]);

	dispatch("r2");
	settleScheduledRun("r2", { status: "delivered", result: "secret" });
	await settled();
	db.update(scheduledTasks).set({ createdBy: "other" }).run();
	expect(await feed("owner")).toMatchObject([{ sourceState: "gone", title: "", preview: "" }]);
	expect(await getUnreadCounts("owner")).toMatchObject({ unreadActivities: 0 });
});
