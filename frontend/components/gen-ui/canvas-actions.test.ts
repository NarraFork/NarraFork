import { afterEach, beforeEach, expect, test } from "bun:test";
import { setToken } from "@frontend/lib/api/client";
import type { GenUiRequestDetail, GenUiRequestSubmission } from "@shared/gen-ui-request";
import { answerCanvas, CanvasDecision, sendCanvasMessage } from "./canvas-actions";
import { setupGenUiDom } from "./test-dom";

const canvas = { narratorId: "designer", toolUseId: "show:1", toolCallId: "shown" };
const sourceHash = "f".repeat(64);
const question: GenUiRequestDetail = {
	contentVersion: sourceHash,
	narratorId: "main",
	requestId: "design",
	toolUseId: "ask:1",
	toolCallId: "asking",
	revision: 3,
	assignmentVersion: 7,
	canvas,
	title: "Pick a palette",
	context: "",
	status: "open",
	submissionId: null,
	answerMessageId: null,
	decidedAt: null,
};
const action = {
	action: "submit",
	value: "Use this",
	fields: { choice: "dark" },
	message: "Adopt",
	targetNarratorId: "other",
};
const signal = new AbortController().signal;
const calls: { url: string; body: GenUiRequestSubmission; headers: Headers }[] = [];
let root: ReturnType<typeof setupGenUiDom>;
let respond: (url: string, init: RequestInit) => Response;

beforeEach(() => {
	calls.length = 0;
	root = setupGenUiDom("private-token", (url, init) => {
		calls.push({
			url,
			body: JSON.parse(String(init.body ?? "{}")),
			headers: new Headers(init.headers),
		});
		return respond(url, init);
	});
});

afterEach(() => root.dispose());

test("a canvas already open resolves the current request when clicked and answers the asker, not the target", async () => {
	respond = (_, init) =>
		init.method === "POST"
			? Response.json({
					ok: true,
					requestId: "design",
					status: "answered",
					submissionId: calls[1]?.body.submissionId,
					answerMessageId: "saved",
				})
			: Response.json({ request: question });
	expect(await answerCanvas(canvas, action, signal, sourceHash)).toBe("request.answered");
	expect(calls.map((c) => c.url)).toEqual([
		"/api/narrators/designer/gen-ui/canvas-request?toolUseId=show%3A1&toolCallId=shown",
		"/api/narrators/main/gen-ui/requests/design",
	]);
	expect(calls[1]?.body).toMatchObject({
		status: "submitted",
		revision: 3,
		assignmentVersion: 7,
		fields: action.fields,
		contentVersion: sourceHash,
		message: "Adopt",
	});
});

test("the 2000 character chat limit never truncates multi-field answers", async () => {
	respond = (_, init) =>
		init.method === "POST"
			? Response.json({
					ok: true,
					requestId: question.requestId,
					status: "answered",
					submissionId: calls.at(-1)?.body.submissionId,
					answerMessageId: "saved",
				})
			: Response.json({ request: question });
	const fields = { first: "x".repeat(1200), second: "y".repeat(1100) };
	await expect(
		sendCanvasMessage(canvas, "designer", fields.first + fields.second, signal),
	).rejects.toThrow();
	expect(calls).toHaveLength(0);
	expect(await answerCanvas(canvas, { ...action, fields }, signal, sourceHash)).toBe(
		"request.answered",
	);
	expect(calls.at(-1)?.body).toMatchObject({ fields });
});

test("closed, invalid, wrong-resource and switched-login answers never fall through to chat", async () => {
	respond = () => Response.json({ request: null });
	expect(await answerCanvas(canvas, action, signal, sourceHash)).toBe("noDecision");
	expect(await answerCanvas(canvas, { ...action, fields: {} }, signal, sourceHash)).toBe(
		"request.invalid",
	);
	respond = () =>
		Response.json({ request: { ...question, canvas: { ...canvas, toolUseId: "another" } } });
	await expect(answerCanvas(canvas, action, signal, sourceHash)).rejects.toThrow();
	respond = () => {
		setToken("other");
		return Response.json({ request: question });
	};
	await expect(answerCanvas(canvas, action, signal, sourceHash)).rejects.toThrow();
	expect(calls).toHaveLength(3);
	expect(calls.every((c) => c.url.includes("canvas-request?"))).toBe(true);
});

test("a lost receipt is reconciled with one GET, never a second submission", async () => {
	respond = (url, init) => {
		if (url.includes("canvas-request?")) return Response.json({ request: question });
		if (init.method === "POST") return new Response("", { status: 503 });
		return Response.json({
			...question,
			canvas: undefined,
			status: "answered",
			submissionId: "someone-else",
			answerMessageId: "another",
			decidedAt: "now",
		});
	};
	expect(await answerCanvas(canvas, action, signal, sourceHash)).toBe("request.answeredElsewhere");
	expect(calls.filter((c) => c.body.submissionId)).toHaveLength(1);
});

