import { useConfirmDialog } from "@frontend/components/common/confirm-dialog-context";
import {
	ActionIcon,
	Anchor,
	Box,
	Center,
	Group,
	Loader,
	NumberInput,
	ScrollArea,
	SegmentedControl,
	Text,
} from "@mantine/core";
import { useHotkeys } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import type { OutlineBoardTask } from "@shared/outline-task-board";
import { IconChecklist, IconInfoCircle, IconLock, IconX } from "@tabler/icons-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCurrentUser } from "../../../hooks/useAuth";
import {
	useNarrator,
	useUpdateBehaviorFence,
	useUpdateReflectionOverrides,
} from "../../../hooks/useNarrator";
import { useRuntimeSettings } from "../../../hooks/useRuntimeSettings";
import {
	useSpecFile,
	useSpecFiles,
	useSpecOutlineBehavior,
	useSpecOutlineSwitchedOff,
	useSpecTasks,
	useUpdateSpecFile,
} from "../../../hooks/useSpec";
import { useSpecImportStatus } from "../../../hooks/useSpecImport";
import { useNarratorCurrentTask } from "../../../hooks/useTaskBoard";
import { useUpdateRuntimeSettings } from "../../../hooks/useUpdateRuntimeSettings";
import type { SpecOutlineBehavior, SpecTaskItem } from "../../../lib/api/spec";
import { outlineTargetHref } from "../../../lib/outline-href";
import { isOpenClick, useOutlineOpener, wantsNewPanel } from "../../../lib/outline-opener";
import { SessionTaskBoard } from "../../outline/task-board/TaskBoardViews";
import { MarkdownContent } from "../markdown/MarkdownContent";
import { NarratorPanelVisibilityProvider } from "../narrator-panel-visibility";
import type { SpecEditorMode } from "./spec-editor-mode";
import { registerSpecFileSelector } from "./spec-file-reveal";
import {
	FIXED_DOC_PATHS,
	orderSpecDocFiles,
	reorderSpecTabGroup,
	type SpecTabGroup,
	toggleSpecTabPin,
} from "./spec-tab-order";
import { SpecFileTabStrip, type SpecTabChip } from "./SpecFileTabStrip";
import { SpecImportBanner } from "./SpecImportBanner";
import { SpecLossNotice } from "./SpecLossFindings";
import { SpecTaskBoard } from "./SpecTaskBoard";
import { useSpecTabLayout } from "./useSpecTabLayout";

const SpecDocumentEditor = lazy(() =>
	import("./SpecDocumentEditor").then((m) => ({ default: m.SpecDocumentEditor })),
);

interface SpecPanelProps {
	narratorId: string;
	onClose: () => void;
	/**
	 * When true (dock surface), suppress this panel's own title bar — the dock's
	 * ToolPanelShell provides the single header. The file-tabs row stays as the content top row.
	 */
	chromeless?: boolean;
	/**
	 * Whether the panel is shown (a dock tab behind another stays mounted). Given to the outline
	 * task board only, which marks as seen what was on screen (outline P2 PR 9b); default shown.
	 */
	visible?: boolean;
}

const TASKS_URI = "spec://tasks.json";

/**
 * The session's task panel. A session whose tasks live in the outline shows the task board (outline
 * P2 PR 5: it replaces the Spec task list), with its old Spec files (the plugins' SOP fence, old
 * notes) one click away, read-only; a Dynamic Spec session shows the Spec files as before.
 */
export function SpecPanel(props: SpecPanelProps) {
	const current = useNarratorCurrentTask(props.narratorId);
	const [legacy, setLegacy] = useState(false);
	if (current.isLoading)
		return (
			<Center h="100%">
				<Loader size="sm" />
			</Center>
		);
	if (current.data?.backend === "outline" && !legacy)
		return <OutlineTasksPanel {...props} onShowLegacy={() => setLegacy(true)} />;
	return (
		<SpecFilesPanel
			{...props}
			onBackToBoard={current.data?.backend === "outline" ? () => setLegacy(false) : undefined}
		/>
	);
}

/** An outline session's task board, with the continuation mode and a way to the old Spec files. */
function OutlineTasksPanel({
	narratorId,
	onClose,
	chromeless = false,
	visible = true,
	onShowLegacy,
}: SpecPanelProps & { onShowLegacy: () => void }) {
	const { t } = useTranslation("outline");
	const opener = useOutlineOpener();
	const openTask = useCallback(
		(task: OutlineBoardTask) => {
			const state = {
				spaceId: task.spaceId,
				blockId: task.id,
				pageId: task.pageId,
				view: "all" as const,
			};
			if (opener?.open(state)) return;
			window.location.assign(
				outlineTargetHref({ kind: "block", spaceId: task.spaceId, blockId: task.id }),
			);
		},
		[opener],
	);
	return (
		<Box
			h="100%"
			style={{ display: "flex", flexDirection: "column", overflow: "hidden" }}
			data-testid="outline-tasks-panel"
		>
			{!chromeless && (
				<Group
					gap={6}
					px="xs"
					py={4}
					wrap="nowrap"
					style={{ flexShrink: 0, borderBottom: "1px solid var(--mantine-color-default-border)" }}
				>
					<IconChecklist size={15} color="var(--mantine-color-indigo-4)" />
					<Text size="xs" fw={600}>
						{t("board.title")}
					</Text>
					<Box style={{ flex: 1 }} />
					<ActionIcon size="sm" variant="subtle" color="gray" onClick={onClose}>
						<IconX size={14} />
					</ActionIcon>
				</Group>
			)}
			<SpecLossNotice narratorId={narratorId} />
			<ScrollArea style={{ flex: 1 }}>
				<AutoContinuationControl narratorId={narratorId} />
				<Box px="xs" pb="xs">
					<NarratorPanelVisibilityProvider value={visible}>
						<SessionTaskBoard narratorId={narratorId} onOpenTask={openTask} />
					</NarratorPanelVisibilityProvider>
					<Anchor
						component="button"
						type="button"
						size="xs"
						c="dimmed"
						mt="sm"
						onClick={onShowLegacy}
						data-testid="outline-tasks-legacy"
					>
						{t("board.legacy.show")}
					</Anchor>
				</Box>
			</ScrollArea>
		</Box>
	);
}

