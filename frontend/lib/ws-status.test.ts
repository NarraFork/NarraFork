import { afterEach, expect, test } from "bun:test";
import {
	dismissWSOutage,
	getVisibleOutage,
	hasDisconnected,
	onWSStatusChange,
	reconnectDisconnected,
	removeWSStatus,
	resetWSStatusForTests,
	setWSStatus,
} from "./ws-status";

afterEach(() => resetWSStatusForTests());

const down = (label: string, reconnect?: () => void) => ({ label, connected: false, reconnect });
const up = (label: string) => ({ label, connected: true });

test("each stretch of lost connections is a new outage", () => {
	expect(getVisibleOutage()).toBe(0);
	setWSStatus("narrator", down("Narrator"));
	const first = getVisibleOutage();
	expect(first).toBeGreaterThan(0);

	// A second connection dropping during the same outage does not start a new one.
	setWSStatus("terminal", down("Terminal"));
	expect(getVisibleOutage()).toBe(first);

	setWSStatus("narrator", up("Narrator"));
	expect(getVisibleOutage()).toBe(first);
	removeWSStatus("terminal");
	expect(getVisibleOutage()).toBe(0);
	expect(hasDisconnected()).toBe(false);

	setWSStatus("narrator", down("Narrator"));
	expect(getVisibleOutage()).toBeGreaterThan(first);
});

test("dismissing hides the banner until the next outage", () => {
	let changes = 0;
	const unsubscribe = onWSStatusChange(() => changes++);
	try {
		setWSStatus("narrator", down("Narrator"));
		dismissWSOutage();
		expect(getVisibleOutage()).toBe(0);
		expect(changes).toBe(2);

		// Updates within the dismissed outage keep it hidden.
		setWSStatus("narrator", down("Narrator"));
		setWSStatus("terminal", down("Terminal"));
		expect(getVisibleOutage()).toBe(0);

		setWSStatus("narrator", up("Narrator"));
		setWSStatus("terminal", up("Terminal"));
		setWSStatus("terminal", down("Terminal"));
		expect(getVisibleOutage()).toBeGreaterThan(0);
	} finally {
		unsubscribe();
	}
});

test("dismissing with nothing lost does nothing", () => {
	setWSStatus("narrator", up("Narrator"));
	dismissWSOutage();
	setWSStatus("narrator", down("Narrator"));
	expect(getVisibleOutage()).toBeGreaterThan(0);
});

test("reconnect asks only the lost connections", () => {
	const asked: string[] = [];
	setWSStatus(
		"narrator",
		down("Narrator", () => asked.push("narrator")),
	);
	setWSStatus("terminal", { ...up("Terminal"), reconnect: () => asked.push("terminal") });
	setWSStatus("other", down("Other"));
	reconnectDisconnected();
	expect(asked).toEqual(["narrator"]);
});
