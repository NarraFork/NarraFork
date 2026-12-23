import { Alert, Button, Group, Popover, Stack, Text } from "@mantine/core";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
	QuestionLayoutContext,
	type QuestionLines,
	type TranscriptQuestionLayout,
} from "./transcript-question-layout";

/** A compact first paint cannot fit the whole question while its private lookup runs. */
export function ProjectedReceipt({ status }: { status: "answered" | "dismissed" | "withdrawn" }) {
	const { t } = useTranslation("narrator");
	return (
		<Group h="100%" role="status">
			<Text size="xs" truncate style={{ fontSize: 12, lineHeight: "18px" }}>
				{t(status === "answered" ? "answered" : `asyncQuestionState_${status}`)}
			</Text>
		</Group>
	);
}
/** Line breaks are shared with the live controls. A fallback glyph must not widen the row. */
export function QuestionText({ layout }: { layout: QuestionLines }) {
	const scrollable = layout.visibleLines !== undefined && layout.visibleLines < layout.lines.length;
	return (
		<span
			data-question-context={layout.visibleLines !== undefined ? "" : undefined}
			tabIndex={scrollable ? 0 : undefined}
			style={{
				display: "block",
				whiteSpace: "pre",
				overflowX: "auto",
				overflowY: scrollable ? "auto" : undefined,
				scrollbarWidth: scrollable ? "thin" : "none",
				font: layout.font,
				letterSpacing: layout.letterSpacing,
				lineHeight: `${layout.lineHeight}px`,
				height: (layout.visibleLines ?? layout.lines.length) * layout.lineHeight,
			}}
		>
			{layout.lines.join("\n")}
		</span>
	);
}

/** The full explanation and any retained draft remain readable on touch and keyboard. */
export function QuestionNotice({ label, children }: { label: string; children: ReactNode }) {
	return (
		<Popover width="min(22rem, 90vw)" withArrow shadow="md" trapFocus returnFocus>
			<Popover.Target>
				<Button
					type="button"
					size="xs"
					color="red"
					variant="light"
					px={6}
					style={{ fontSize: 12, minWidth: 0 }}
					styles={{ label: { letterSpacing: 0 } }}
				>
					{label}
				</Button>
			</Popover.Target>
			<Popover.Dropdown
				style={{ maxHeight: "min(60vh, 24rem)", overflowY: "auto", overflowWrap: "anywhere" }}
			>
				{children}
			</Popover.Dropdown>
		</Popover>
	);
}
/** Only the original message is readable before the private lookup succeeds.
 * Keep its prompts visible while the editor is loading, absent or no longer writable.
 * The input line becomes the question type, the action line becomes the status. */
export function ProjectedQuestion({
	layout,
	status,
	action,
	retry,
	error,
	nested = false,
	footer,
}: {
	layout: TranscriptQuestionLayout;
	status?: string;
	action?: ReactNode;
	retry?: () => void;
	error?: string;
	nested?: boolean;
	footer?: ReactNode;
}) {
	const { t } = useTranslation("narrator");
	const label = error ? t("inlineQuestion.failed") : (status ?? t("inlineQuestion.title"));
	return (
		<QuestionLayoutContext.Provider value={undefined}>
			<Stack gap={16} data-question-projection="">
				{!nested && layout.context && <QuestionText layout={layout.context} />}
				<Alert color={error ? "red" : "gray"} radius="md" role="group">
					<Stack gap={16}>
						{layout.questions.map((q, i) => (
							<Stack key={i} gap={10}>
								<QuestionText layout={q.header} />
								{q.description && <QuestionText layout={q.description} />}
								{q.options.length > 0 && (
									<Stack gap={4} role="list">
										{q.options.map((option, j) => (
											<div
												key={j}
												role="listitem"
												style={{ paddingInlineStart: 32, position: "relative", minHeight: 20 }}
											>
												<span
													aria-hidden
													style={{
														position: "absolute",
														insetInlineStart: 4,
														lineHeight: `${option.header.lineHeight}px`,
														color: "var(--mantine-color-dimmed)",
														fontSize: 12,
													}}
												>
													{j + 1}.
												</span>
												<QuestionText layout={option.header} />
												{option.description && (
													<div style={{ marginTop: 5 }}>
														<QuestionText layout={option.description} />
													</div>
												)}
											</div>
										))}
									</Stack>
								)}
								<Group
									h={q.answerHeight}
									gap={6}
									wrap="nowrap"
									c="dimmed"
									style={{ fontSize: 12, lineHeight: "16px", letterSpacing: 0 }}
								>
									{layout.questions.length > 1 && (
										<span>
											{t("compactQuestion.progress", {
												index: i + 1,
												total: layout.questions.length,
											})}{" "}
											·
										</span>
									)}
									<span>
										{t(
											!q.options.length
												? "inlineQuestion.text"
												: q.multiSelect
													? "inlineQuestion.multiple"
													: "inlineQuestion.single",
										)}
									</span>
								</Group>
							</Stack>
						))}
						{layout.countdownHeight > 0 && (
							<Text size="xs" truncate style={{ lineHeight: `${layout.countdownHeight}px` }}>
								{t("questionReflectionCancelled")}
							</Text>
						)}
						{footer ?? (
							<Group
								h={layout.buttonHeight}
								gap={8}
								wrap="nowrap"
								justify="space-between"
								role={error ? "alert" : "status"}
							>
								{error ? (
									<QuestionNotice label={label}>{error}</QuestionNotice>
								) : (
									<Text
										truncate
										size="xs"
										title={label}
										style={{ minWidth: 0, fontSize: 12, lineHeight: "18px", letterSpacing: 0 }}
									>
										{label}
									</Text>
								)}
								{retry ? (
									<Button
										size="xs"
										variant="subtle"
										onClick={retry}
										title={t("humanAttentionRetry")}
										px={6}
										style={{ flexShrink: 0, fontSize: 12 }}
										styles={{ label: { letterSpacing: 0 } }}
									>
										{t("common:retry")}
									</Button>
								) : (
									action
								)}
							</Group>
						)}
					</Stack>
				</Alert>
			</Stack>
		</QuestionLayoutContext.Provider>
	);
}