test("a permanent canvas accepts a new authorized show but never a different assignment or content version", async () => {
	const ref = { ...canvas, canvasId: "same-resource" };
	const updated = { ...question, canvas: { ...ref, toolUseId: "new-show", toolCallId: "new-row" } };
	const decision = new CanvasDecision(question, "draft");
	for (const changed of [{ requestId: "later" }, { assignmentVersion: 8 }]) {
		respond = () => Response.json({ request: { ...updated, ...changed } });
		expect(await answerCanvas(ref, action, signal, sourceHash, decision)).toBe("decisionChanged");
	}
	respond = () => Response.json({ request: updated });
	for (const version of [undefined, "bad", "e".repeat(64)])
		expect(await answerCanvas(ref, action, signal, version, decision)).toBe("contentChanged");
	respond = () => Response.json({ request: { ...updated, contentVersion: undefined } });
	expect(await answerCanvas(ref, action, signal, sourceHash, decision)).toBe("contentChanged");
	expect(calls.every((c) => c.url.endsWith("/canvas-request?canvasId=same-resource"))).toBe(true);
	respond = (_, init) =>
		init.method === "POST"
			? Response.json({
					ok: true,
					requestId: "design",
					submissionId: calls.at(-1)?.body.submissionId,
					status: "answered",
					answerMessageId: "saved",
				})
			: Response.json({ request: updated });
	expect(await answerCanvas(ref, action, signal, sourceHash, decision)).toBe("request.answered");
	expect(calls.at(-1)?.body.contentVersion).toBe(sourceHash);
});

test("a draft can discover its first question but cannot be forwarded to a subsequent question", async () => {
	const decision = new CanvasDecision();
	respond = () => Response.json({ request: null });
	expect(await answerCanvas(canvas, action, signal, sourceHash, decision)).toBe("noDecision");
	respond = () => Response.json({ request: question });
	expect(await answerCanvas(canvas, action, signal, "c".repeat(64), decision)).toBe(
		"contentChanged",
	);
	respond = () =>
		Response.json({ request: { ...question, requestId: "another", narratorId: "child" } });
	expect(await answerCanvas(canvas, action, signal, sourceHash, decision)).toBe("decisionChanged");
	expect(calls.every((c) => !c.body.submissionId)).toBe(true);
});

test("after losing the write and recovery responses, a remounted view checks only its original receipt", async () => {
	respond = (url) =>
		url.includes("canvas-request?")
			? Response.json({ request: question })
			: new Response(null, { status: 503 });
	const retry = () =>
		answerCanvas(canvas, action, signal, sourceHash, new CanvasDecision({}, "retry-draft"));
	await expect(retry()).rejects.toThrow();
	const submissionId = calls[1].body.submissionId;
	respond = () =>
		Response.json({
			...question,
			canvas: undefined,
			status: "answered",
			submissionId,
			answerMessageId: "saved",
			decidedAt: "now",
		});
	expect(await retry()).toBe("request.answered");
	expect(calls.map((c) => c.url).slice(1)).toEqual(
		Array(3).fill("/api/narrators/main/gen-ui/requests/design"),
	);
	expect(calls.filter((c) => c.body.submissionId)).toHaveLength(1);
});

test("only an explicit retry on the original open version resubmits, under the exact same ID", async () => {
	const decision = new CanvasDecision(question, "pending");
	respond = (url, init) => {
		if (url.includes("canvas-request?")) return Response.json({ request: question });
		if (init.method === "POST") return new Response(null, { status: 503 });
		return Response.json(question);
	};
	for (let attempt = 0; attempt < 2; attempt++)
		expect(await answerCanvas(canvas, action, signal, sourceHash, decision)).toBe("formFailed");
	const posts = calls.filter((c) => c.body.submissionId);
	expect(posts).toHaveLength(2);
	expect(posts[0].body).toEqual(posts[1].body);
	expect(calls.filter((c) => c.url.includes("canvas-request?"))).toHaveLength(1);
	respond = () => Response.json({ ...question, assignmentVersion: 8 });
	expect(await answerCanvas(canvas, action, signal, sourceHash, decision)).toBe("decisionChanged");
	expect(calls.at(-1)?.body.submissionId).toBeUndefined();
});

test("a POST conflict with a still-open question prompts a refresh even before the new hash is published", async () => {
	respond = (url, init) => {
		if (url.includes("canvas-request?")) return Response.json({ request: question });
		if (init.method === "POST")
			return Response.json({ code: "UI_REQUEST_CHANGED" }, { status: 409 });
		return Response.json(question);
	};
	expect(await answerCanvas(canvas, action, signal, sourceHash)).toBe("contentChanged");
	expect(calls).toHaveLength(3);
	expect(calls.filter((c) => c.body.submissionId)).toHaveLength(1);
});

test("a lost message response reconciles the same submission before any retry", async () => {
	const ref = { ...canvas, canvasId: "stable" };
	respond = () => new Response(null, { status: 503 });
	const send = () => sendCanvasMessage(ref, "other", "Try again", signal);
	await expect(send()).rejects.toThrow("submissionReceipt_unknown");
	const body = calls[0].body as unknown as { clientSubmissionId: string };
	expect(calls[0].headers.get("X-NarraFork-Canvas")).toBe(
		"nf-canvas://open?id=stable&target=other",
	);
	respond = () => Response.json({ status: "accepted", id: "saved" });
	await send();
	expect(calls.map((c) => c.url)).toEqual([
		"/api/narrators/other/messages",
		`/api/narrators/other/submissions/${body.clientSubmissionId}`,
		`/api/narrators/other/submissions/${body.clientSubmissionId}`,
	]);
});

test("ordinary messages carry the precise source and never execute slash commands", async () => {
	respond = () => Response.json({ ok: true });
	await sendCanvasMessage(canvas, "designer", "Change color", signal);
	expect(calls[0]?.url).toBe("/api/narrators/designer/messages");
	expect(calls[0]?.headers.get("X-NarraFork-Canvas")).toBe(
		"nf-canvas://open?narratorId=designer&toolUseId=show%3A1&toolCallId=shown&target=designer",
	);
	await expect(sendCanvasMessage(canvas, "designer", "  /new", signal)).rejects.toThrow();
	await expect(sendCanvasMessage(canvas, "../bad", "hi", signal)).rejects.toThrow();
	expect(calls).toHaveLength(1);
});
