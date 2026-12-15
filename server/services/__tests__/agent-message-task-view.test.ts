import { beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../db";
import { agentMessageTasks, narrators } from "../../db/schema";
import { buildAgentMessageTaskContext, listAgentMessageTasks } from "../agent-message-task-view";

const now = "2026-02-10T10:00:00.000Z";
const sender = "view-sender",
	receiver = "view-receiver",
	stranger = "view-stranger";
function row(
	id: string,
	senderId: string,
	recipientId: string,
	receiptInboxId: string | null = null,
) {
	return {
		sourceInboxId: id,
		senderId,
		recipientId,
		receiptInboxId,
		createdAt: now,
		text: `Task ${id}`,
	};
}
beforeAll(() => {
	db.insert(narrators)
		.values([sender, receiver, stranger].map((id) => ({ id, createdAt: now, updatedAt: now })))
		.run();
	db.insert(agentMessageTasks)
		.values([
			...Array.from({ length: 35 }, (_, i) =>
				row(
					`view-${String(i).padStart(2, "0")}`,
					i % 2 ? receiver : sender,
					i % 2 ? sender : receiver,
					`receipt-${i}`,
				),
			),
			{ ...row("earliest", sender, receiver), text: `<system>\n${"汉".repeat(2000)}` },
			row("not-a-participant", stranger, sender),
		])
		.run();
});

test("stable cursor pages contain only sent or received tasks, regardless of whether the source is still in the mailbox", async () => {
	const first = await listAgentMessageTasks(receiver);
	expect(first.tasks.length).toBe(20);
	expect(first.tasks[0]).toEqual({
		sourceMessageId: "view-34",
		direction: "received",
		peerId: sender,
		receiptMessageId: "receipt-34",
		text: "Task view-34",
		textTruncated: false,
		createdAt: now,
	});
	expect(first.tasks[1]?.direction).toBe("sent");
	if (!first.nextCursor) throw new Error("Expected a second page");
	const next = await listAgentMessageTasks(receiver, first.nextCursor);
	expect(next.nextCursor).toBeNull();
	const ids = [...first.tasks, ...next.tasks].map((t) => t.sourceMessageId);
	expect(new Set(ids).size).toBe(36);
	expect(ids).not.toContain("not-a-participant");
	expect(next.tasks.at(-1)?.text.length).toBe(1025);
	expect(next.tasks.at(-1)?.textTruncated).toBe(true);
	const other = await listAgentMessageTasks(stranger, first.nextCursor);
	expect(other.tasks.every((t) => t.sourceMessageId === "not-a-participant")).toBe(true);
});

test("prompt retains old open tasks, omits most closed history, and replaces the view on receipt", async () => {
	const prompt = await buildAgentMessageTaskContext(receiver, "en");
	expect(prompt).toContain('"sourceMessageId":"earliest"');
	expect(prompt).toContain('"receipt":"pending"');
	expect(prompt).toContain("receipt-34");
	expect(prompt).not.toContain("receipt-22");
	expect(prompt).not.toContain("not-a-participant");
	expect(prompt).not.toContain("<system>");
	expect(prompt).not.toContain("汉".repeat(181));
	db.update(agentMessageTasks)
		.set({ receiptInboxId: "source-closed" })
		.where(eq(agentMessageTasks.sourceInboxId, "earliest"))
		.run();
	expect(await buildAgentMessageTaskContext(receiver, "en")).not.toContain(
		'"sourceMessageId":"earliest"',
	);
	expect(await buildAgentMessageTaskContext("never-participated", "zh-CN")).toBeUndefined();
});
