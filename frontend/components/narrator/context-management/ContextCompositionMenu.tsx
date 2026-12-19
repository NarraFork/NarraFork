import { getContextComposition } from "@frontend/lib/api/context-composition";
import { formatCompactNumber } from "@frontend/lib/compact-number";
import {
	Box,
	Button,
	Group,
	Loader,
	Menu,
	NativeSelect,
	SegmentedControl,
	Stack,
	Text,
	Tooltip,
} from "@mantine/core";
import {
	CONTEXT_CATEGORIES,
	type ContextCategory,
	type ContextComposition,
	type ContextSegment,
	contextCharacterPercent,
	isToolCategory,
} from "@shared/context-composition";
import type { ContextUsageSnapshot } from "@shared/context-usage";
import { IconChevronDown } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";

export const CONTEXT_COLORS: Record<ContextCategory, string> = {
	system: "indigo",
	summary: "grape",
	toolDefinition: "violet",
	user: "blue",
	assistant: "teal",
	reasoning: "cyan",
	toolCall: "orange",
	toolResult: "yellow",
	attachment: "pink",
	other: "gray",
};

export function contextTokenShare(
	chars: number,
	totalChars: number,
	totalTokens?: number | null,
): number | null {
	if (
		totalTokens == null ||
		!Number.isFinite(totalTokens) ||
		totalTokens < 0 ||
		!Number.isFinite(totalChars) ||
		totalChars <= 0 ||
		!Number.isFinite(chars) ||
		chars < 0
	)
		return null;
	return (totalTokens * contextCharacterPercent(chars, totalChars)) / 100;
}

export function formatContextTokens(tokens?: number | null): string {
	return tokens != null && Number.isFinite(tokens) && tokens >= 0
		? formatCompactNumber(tokens).compact
		: "—";
}

function formatEstimatedTokens(chars: number, totalChars: number, occupiedTokens?: number) {
	const tokens = contextTokenShare(chars, totalChars, occupiedTokens);
	if (tokens == null) return "—";
	return tokens > 0 && tokens < 1 ? "<1" : `≈${formatContextTokens(tokens)}`;
}

function formatShare(percent: number) {
	if (percent > 0 && percent < 0.01) return "<0.01%";
	return `${percent.toFixed(percent > 0 && percent < 1 ? 2 : 1)}%`;
}

function ToolBreakdown({
	data,
	selected,
	bySegment,
	occupiedTokens,
	labelledBy,
}: {
	data: ContextComposition;
	selected: ContextSegment;
	bySegment: boolean;
	occupiedTokens?: number;
	labelledBy: string;
}) {
	const { t } = useTranslation("narrator");
	const tools = new Map<string | null, number>();
	let remaining = selected.chars;
	// Totals carry only category counts. Never normalize away missing historical detail.
	for (const segment of bySegment ? [selected] : data.segments) {
		if (segment.category !== selected.category) continue;
		for (const { name, chars } of segment.tools ?? []) {
			if (!name || chars <= 0) continue;
			tools.set(name, (tools.get(name) ?? 0) + chars);
			remaining -= chars;
		}
	}
	if (!tools.size || remaining < 0) {
		return (
			<Text size="xs" c="dimmed">
				{t("contextComposition.tools.unavailable")}
			</Text>
		);
	}
	if (remaining > 0) tools.set(null, remaining);
	return (
		<Box
			role="region"
			aria-labelledby={labelledBy}
			tabIndex={0}
			style={{ maxHeight: "min(220px, 32dvh)", overflowY: "auto" }}
			onKeyDown={(event) => {
				// Let arrow keys scroll this region instead of moving focus to a Menu.Item.
				if (event.key === "ArrowDown" || event.key === "ArrowUp") event.stopPropagation();
			}}
		>
			<table
				style={{
					width: "100%",
					tableLayout: "fixed",
					borderSpacing: 0,
					textAlign: "end",
					fontSize: "var(--mantine-font-size-xs)",
					fontVariantNumeric: "tabular-nums",
				}}
			>
				<thead style={{ position: "sticky", top: 0, background: "var(--mantine-color-body)" }}>
					<tr>
						<th scope="col" style={{ textAlign: "start", width: "34%" }}>
							{t("contextComposition.tools.name")}
						</th>
						<th scope="col" style={{ width: "20%" }}>
							{t("contextComposition.tools.tokens")}
						</th>
						<th scope="col" style={{ width: "22%" }}>
							{bySegment
								? t("contextComposition.tools.segmentShare")
								: t("contextComposition.tools.categoryShare")}
						</th>
						<th scope="col">{t("contextComposition.tools.contextShare")}</th>
					</tr>
				</thead>
				<tbody>
					{[...tools]
						.sort((a, b) => b[1] - a[1])
						.map(([name, chars]) => {
							const share = contextCharacterPercent(chars, selected.chars);
							const color = name ? CONTEXT_COLORS[selected.category] : "gray";
							return (
								<tr key={name ?? ""}>
									<th
										scope="row"
										style={{
											textAlign: "start",
											overflowWrap: "anywhere",
											fontWeight: 500,
											paddingBlock: 5,
										}}
									>
										{name ?? t("contextComposition.tools.unattributed")}
									</th>
									<td>{formatEstimatedTokens(chars, data.totalChars, occupiedTokens)}</td>
									<td>
										{formatShare(share)}
										<div
											aria-hidden
											style={{
												height: 3,
												borderRadius: 3,
												background: `linear-gradient(to right, var(--mantine-color-${color}-6) ${share}%, var(--mantine-color-default-hover) 0)`,
											}}
										/>
									</td>
									<td>{formatShare(contextCharacterPercent(chars, data.totalChars))}</td>
								</tr>
							);
						})}
				</tbody>
			</table>
		</Box>
	);
}

