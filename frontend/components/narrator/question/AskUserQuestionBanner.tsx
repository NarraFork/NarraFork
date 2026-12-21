import {
	ActionIcon,
	Alert,
	Badge,
	Button,
	Checkbox,
	Group,
	Menu,
	Modal,
	NumberInput,
	Radio,
	Stack,
	Switch,
	Text,
	Textarea,
	Tooltip,
} from "@mantine/core";
import { IconClockHour4, IconSettings } from "@tabler/icons-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useRuntimeSettings } from "../../../hooks/useRuntimeSettings";
import { useUpdateRuntimeSettings } from "../../../hooks/useUpdateRuntimeSettings";
import { api } from "../../../lib/api";
import { getAuthSnapshot, subscribeAuth } from "../../../lib/api/client";
import { readSession, removeSession, writeSession } from "../../../lib/session-store";
import { usePermissionTextareaStyle } from "../permission/permission-textarea-typography";
import {
	coerceQuestions,
	formatHMS,
	getCustomSavedAnswer,
	getSelectedOptionValue,
	isSavedOptionSelected,
	type Question,
	resolveSavedAnswer,
} from "./ask-user-question-utils";

export { coerceQuestions, formatHMS } from "./ask-user-question-utils";

/**
 * Ceilings for one stored ask-question draft.
 *
 * Was 256k envelope / 120k per field. Keyed by REQUEST ID, so the id space grows
 * with every question that was never answered — a generous per-entry ceiling on an
 * unbounded key space is what pushed `sessionStorage` toward its quota. These
 * fields hold option selections and short free-text answers; anything larger stays
 * in component state and is simply not mirrored.
 */
const ASK_DRAFT_STORAGE_MAX_CHARS = 32_000;
const ASK_DRAFT_FIELD_MAX_CHARS = 24_000;

type AskDraft = {
	selections?: Record<string, string>;
	customInputs?: Record<string, string>;
};

// Same-page surfaces share one draft identity, including while both are mounted.
const draftListeners = new Map<string, Set<() => void>>();
function notifyDraft(draftId: string) {
	for (const listener of draftListeners.get(draftId) ?? []) listener();
}

function sanitizeDraftRecord(value: unknown): Record<string, string> {
	if (!value || typeof value !== "object") return {};
	const result: Record<string, string> = {};
	for (const [key, text] of Object.entries(value as Record<string, unknown>)) {
		if (typeof text === "string" && text.length <= ASK_DRAFT_FIELD_MAX_CHARS) {
			result[key] = text;
		}
	}
	return result;
}

function readAskDraft(draftId: string): AskDraft | null {
	try {
		const raw = readSession("ask-draft", draftId);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as AskDraft;
		return {
			selections: sanitizeDraftRecord(parsed.selections),
			customInputs: sanitizeDraftRecord(parsed.customInputs),
		};
	} catch {
		return null;
	}
}

function persistAskDraft(
	draftId: string,
	selections: Record<string, string>,
	customInputs: Record<string, string>,
) {
	try {
		const safeSelections = sanitizeDraftRecord(selections);
		const safeCustomInputs = sanitizeDraftRecord(customInputs);
		const hasPersistableContent =
			Object.values(safeSelections).some(Boolean) || Object.values(safeCustomInputs).some(Boolean);
		if (!hasPersistableContent) {
			removeSession("ask-draft", draftId);
			return;
		}
		const serialized = JSON.stringify({
			selections: safeSelections,
			customInputs: safeCustomInputs,
		});
		if (serialized.length <= ASK_DRAFT_STORAGE_MAX_CHARS) {
			if (readSession("ask-draft", draftId) === serialized) return;
			writeSession("ask-draft", draftId, serialized);
			notifyDraft(draftId);
		} else {
			removeSession("ask-draft", draftId);
		}
	} catch {
		try {
			removeSession("ask-draft", draftId);
		} catch {
			// ignore storage cleanup failures
		}
	}
}