/**
 * The Spec files. With `onBackToBoard` (an outline session's old files) they are read only: every
 * file is shown as a preview, with no editor, save, reload or task controls (the server refuses
 * those writes with `SPEC_IN_OUTLINE_SESSION`).
 */
function SpecFilesPanel({
	narratorId,
	onClose,
	chromeless = false,
	onBackToBoard,
}: SpecPanelProps & { onBackToBoard?: () => void }) {
	const { t } = useTranslation("narrator");
	const confirm = useConfirmDialog();
	const { data: files } = useSpecFiles(narratorId);
	const { data: outlineBehavior } = useSpecOutlineBehavior(narratorId);
	const { data: outlineSwitchedOff } = useSpecOutlineSwitchedOff(narratorId);
	const [selectedUri, setSelectedUri] = useState<string>(TASKS_URI);
	const isTasksFile = selectedUri === TASKS_URI;

	const {
		data: fileData,
		isLoading: fileLoading,
		error: fileError,
	} = useSpecFile(narratorId, isTasksFile ? "" : selectedUri);
	const { data: tasksData, isLoading: tasksLoading } = useSpecTasks(narratorId);
	const updateFile = useUpdateSpecFile(narratorId);
	const { layout: tabLayout, save: saveTabLayout } = useSpecTabLayout(narratorId);

	// Look up UI-editability from the file list metadata so it is known even
	// before the file content query resolves.
	const selectedMeta = useMemo(
		() => files?.find((f) => f.uri === selectedUri),
		[files, selectedUri],
	);

	// Local editing state
	const [editContent, setEditContent] = useState<string>("");
	// Mirrors editContent synchronously: a save fired right after a keystroke (Ctrl+S from an
	// editor's own key handler) runs before React re-renders and must not save the older text.
	const editContentRef = useRef("");
	// Which document editContent belongs to. Until the selected file's content has been copied
	// in, the editor is not rendered, so it never shows (or saves) another file's text.
	const [loadedDoc, setLoadedDoc] = useState<{ uri: string; path: string } | null>(null);
	const [editTasks, setEditTasks] = useState<SpecTaskItem[]>([]);
	const [dirty, setDirty] = useState(false);
	// `dirty` as of the latest edit, readable before the re-render: the source editor's own
	// Ctrl+S calls handleSave directly, and an unchanged document must not be saved again
	// (each save is a new revision and pings the agent).
	const dirtyRef = useRef(false);
	dirtyRef.current = dirty;
	const baseRevisionRef = useRef<string | null>(null);
	// One save at a time: a second request would carry the same base revision and 409.
	const saveInFlightRef = useRef(false);
	// Source / split / rich, as last picked in this panel. Spec documents open in source mode.
	const [docEditorMode, setDocEditorMode] = useState<SpecEditorMode>("source");
	// Monotonic edit counter. A save captures the version it is persisting; if the
	// user edits again while the request is in flight the version advances, so on
	// success we only clear `dirty` when nothing changed meanwhile — otherwise the
	// newer edits would be silently treated as saved and lost on reload.
	const editVersionRef = useRef(0);
	// Bumped whenever we accept fresh server content, so the editor resets.
	const [docRevisionKey, setDocRevisionKey] = useState<string>("");

	// UI editability comes from the file metadata (available from the list even
	// before the detail query resolves), falling back to the loaded file.
	const uiEditable = fileData?.uiEditable ?? selectedMeta?.uiEditable ?? true;
	// Agent-readonly: the assistant's tools can't write it (e.g. behavior_fence).
	const isAgentReadonly = fileData?.readonly ?? selectedMeta?.readonly ?? false;
	// An outline session's old Spec files: read only, every one of them.
	const readOnly = onBackToBoard !== undefined;
	// Preview-only in the UI: read only, or not a task file and not UI-editable.
	const isPreviewOnly = readOnly || (!isTasksFile && !uiEditable);
	// Show the behavior-fence hint: agent-readonly but the user may still edit it.
	const showFenceEditHint = !isTasksFile && isAgentReadonly && uiEditable;

	// Sync tasks from server (only when not dirty, to avoid clobbering local edits)
	useEffect(() => {
		if (isTasksFile && tasksData && !dirty) {
			setEditTasks(tasksData.document.tasks);
			baseRevisionRef.current = tasksData.revisionId;
		}
	}, [isTasksFile, tasksData, dirty]);

	// Sync file content from server
	useEffect(() => {
		if (!isTasksFile && fileData && !dirty) {
			setEditContent(fileData.content);
			editContentRef.current = fileData.content;
			setLoadedDoc({ uri: fileData.uri, path: fileData.path });
			baseRevisionRef.current = fileData.revisionId;
			setDocRevisionKey(`${fileData.uri}:${fileData.revisionId ?? "builtin"}`);
		}
	}, [isTasksFile, fileData, dirty]);

	// File tabs: tasks first, then editable/readonly docs
	const docFiles = useMemo(() => {
		if (!files) return [];
		return files.filter((f) => f.uri !== TASKS_URI);
	}, [files]);

	// 标签条数据：内置文档固定在前，其余文档按用户排布（置顶 + 拖拽顺序）展示。
	const tabChips = useMemo<SpecTabChip[]>(() => {
		const pinnedPaths = new Set(tabLayout.pinned);
		const fixedPaths = new Set(FIXED_DOC_PATHS);
		const chips: SpecTabChip[] = [
			{
				uri: TASKS_URI,
				path: "tasks.json",
				label: t("spec.tabTasks"),
				kind: "tasks",
				movable: false,
			},
		];
		for (const file of orderSpecDocFiles(docFiles, tabLayout)) {
			chips.push({
				uri: file.uri,
				path: file.path,
				label:
					file.path === "behavior_fence"
						? t("spec.tabBehaviorFence")
						: file.path.replace(/\.md$/, ""),
				kind: "doc",
				locked: file.readonly,
				pinned: pinnedPaths.has(file.path),
				movable: !fixedPaths.has(file.path),
			});
		}
		return chips;
	}, [docFiles, tabLayout, t]);

	const handleSelectFile = useCallback(
		async (uri: string) => {
			if (uri === selectedUri) return;
			if (dirty) {
				const ok = await confirm({
					title: t("spec.unsavedTitle"),
					message: t("spec.unsavedMessage"),
					confirmLabel: t("spec.discardConfirm"),
					cancelLabel: t("spec.keepEditing"),
					confirmColor: "red",
				});
				if (!ok) return;
			}
			setDirty(false);
			setSelectedUri(uri);
		},
		[selectedUri, dirty, confirm, t],
	);

	/**
	 * Publish the selector so a chat row can reveal one file (see `spec-file-reveal`).
	 *
	 * Deliberately `handleSelectFile` and not a raw `setSelectedUri`: the unsaved-edits
	 * confirmation lives in that handler, and bypassing it would let an external jump
	 * silently discard whatever the reader was typing.
	 */
	useEffect(
		() => registerSpecFileSelector(narratorId, (uri: string) => void handleSelectFile(uri)),
		[narratorId, handleSelectFile],
	);

	const handleTogglePin = useCallback(
		(path: string, pinned: boolean) => {
			saveTabLayout((current) => toggleSpecTabPin(current, path, pinned));
		},
		[saveTabLayout],
	);

	const handleReorderTabs = useCallback(
		(group: SpecTabGroup, paths: string[]) => {
			saveTabLayout((current) => reorderSpecTabGroup(current, group, paths));
		},
		[saveTabLayout],
	);

	const handleSave = useCallback(async () => {
		if (isPreviewOnly || saveInFlightRef.current) return;
		if (!isTasksFile && !dirtyRef.current) return;
		const content = isTasksFile
			? `${JSON.stringify({ tasks: editTasks }, null, "\t")}\n`
			: editContentRef.current;
		const savedVersion = editVersionRef.current;
		saveInFlightRef.current = true;
		try {
			const result = await updateFile.mutateAsync({
				uri: selectedUri,
				content,
				baseRevisionId: baseRevisionRef.current,
				// Behavior-fence and other agent-readonly edits should always ping the
				// agent via the sidecar so it re-aligns its plan.
				notifyAgent: true,
			});
			baseRevisionRef.current = result.revisionId;
			// Only clear dirty if no edit landed after this save started. If the user
			// changed something meanwhile, keep dirty so the newer state can be saved.
			if (editVersionRef.current === savedVersion) {
				setDirty(false);
			}
			// A working narrator gets the edit as a cut-in message right after its
			// current tool call, so say so rather than implying it landed silently.
			notifications.show({
				message: result.interjected ? t("spec.savedInterjected") : t("spec.saved"),
				color: "green",
				autoClose: result.interjected ? 2500 : 1500,
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (msg.includes("conflict") || msg.includes("409")) {
				notifications.show({
					title: t("spec.conflictTitle"),
					message: t("spec.conflictMessage"),
					color: "orange",
					autoClose: 5000,
				});
			} else {
				notifications.show({ title: t("spec.saveError"), message: msg, color: "red" });
			}
		} finally {
			saveInFlightRef.current = false;
		}
	}, [isPreviewOnly, isTasksFile, editTasks, selectedUri, updateFile, t]);

	const handleReload = useCallback(() => {
		setDirty(false);
		// Force re-sync from server data on next effect run
		if (isTasksFile) {
			if (tasksData) {
				setEditTasks(tasksData.document.tasks);
				baseRevisionRef.current = tasksData.revisionId;
			}
		} else if (fileData) {
			setEditContent(fileData.content);
			editContentRef.current = fileData.content;
			setLoadedDoc({ uri: fileData.uri, path: fileData.path });
			baseRevisionRef.current = fileData.revisionId;
			setDocRevisionKey(`${fileData.uri}:${fileData.revisionId ?? "builtin"}:reload:${Date.now()}`);
		}
	}, [isTasksFile, tasksData, fileData]);

	useHotkeys([
		[
			"mod+s",
			(e) => {
				e.preventDefault();
				if (dirty && !isPreviewOnly) handleSave();
			},
		],
	]);

	const handleTasksChange = useCallback((next: SpecTaskItem[]) => {
		editVersionRef.current += 1;
		setEditTasks(next);
		setDirty(true);
	}, []);

	const handleContentChange = useCallback((next: string) => {
		editVersionRef.current += 1;
		editContentRef.current = next;
		dirtyRef.current = true;
		setEditContent(next);
		setDirty(true);
	}, []);

	const loading = isTasksFile ? tasksLoading : fileLoading;
	const docReady = loadedDoc !== null && loadedDoc.uri === selectedUri;

	return (
		<Box h="100%" style={{ display: "flex", flexDirection: "column", overflow: "hidden" }}>
			{/* Header — hidden in the dock (ToolPanelShell provides it); save/reload
			    are hoisted to the shell via onHeaderActionsChange instead. */}
			{!chromeless && (
				<Group
					gap={6}
					px="xs"
					py={4}
					wrap="nowrap"
					style={{ flexShrink: 0, borderBottom: "1px solid var(--mantine-color-default-border)" }}
				>
					<Group gap={4} wrap="nowrap" style={{ flexShrink: 0 }}>
						<IconChecklist size={15} color="var(--mantine-color-indigo-4)" />
						<Text size="xs" fw={600}>
							{t("spec.title")}
						</Text>
					</Group>
					<Box style={{ flex: 1 }} />
					<ActionIcon size="sm" variant="subtle" color="gray" onClick={onClose}>
						<IconX size={14} />
					</ActionIcon>
				</Group>
			)}

			{onBackToBoard ? (
				<>
					<BackToBoard onClick={onBackToBoard} />
					<SpecMovedNotice narratorId={narratorId} />
				</>
			) : (
				<SpecImportBanner narratorId={narratorId} />
			)}
			{/* What a save from the old editor may have lost here (12c): shown, never repaired. */}
			<SpecLossNotice narratorId={narratorId} />
			{/* File tabs */}
			<Box px="xs" py={6} style={{ flexShrink: 0 }}>
				<SpecFileTabStrip
					chips={tabChips}
					activeUri={selectedUri}
					onSelect={handleSelectFile}
					onReorder={handleReorderTabs}
					onTogglePin={handleTogglePin}
				/>
			</Box>

			{/* Content */}
			<Box style={{ flex: 1, minHeight: 0, overflow: "hidden", display: "flex" }}>
				{loading ? (
					<Center style={{ flex: 1 }}>
						<Loader size="sm" />
					</Center>
				) : isPreviewOnly && isTasksFile ? (
					<ScrollArea style={{ flex: 1 }} p="sm" data-testid="spec-tasks-readonly">
						<MarkdownContent
							text={`\`\`\`json\n${JSON.stringify(tasksData?.document ?? { tasks: [] }, null, 2)}\n\`\`\``}
						/>
					</ScrollArea>
				) : isPreviewOnly ? (
					<Box style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
						{outlineBehavior && selectedMeta?.path === "behavior_fence" && (
							<OutlineFenceNotice behavior={outlineBehavior} />
						)}
						{outlineSwitchedOff && selectedMeta?.path === "behavior_fence" && (
							<OutlineSwitchedOffNotice />
						)}
						<ScrollArea style={{ flex: 1 }} p="sm">
							<MarkdownContent text={fileData?.content ?? ""} />
						</ScrollArea>
					</Box>
				) : isTasksFile ? (
					<ScrollArea style={{ flex: 1 }}>
						<AutoContinuationControl narratorId={narratorId} />
						<SpecTaskBoard
							tasks={editTasks}
							originalTasks={tasksData?.document.tasks ?? []}
							dirty={dirty}
							compiled={tasksData?.compiled ?? null}
							onChange={handleTasksChange}
							onSave={handleSave}
							onReload={handleReload}
							isSaving={updateFile.isPending}
						/>
					</ScrollArea>
				) : (
					<Box style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
						{showFenceEditHint && (
							<Group
								gap={6}
								px="sm"
								py={6}
								wrap="nowrap"
								align="flex-start"
								style={{
									flexShrink: 0,
									borderBottom:
										"1px solid light-dark(var(--mantine-color-yellow-2), var(--mantine-color-default-border))",
									background:
										"light-dark(var(--mantine-color-yellow-0), color-mix(in srgb, var(--mantine-color-yellow-9) 18%, var(--mantine-color-dark-6)))",
								}}
							>
								<IconLock
									size={13}
									color="var(--mantine-color-yellow-6)"
									style={{ marginTop: 2 }}
								/>
								<Text
									size="xs"
									style={{
										color:
											"light-dark(var(--mantine-color-yellow-9), var(--mantine-color-yellow-1))",
									}}
								>
									{t("spec.behaviorFenceEditHint")}
								</Text>
							</Group>
						)}
						{outlineSwitchedOff && selectedMeta?.path === "behavior_fence" && (
							<OutlineSwitchedOffNotice />
						)}
						{selectedMeta?.path === "behavior_fence" && (
							<BehaviorFenceControl narratorId={narratorId} />
						)}
						<Box style={{ flex: 1, minHeight: 0, display: "flex" }}>
							{loadedDoc && docReady ? (
								<Suspense
									fallback={
										<Center style={{ flex: 1 }}>
											<Loader size="sm" />
										</Center>
									}
								>
									<SpecDocumentEditor
										documentKey={loadedDoc.uri}
										path={loadedDoc.path}
										value={editContent}
										revisionKey={docRevisionKey}
										onChange={handleContentChange}
										dirty={dirty}
										onSave={handleSave}
										onReload={handleReload}
										isSaving={updateFile.isPending}
										preferredMode={docEditorMode}
										onPreferredModeChange={setDocEditorMode}
									/>
								</Suspense>
							) : fileError ? (
								<Text size="xs" c="red" p="sm" role="alert">
									{fileError.message}
								</Text>
							) : (
								<Center style={{ flex: 1 }}>
									<Loader size="sm" />
								</Center>
							)}
						</Box>
					</Box>
				)}
			</Box>
		</Box>
	);
}

// === Outline session: where the behavior boundary lives ===

/** Back from an outline session's old Spec files to its task board. */
function BackToBoard({ onClick }: { onClick: () => void }) {
	const { t } = useTranslation("outline");
	return (
		<Box px="xs" pt={6} style={{ flexShrink: 0 }}>
			<Anchor
				component="button"
				type="button"
				size="xs"
				onClick={onClick}
				data-testid="outline-tasks-back"
			>
				{t("board.legacy.back")}
			</Anchor>
		</Box>
	);
}

/**
 * The read-only line over the old Spec files of a session the import moved into the outline
 * (outline P2 PR 12b2): they are kept, read-only and no longer updated, and a link opens the
 * session's task page (beside the session when the host has an outline dock, else on the outline
 * page). A session created in the outline has no such line (nothing was moved).
 */
function SpecMovedNotice({ narratorId }: { narratorId: string }) {
	const { t } = useTranslation("narrator");
	const opener = useOutlineOpener();
	const { data } = useSpecImportStatus(narratorId);
	if (!data?.switchedAt || data.state === "reverted") return null;
	const spaceId = data.spaceId;
	const pageId = data.taskPageId;
	const href = spaceId
		? outlineTargetHref(
				pageId ? { kind: "block", spaceId, blockId: pageId } : { kind: "space", spaceId },
			)
		: null;
	return (
		<Group
			gap={6}
			px="sm"
			py={6}
			mt={6}
			wrap="nowrap"
			align="flex-start"
			data-testid="spec-moved-notice"
			style={{
				flexShrink: 0,
				borderTop: "1px solid var(--mantine-color-default-border)",
				borderBottom: "1px solid var(--mantine-color-default-border)",
				background: "var(--mantine-color-default-hover)",
			}}
		>
			<IconLock size={13} color="var(--mantine-color-dimmed)" style={{ marginTop: 2 }} />
			<Box style={{ flex: 1, minWidth: 0 }}>
				<Text size="xs" fw={600}>
					{t("spec.specImportMovedTitle")}
				</Text>
				<Text size="xs" c="dimmed" style={{ overflowWrap: "anywhere" }}>
					{t("spec.specImportMovedBody")}{" "}
					{href && spaceId && (
						<Anchor
							size="xs"
							href={href}
							data-testid="spec-moved-open"
							onClick={(event) => {
								if (!opener || !isOpenClick(event)) return;
								// A host that cannot show a panel right now leaves the link to navigate.
								const opened = opener.open(
									pageId ? { spaceId, blockId: pageId, pageId } : { spaceId },
									{ newPanel: wantsNewPanel(event) },
								);
								if (opened) event.preventDefault();
							}}
						>
							{t("spec.specImportMovedOpen")}
						</Anchor>
					)}
				</Text>
			</Box>
		</Group>
	);
}

/**
 * The fence tab of a session whose tasks live in the outline: its behavior boundary is the
 * behavior page of its session space (outline plan PR 4), so the old fence is shown read-only (it
 * only carries plugin SOP) under a note that opens the page in the outline, beside the session
 * when the host has an outline dock, else on the outline page.
 */
function OutlineFenceNotice({ behavior }: { behavior: SpecOutlineBehavior }) {
	const { t } = useTranslation("narrator");
	const opener = useOutlineOpener();
	const spaceId = behavior.spaceId;
	const href = spaceId
		? outlineTargetHref(
				behavior.pageId
					? { kind: "block", spaceId, blockId: behavior.pageId }
					: { kind: "space", spaceId },
			)
		: null;
	return (
		<Group
			gap={6}
			px="sm"
			py={6}
			wrap="nowrap"
			align="flex-start"
			data-testid="spec-outline-fence-notice"
			style={{
				flexShrink: 0,
				borderBottom: "1px solid var(--mantine-color-default-border)",
				background: "var(--mantine-color-default-hover)",
			}}
		>
			<IconLock size={13} color="var(--mantine-color-dimmed)" style={{ marginTop: 2 }} />
			<Text size="xs" style={{ flex: 1 }}>
				{t("spec.outlineFenceHint")}{" "}
				{href && spaceId && (
					<Anchor
						size="xs"
						href={href}
						onClick={(event) => {
							if (!opener || !isOpenClick(event)) return;
							// A host that cannot show a panel right now leaves the link to navigate.
							const opened = opener.open(
								behavior.pageId
									? { spaceId, blockId: behavior.pageId, pageId: behavior.pageId }
									: { spaceId },
								{ newPanel: wantsNewPanel(event) },
							);
							if (opened) event.preventDefault();
						}}
					>
						{t("spec.outlineFenceOpen")}
					</Anchor>
				)}
			</Text>
		</Group>
	);
}

/**
 * The fence tab of an outline session while the outline is switched off: it runs on Dynamic Spec
 * and its fence is editable, but the rules on its behavior page still apply (they are shown to
 * the agent with this file). One line says so, so nobody copies them here, from where turning the
 * outline back on would import them a second time.
 */
function OutlineSwitchedOffNotice() {
	const { t } = useTranslation("narrator");
	return (
		<Group
			gap={6}
			px="sm"
			py={6}
			wrap="nowrap"
			align="flex-start"
			data-testid="spec-outline-switched-off-notice"
			style={{
				flexShrink: 0,
				borderBottom: "1px solid var(--mantine-color-default-border)",
				background: "var(--mantine-color-default-hover)",
			}}
		>
			<IconInfoCircle size={13} color="var(--mantine-color-dimmed)" style={{ marginTop: 2 }} />
			<Text size="xs" style={{ flex: 1 }}>
				{t("spec.outlineFenceSwitchedOff")}
			</Text>
		</Group>
	);
}

// === Auto-continuation mode control (tasks tab header) ===

type AutoContinuationMode = "always" | "blockStop" | "protectedOnly" | "off";
type AutoContinuationOverride = "inherit" | AutoContinuationMode;

const AUTO_CONTINUATION_MODE_VALUES: AutoContinuationMode[] = [
	"always",
	"blockStop",
	"protectedOnly",
	"off",
];

function normalizeAutoContinuationOverride(value: unknown): AutoContinuationOverride {
	const valid = new Set(["inherit", "always", "blockStop", "protectedOnly", "off"]);
	return typeof value === "string" && valid.has(value)
		? (value as AutoContinuationOverride)
		: "inherit";
}

function resolveAutoContinuationMode(
	override: AutoContinuationOverride,
	globalMode: AutoContinuationMode,
): AutoContinuationMode {
	return override === "inherit" ? globalMode : override;
}

function AutoContinuationControl({ narratorId }: { narratorId: string }) {
	const { t } = useTranslation("narrator");
	const { data: user } = useCurrentUser();
	const isAdmin = user?.role === "admin";
	const { data: settingsData } = useRuntimeSettings();
	const { data: narrator } = useNarrator(narratorId);

	const agentSettings = settingsData?.agent as Record<string, unknown> | undefined;
	const globalMode: AutoContinuationMode =
		(agentSettings?.autoContinuationMode as AutoContinuationMode) ?? "protectedOnly";
	const override = normalizeAutoContinuationOverride(narrator?.autoContinuationOverride);
	const effectiveMode = resolveAutoContinuationMode(override, globalMode);

	const globalInterval =
		typeof agentSettings?.tasksReminderInterval === "number"
			? (agentSettings.tasksReminderInterval as number)
			: 15;
	const intervalOverrideRaw = narrator?.tasksReminderIntervalOverride;
	const intervalOverride =
		typeof intervalOverrideRaw === "number" ? (intervalOverrideRaw as number) : null;
	const effectiveInterval = intervalOverride ?? globalInterval;

	const reflectionOverridesMutation = useUpdateReflectionOverrides();
	const updateSettingsMutation = useUpdateRuntimeSettings();

	const handleChange = useCallback(
		(value: string) => {
			const mode = value as AutoContinuationMode;
			// If user picks the same as global, store as "inherit"
			const overrideValue: AutoContinuationOverride = mode === globalMode ? "inherit" : mode;
			reflectionOverridesMutation.mutate({
				id: narratorId,
				autoContinuationOverride: overrideValue,
			});
		},
		[globalMode, narratorId, reflectionOverridesMutation],
	);

	const handleFollowDefault = useCallback(() => {
		reflectionOverridesMutation.mutate({ id: narratorId, autoContinuationOverride: "inherit" });
	}, [narratorId, reflectionOverridesMutation]);

	const handleSetAsDefault = useCallback(() => {
		// Drop the session's own value only once the instance default is saved.
		void updateSettingsMutation
			.mutateAsync({ agent: { autoContinuationMode: effectiveMode } })
			.then(
				() =>
					reflectionOverridesMutation.mutate({
						id: narratorId,
						autoContinuationOverride: "inherit",
					}),
				() => {},
			);
	}, [effectiveMode, narratorId, reflectionOverridesMutation, updateSettingsMutation]);

	const handleIntervalChange = useCallback(
		async (value: number) => {
			const next = Number.isFinite(value) ? Math.trunc(value) : -1;
			let clamped = Math.max(-1, Math.min(1000, next));
			if (clamped >= 0 && clamped <= 4) {
				if (effectiveInterval < clamped) {
					clamped = 5;
				} else {
					clamped = -1;
				}
			}
			if (clamped === effectiveInterval) return;
			reflectionOverridesMutation.mutate({
				id: narratorId,
				tasksReminderIntervalOverride: clamped === globalInterval ? null : clamped,
			});
		},
		[effectiveInterval, narratorId, globalInterval, reflectionOverridesMutation],
	);

	const handleFollowDefaultInterval = useCallback(() => {
		reflectionOverridesMutation.mutate({ id: narratorId, tasksReminderIntervalOverride: null });
	}, [narratorId, reflectionOverridesMutation]);

	const handleSetIntervalAsDefault = useCallback(() => {
		// Drop the session's own value only once the instance default is saved.
		void updateSettingsMutation
			.mutateAsync({ agent: { tasksReminderInterval: effectiveInterval } })
			.then(
				() =>
					reflectionOverridesMutation.mutate({
						id: narratorId,
						tasksReminderIntervalOverride: null,
					}),
				() => {},
			);
	}, [effectiveInterval, narratorId, reflectionOverridesMutation, updateSettingsMutation]);

	const isPending = reflectionOverridesMutation.isPending || updateSettingsMutation.isPending;
	const intervalDiffers = intervalOverride !== null;

	return (
		<Box px="sm" py={6} style={{ borderBottom: "1px solid var(--mantine-color-default-border)" }}>
			{/* Auto-continuation control */}
			<Group justify="space-between" align="center" wrap="nowrap" gap="xs" mb={4}>
				<Text size="xs" fw={600}>
					{t("autoContinuation")}
				</Text>
			</Group>
			<SegmentedControl
				size="xs"
				fullWidth
				value={effectiveMode}
				onChange={handleChange}
				disabled={isPending}
				data={AUTO_CONTINUATION_MODE_VALUES.map((mode) => ({
					value: mode,
					label: t(`autoContinuationMode_${mode}`),
				}))}
				mb={intervalDiffers || override !== "inherit" ? 4 : 8}
			/>
			{override !== "inherit" && (
				<Group justify="space-between" mt={4} mb={8} wrap="nowrap" style={{ width: "100%" }}>
					<Anchor
						component="button"
						type="button"
						size="xs"
						c="dimmed"
						style={{ textDecoration: "underline", opacity: isPending ? 0.45 : 1 }}
						onClick={handleFollowDefault}
					>
						{t("override_followDefault")}
					</Anchor>
					{isAdmin && (
						<Anchor
							component="button"
							type="button"
							size="xs"
							c="dimmed"
							style={{ textDecoration: "underline", opacity: isPending ? 0.45 : 1 }}
							onClick={handleSetAsDefault}
						>
							{t("override_setAsDefault")}
						</Anchor>
					)}
				</Group>
			)}

			{/* Periodic tasks reminder injection interval */}
			<Group justify="space-between" align="center" wrap="nowrap" gap="xs" mt={8} mb={4}>
				<Text size="xs" fw={600}>
					{t("spec.tasksReminderIntervalLabel")}
				</Text>
				<IntervalNumberInput value={effectiveInterval} onCommit={handleIntervalChange} />
			</Group>
			<Text size="xs" c="dimmed" mb={intervalDiffers ? 2 : 4}>
				{effectiveInterval > 0
					? t("spec.tasksReminderIntervalOn", { count: effectiveInterval })
					: t("spec.tasksReminderIntervalOff")}
			</Text>
			{intervalDiffers && (
				<Group justify="space-between" mt={4} mb={4} wrap="nowrap" style={{ width: "100%" }}>
					<Anchor
						component="button"
						type="button"
						size="xs"
						c="dimmed"
						style={{ textDecoration: "underline", opacity: isPending ? 0.45 : 1 }}
						onClick={handleFollowDefaultInterval}
					>
						{t("override_followDefault")}
					</Anchor>
					{isAdmin && (
						<Anchor
							component="button"
							type="button"
							size="xs"
							c="dimmed"
							style={{ textDecoration: "underline", opacity: isPending ? 0.45 : 1 }}
							onClick={handleSetIntervalAsDefault}
						>
							{t("override_setAsDefault")}
						</Anchor>
					)}
				</Group>
			)}
		</Box>
	);
}

/**
 * Interval NumberInput that keeps the typed value as local draft state and only
 * commits on blur or Enter. Committing per keystroke would fire a save on every
 * character and the accompanying `disabled` toggle would strip keyboard focus
 * mid-typing. Intentionally never disabled for the same reason: the value is
 * re-synced from props whenever the field is not being edited.
 */
function IntervalNumberInput({
	value,
	onCommit,
}: {
	value: number;
	onCommit: (next: number) => void;
}) {
	const [draft, setDraft] = useState<number | string>(value);
	// Live-typing flag as a ref: it never affects the render output, it only gates
	// the prop-sync effect below.
	const editingRef = useRef(false);

	useEffect(() => {
		if (editingRef.current) return;
		setDraft(value);
	}, [value]);

	const commit = useCallback(() => {
		editingRef.current = false;
		const parsed = typeof draft === "number" ? draft : Number.parseInt(String(draft).trim(), 10);
		if (!Number.isFinite(parsed)) {
			setDraft(value);
			return;
		}
		onCommit(parsed);
	}, [draft, onCommit, value]);

	return (
		<NumberInput
			size="xs"
			w={110}
			min={-1}
			max={1000}
			step={1}
			allowDecimal={false}
			value={draft}
			onChange={(v) => {
				editingRef.current = true;
				setDraft(v);
			}}
			onBlur={commit}
			onKeyDown={(e) => {
				if (e.key === "Enter") {
					e.preventDefault();
					commit();
				}
			}}
		/>
	);
}

type FenceAttachOverride = "inherit" | "on" | "off";

function normalizeFenceAttachOverride(value: unknown): FenceAttachOverride {
	return value === "on" || value === "off" ? value : "inherit";
}

function resolveFenceAttach(override: FenceAttachOverride, globalDefault: boolean): boolean {
	if (override === "inherit") return globalDefault;
	return override === "on";
}

/**
 * Behavior-fence injection settings for the current narrator: periodic-injection
 * interval (completed tool calls, -1 = off) and whether the fence rides along with
 * the tasks.json reminder. Both support follow-default / set-as-default against the
 * global settings, mirroring AutoContinuationControl. When a change would enable both
 * the periodic interval and the tasks-attach at once, the user is asked to confirm.
 */
function BehaviorFenceControl({ narratorId }: { narratorId: string }) {
	const { t } = useTranslation("narrator");
	const { data: user } = useCurrentUser();
	const isAdmin = user?.role === "admin";
	const { data: settingsData } = useRuntimeSettings();
	const { data: narrator } = useNarrator(narratorId);

	const agentSettings = settingsData?.agent as Record<string, unknown> | undefined;
	const globalInterval =
		typeof agentSettings?.behaviorFenceInterval === "number"
			? (agentSettings.behaviorFenceInterval as number)
			: -1;
	const globalAttach = agentSettings?.behaviorFenceAttachTasks !== false;

	const intervalOverrideRaw = narrator?.behaviorFenceIntervalOverride;
	const intervalOverride =
		typeof intervalOverrideRaw === "number" ? (intervalOverrideRaw as number) : null;
	const attachOverride = normalizeFenceAttachOverride(narrator?.behaviorFenceAttachOverride);

	const effectiveInterval = intervalOverride ?? globalInterval;
	const effectiveAttach = resolveFenceAttach(attachOverride, globalAttach);

	const fenceMutation = useUpdateBehaviorFence();
	const updateSettingsMutation = useUpdateRuntimeSettings();
	const isPending = fenceMutation.isPending || updateSettingsMutation.isPending;

	const handleIntervalChange = useCallback(
		async (value: number) => {
			const next = Number.isFinite(value) ? Math.trunc(value) : -1;
			let clamped = Math.max(-1, Math.min(1000, next));
			if (clamped >= 0 && clamped <= 4) {
				if (effectiveInterval < clamped) {
					clamped = 5;
				} else {
					clamped = -1;
				}
			}
			if (clamped === effectiveInterval) return;
			// Store as override; if it equals the global default, fall back to "follow default".
			fenceMutation.mutate({
				id: narratorId,
				behaviorFenceIntervalOverride: clamped === globalInterval ? null : clamped,
			});
		},
		[effectiveInterval, fenceMutation, narratorId, globalInterval],
	);

	const handleAttachChange = useCallback(
		async (value: string) => {
			const nextAttach = value === "on";
			// If user picks the same as global default, store as "inherit"
			const override: FenceAttachOverride =
				nextAttach === globalAttach ? "inherit" : (value as "on" | "off");
			fenceMutation.mutate({ id: narratorId, behaviorFenceAttachOverride: override });
		},
		[globalAttach, fenceMutation, narratorId],
	);

	const handleFollowDefaultInterval = useCallback(() => {
		fenceMutation.mutate({ id: narratorId, behaviorFenceIntervalOverride: null });
	}, [fenceMutation, narratorId]);

	const handleSetIntervalAsDefault = useCallback(() => {
		// Drop the session's own value only once the instance default is saved.
		void updateSettingsMutation
			.mutateAsync({ agent: { behaviorFenceInterval: effectiveInterval } })
			.then(
				() => fenceMutation.mutate({ id: narratorId, behaviorFenceIntervalOverride: null }),
				() => {},
			);
	}, [effectiveInterval, fenceMutation, narratorId, updateSettingsMutation]);

	const handleFollowDefaultAttach = useCallback(() => {
		fenceMutation.mutate({ id: narratorId, behaviorFenceAttachOverride: "inherit" });
	}, [fenceMutation, narratorId]);

	const handleSetAttachAsDefault = useCallback(() => {
		// Drop the session's own value only once the instance default is saved.
		void updateSettingsMutation
			.mutateAsync({ agent: { behaviorFenceAttachTasks: effectiveAttach } })
			.then(
				() => fenceMutation.mutate({ id: narratorId, behaviorFenceAttachOverride: "inherit" }),
				() => {},
			);
	}, [effectiveAttach, fenceMutation, narratorId, updateSettingsMutation]);

	const intervalDiffers = intervalOverride !== null;
	const attachDiffers = attachOverride !== "inherit";

	return (
		<Box px="sm" py={8} style={{ borderBottom: "1px solid var(--mantine-color-default-border)" }}>
			{/* Periodic injection interval */}
			<Group justify="space-between" align="center" wrap="nowrap" gap="xs" mb={4}>
				<Text size="xs" fw={600}>
					{t("spec.fenceIntervalLabel")}
				</Text>
				<IntervalNumberInput value={effectiveInterval} onCommit={handleIntervalChange} />
			</Group>
			<Text size="xs" c="dimmed" mb={intervalDiffers ? 2 : 6}>
				{effectiveInterval > 0
					? t("spec.fenceIntervalOn", { count: effectiveInterval })
					: t("spec.fenceIntervalOff")}
			</Text>
			{intervalDiffers && (
				<Group justify="space-between" mb={6} wrap="nowrap" style={{ width: "100%" }}>
					<Anchor
						component="button"
						type="button"
						size="xs"
						c="dimmed"
						style={{ textDecoration: "underline", opacity: isPending ? 0.45 : 1 }}
						onClick={handleFollowDefaultInterval}
					>
						{t("override_followDefault")}
					</Anchor>
					{isAdmin && (
						<Anchor
							component="button"
							type="button"
							size="xs"
							c="dimmed"
							style={{ textDecoration: "underline", opacity: isPending ? 0.45 : 1 }}
							onClick={handleSetIntervalAsDefault}
						>
							{t("override_setAsDefault")}
						</Anchor>
					)}
				</Group>
			)}

			{/* Attach-to-tasks toggle */}
			<Group justify="space-between" align="center" wrap="nowrap" gap="xs" mb={4}>
				<Text size="xs" fw={600}>
					{t("spec.fenceAttachLabel")}
				</Text>
				<SegmentedControl
					size="xs"
					value={effectiveAttach ? "on" : "off"}
					onChange={handleAttachChange}
					disabled={isPending}
					data={[
						{ value: "on", label: t("override_on") },
						{ value: "off", label: t("override_off") },
					]}
				/>
			</Group>
			<Text size="xs" c="dimmed" mb={attachDiffers ? 2 : 0}>
				{effectiveAttach ? t("spec.fenceAttachOn") : t("spec.fenceAttachOff")}
			</Text>
			{attachDiffers && (
				<Group justify="space-between" mt={2} wrap="nowrap" style={{ width: "100%" }}>
					<Anchor
						component="button"
						type="button"
						size="xs"
						c="dimmed"
						style={{ textDecoration: "underline", opacity: isPending ? 0.45 : 1 }}
						onClick={handleFollowDefaultAttach}
					>
						{t("override_followDefault")}
					</Anchor>
					{isAdmin && (
						<Anchor
							component="button"
							type="button"
							size="xs"
							c="dimmed"
							style={{ textDecoration: "underline", opacity: isPending ? 0.45 : 1 }}
							onClick={handleSetAttachAsDefault}
						>
							{t("override_setAsDefault")}
						</Anchor>
					)}
				</Group>
			)}
		</Box>
	);
}
