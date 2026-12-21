import { ApiError } from "@frontend/lib/api/client";
import { narratorsApi } from "@frontend/lib/api/narrators";
import { Button, Group, Modal, Stack, Text, UnstyledButton } from "@mantine/core";
import type { HistoryDetailPage } from "@shared/history-display";
import { toolDisplayName } from "@shared/tool-display-name";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { lazy, type ReactNode, Suspense, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { HistoryFallbackData } from "./measure/measure-system-simple";
import type { VListDataSource } from "./vlist-data-source";

export { HistoryDetailContext } from "./render/RenderHistoryFallback";

const ToolCallInspector = lazy(() =>
	import("../tool-call/ToolCallInspector").then((module) => ({
		default: module.ToolCallInspector,
	})),
);

type DetailRequest = { narratorId: string; target: HistoryFallbackData };

/** Owned by the list, not a virtual row. Changing the host retires private content immediately. */
export function useVListHistoryDetail(hostId: string, dataSource: VListDataSource | undefined) {
	// Public shares and chat hosts must never fall through to private history APIs.
	const narratorId = dataSource ? undefined : hostId;
	const [request, setRequest] = useState<DetailRequest>();
	const open = useCallback(
		(target: HistoryFallbackData) => {
			if (narratorId) setRequest({ narratorId, target });
		},
		[narratorId],
	);
	useEffect(() => {
		setRequest((current) => (current?.narratorId === narratorId ? current : undefined));
	}, [narratorId]);
	return {
		open: narratorId ? open : null,
		modal:
			request && request.narratorId === narratorId ? (
				<HistoryDetailModal
					key={`${request.target.messageId}:${request.target.bodyRevision}:${request.target.stateRevision}`}
					{...request}
					onClose={() => setRequest(undefined)}
				/>
			) : null,
	};
}

// Keep only the server cursors for Back, never an accumulated message or tool list.
type Cursor<T> = { page: number; value?: T; previous?: Cursor<T> };

function PageSection<T>({
	title,
	cursor,
	next,
	pending,
	onChange,
	children,
}: {
	title: string;
	cursor: Cursor<T>;
	next: T | null;
	pending: boolean;
	onChange: (next: Cursor<T>) => void;
	children: ReactNode;
}) {
	const { t } = useTranslation("narrator");
	const previous = cursor.previous;
	return (
		<section aria-label={title}>
			<Group justify="space-between" gap="xs" mb={6}>
				<Text size="sm" fw={600}>
					{title}
				</Text>
				{!pending && (previous || next != null) && (
					<Group gap="xs">
						<Button
							size="compact-xs"
							variant="subtle"
							disabled={!previous}
							onClick={() => previous && onChange(previous)}
						>
							{t("historyDetail.previous")}
						</Button>
						<Text size="xs">{t("historyDetail.page", { page: cursor.page })}</Text>
						<Button
							size="compact-xs"
							variant="subtle"
							disabled={next == null}
							onClick={() =>
								next != null && onChange({ page: cursor.page + 1, value: next, previous: cursor })
							}
						>
							{t("historyDetail.next")}
						</Button>
					</Group>
				)}
			</Group>
			<div
				key={cursor.page}
				style={{ maxHeight: "32dvh", overflow: "auto", overscrollBehavior: "contain" }}
			>
				{pending ? (
					<Text role="status" size="sm">
						{t("common:loading")}
					</Text>
				) : (
					children
				)}
			</div>
		</section>
	);
}

function HistoryDetailModal({
	narratorId,
	target,
	onClose,
}: DetailRequest & { onClose: () => void }) {
	const { t } = useTranslation(["narrator", "common"]);
	const { messageId, bodyRevision, stateRevision } = target;
	const [text, setText] = useState<Cursor<number>>({ page: 1 });
	const [tools, setTools] = useState<Cursor<string>>({ page: 1 });
	const [selected, select] = useState<HistoryDetailPage["tools"][number]>();
	// One bounded packet, two independent cursors. The server counts Unicode code
	// points, so never derive offsets from the JS string's UTF-16 length.
	const { data, error, refetch } = useQuery({
		queryKey: [
			"history-detail",
			narratorId,
			messageId,
			bodyRevision,
			stateRevision,
			text.value,
			tools.value,
		],
		queryFn: async ({ signal }) => {
			const cursors = { offset: text.value, afterToolId: tools.value };
			const page = await narratorsApi.getHistoryDetail(narratorId, messageId, {
				bodyRevision,
				stateRevision,
				...cursors,
				signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
			});
			return { ...page, ...cursors };
		},
		// Keep the unchanged pane mounted, including its scroll position. The
		// changed pane shows a loading state, never the previous page as the next.
		placeholderData: keepPreviousData,
		retry: false,
		staleTime: Infinity,
		gcTime: 0,
	});
	const status = error instanceof ApiError ? error.status : 0;
	const problem =
		status === 409
			? t("historyDetail.changed")
			: status === 413
				? t("historyDetail.tooLarge")
				: [401, 403, 404].includes(status)
					? t("historyDetail.unavailable")
					: null;
	const modal = (
		<Modal
			opened
			onClose={onClose}
			size="xl"
			title={t("historyDetail.title")}
			closeButtonProps={{ "aria-label": t("common:close") }}
		>
			{error ? (
				<Group gap="xs">
					<Text role="alert" size="sm">
						{problem ?? t("historyDetail.failed")}
					</Text>
					{!problem && (
						<Button size="xs" onClick={() => void refetch()}>
							{t("common:retry")}
						</Button>
					)}
				</Group>
			) : !data ? (
				<Text role="status" size="sm">
					{t("common:loading")}
				</Text>
			) : (
				<Stack>
					<PageSection
						title={t("historyDetail.text")}
						cursor={text}
						next={data.nextOffset}
						pending={text.value !== data.offset}
						onChange={setText}
					>
						{data.text ? (
							<pre style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
								{data.text}
							</pre>
						) : (
							<Text size="sm" c="dimmed">
								{t("historyDetail.noText")}
							</Text>
						)}
					</PageSection>
					<PageSection
						title={t("historyDetail.tools")}
						cursor={tools}
						next={data.nextToolId}
						pending={tools.value !== data.afterToolId}
						onChange={setTools}
					>
						{data.tools.length === 0 && (
							<Text size="sm" c="dimmed">
								{t("historyDetail.noTools")}
							</Text>
						)}
						{data.tools.map((tool) => (
							<UnstyledButton key={tool.id} w="100%" py={6} onClick={() => select(tool)}>
								<Group gap="xs" wrap="nowrap">
									<Text span size="sm" c="indigo" truncate>
										{toolDisplayName(tool.toolName)}
									</Text>
									<Text span size="xs" c="dimmed" truncate style={{ flex: 1 }}>
										{tool.toolUseId}
									</Text>
									<Text span size="xs" truncate>
										{tool.status}
									</Text>
								</Group>
							</UnstyledButton>
						))}
					</PageSection>
				</Stack>
			)}
		</Modal>
	);
	// Keep both cursors when returning from an inspector. Never fetch a call by
	// provider id alone, or broadcast a private request to other mounted hosts.
	if (!selected) return modal;
	return (
		<Suspense fallback={modal}>
			<ToolCallInspector
				narratorId={narratorId}
				messageId={messageId}
				toolCallId={selected.id}
				toolUseId={selected.toolUseId}
				opened
				onClose={() => select(undefined)}
			/>
		</Suspense>
	);
}
