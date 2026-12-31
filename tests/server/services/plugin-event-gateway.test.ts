import { afterEach, describe, expect, it } from "bun:test";
import { eventBus, type NarraForkEvent } from "../../../server/lib/event-bus";
import {
	defaultPluginEventMapper,
	isPublicInternalEvent,
	type PluginCapabilityBroker,
	type PluginEventBus,
	PluginEventGateway,
	type PublicEventMapping,
} from "../../../server/services/plugin-event-gateway";

class FakeEventBus implements PluginEventBus {
	private readonly listeners = new Set<(event: NarraForkEvent) => void>();

	onAny(listener: (event: NarraForkEvent) => void): void {
		this.listeners.add(listener);
	}

	offAny(listener: (event: NarraForkEvent) => void): void {
		this.listeners.delete(listener);
	}

	emit(event: NarraForkEvent): void {
		for (const listener of this.listeners) listener(event);
	}
}

function sleep(ms = 10): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function eventually(predicate: () => boolean, timeoutMs = 500): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate() && Date.now() < deadline) await sleep(2);
	if (!predicate()) throw new Error("condition did not become true");
}

function allowAllBroker(overrides: Partial<PluginCapabilityBroker> = {}): PluginCapabilityBroker {
	return {
		authorize: () => true,
		isRuntimeActive: () => true,
		...overrides,
	};
}

function mappingFor(
	topic: PublicEventMapping["topic"],
	data: Record<string, unknown>,
): PublicEventMapping {
	return {
		topic,
		eventClass: topic.endsWith("attention") ? "attention" : "lifecycle",
		data: data as PublicEventMapping["data"],
		redaction: "user_scoped",
	};
}

afterEach(async () => {
	await sleep(2);
});

