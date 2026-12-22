import { getAuthSnapshot } from "@frontend/lib/api/client";
import { readGenUiRequestFields } from "@shared/gen-ui-request";
import {
	useCallback,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import {
	answerGenUiForm,
	formAnswerState,
	type GenUiFormAnswer,
	genUiFormKey,
	subscribeFormAnswers,
} from "./kit-client";

interface SubmittedForm {
	message: string;
	fields: Record<string, unknown>;
}

type FormValue = string | number | boolean | null | FormValue[];
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

function flatValue(value: unknown): string | number | boolean | null {
	if (value === null || value === undefined) return null;
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value === "boolean") return value;
	return (typeof value === "string" ? value : (JSON.stringify(value) ?? "")).slice(0, 2000);
}

/** The frame is not trusted to have limited the size or shape of a submit. */
export function readSubmittedForm(data: {
	message?: unknown;
	fields?: unknown;
}): SubmittedForm | null {
	const { message, fields } = data;
	if (typeof message !== "string" || !fields || typeof fields !== "object" || Array.isArray(fields))
		return null;
	const prototype = Object.getPrototypeOf(fields);
	if (prototype !== null && prototype !== Object.prototype) return null;
	const out: Record<string, FormValue> = {};
	try {
		for (const name of Object.keys(fields).slice(0, 200)) {
			if (!FIELD_NAME.test(name) || name === "__proto__") continue;
			const value = (fields as Record<string, unknown>)[name];
			out[name] = Array.isArray(value) ? value.slice(0, 200).map(flatValue) : flatValue(value);
		}
	} catch {
		// postMessage can carry cycles and BigInts that cannot be sent as JSON.
		return null;
	}
	// Long answers are cut evenly rather than the whole submit being refused.
	const names = Object.keys(out);
	const room = Math.floor(28_000 / Math.max(1, names.length) / 2);
	if (JSON.stringify(out).length > 30_000) {
		for (const name of names) {
			const value = out[name];
			out[name] = Array.isArray(value)
				? value.map((item) => (typeof item === "string" ? item.slice(0, 40) : item))
				: typeof value === "string"
					? value.slice(0, room)
					: (value ?? null);
		}
		if (JSON.stringify(out).length > 32 * 1024) return null;
	}
	return { message: message.trim().slice(0, 2000), fields: out };
}

const shownValue = (value: unknown): string =>
	value === null || value === undefined
		? ""
		: Array.isArray(value)
			? value.map(shownValue).join(", ")
			: String(value);

/** A chat submission must never use the clipped wait-form payload or frame summary.
 * Check the same plain-data bounds as a durable answer, but allow a message with no fields. */
export function submittedText({
	message,
	fields,
}: {
	message: string;
	fields: unknown;
}): string | null {
	if (!fields || typeof fields !== "object" || Array.isArray(fields)) return null;
	const names = Object.keys(fields);
	if (!names.length) return message.trim();
	const checked = readGenUiRequestFields(fields, message);
	if (!checked) return null;
	const lines = names.map((name) => `${name}: ${shownValue(checked[name])}`);
	return [message.trim(), ...lines].filter(Boolean).join("\n");
}

/** Capture the target at gesture time, including when confirmation happens later. */
export function useFormDelivery({
	narratorId,
	formToolUseId,
	toolCallId,
	stateKey,
	documentKey,
	onSubmitted,
}: {
	narratorId: string;
	formToolUseId?: string;
	toolCallId?: string;
	stateKey?: string;
	documentKey: string | null;
	onSubmitted?: () => void;
}) {
	const [generation] = useState(() => getAuthSnapshot().generation);
	const key =
		formToolUseId && toolCallId && genUiFormKey(generation, narratorId, formToolUseId, toolCallId);
	const status = useSyncExternalStore(
		subscribeFormAnswers,
		() => formAnswerState(key),
		() => undefined,
	);
	// Frame messages and a delayed confirmation may run before React renders the lock.
	const submitting = useMemo(
		() => ({
			get current() {
				return !!formAnswerState(key);
			},
		}),
		[key],
	);
	const [failed, setFailed] = useState(false);
	const owner = useRef<{ key?: string; signal: AbortSignal } | null>(null);
	// the lifetime is the call and its document, not the callback or panel size.
	useLayoutEffect(() => {
		const controller = new AbortController();
		owner.current = { key, signal: controller.signal };
		setFailed(false);
		return () => {
			owner.current = null;
			controller.abort();
		};
	}, [key, stateKey, documentKey]);

	const capture = useCallback(() => {
		if (!owner.current || owner.current.key !== key) return null;
		const { signal } = owner.current;
		const current = () => !signal.aborted && getAuthSnapshot().generation === generation;
		if (!current() || submitting.current) return null;
		if (!formToolUseId || !toolCallId) {
			setFailed(true);
			return null;
		}
		return (answer: GenUiFormAnswer) => {
			if (!current() || submitting.current) return;
			setFailed(false);
			void answerGenUiForm(narratorId, formToolUseId, answer, signal, toolCallId)
				.catch(() => "failed")
				.then((result) => {
					if (!current() || result === "duplicate") return;
					if (result === "answered") onSubmitted?.();
					else setFailed(true);
				});
		};
	}, [generation, key, submitting, narratorId, formToolUseId, toolCallId, onSubmitted]);
	const prepareForm = useCallback(
		(data: { message?: unknown; fields?: unknown; value?: unknown }) => {
			const deliver = capture();
			if (!deliver) return null;
			const form =
				typeof data.value === "string" && data.value.trim() ? readSubmittedForm(data) : null;
			if (!form || (!form.message && !Object.keys(form.fields).length)) {
				setFailed(true);
				return null;
			}
			// A waiting submission is not the truncated chat summary. Show every field being sent.
			return {
				text: JSON.stringify(form, null, 2),
				submit: () => deliver({ status: "submitted", ...form }),
			};
		},
		[capture],
	);
	const closeForm = () => capture()?.({ status: "closed" });
	return { prepareForm, closeForm, status, formFailed: failed && !status, submitting };
}
