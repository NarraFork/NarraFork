import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { confirmAuthUser, getAuthSnapshot, setToken } from "@frontend/lib/api/client";
import { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import type { GenUiRequestDetail, GenUiRequestSubmission } from "@shared/gen-ui-request";
import { act, type ComponentProps } from "react";
import { NarratorPanelVisibilityProvider } from "../narrator/narrator-panel-visibility";
import { SessionAttentionContext } from "../narrator/question/session-attention-context";
import type { GenUiRequestCardProps } from "./GenUiRequestCard";
import type { InlineRender } from "./InlineRender";
import { readRequestAnswer } from "./request-client";
import { hasRequestDraft, readUiState, writeUiState } from "./shared-state";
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
	expect(document.querySelector("[role=alert]")?.textContent).toBe("questionResultUnknown");
	expect(document.querySelector("[data-frame], [data-request-actions]")).toBeNull();
	await submit(); // even a queued callback from the old frame must not resend
	expect(answers).toHaveLength(1);
	read = () => Response.json(resolved(answers[0]));
	const verify = document.querySelector("button");
	expect(verify?.textContent).toBe("questionCheckResult");
	await act(async () => verify?.click());
	expect(requests).toHaveLength(5);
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
	const props = { assignmentVersion: 5, onAnsweredElsewhere: () => events.push("conflict") };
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
	// Closing or switching a view must detach its callbacks, not cancel a deliberate answer.
	expect(requests[1].signal.aborted).toBe(false);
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

test("all mounted views share errors, a synchronous lock and a single receipt across recycling", async () => {
	const gate = Promise.withResolvers<Response>();
	post = () => gate.promise;
	await mount();
	const row = frame;
	const key = row.stateKey as string;
	writeUiState(key, gesture.fields, null);
	const views = (count: number) =>
		act(async () =>
			root.render(
				Array.from({ length: count }, (_, index) => (
					<GenUiRequestCard key={index} {...target} standalone={index === 2} />
				)),
			),
		);
	await views(4);
	const panel = frame;
	expect(panel.stateKey).toBe(key);
	expect(document.querySelectorAll("[data-frame]")).toHaveLength(4);
	await act(async () => panel.onRequestSubmit?.({ ...gesture, fields: {} }));
	expect(document.querySelectorAll("[role=alert]")).toHaveLength(4);
	await act(async () => {
		panel.onRequestSubmit?.(gesture);
		panel.onRequestSubmit?.({ ...gesture, fields: { name: "second click" } });
	});
	expect(document.querySelectorAll("[aria-busy=true] [data-frame]")).toHaveLength(4);
	await views(0);
	await mount();
	expect(document.querySelector("[aria-busy=true] [data-frame]")).not.toBeNull();
	await submit();
	expect(answers).toHaveLength(1);
	expect(answers[0]).toMatchObject({ fields: gesture.fields, assignmentVersion: 5 });
	await act(async () => gate.resolve(Response.json(receipt(answers[0]))));
	expect(events).toEqual([true, "answered", false]);
	expect(readUiState(key)).toBeUndefined();
	expect(document.querySelector("[data-frame], details")).toBeNull();
});

test("detached or hidden views cannot submit through an active sibling", async () => {
	const render = (show: boolean, hidden: boolean) =>
		act(async () =>
			root.render(
				<>
					<GenUiRequestCard {...target} />
					{show && <GenUiRequestCard {...target} pendingOnly={hidden} />}
				</>,
			),
		);
	await render(true, false);
	const inbox = frame;
	await render(true, true);
	await act(async () => inbox.onRequestSubmit?.(gesture));
	await render(false, false);
	await act(async () => inbox.onRequestSubmit?.(gesture));
	expect(answers).toHaveLength(0);
	expect(requests).toHaveLength(1);
	await submit();
	expect(answers).toHaveLength(1);
});

test("draft visibility follows the actual login, row, protected revision and assignment", async () => {
	await mount();
	const key = frame.stateKey as string;
	writeUiState(key, gesture.fields, null);
	expect(hasRequestDraft(target)).toBe(true);
	expect(hasRequestDraft(detail)).toBe(true);
	for (const mismatch of [
		{ narratorId: "n2" },
		{ toolUseId: "other" },
		{ toolUseId: undefined },
		{ toolCallId: "other" },
		{ requestId: "other" },
		{ assignmentVersion: 50 },
	])
		expect(hasRequestDraft({ ...target, ...mismatch })).toBe(false);
	await act(async () => root.render(null));
	await mount();
	expect(frame.stateKey).toBe(key);
	expect(readUiState(key)).toEqual(gesture.fields);
	read = () => Response.json({ ...detail, revision: 4 });
	await invalidate();
	expect(frame.stateKey).not.toBe(key);
	expect(readUiState(key)).toBeUndefined();
	expect(hasRequestDraft(target)).toBe(false);
	const newKey = frame.stateKey as string;
	writeUiState(newKey, gesture.fields, null);
	await act(async () => confirmAuthUser(setToken("fresh-login"), "reader"));
	expect(hasRequestDraft(target)).toBe(false);
	expect(readUiState(newKey)).toBeUndefined();
	expect(document.querySelector("[data-frame]")).toBeNull();
});

test("background panels do not fetch or retain a private editor; showing them rechecks the draft", async () => {
	const show = (visible: boolean) =>
		act(async () =>
			root.render(
				<NarratorPanelVisibilityProvider value={visible}>
					<GenUiRequestCard {...target} />
				</NarratorPanelVisibilityProvider>,
			),
		);
	await show(false);
	await invalidate();
	expect(requests).toHaveLength(0);
	await show(true);
	const key = frame.stateKey as string;
	writeUiState(key, gesture.fields, null);
	await show(false);
	await invalidate();
	expect(document.querySelector("[data-frame]")).toBeNull();
	expect(requests).toHaveLength(1);
	await show(true);
	expect(requests).toHaveLength(2);
	expect(frame.stateKey).toBe(key);
	expect(readUiState(key)).toEqual(gesture.fields);
});

test("a pinned inbox cannot act on a later assignment; the row follows the authorized rewind", async () => {
	const panel = (assignmentVersion: number) =>
		act(async () =>
			root.render(
				<>
					<section id="row">
						<GenUiRequestCard {...target} />
					</section>
					<section id="inbox">
						<GenUiRequestCard {...target} assignmentVersion={assignmentVersion} />
					</section>
				</>,
			),
		);
	await panel(5);
	expect(requests).toHaveLength(1);
	expect(document.querySelectorAll("[data-frame]")).toHaveLength(2);
	const old = frame;
	read = () => Response.json({ ...detail, assignmentVersion: 6 });
	await invalidate();
	expect(document.querySelector("#inbox [data-frame], #inbox [data-request-actions]")).toBeNull();
	expect(document.querySelector("#inbox")?.textContent).not.toContain(detail.context);
	expect(document.querySelector("#row [data-frame]")).not.toBeNull();
	await act(async () => old.onRequestSubmit?.(gesture));
	expect(answers).toEqual([]);
	await panel(6);
	expect(document.querySelectorAll("[data-frame]")).toHaveLength(2);
	await submit();
	expect(answers[0]?.assignmentVersion).toBe(6);
});

test("the attention surface detects edits in an iframe and an unknown result before unlock", async () => {
	const actions: string[] = [];
	await act(async () =>
		root.render(
			<SessionAttentionContext.Provider
				value={{
					surface: "bar",
					expanded: false,
					setExpanded() {},
					markEditing: () => actions.push("editing"),
					onUncertain: () => actions.push("unknown"),
				}}
			>
				<GenUiRequestCard
					{...target}
					onBusyChange={(busy) => actions.push(busy ? "busy" : "idle")}
				/>
			</SessionAttentionContext.Provider>,
		),
	);
	expect(document.querySelector("[data-preview-window]")).toBeNull();
	writeUiState(frame.stateKey as string, gesture.fields, null);
	writeUiState(frame.stateKey as string, { name: "edited" }, null);
	post = read = () => new Response(null, { status: 503 });
	await submit();
	expect(actions).toEqual(["editing", "busy", "unknown", "idle"]);
});

test("a lost receipt survives recycling and is checked without another POST", async () => {
	await mount();
	const key = frame.stateKey as string;
	writeUiState(key, gesture.fields, null);
	post = read = () => new Response(null, { status: 503 });
	await submit();
	expect(document.querySelector("[data-frame]")).toBeNull();
	expect(readUiState(key)).toEqual(gesture.fields);
	await act(async () => root.render(null));
	read = () => Response.json(resolved(answers[0]));
	await mount();
	expect(events).toEqual([true, false, "answered"]);
	expect(answers).toHaveLength(1);
	expect(readUiState(key)).toBeUndefined();
	await invalidate();
	expect(events).toEqual([true, false, "answered"]);
});

test("only the current user's draft remains copyable after withdrawal, never after access loss", async () => {
	await mount();
	const key = frame.stateKey as string;
	writeUiState(key, { name: "my local draft" }, null);
	read = () => Response.json({ ...detail, status: "withdrawn", source: undefined });
	await invalidate();
	expect(document.querySelector("details")?.textContent).toContain("my local draft");
	expect(document.querySelector("[data-frame], [data-request-actions]")).toBeNull();
	await submit();
	expect(answers).toHaveLength(0);
	const check = Promise.withResolvers<Response>();
	read = () => check.promise;
	await act(async () => narratorWSManager.dispatchLocalFrame({ type: "project_access_changed" }));
	expect(document.body.textContent).not.toContain("my local draft");
	await act(async () => check.resolve(new Response(null, { status: 403 })));
	expect(readUiState(key)).toBeUndefined();
	expect(document.body.textContent).not.toContain(detail.context);
	expect(events).toEqual([]);
});

test("access invalidation masks every view immediately and rejects a late POST even if its read fails", async () => {
	await mount();
	const gate = Promise.withResolvers<Response>();
	const check = Promise.withResolvers<Response>();
	post = () => gate.promise;
	read = () => check.promise;
	await submit();
	await act(async () =>
		narratorWSManager.dispatchLocalFrame({ type: "narrator_access_changed", narratorId: "n1" }),
	);
	expect(requests[1].signal.aborted).toBe(true);
	expect(document.querySelector("[data-frame]")).toBeNull();
	expect(document.body.textContent).not.toContain(detail.context);
	await act(async () => {
		gate.resolve(Response.json(receipt(answers[0])));
		check.resolve(new Response(null, { status: 503 }));
	});
	expect(document.querySelector("[role=alert]")?.textContent).toBe("questionResultUnknown");
	expect(document.querySelector("[data-frame], [data-request-actions]")).toBeNull();
	expect(events).toEqual([true, false]);
});

test("a denied subscription removes a pending request and its draft without another read", async () => {
	await mount();
	const gate = Promise.withResolvers<Response>();
	post = () => gate.promise;
	const key = frame.stateKey as string;
	writeUiState(key, gesture.fields, null);
	await submit();
	await act(async () =>
		narratorWSManager.dispatchLocalFrame({
			type: "subscribe_denied",
			narratorId: target.narratorId,
		}),
	);
	expect(requests[1].signal.aborted).toBe(true);
	expect(requests).toHaveLength(2);
	expect(readUiState(key)).toBeUndefined();
	expect(document.querySelector("[data-frame]")).toBeNull();
	await act(async () => gate.resolve(Response.json(receipt(answers[0]))));
	expect(events).toEqual([true, false]);
});

test.each(["own", "elsewhere", "denied"])(
	"a retired form rechecks a lost receipt after unmount without resubmitting (%s)",
	async (outcome) => {
		const gate = Promise.withResolvers<Response>();
		const props = { assignmentVersion: detail.assignmentVersion };
		post = () => gate.promise;
		await mount(props);
		const old = frame;
		const key = old.stateKey as string;
		writeUiState(key, gesture.fields, null);
		await submit();
		await mount({ ...props, pendingOnly: true });
		read = () => new Response(null, { status: 503 });
		await act(async () => gate.reject(new Error("lost response")));
		expect(events).toEqual([true, false]);
		await act(async () => root.render(null));
		await mount({ ...props, outcomeOnly: true });

		const check = async () => {
			expect(document.querySelector("[role=alert]")?.textContent).toBe("questionResultUnknown");
			expect(document.body.textContent).not.toContain(detail.title);
			expect(document.body.textContent).not.toContain(detail.context);
			expect(document.body.textContent).not.toContain(gesture.fields.name);
			expect(document.querySelector("[data-frame], [data-request-actions], details")).toBeNull();
			const verify = document.querySelector("button");
			expect(verify?.textContent).toBe("questionCheckResult");
			const before = requests.length;
			await act(async () => verify?.click());
			expect(requests).toHaveLength(before + 1);
			expect(answers).toHaveLength(1);
		};
		// Even a fresh open snapshot must not restore the editor on this retired card.
		read = () => Response.json(detail);
		await check();
		await act(async () => old.onRequestSubmit?.(gesture));
		read = () => {
			if (outcome === "denied") return new Response(null, { status: 403 });
			const result = resolved(answers[0]);
			if (outcome === "elsewhere") result.submissionId = "other-window";
			return Response.json(result);
		};
		await check();
		await invalidate();
		expect(events).toEqual(outcome === "own" ? [true, false, "answered"] : [true, false]);
		expect(document.querySelector("button, [data-frame]")).toBeNull();
		if (outcome === "denied") {
			expect(document.querySelector("[role=alert]")?.textContent).toBe("genUi.request.unavailable");
			expect(readUiState(key)).toBeUndefined();
		} else {
			expect(document.querySelector("[role=status]")?.textContent).toBe(
				outcome === "own" ? "genUi.request.answered" : "genUi.request.answeredElsewhere",
			);
		}
		expect(document.body.textContent).not.toContain(detail.context);
		expect(document.querySelector("details") !== null).toBe(outcome === "elsewhere");
	},
);

test("outcome-only views require an authorized terminal GET and cannot act on a reopened request", async () => {
	await mount({ assignmentVersion: 5 });
	const old = frame;
	writeUiState(old.stateKey as string, { name: "retained text" }, null);
	await mount({ assignmentVersion: 5, outcomeOnly: true });
	expect(document.querySelector("button, [data-frame], [role=status]")).toBeNull();
	expect(document.body.textContent).not.toContain("retained text");
	await act(async () => old.onRequestSubmit?.(gesture));
	read = () => Response.json({ ...detail, source: undefined, status: "withdrawn" });
	await invalidate();
	expect(document.querySelector("[role=status]")?.textContent).toBe("genUi.request.withdrawn");
	expect(document.querySelector("details")?.textContent).toContain("retained text");
	expect(document.querySelector("button, [data-frame], [data-handle-canvas]")).toBeNull();
	read = () => Response.json({ ...detail, assignmentVersion: 6 });
	await invalidate();
	expect(document.querySelector("[role=alert]")?.textContent).toBe("genUi.request.unavailable");
	expect(document.body.textContent).not.toContain("retained text");
	read = () => new Response(null, { status: 403 });
	await invalidate();
	expect(document.querySelector("[role=alert]")?.textContent).toBe("genUi.request.unavailable");
	expect(document.querySelector("button, [data-frame], details")).toBeNull();
	expect(answers).toHaveLength(0);
	expect(events).toEqual([]);
});

test("a passive result cannot acknowledge a sibling's POST before its own protected GET", async () => {
	const gate = Promise.withResolvers<Response>();
	post = () => gate.promise;
	const checked = Promise.withResolvers<Response>();
	const render = (outcome: boolean) =>
		act(async () =>
			root.render(
				<>
					<GenUiRequestCard {...target} />
					<section>
						{outcome && (
							<GenUiRequestCard
								{...target}
								outcomeOnly
								onDecided={(result) => events.push(result)}
								onBusyChange={(busy) => events.push(busy)}
							/>
						)}
					</section>
				</>,
			),
		);
	await render(false);
	await submit();
	read = () => checked.promise;
	await render(true);
	await act(async () => gate.resolve(Response.json(receipt(answers[0]))));
	expect(document.querySelector("section")?.textContent).toBe("");
	await act(async () => checked.resolve(Response.json(resolved(answers[0]))));
	expect(document.querySelector("section [role=status]")?.textContent).toBe(
		"genUi.request.answered",
	);
	expect(events).toEqual([]);
	expect(answers).toHaveLength(1);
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
