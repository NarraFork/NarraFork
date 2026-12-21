import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { confirmAuthUser, getAuthSnapshot, setToken } from "@frontend/lib/api/client";
import { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import type { GenUiRequestDetail, GenUiRequestSubmission } from "@shared/gen-ui-request";
import { act, type ComponentProps } from "react";
import type { GenUiRequestCardProps } from "./GenUiRequestCard";
import type { InlineRender } from "./InlineRender";
import { readRequestAnswer } from "./request-client";
import { setupGenUiDom } from "./test-dom";

let frame: ComponentProps<typeof InlineRender>;
mock.module("./InlineRender", () => ({
	InlineRender(props: typeof frame) {
		frame = props;
		return <div data-frame>{props.source}</div>;
	},
}));
const { GenUiRequestCard } = await import("./GenUiRequestCard");
const { GenUICard } = await import("./GenUICard");
const target = {
	narratorId: "n1",
	requestId: "request/1",
	toolCallId: "row-1",
	toolUseId: "use-1",
};
const detail: GenUiRequestDetail = {
	...target,
	revision: 3,
	assignmentVersion: 5,
	status: "open",
	title: "Review",
	context: "private context",
	source: '<TextInput bind="name" /><Button onClick={submit()}>Done</Button>',
	answerMessageId: null,
	submissionId: null,
	decidedAt: null,
};
const gesture = { value: "untrusted", message: "", fields: { name: "Ada" } };
const requests: { url: string; signal: AbortSignal; token: string | null }[] = [];
const answers: GenUiRequestSubmission[] = [];
const events: (boolean | "answered" | "dismissed" | "conflict")[] = [];
let root: ReturnType<typeof setupGenUiDom>;
let read: () => Response | Promise<Response>;
let post: (answer: GenUiRequestSubmission) => Response | Promise<Response>;
function receipt(answer: GenUiRequestSubmission) {
	return {
		ok: true,
		requestId: target.requestId,
		status: answer.status === "closed" ? "dismissed" : "answered",
		submissionId: answer.submissionId,
		answerMessageId: "answer-1",
	};
}
function resolved(answer: GenUiRequestSubmission) {
	return { ...detail, ...receipt(answer), source: undefined, decidedAt: new Date().toISOString() };
}

beforeEach(() => {
	requests.length = answers.length = events.length = 0;
	read = () => Response.json(detail);
	post = (answer) => Response.json(receipt(answer));
	root = setupGenUiDom("private-token", (url, init) => {
		requests.push({
			url,
			signal: init.signal as AbortSignal,
			token: new Headers(init.headers).get("Authorization"),
		});
		if (init.method !== "POST") return read();
		const answer: GenUiRequestSubmission = JSON.parse(String(init.body));
		answers.push(answer);
		return post(answer);
	});
});

afterEach(() => root.dispose());

async function mount(props?: Partial<GenUiRequestCardProps>) {
	await act(async () =>
		root.render(
			<GenUiRequestCard
				{...target}
				onBusyChange={(busy) => events.push(busy)}
				onDecided={(status) => events.push(status)}
				{...props}
			/>,
		),
	);
}
const submit = async () => act(async () => frame.onRequestSubmit?.(gesture));
const invalidate = async () =>
	act(async () => {
		narratorWSManager.dispatchLocalFrame({ type: "human_attention_changed" });
	});

test("public or incomplete request rows cannot fall through to an interactive markup card", async () => {
	for (const unavailable of [
		{ publicSummary: true },
		{ toolCallId: undefined },
		{ narratorId: undefined },
		{ request: { requestId: "request/1", toolUseId: "" } },
	]) {
		await act(async () =>
			root.render(
				<GenUICard
					narratorId="n1"
					toolCallId="row-1"
					request={target}
					file={null}
					height={400}
					inline={{ source: "private markup", live: false }}
					{...unavailable}
				/>,
			),
		);
		expect(document.querySelector("[data-frame], [data-preview-window]")).toBeNull();
		expect(requests).toEqual([]);
	}
});

test("a canvas decision links to the original resource without duplicating a form or skipping", async () => {
	const canvas = { narratorId: "designer", toolCallId: "canvas-call", toolUseId: "canvas-use" };
	read = () => Response.json({ ...detail, source: undefined, canvas });
	await mount();
	expect(document.querySelector("[data-handle-canvas]")).not.toBeNull();
	expect(document.body.textContent).toContain(detail.title);
	expect(
		document.querySelector("[data-frame], [data-preview-window], [data-request-actions]"),
	).toBeNull();
	read = () => Response.json({ ...detail, status: "withdrawn", source: undefined });
	await invalidate();
	expect(document.querySelector("[data-handle-canvas]")).toBeNull();
	expect(answers).toEqual([]);
});

test("only a matching protected, open detail can mount a built-in request", async () => {
	for (const invalid of [
		{ toolCallId: "other" },
		{ narratorId: "other" },
		{ toolUseId: "other" },
		{ requestId: "other" },
		{ revision: 0 },
		{ assignmentVersion: -1 },
		{ source: undefined },
		{ source: "a".repeat(12001) },
		{ status: "bad" },
		{ status: "withdrawn" },
		{ answerMessageId: "already answered" },
	]) {
		read = () => Response.json({ ...detail, ...invalid });
		await mount();
		expect(document.querySelector("[data-frame], [data-request-skip]")).toBeNull();
		expect(document.body.textContent).not.toContain(detail.context);
		await act(async () => root.render(null));
	}
	read = () => Response.json(detail);
	await mount({ toolUseId: undefined });
	expect(frame).toMatchObject({
		source: detail.source,
		runtime: "builtin",
		live: false,
		toolCallId: "row-1",
	});
	expect(frame.formToolUseId).toBeUndefined();
	expect(
		requests.every(
			(r) =>
				r.url === "/api/narrators/n1/gen-ui/requests/request%2F1" &&
				r.token === "Bearer private-token",
		),
	).toBe(true);
	expect(events).toEqual([]);
});

test("malformed acknowledgements stay retryable; an edited answer has its own submission id", async () => {
	await mount();
	const key = frame.stateKey;
	for (const invalid of [
		{ ok: "true" },
		{ ok: false },
		{ requestId: "elsewhere" },
		{ revision: 4 },
		{ assignmentVersion: 6 },
		{ submissionId: "other" },
		{ status: "dismissed" },
		{ answerMessageId: " " },
		{ answerMessageId: undefined },
	]) {
		post = (answer) => Response.json({ ...receipt(answer), ...invalid });
		await submit();
		expect(frame.stateKey).toBe(key);
		expect(document.querySelector("[role=alert]")?.textContent).toBe("genUi.formFailed");
		expect(events.slice(-2)).toEqual([true, false]);
	}
	expect(new Set(answers.map((answer) => answer.submissionId)).size).toBe(1);
	await act(async () => frame.onRequestSubmit?.({ ...gesture, fields: { name: "Bob" } }));
	expect(answers.at(-1)?.submissionId).not.toBe(answers[0].submissionId);
	post = (answer) => Response.json(receipt(answer));
	await submit();
	expect(answers.at(-1)).toEqual(answers[0]);
	expect(events.slice(-3)).toEqual([true, "answered", false]);
	expect(events.filter((e) => e === "answered")).toHaveLength(1);
	expect(document.querySelector("[data-frame]")).toBeNull();
});

test("a field validation error preserves the frame without retrying; a stale GET removes it", async () => {
	await mount();
	const key = frame.stateKey;
	post = () => new Response(null, { status: 400 });
	await submit();
	expect(requests).toHaveLength(2);
	expect(document.querySelector("[role=alert]")?.textContent).toBe("genUi.request.invalid");
	expect(frame.stateKey).toBe(key);
	read = () => new Response(null, { status: 409 });
	await invalidate();
	expect(document.querySelector("[data-frame]")).toBeNull();
	expect(document.querySelector("[role=alert]")?.textContent).toBe("genUi.request.loadFailed");
	expect(events).toEqual([true, false]);
});

test("the question and visibility notice precede the form; dismissing is a secondary action", async () => {
	const title = "Choose a release owner for both of the following projects";
	read = () => Response.json({ ...detail, title });
	await mount({ height: 400 });
	expect(document.querySelector("h3")?.textContent).toBe(title);
	expect(document.body.textContent).toContain("genUi.request.visible");
	expect(document.querySelector("[data-request-skip]")).toBeNull();
	await act(async () =>
		document.querySelector<HTMLButtonElement>("[data-request-actions]")?.click(),
	);
	await act(async () => document.querySelector<HTMLButtonElement>("[data-request-skip]")?.click());
	expect(answers).toEqual([
		{ status: "closed", revision: 3, assignmentVersion: 5, submissionId: expect.any(String) },
	]);
	expect(events).toEqual([true, "dismissed", false]);
	expect(document.querySelector("[role=status]")?.textContent).toBe("genUi.request.dismissed");
});

test("a conflicting read after a lost POST keeps the lock until one extra GET confirms the receipt", async () => {
	const gate = Promise.withResolvers<Response>();
	const retry = Promise.withResolvers<Response>();
	post = () => gate.promise;
	await mount();
	await submit();
	await invalidate();
	expect(requests).toHaveLength(2);
	let reads = 0;
	read = () => (++reads === 1 ? new Response(null, { status: 409 }) : retry.promise);
	await act(async () => gate.resolve(new Response(null, { status: 503 })));
	await submit();
	expect(events).toEqual([true]);
	expect(document.querySelector("[aria-busy=true] [data-frame]")).not.toBeNull();
	expect(document.querySelector<HTMLButtonElement>("[data-request-actions]")?.disabled).toBe(true);
	await mount({ pendingOnly: true });
	expect(document.body.textContent).not.toContain(detail.context);
	expect(document.querySelector("[data-frame]")).toBeNull();
	await act(async () => retry.resolve(Response.json(resolved(answers[0]))));
	expect(answers).toHaveLength(1);
	expect(reads).toBe(2);
	expect(events).toEqual([true, "answered", false]);
});

test("two conflicting reads stop recovery without forgetting the attempt", async () => {
	await mount();
	post = () => new Response(null, { status: 503 });
	read = () => new Response(null, { status: 409 });
	await submit();
	expect(requests).toHaveLength(4);
	expect(events).toEqual([true, false]);
	expect(document.querySelector("[role=alert]")?.textContent).toBe("genUi.formFailed");
	read = () => Response.json(resolved(answers[0]));
	await invalidate();
	expect(events).toEqual([true, false, "answered"]);
	expect(answers).toHaveLength(1);
});

test.each([401, 403, 404, 410])(
	"access failure %i immediately removes the frame without a retry",
	async (status) => {
		await mount();
		post = () => new Response(null, { status: 503 });
		read = () => new Response(null, { status });
		await submit();
		expect(requests).toHaveLength(3);
		expect(document.querySelector("[data-frame]")).toBeNull();
		expect(document.body.textContent).not.toContain(detail.context);
		expect(events).toEqual([true, false]);
	},
);

test("a stale version, a competing answer and a withdrawn form never advance the inbox", async () => {
	for (const different of [
		{ revision: 7 },
		{ assignmentVersion: 9 },
		{ submissionId: "other" },
		{ status: "withdrawn" },
		{ status: "dismissed" },
		{ answerMessageId: null },
		{ decidedAt: null },
	]) {
		read = () => Response.json(detail);
		await mount();
		post = () => new Response(null, { status: 409 });
		read = () =>
			Response.json({ ...resolved(answers.at(-1) as GenUiRequestSubmission), ...different });
		await submit();
		expect(document.querySelector("[data-frame]")).toBeNull();
		expect(events.every((event) => typeof event === "boolean")).toBe(true);
		if ("submissionId" in different) {
			expect(document.querySelector("[role=status]")?.textContent).toBe(
				"genUi.request.answeredElsewhere",
			);
			await invalidate();
			expect(document.querySelector("[role=status]")?.textContent).toBe(
				"genUi.request.answeredElsewhere",
			);
			expect(events).not.toContain("answered");
		}
		await act(async () => root.render(null));
	}
});

test("a hidden inbox card reports a competing receipt before unlocking, never as saved", async () => {
	const gate = Promise.withResolvers<Response>();
	const props = { onAnsweredElsewhere: () => events.push("conflict") };
	await mount(props);
	post = () => gate.promise;
	await submit();
	await mount({ ...props, pendingOnly: true });
	read = () => Response.json({ ...resolved(answers[0]), submissionId: "other" });
	await act(async () => gate.resolve(new Response(null, { status: 409 })));
	await invalidate();
	expect(events).toEqual([true, "conflict", false]);
	expect(document.body.textContent).not.toContain(detail.context);
});

test("switching requests and credentials detaches pending gestures and late receipts immediately", async () => {
	const gate = Promise.withResolvers<Response>();
	post = () => gate.promise;
	await mount();
	const old = frame;
	await submit();
	read = () => Response.json({ ...detail, requestId: "new" });
	await mount({ requestId: "new" });
	expect(requests[1].signal.aborted).toBe(true);
	expect(frame.stateKey).not.toBe(old.stateKey);
	await act(async () => {
		old.onRequestSubmit?.(gesture);
		gate.resolve(Response.json(receipt(answers[0])));
	});
	expect(events).toEqual([true, false]);
	expect(answers).toHaveLength(1);
	const later = Promise.withResolvers<Response>();
	post = () => later.promise;
	await submit();
	await act(async () => confirmAuthUser(setToken("another-token"), "other"));
	expect(requests.at(-1)?.signal.aborted).toBe(true);
	expect(document.querySelector("[data-frame]")).toBeNull();
	await act(async () => later.resolve(Response.json({ ...receipt(answers[1]), requestId: "new" })));
	expect(getAuthSnapshot().userId).toBe("other");
	expect(events).toEqual([true, false, true, false]);
	expect(requests).toHaveLength(4);
});

test("a rewind reopens an answered card on a new assignment without replaying the decision", async () => {
	const statuses: string[] = [];
	await mount({ onStatusChange: (status) => statuses.push(status) });
	const first = frame;
	await submit();
	expect(events).toEqual([true, "answered", false]);
	read = () => Response.json(resolved(answers[0]));
	await invalidate();
	expect(events).toEqual([true, "answered", false]);
	expect(document.querySelector("[data-frame]")).toBeNull();
	read = () => Response.json({ ...detail, assignmentVersion: 6 });
	await invalidate();
	expect(document.querySelector("[data-frame]")).not.toBeNull();
	expect(frame.stateKey).not.toBe(first.stateKey);
	expect(document.querySelector("[role=alert]")).toBeNull();
	await submit();
	expect(statuses).toEqual(["open", "answered", "open", "answered"]);
	expect(answers[1].assignmentVersion).toBe(6);
	expect(answers[1].submissionId).not.toBe(answers[0].submissionId);
});

test("an inaccessible form uses compact receipt space until an authorized retry reopens it", async () => {
	const statuses: string[] = [];
	read = () => new Response(null, { status: 403 });
	await mount({ onStatusChange: (status) => statuses.push(status) });
	expect(statuses).toEqual(["unavailable"]);
	read = () => Response.json(detail);
	await invalidate();
	expect(statuses).toEqual(["unavailable", "open"]);
	expect(document.querySelector("[data-frame]")).not.toBeNull();
	expect(events).toEqual([]);
});
test("focus rechecks the assignment and a permission revocation tears down the frame", async () => {
	await mount();
	const first = frame;
	read = () => Response.json({ ...detail, assignmentVersion: 6 });
	await act(async () => {
		window.dispatchEvent(new window.Event("focus"));
	});
	expect(frame.stateKey).not.toBe(first.stateKey);
	read = () => new Response(null, { status: 403 });
	await invalidate();
	expect(document.querySelector("[data-frame]")).toBeNull();
	expect(document.body.textContent).not.toContain(detail.context);
	expect(events).toEqual([]);
});

test("durable values are never silently coerced or clipped to fit", () => {
	for (const fields of [
		{},
		[],
		{ nested: {} },
		{ nested: [[1]] },
		{ number: NaN },
		{ long: "x".repeat(2001) },
		{ multi: Array(201).fill(0) },
		{ multi: Array(3).fill("中".repeat(2000)) },
		Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`a${i}`, true])),
		{ constructor: 1 },
		{ __nf0: "bad" },
		{ "not valid": 1 },
	])
		expect(readRequestAnswer({ ...gesture, fields })).toBeNull();
	const fields = { text: "ok", count: 1, selected: [true, null, "choice"] };
	expect(readRequestAnswer({ ...gesture, fields })).toEqual({
		status: "submitted",
		fields,
		message: "",
	});
});