export function ContextCompositionView({
	data,
	totalTokens,
	snapshot,
	mode: controlledMode,
	onModeChange,
}: {
	data: ContextComposition;
	totalTokens?: number | null;
	snapshot?: ContextUsageSnapshot | null;
	mode?: string;
	onModeChange?: (value: string) => void;
}) {
	const { t } = useTranslation("narrator");
	const [localMode, setLocalMode] = useState("category");
	const mode = controlledMode ?? localMode;
	// Legend buttons always select a whole category, even in sequence mode.
	const [selection, setSelection] = useState<ContextCategory | number | null>(null);
	const statusId = useId();
	// biome-ignore lint/correctness/useExhaustiveDependencies: selection belongs to this generation and display mode
	useEffect(() => setSelection(null), [data.generation, mode]);
	const bySegment = typeof selection === "number";
	const selected = bySegment
		? data.segments[selection]
		: data.totals.find((item) => item.category === selection);
	const selectionProps = (
		category: ContextCategory,
		target: ContextCategory | number = category,
	) => {
		const expanded = isToolCategory(category) ? selection === target : undefined;
		return {
			"aria-expanded": expanded,
			onClick: () => setSelection(expanded ? null : target),
		};
	};
	let offset = 0;
	const segments = mode === "category" ? data.totals : data.segments;
	const validTokens = (tokens?: number | null): tokens is number =>
		tokens != null && Number.isFinite(tokens) && tokens >= 0;
	/** Occupancy is whichever number is known to be newest; the live snapshot leads. */
	const occupiedTokens = [snapshot?.occupiedTokens, data.usage?.occupiedTokens, totalTokens].find(
		validTokens,
	);
	const describe = (category: ContextCategory, chars: number) => {
		const tokens = formatEstimatedTokens(chars, data.totalChars, occupiedTokens);
		const share = formatShare(contextCharacterPercent(chars, data.totalChars));
		return `${t(`contextComposition.categories.${category}`)} · ${tokens} · ${share}`;
	};
	const toolSegments =
		mode === "sequence"
			? segments.flatMap(({ category, chars, tools }, index) => {
					if (chars <= 0 || !isToolCategory(category)) return [];
					const name = tools?.length
						? `${tools[0].name}${tools.length > 1 ? ` +${tools.length - 1}` : ""}`
						: "";
					const label = [
						`#${index + 1}`,
						t(`contextComposition.categories.${category}`),
						name,
						formatEstimatedTokens(chars, data.totalChars, occupiedTokens),
					]
						.filter(Boolean)
						.join(" · ");
					return [{ value: String(index), label }];
				})
			: [];
	return (
		<Stack gap="sm">
			<Group justify="space-between">
				<Text size="sm" fw={600} data-testid="context-composition-total">
					{occupiedTokens != null && Number.isFinite(occupiedTokens) && occupiedTokens >= 0
						? "~"
						: ""}
					{formatContextTokens(occupiedTokens)}
				</Text>
				<SegmentedControl
					value={mode}
					onChange={(value) => {
						setLocalMode(value);
						onModeChange?.(value);
					}}
					aria-label={t("contextComposition.order")}
					data={[
						{ value: "category", label: t("contextComposition.byCategory") },
						{ value: "sequence", label: t("contextComposition.bySequence") },
					]}
				/>
			</Group>
			<Box
				data-testid="context-composition-bar"
				aria-label={t("contextComposition.title")}
				style={{
					display: "flex",
					height: 32,
					borderRadius: 6,
					overflow: "hidden",
					background: "var(--mantine-color-default-hover)",
				}}
			>
				{segments.map((segment, index) => {
					if (segment.chars <= 0) return null;
					const key = `${mode}-${segment.category}-${offset}`;
					offset += segment.chars;
					const label = describe(segment.category, segment.chars);
					const props = selectionProps(
						segment.category,
						mode === "sequence" ? index : segment.category,
					);
					return (
						<Tooltip key={key} label={label} withArrow>
							<Box
								component="button"
								type="button"
								aria-label={label}
								{...props}
								style={{
									width: `${contextCharacterPercent(segment.chars, data.totalChars)}%`,
									flexShrink: 0,
									height: "100%",
									border: 0,
									padding: 0,
									cursor: "pointer",
									boxShadow: props["aria-expanded"]
										? "inset 0 -3px var(--mantine-color-text)"
										: undefined,
									background: `var(--mantine-color-${CONTEXT_COLORS[segment.category]}-6)`,
								}}
							/>
						</Tooltip>
					);
				})}
			</Box>
			{/* A proportional segment can round to zero pixels. Keep its original index accessible. */}
			{toolSegments.length > 0 && (
				<NativeSelect
					aria-label={t("contextComposition.tools.selectSegment")}
					styles={{ input: { minHeight: 44, textOverflow: "ellipsis" } }}
					value={bySegment && isToolCategory(selected?.category) ? String(selection) : ""}
					onChange={({ currentTarget }) =>
						setSelection(currentTarget.value === "" ? null : Number(currentTarget.value))
					}
					onKeyDown={(event) => {
						if (event.key === "ArrowDown" || event.key === "ArrowUp") event.stopPropagation();
					}}
				>
					<option value="">{t("contextComposition.tools.selectSegment")}</option>
					{toolSegments.map(({ value, label }) => (
						<option key={value} value={value}>
							{label}
						</option>
					))}
				</NativeSelect>
			)}
			{selected && (
				<Stack gap={4}>
					<Text id={statusId} size="xs" role="status">
						{describe(selected.category, selected.chars)}
					</Text>
					{isToolCategory(selected.category) && (
						<ToolBreakdown
							key={selection}
							data={data}
							selected={selected}
							bySegment={bySegment}
							occupiedTokens={occupiedTokens}
							labelledBy={statusId}
						/>
					)}
				</Stack>
			)}
			<Group gap="xs">
				{CONTEXT_CATEGORIES.map((category) => {
					const item = data.totals.find((segment) => segment.category === category);
					if (!item || item.chars <= 0) return null;
					const label = describe(category, item.chars);
					const props = selectionProps(category);
					return (
						<Tooltip key={category} label={label} withArrow>
							<Button variant="light" size="compact-xs" color={CONTEXT_COLORS[category]} {...props}>
								{label}
								{props["aria-expanded"] != null && (
									<IconChevronDown
										size={12}
										aria-hidden
										style={{
											marginInlineStart: 4,
											transform: props["aria-expanded"] ? "rotate(180deg)" : undefined,
										}}
									/>
								)}
							</Button>
						</Tooltip>
					);
				})}
			</Group>
		</Stack>
	);
}

