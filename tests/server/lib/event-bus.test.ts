import { afterEach, describe, expect, it } from "bun:test";
import { eventBus, type NarraForkEvent } from "../../../server/lib/event-bus";

describe("eventBus", () => {
	const handlers: Array<() => void> = [];

	afterEach(() => {
		for (const cleanup of handlers) cleanup();
		handlers.length = 0;
	});

	it("delivers typed events to subscribers", () => {
		const received: NarraForkEvent[] = [];
		const handler = (e: NarraForkEvent) => received.push(e);
		// test utility cast
		eventBus.on("terminal:created", handler as any);
		// test utility cast
		handlers.push(() => eventBus.off("terminal:created", handler as any));

		eventBus.emit({ type: "terminal:created", terminalId: "t1", narratorId: "n1" });
		expect(received).toHaveLength(1);
		expect(received[0].type).toBe("terminal:created");
	});

	it("does not deliver events of other types", () => {
		const received: NarraForkEvent[] = [];
		const handler = (e: NarraForkEvent) => received.push(e);
		// test utility cast
		eventBus.on("terminal:exited", handler as any);
		// test utility cast
		handlers.push(() => eventBus.off("terminal:exited", handler as any));

		eventBus.emit({ type: "terminal:created", terminalId: "t1", narratorId: "n1" });
		expect(received).toHaveLength(0);
	});

	it("onAny receives all events", () => {
		const received: NarraForkEvent[] = [];
		const handler = (e: NarraForkEvent) => received.push(e);
		eventBus.onAny(handler);
		handlers.push(() => eventBus.offAny(handler));

		eventBus.emit({ type: "terminal:created", terminalId: "t1", narratorId: "n1" });
		eventBus.emit({ type: "narrator:status_changed", narratorId: "n1", status: "idle" });
		expect(received).toHaveLength(2);
	});

	const broadcast = (type: "messages_deleted" | "agent_inbox_changed" | "full_reload") =>
		eventBus.emit({
			type: "narrator:message_broadcast",
			narratorId: "n1",
			message:
				type === "messages_deleted"
					? { type, narratorId: "n1", deletedMessageIds: [] }
					: { type, narratorId: "n1" },
		});

	it("onBroadcast is called for the named message types only, until it unsubscribes", () => {
		const received: string[] = [];
		const unsubscribe = eventBus.onBroadcast(["messages_deleted", "full_reload"], ({ message }) => {
			received.push(message.type);
		});
		handlers.push(unsubscribe);
		broadcast("messages_deleted");
		broadcast("agent_inbox_changed");
		broadcast("full_reload");
		expect(received).toEqual(["messages_deleted", "full_reload"]);

		// The same handler subscribed again is its own subscription.
		const again: string[] = [];
		const handler = () => void again.push("called");
		const first = eventBus.onBroadcast(["full_reload"], handler);
		const second = eventBus.onBroadcast(["full_reload"], handler);
		handlers.push(first, second);
		first();
		first();
		broadcast("full_reload");
		expect(again).toEqual(["called"]);

		unsubscribe();
		broadcast("messages_deleted");
		expect(received).toHaveLength(3);
	});

	it("onAny with accepts is not called for other types, and asks once per type", () => {
		const received: string[] = [];
		const asked: string[] = [];
		const handler = (event: NarraForkEvent) => void received.push(event.type);
		eventBus.onAny(handler, (type) => {
			asked.push(type);
			return type.startsWith("terminal:");
		});
		handlers.push(() => eventBus.offAny(handler));
		for (let i = 0; i < 3; i++) {
			eventBus.emit({ type: "terminal:created", terminalId: "t1", narratorId: "n1" });
			broadcast("full_reload");
		}
		expect(received).toEqual(Array(3).fill("terminal:created"));
		expect(asked).toEqual(["terminal:created", "narrator:message_broadcast"]);

		// A listener added later is worked in for types already emitted.
		const late: string[] = [];
		const lateHandler = (event: NarraForkEvent) => void late.push(event.type);
		eventBus.onAny(lateHandler);
		handlers.push(() => eventBus.offAny(lateHandler));
		broadcast("full_reload");
		expect(late).toEqual(["narrator:message_broadcast"]);
		eventBus.offAny(handler);
		eventBus.emit({ type: "terminal:created", terminalId: "t2", narratorId: "n1" });
		expect(received).toHaveLength(3);
		expect(late).toHaveLength(2);
	});

	it("calls the listeners an emit started with, in order, whatever they add, remove or throw", async () => {
		const calls: string[] = [];
		const late = () => void calls.push("late");
		const removed = () => void calls.push("removed");
		const first = () => {
			calls.push("first");
			eventBus.off("terminal:created", removed);
			eventBus.on("terminal:created", late);
			throw new Error("listener failure is contained");
		};
		const rejects = async () => {
			calls.push("rejects");
			throw new Error("async listener failure is contained");
		};
		const any = () => void calls.push("any");
		eventBus.onAny(any, (type) => type === "terminal:created");
		for (const handler of [first, removed, rejects]) eventBus.on("terminal:created", handler);
		handlers.push(() => {
			eventBus.offAny(any);
			for (const handler of [first, removed, rejects, late, late])
				eventBus.off("terminal:created", handler);
		});
		eventBus.emit({ type: "terminal:created", terminalId: "t1", narratorId: "n1" });
		expect(calls).toEqual(["first", "removed", "rejects", "any"]);
		calls.length = 0;
		eventBus.emit({ type: "terminal:created", terminalId: "t2", narratorId: "n1" });
		expect(calls).toEqual(["first", "rejects", "late", "any"]);
		await Promise.resolve();
	});
});