interface AskUserQuestionBannerProps {
	requestId: string;
	/** Stable local draft identity (the tool-call id survives deferral). Never used for API calls. */
	draftId?: string;
	questions: Question[];
	/** Inside the notification card the parent owns errors and draft cleanup. */
	inbox?: boolean;
	/** Pre-filled answers — used for read-only display of completed questions */
	answers?: Record<string, string>;
	/** When true, render in read-only mode (no submit/skip, selections locked) */
	readOnly?: boolean;
	/**
	 * Absolute epoch-ms deadline for automatic reflection. When set (and not
	 * read-only), a live countdown is shown until the user interacts, which
	 * disarms the timer.
	 */
	reflectionDeadline?: number | null;
	onSubmit?: (requestId: string, answers: Record<string, string>) => unknown;
	/** Async questions use frozen IDs; blocking legacy prompts still use headers. */
	answerKey?: "id" | "header";
	onDeny?: (requestId: string) => void;
	/**
	 * Run the model's own answer instead. Omit for questions where that makes no sense
	 * (asynchronous ones), which also hides the button — see the render note below.
	 */
	onReflect?: (requestId: string) => Promise<void> | void;
	/**
	 * Label for the decline action. Defaults to "skip". An asynchronous question passes
	 * its own wording, because "skip" understates what happens there: the agent is told
	 * to decide for itself and moves on permanently.
	 */
	denyLabel?: string;
	/**
	 * Close an ASYNCHRONOUS question without telling the narrator anything — offered
	 * only where the question is async (the prop is the gate), because a blocking prompt
	 * has no such state to close silently.
	 */
	onIgnore?: (requestId: string) => void;
	/** Label for the ignore action; only used when `onIgnore` is set. */
	ignoreLabel?: string;
	/** Show the submit/decline buttons as busy while a request is in flight. */
	busy?: boolean;
	/**
	 * Release the blocked session without answering, moving this question to the async
	 * inbox. Offered only for a BLOCKING prompt — an async question is already deferred,
	 * so the button would be a no-op there and is hidden when this is absent.
	 */
	onDefer?: (requestId: string) => Promise<void> | void;
}

/** The inline, notification and composer cards share a draft, but not across sign-ins. */
export function askDraftKey(id: string, userId = getAuthSnapshot().userId) {
	return userId ? JSON.stringify([userId, id]) : id;
}

export function AskUserQuestionBanner(props: AskUserQuestionBannerProps) {
	const auth = useSyncExternalStore(subscribeAuth, getAuthSnapshot, getAuthSnapshot);
	const draftKey = askDraftKey(props.draftId ?? props.requestId, auth.userId);
	return (
		<QuestionEditor
			key={draftKey}
			{...props}
			draftKey={draftKey}
			requestDraftKey={askDraftKey(props.requestId, auth.userId)}
		/>
	);
}