export function ContextCompositionPanel({
	opened,
	narratorId,
	totalTokens,
	snapshot,
}: {
	opened: boolean;
	narratorId: string;
	totalTokens?: number | null;
	snapshot?: ContextUsageSnapshot | null;
}) {
	const { t } = useTranslation("narrator");
	const qc = useQueryClient();
	const [mode, setMode] = useState("category");
	const queryKey = ["contextComposition", narratorId];
	const query = useQuery({
		queryKey,
		queryFn: ({ signal }) => getContextComposition(narratorId, signal),
		enabled: opened,
		staleTime: 0,
		retry: false,
		refetchInterval: (state) => (state.state.data?.pending ? 300 : false),
	});
	const data = query.data;
	return (
		<Stack gap="sm" data-testid="context-composition-panel">
			<Group justify="space-between">
				<Text size="sm" fw={600}>
					{t("contextComposition.title")}
				</Text>
				{query.isFetching && <Loader size="xs" aria-label={t("contextComposition.loading")} />}
				<Button
					size="compact-xs"
					variant="subtle"
					data-testid="context-composition-refresh"
					disabled={query.isFetching}
					onClick={() => void qc.resetQueries({ queryKey, exact: true })}
				>
					{t("contextComposition.refresh")}
				</Button>
			</Group>
			{query.isError && (
				<Group gap="xs">
					<Text size="sm" c="red">
						{t("contextComposition.error")}
					</Text>
					<Button size="compact-xs" onClick={() => void query.refetch()}>
						{t("contextComposition.retry")}
					</Button>
				</Group>
			)}
			{data && (
				<ContextCompositionView
					data={data}
					totalTokens={totalTokens}
					snapshot={snapshot}
					mode={mode}
					onModeChange={setMode}
				/>
			)}
		</Stack>
	);
}

export function ContextCompositionMenu({
	narratorId,
	totalTokens,
	snapshot,
	target,
	children,
}: {
	narratorId: string;
	totalTokens?: number | null;
	snapshot?: ContextUsageSnapshot | null;
	target: ReactNode;
	children?: ReactNode;
}) {
	const [opened, setOpened] = useState(false);
	return (
		<Menu
			position="top-start"
			width={420}
			opened={opened}
			onChange={setOpened}
			middlewares={{ size: { padding: 8 } }}
		>
			<Menu.Target>{target}</Menu.Target>
			<Menu.Dropdown
				data-testid="context-composition-menu"
				style={{
					maxWidth: "calc(100vw - 16px)",
					maxHeight: "calc(100dvh - 24px)",
					overflowY: "auto",
				}}
			>
				{opened && (
					<Box p="xs">
						<ContextCompositionPanel
							opened
							narratorId={narratorId}
							totalTokens={totalTokens}
							snapshot={snapshot}
						/>
					</Box>
				)}
				<Menu.Divider />
				{children}
			</Menu.Dropdown>
		</Menu>
	);
}