describe("PluginEventGateway", () => {
	it("validates topic/filter and rejects a widened scope before authorization", async () => {
		const bus = new FakeEventBus();
		const authorizeCalls: string[] = [];
		const gateway = new PluginEventGateway({
			eventBus: bus,
			capabilityBroker: {
				authorize: ({ topic }) => {
					authorizeCalls.push(topic);
					return true;
				},
			},
		});
		try {
			await expect(
				gateway.subscribe({
					pluginId: "plugin.test",
					topics: ["narrafork.narrator.lifecycle", "narrafork.narrator.attention"],
					filter: { topic: ["narrafork.narrator.lifecycle"] },
					invocationScope: { projectId: "project-1" },
					scope: { projectId: "project-2" },
				}),
			).rejects.toThrow("PERMISSION_DENIED");
			expect(authorizeCalls).toHaveLength(0);

			await expect(
				gateway.subscribe({
					pluginId: "plugin.test",
					topics: ["narrafork.narrator.lifecycle"],
					invocationScope: { narratorId: "narrator-1" },
					scope: { projectId: "project-1" },
				}),
			).rejects.toThrow("PERMISSION_DENIED");

			await expect(
				gateway.subscribe({
					pluginId: "plugin.test",
					topics: ["narrafork.narrator.lifecycle"],
					filter: { topic: ["narrafork.unknown.changed"] as never },
				}),
			).rejects.toThrow("INVALID_SUBSCRIPTION");

			// Chapter topics and the chapter filter were removed with chapters.
			await expect(
				gateway.subscribe({
					pluginId: "plugin.test",
					topics: ["narrafork.chapter.created"] as never,
				}),
			).rejects.toThrow("INVALID_SUBSCRIPTION");
			await expect(
				gateway.subscribe({
					pluginId: "plugin.test",
					topics: ["narrafork.narrator.lifecycle"],
					filter: { chapterIds: ["chapter-1"] } as never,
				}),
			).rejects.toThrow("INVALID_SUBSCRIPTION");
		} finally {
			gateway.close();
		}
	});

	it("delivers only events matching the authorized structured filter", async () => {
		const bus = new FakeEventBus();
		const received: string[] = [];
		const gateway = new PluginEventGateway({ eventBus: bus, capabilityBroker: allowAllBroker() });
		try {
			await gateway.subscribe({
				pluginId: "plugin.test",
				topics: ["narrafork.narrator.lifecycle"],
				filter: { narratorIds: ["narrator-1"] },
				onEvent: (event) => {
					received.push(String(event.data.narratorId));
				},
			});
			bus.emit({ type: "narrator:status_changed", narratorId: "narrator-1", status: "working" });
			bus.emit({ type: "narrator:status_changed", narratorId: "narrator-2", status: "working" });
			await eventually(() => received.length === 1);
			expect(received).toEqual(["narrator-1"]);
		} finally {
			gateway.close();
		}
	});

	it("maps and redacts narrator events without contentJson, tool payloads, or secrets", async () => {
		const bus = new FakeEventBus();
		const received: unknown[] = [];
		const gateway = new PluginEventGateway({ eventBus: bus, capabilityBroker: allowAllBroker() });
		try {
			await gateway.subscribe({
				pluginId: "plugin.test",
				topics: ["narrafork.narrator.lifecycle"],
				onEvent: (event) => {
					received.push(event);
				},
			});
			bus.emit({
				type: "narrator:error",
				narratorId: "narrator-1",
				error: "JWT_SECRET=do-not-leak",
			});
			await eventually(() => received.length === 1);
			const serialized = JSON.stringify(received[0]);
			expect(serialized).not.toContain("JWT_SECRET");
			expect(serialized).not.toContain("contentJson");
			expect(serialized).not.toContain("private-request");
			expect((received[0] as { data: { status: string } }).data.status).toBe("error");
		} finally {
			gateway.close();
		}
	});

	it("sanitizes sensitive custom mapper data and drops unknown internal events with bounded diagnostics", async () => {
		const bus = new FakeEventBus();
		const received: unknown[] = [];
		const gateway = new PluginEventGateway({
			eventBus: bus,
			capabilityBroker: allowAllBroker(),
			mapper: (event, context) => {
				if (event.type !== "narrator:message") return undefined;
				return {
					...mappingFor("narrafork.narrator.message.changed", {
						contentJson: [{ type: "text", text: "private" }],
						toolInput: { secret: "private" },
						publicValue: "ok",
					}),
					eventId: context.eventId,
				};
			},
		});
		try {
			await gateway.subscribe({
				pluginId: "plugin.test",
				topics: ["narrafork.narrator.message.changed"],
				onEvent: (event) => {
					received.push(event);
				},
			});
			bus.emit({ type: "narrator:status_changed", narratorId: "narrator-1", status: "idle" });
			bus.emit({ type: "narrator:message", narratorId: "narrator-1", role: "assistant" });
			await eventually(() => received.length === 1);
			expect(JSON.stringify(received[0])).not.toContain("contentJson");
			expect(JSON.stringify(received[0])).not.toContain("toolInput");
			expect((received[0] as { data: { publicValue: string } }).data.publicValue).toBe("ok");
			expect(gateway.listDiagnostics().some((item) => item.code === "UNKNOWN_INTERNAL_EVENT")).toBe(
				true,
			);
		} finally {
			gateway.close();
		}
	});

	it("supports cancellation and stops delivery after unsubscribe", async () => {
		const bus = new FakeEventBus();
		const received: string[] = [];
		const gateway = new PluginEventGateway({ eventBus: bus, capabilityBroker: allowAllBroker() });
		try {
			const subscription = await gateway.subscribe({
				pluginId: "plugin.test",
				topics: ["narrafork.narrator.lifecycle"],
				onEvent: (event) => {
					received.push(String(event.data.narratorId));
				},
			});
			expect(gateway.unsubscribe(subscription.subscriptionId)).toBe(true);
			bus.emit({ type: "narrator:status_changed", narratorId: "narrator-1", status: "working" });
			await sleep(20);
			expect(received).toEqual([]);
			expect(gateway.poll(subscription.subscriptionId)).toEqual([]);
		} finally {
			gateway.close();
		}
	});

	it("leaves broadcasts alone and serves plugins that come and go while events flow", async () => {
		const gateway = new PluginEventGateway({ capabilityBroker: allowAllBroker() });
		const received: Record<string, string[]> = { early: [], late: [] };
		const subscribe = (name: "early" | "late") =>
			gateway.subscribe({
				pluginId: `plugin.${name}`,
				topics: ["narrafork.narrator.message.changed"],
				delivery: { maxRatePerSecond: 1000 },
				onEvent: (event) => void received[name].push(String(event.data.narratorId)),
			});
		const originalQueueMicrotask = globalThis.queueMicrotask;
		let queued = 0;
		const emit = async (step: number) => {
			globalThis.queueMicrotask = (callback) => {
				queued++;
				originalQueueMicrotask(callback);
			};
			try {
				const before = queued;
				for (let i = 0; i < 20; i++)
					eventBus.emit({
						type: "narrator:message_broadcast",
						narratorId: "n",
						message: { type: "agent_inbox_changed", narratorId: "n" },
					});
				expect(queued).toBe(before);
				eventBus.emit({ type: "narrator:message", narratorId: `event-${step}`, role: "user" });
			} finally {
				globalThis.queueMicrotask = originalQueueMicrotask;
			}
			await sleep(20);
		};
		try {
			await emit(0); // Nobody subscribed yet.
			const early = await subscribe("early");
			await emit(1);
			await subscribe("late");
			await emit(2);
			gateway.unsubscribe(early.subscriptionId);
			await emit(3);
			expect(received).toEqual({ early: ["event-1", "event-2"], late: ["event-2", "event-3"] });
			expect(gateway.listDiagnostics()).toEqual([]);
		} finally {
			gateway.close();
		}
		eventBus.emit({ type: "narrator:message", narratorId: "closed", role: "user" });
		await sleep(20);
		expect(received.late).toEqual(["event-2", "event-3"]);
	});

	it("listens to exactly the events the built-in mapper gives plugins", () => {
		const context = { eventId: "evt_1", occurredAt: "2026-01-01T00:00:00.000Z" };
		const mapped = (type: string) =>
			defaultPluginEventMapper(
				{ type, narratorId: "n", pluginId: "plugin.test" } as unknown as NarraForkEvent,
				context,
			) !== undefined;
		for (const type of [
			"narrator:status_changed",
			"narrator:attention",
			"narrator:attention_resolved",
			"narrator:permission_request",
			"narrator:message",
			"narrator:tool_changed",
			"narrator:error",
			"narrator:warning",
			"narrator:title_updated",
			"narrator:forked",
			"spec:changed",
			"outline:session_tasks_changed",
			"plugin:contributions_changed",
		])
			expect([type, isPublicInternalEvent(type), mapped(type)]).toEqual([type, true, true]);
		for (const type of ["narrator:message_broadcast", "narrator:ws_broadcast", "auth:changed"])
			expect([type, isPublicInternalEvent(type), mapped(type)]).toEqual([type, false, false]);
	});

	it("emits overflow and resync_required while keeping eventBus.emit synchronous", async () => {
		const bus = new FakeEventBus();
		const gateway = new PluginEventGateway({
			eventBus: bus,
			capabilityBroker: allowAllBroker(),
			defaultQueueEvents: 1,
			defaultRatePerSecond: 0.1,
		});
		try {
			const subscription = await gateway.subscribe({
				pluginId: "plugin.test",
				topics: ["narrafork.narrator.lifecycle"],
			});
			const started = performance.now();
			bus.emit({ type: "narrator:status_changed", narratorId: "narrator-1", status: "working" });
			bus.emit({ type: "narrator:status_changed", narratorId: "narrator-2", status: "working" });
			expect(performance.now() - started).toBeLessThan(20);
			await sleep(25);
			const events = gateway.poll(subscription.subscriptionId, 10);
			expect(events.map((event) => event.topic)).toContain("narrafork.events.overflow");
			expect(events.map((event) => event.topic)).toContain("narrafork.events.resync_required");
			expect(gateway.listDiagnostics().some((item) => item.code === "QUEUE_OVERFLOW")).toBe(true);
		} finally {
			gateway.close();
		}
	});

	it("throttles callback delivery to the negotiated rate", async () => {
		const bus = new FakeEventBus();
		const received: number[] = [];
		const gateway = new PluginEventGateway({ eventBus: bus, capabilityBroker: allowAllBroker() });
		try {
			await gateway.subscribe({
				pluginId: "plugin.test",
				topics: ["narrafork.narrator.attention"],
				delivery: { maxRatePerSecond: 10 },
				onEvent: (event) => {
					received.push(Number(event.data.sequence));
				},
			});
			for (let sequence = 1; sequence <= 3; sequence++) {
				bus.emit({
					type: "narrator:attention",
					narratorId: "narrator-1",
					reason: "done",
					detail: `sequence-${sequence}`,
				});
			}
			await sleep(25);
			expect(received.length).toBe(1);
			await eventually(() => received.length >= 2, 300);
		} finally {
			gateway.close();
		}
	});

	it("enforces the global subscription budget across plugins", async () => {
		const bus = new FakeEventBus();
		const gateway = new PluginEventGateway({
			eventBus: bus,
			capabilityBroker: allowAllBroker(),
			maxSubscriptions: 1,
		});
		try {
			await gateway.subscribe({
				pluginId: "plugin.first",
				topics: ["narrafork.narrator.lifecycle"],
			});
			let error: unknown;
			try {
				await gateway.subscribe({
					pluginId: "plugin.second",
					topics: ["narrafork.narrator.lifecycle"],
				});
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(Error);
			expect(error).toMatchObject({ message: "SUBSCRIPTION_QUOTA_EXCEEDED" });
			expect(gateway.getDiagnostics().at(-1)).toMatchObject({
				code: "QUOTA_EXCEEDED",
				pluginId: "plugin.second",
				count: 1,
			});
		} finally {
			gateway.close();
		}
	});

	it("re-authorizes each delivery, records audit summaries, and revokes on plugin disable", async () => {
		const bus = new FakeEventBus();
		let allowed = true;
		const audits: string[] = [];
		const gateway = new PluginEventGateway({
			eventBus: bus,
			capabilityBroker: {
				authorize: () => allowed,
				audit: (summary) => {
					audits.push(`${summary.methodId}:${summary.outcome}`);
				},
			},
		});
		try {
			const subscription = await gateway.subscribe({
				pluginId: "plugin.test",
				runtimeId: "runtime-1",
				generation: 3,
				topics: ["narrafork.narrator.lifecycle"],
			});
			allowed = false;
			bus.emit({ type: "narrator:status_changed", narratorId: "narrator-1", status: "working" });
			await sleep(20);
			expect(gateway.poll(subscription.subscriptionId)).toEqual([]);
			allowed = true;
			const second = await gateway.subscribe({
				pluginId: "plugin.test",
				topics: ["narrafork.narrator.lifecycle"],
			});
			bus.emit({ type: "narrator:status_changed", narratorId: "narrator-2", status: "working" });
			await sleep(20);
			expect(gateway.disablePlugin("plugin.test")).toBe(2);
			expect(gateway.poll(second.subscriptionId)).toEqual([]);
			expect(audits).toContain("events.subscribe:succeeded");
			expect(audits).toContain("events.unsubscribe:succeeded");
			expect(audits).not.toContain("events.deliver:succeeded");
		} finally {
			gateway.close();
		}
	});
});