function QuestionEditor({
	requestId,
	draftKey,
	requestDraftKey,
	questions: rawQuestions,
	inbox,
	answers: savedAnswers,
	readOnly,
	reflectionDeadline,
	onSubmit,
	answerKey = "header",
	onDeny,
	onReflect,
	denyLabel,
	onIgnore,
	ignoreLabel,
	busy,
	onDefer,
}: AskUserQuestionBannerProps & { draftKey: string; requestDraftKey: string }) {
	const { t } = useTranslation("narrator");
	const { t: tc } = useTranslation("common");
	// In the transcript the answer box paints the rows its height model counts (D49).
	const textareaStyle = usePermissionTextareaStyle();
	// Defensive: questions may come from untyped JSON or as a stringified array
	const questions = coerceQuestions(rawQuestions);
	const storedDraftRef = useRef<AskDraft | null | undefined>(undefined);
	const getStoredDraft = () => {
		if (storedDraftRef.current === undefined) {
			// Existing async forms used the question/request id. Adopt that draft when
			// no stable tool-call draft exists, without changing the API request identity.
			storedDraftRef.current = readOnly
				? null
				: (readAskDraft(draftKey) ?? readAskDraft(requestDraftKey));
		}
		return storedDraftRef.current;
	};
	const [selections, setSelections] = useState<Record<string, string>>(
		() => getStoredDraft()?.selections ?? {},
	);
	const [customInputs, setCustomInputs] = useState<Record<string, string>>(
		() => getStoredDraft()?.customInputs ?? {},
	);
	useEffect(() => {
		if (readOnly) return;
		const listeners = draftListeners.get(draftKey) ?? new Set<() => void>();
		const sync = () => {
			const draft = readAskDraft(draftKey);
			setSelections((previous) =>
				JSON.stringify(previous) === JSON.stringify(draft?.selections ?? {})
					? previous
					: (draft?.selections ?? {}),
			);
			setCustomInputs((previous) =>
				JSON.stringify(previous) === JSON.stringify(draft?.customInputs ?? {})
					? previous
					: (draft?.customInputs ?? {}),
			);
		};
		listeners.add(sync);
		draftListeners.set(draftKey, listeners);
		return () => {
			listeners.delete(sync);
			if (!listeners.size) draftListeners.delete(draftKey);
		};
	}, [draftKey, readOnly]);
	const [reflecting, setReflecting] = useState(false);
	const [deferring, setDeferring] = useState(false);

	// --- Automatic-reflection countdown & disarm-on-interaction -----------------
	// Local override so the countdown disappears the moment the user interacts,
	// without waiting for the server round-trip / WS echo.
	const [disarmed, setDisarmed] = useState(false);
	const [now, setNow] = useState(() => Date.now());
	const disarmSentRef = useRef(false);
	const activeDeadline =
		!readOnly && !disarmed && typeof reflectionDeadline === "number" ? reflectionDeadline : null;
	const countdownMs = activeDeadline !== null ? activeDeadline - now : null;

	// Reset local disarm state if a fresh deadline arrives (new request/rearm).
	// biome-ignore lint/correctness/useExhaustiveDependencies: intentionally re-run when the deadline changes
	useEffect(() => {
		setDisarmed(false);
		disarmSentRef.current = false;
	}, [reflectionDeadline]);

	// Tick once per second while a countdown is visible.
	useEffect(() => {
		if (activeDeadline === null) return;
		setNow(Date.now());
		const interval = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(interval);
	}, [activeDeadline]);

	// Disarm the automatic reflection timer the first time the user touches the
	// form, so the auto-answer cannot fire mid-typing. Best-effort / fire-and-forget.
	const disarmReflection = () => {
		if (activeDeadline === null || disarmSentRef.current) return;
		disarmSentRef.current = true;
		setDisarmed(true);
		if (requestId) {
			void api.disarmQuestionReflection(requestId).catch(() => {
				// Non-fatal: the timer may already have fired; the reflection UI handles it.
			});
		}
	};

	// Persist draft to sessionStorage
	useEffect(() => {
		if (readOnly) return;
		const hasContent =
			Object.values(selections).some((v) => v) || Object.values(customInputs).some((v) => v);
		if (hasContent) {
			persistAskDraft(draftKey, selections, customInputs);
		} else {
			removeSession("ask-draft", draftKey);
		}
		if (draftKey !== requestDraftKey) removeSession("ask-draft", requestDraftKey);
	}, [readOnly, draftKey, requestDraftKey, selections, customInputs]);

	// Custom input takes priority when non-empty. Drafts are keyed by internal `id`;
	// model-facing answers are keyed by `header`.
	const getAnswer = (draftId: string) => {
		const custom = customInputs[draftId]?.trim();
		return custom || selections[draftId] || "";
	};
	const handleRadioChange = (draftId: string, value: string) => {
		disarmReflection();
		setSelections((prev) => ({ ...prev, [draftId]: value }));
	};

	const handleCheckboxChange = (draftId: string, optionHeader: string, checked: boolean) => {
		disarmReflection();
		const current = selections[draftId] ? selections[draftId].split(", ") : [];
		const updated = checked
			? [...current, optionHeader]
			: current.filter((v) => v !== optionHeader);
		setSelections((prev) => ({ ...prev, [draftId]: updated.join(", ") }));
	};

	const handleCustomInput = (draftId: string, value: string) => {
		disarmReflection();
		setCustomInputs((prev) => ({ ...prev, [draftId]: value }));
	};

	const allAnswered = questions.every((q) => getAnswer(q.id));

	const [submitError, setSubmitError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);
	const handleSubmit = async () => {
		if (!allAnswered || submitting || busy || !onSubmit) return;
		const answers: Record<string, string> = {};
		for (const q of questions) answers[answerKey === "id" ? q.id : q.header] = getAnswer(q.id);
		if (inbox) return onSubmit(requestId, answers);
		setSubmitting(true);
		setSubmitError(null);
		try {
			await onSubmit(requestId, answers);
			removeSession("ask-draft", draftKey);
		} catch (error) {
			persistAskDraft(draftKey, selections, customInputs);
			setSubmitError(error instanceof Error ? error.message : String(error));
		} finally {
			setSubmitting(false);
		}
	};

	const handleReflect = async () => {
		if (!onReflect || reflecting) return;
		setReflecting(true);
		try {
			await onReflect(requestId);
			if (!inbox) removeSession("ask-draft", draftKey);
		} finally {
			setReflecting(false);
		}
	};

	const handleDefer = async () => {
		if (!onDefer || deferring) return;
		setDeferring(true);
		try {
			await onDefer(requestId);
		} finally {
			setDeferring(false);
		}
	};
	const dismiss = (action?: (id: string) => void) => {
		if (!inbox) removeSession("ask-draft", draftKey);
		action?.(requestId);
	};
	const alertColor = readOnly ? "gray" : "blue";
	const savedAnswerOptions = {
		allowSingleAnswerFallback: questions.length === 1,
		answerKey,
		canonicalQuestionIds: new Set(questions.map((question) => question.id)),
	};

	const form = (
		<Stack gap="md">
			{submitError && <Alert color="red">{submitError}</Alert>}
			{questions.map((q, questionIndex) => {
				const hasCustom = readOnly ? false : !!customInputs[q.id]?.trim();
				const savedAnswer = readOnly
					? resolveSavedAnswer(q, savedAnswers, savedAnswerOptions)
					: undefined;
				const customAnswer = readOnly
					? getCustomSavedAnswer(q, savedAnswers, savedAnswerOptions)
					: undefined;
				const questionKey = `${q.id}-${questionIndex}`;
				return (
					<Stack key={questionKey} gap="xs">
						<Text size="sm" fw={500} style={{ whiteSpace: "pre-wrap" }}>
							{q.header}
						</Text>
						{q.description ? (
							<Text size="sm" c="dimmed" style={{ whiteSpace: "pre-wrap" }}>
								{q.description}
							</Text>
						) : null}
						{q.options.length > 0 &&
							(q.multiSelect ? (
								<Stack gap={4}>
									{q.options.map((opt) => (
										<Checkbox
											key={opt.header}
											label={opt.header}
											description={opt.description}
											disabled={readOnly || hasCustom}
											checked={
												readOnly
													? isSavedOptionSelected(q, opt.header, savedAnswers, savedAnswerOptions)
													: (selections[q.id]?.split(", ").includes(opt.header) ?? false)
											}
											onChange={
												readOnly
													? undefined
													: (e) => handleCheckboxChange(q.id, opt.header, e.currentTarget.checked)
											}
										/>
									))}
								</Stack>
							) : (
								<Radio.Group
									name={`${requestId}-question-${questionIndex}`}
									value={
										readOnly
											? getSelectedOptionValue(q, savedAnswers, savedAnswerOptions)
											: hasCustom
												? ""
												: (selections[q.id] ?? "")
									}
									onChange={readOnly ? () => {} : (val) => handleRadioChange(q.id, val)}
								>
									<Stack gap={4}>
										{q.options.map((opt) => (
											<Radio
												key={opt.header}
												value={opt.header}
												label={opt.header}
												description={opt.description}
												disabled={readOnly || hasCustom}
											/>
										))}
									</Stack>
								</Radio.Group>
							))}
						{readOnly ? (
							customAnswer && (
								<Text size="xs" ff="monospace" c="teal">
									{customAnswer}
								</Text>
							)
						) : (
							<Textarea
								size="xs"
								placeholder={t("typeCustomAnswer")}
								value={customInputs[q.id] ?? ""}
								onChange={(e) => handleCustomInput(q.id, e.currentTarget.value)}
								autosize
								minRows={1}
								maxRows={3}
								styles={textareaStyle ? { input: textareaStyle } : undefined}
							/>
						)}
						{readOnly && savedAnswer && (
							<Badge size="xs" color="teal" variant="light">
								{t("answered")}
							</Badge>
						)}
					</Stack>
				);
			})}
			{countdownMs !== null && (
				<Group gap={6} wrap="nowrap">
					<IconClockHour4
						size={14}
						color="var(--mantine-color-yellow-6)"
						style={{ flexShrink: 0 }}
					/>
					<Text size="xs" c="dimmed">
						{t("questionReflectionCountdown", { time: formatHMS(countdownMs) })}
					</Text>
				</Group>
			)}
			{!readOnly && (
				<Group>
					<Button
						size="xs"
						onClick={handleSubmit}
						disabled={!allAnswered || busy || submitting}
						loading={busy || submitting}
					>
						{t("submitAnswer")}
					</Button>
					{inbox ? (
						<Menu position="bottom-end" shadow="md">
							<Menu.Target>
								<Button size="xs" variant="subtle" color="gray" disabled={busy}>
									{t("moreActions")}
								</Button>
							</Menu.Target>
							<Menu.Dropdown>
								{onDefer && <Menu.Item onClick={handleDefer}>{t("humanAttentionDefer")}</Menu.Item>}
								{onReflect && (
									<Menu.Item onClick={handleReflect}>{t("humanAttentionReflect")}</Menu.Item>
								)}
								{onDeny && (
									<Menu.Item color={denyLabel ? undefined : "red"} onClick={() => dismiss(onDeny)}>
										{denyLabel ?? tc("deny")}
									</Menu.Item>
								)}
								{onIgnore && (
									<Menu.Item onClick={() => dismiss(onIgnore)}>
										{ignoreLabel ?? t("asyncQuestionIgnore")}
									</Menu.Item>
								)}
							</Menu.Dropdown>
						</Menu>
					) : (
						<>
							{onReflect && (
								<Group gap={4} wrap="nowrap">
									<Button size="xs" variant="light" loading={reflecting} onClick={handleReflect}>
										{reflecting ? t("questionReflecting") : t("questionReflectionAnswer")}
									</Button>
									<ReflectionSettings />
								</Group>
							)}
							{onDefer && (
								<Button
									size="xs"
									variant="subtle"
									loading={deferring}
									disabled={busy}
									onClick={handleDefer}
								>
									{t("deferQuestion")}
								</Button>
							)}
							<Button
								size="xs"
								color="red"
								variant="light"
								disabled={busy}
								onClick={() => dismiss(onDeny)}
							>
								{denyLabel ?? t("skipQuestion")}
							</Button>
							{onIgnore && (
								<Button
									size="xs"
									variant="subtle"
									color="gray"
									disabled={busy}
									onClick={() => dismiss(onIgnore)}
								>
									{ignoreLabel ?? t("asyncQuestionIgnore")}
								</Button>
							)}
						</>
					)}
				</Group>
			)}
		</Stack>
	);
	if (inbox) return form;
	return (
		<Alert color={alertColor} radius="md" role="alert">
			{form}
		</Alert>
	);
}

function ReflectionSettings() {
	const { t } = useTranslation("narrator");
	const { t: ts } = useTranslation("settings");
	const { t: tc } = useTranslation("common");
	const [settingsOpen, setSettingsOpen] = useState(false);
	const { data: settingsData, isLoading: settingsLoading } = useRuntimeSettings();
	const updateSettingsMutation = useUpdateRuntimeSettings();
	const questionReflectionEnabled = settingsData?.agent?.questionReflectionEnabled ?? false;
	const questionReflectionTimeoutMs = settingsData?.agent?.questionReflectionTimeoutMs ?? 300000;
	const settingsDisabled = settingsLoading || updateSettingsMutation.isPending;
	const updateQuestionReflectionEnabled = (enabled: boolean) => {
		updateSettingsMutation.mutate({ agent: { questionReflectionEnabled: enabled } });
	};
	const updateQuestionReflectionTimeout = (secondsValue: string | number) => {
		if (typeof secondsValue !== "number" || !Number.isFinite(secondsValue)) return;
		const timeoutMs = Math.max(10000, Math.min(3600000, Math.round(secondsValue * 1000)));
		updateSettingsMutation.mutate({ agent: { questionReflectionTimeoutMs: timeoutMs } });
	};
	return (
		<>
			<Tooltip label={t("questionReflectionSettings")}>
				<ActionIcon
					size="sm"
					variant="subtle"
					aria-label={t("questionReflectionSettings")}
					onClick={() => setSettingsOpen(true)}
				>
					<IconSettings size={14} />
				</ActionIcon>
			</Tooltip>
			<Modal
				opened={settingsOpen}
				onClose={() => setSettingsOpen(false)}
				title={t("questionReflectionSettings")}
				centered
				size="md"
			>
				<Stack gap="md">
					<Text size="sm" c="dimmed">
						{t("questionReflectionSettingsDesc")}
					</Text>
					<Switch
						label={ts("questionReflectionEnabled")}
						description={ts("questionReflectionEnabledDesc")}
						checked={questionReflectionEnabled}
						onChange={(event) => updateQuestionReflectionEnabled(event.currentTarget.checked)}
						disabled={settingsDisabled}
					/>
					<NumberInput
						label={ts("questionReflectionTimeout")}
						description={ts("questionReflectionTimeoutDesc")}
						value={questionReflectionTimeoutMs / 1000}
						onChange={updateQuestionReflectionTimeout}
						min={10}
						max={3600}
						step={10}
						decimalScale={0}
						suffix="s"
						disabled={settingsDisabled}
					/>
					<Group justify="flex-end">
						<Button variant="default" onClick={() => setSettingsOpen(false)}>
							{tc("close")}
						</Button>
					</Group>
				</Stack>
			</Modal>
		</>
	);
}
