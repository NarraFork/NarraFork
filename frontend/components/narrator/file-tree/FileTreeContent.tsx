/**
 * FileTreeContent.tsx — the file tree panel's body.
 *
 * Rooted at the narrator's cwd, lazily reads one directory level per expand, and
 * patches individual levels from the watcher's path events. Clicking a file opens it
 * in the existing read-only viewer panel; right-clicking one opens the entry menu
 * (`FileContextMenu`), which is the only place this component mutates the filesystem.
 *
 * Built on Mantine's `Tree` rather than a hand-rolled or third-party tree: keyboard
 * navigation, range selection and the ARIA tree semantics are already covered there,
 * and `renderNode` gives full control of each row. Async children are driven through
 * our own store instead of `useTree`'s `onLoadChildren`, because the store is also
 * the patch target — two caches would drift the moment a WS event arrived.
 */

import {
	ActionIcon,
	Box,
	Center,
	Group,
	Loader,
	type RenderTreeNodePayload,
	Text,
	Tooltip,
	Tree,
	type TreeNodeData,
	useTree,
} from "@mantine/core";
import {
	IconAlertTriangle,
	IconChevronDown,
	IconChevronRight,
	IconEye,
	IconEyeOff,
	IconRefresh,
} from "@tabler/icons-react";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
	useCallback,
	useEffect,
	useMemo,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { createFileReferenceId } from "../composer/file-reference-input";
import { useFileReferenceScope } from "../composer/FileReferenceScope";
import { FileTreeIcon } from "./file-icons";
import type { FileMenuTarget } from "./file-menu-target";
import { FileContextMenu } from "./FileContextMenu";
import { FileRenameModal } from "./FileRenameModal";
import { TREE_ROOT_KEY } from "./tree-patch";
import type { TreeEntry, TreeLineStats, TreeState } from "./tree-store";
import { useFileTree } from "./useFileTree";

/**
 * Rows rendered per directory level.
 *
 * Mantine's Tree is not virtualized, so a directory with tens of thousands of
 * entries would mount that many DOM nodes and freeze the panel. The same order of
 * magnitude as the directory picker's own cap (`MAX_DIRECTORY_ENTRIES`), for the
 * same reason recorded there: past this point the listing has stopped being usable
 * as a way to find a file.
 *
 * Truncation is always SHOWN (see `truncatedNode`) rather than silent — a tree that
 * quietly omits files is worse than one that admits it cannot show them all.
 */
const MAX_ENTRIES_PER_DIR = 1_000;

/** Sentinel value prefix for the "N more entries" row. */
const TRUNCATED_PREFIX = "\u0000truncated:";

export interface FileTreeContentProps {
	/** Absolute path of the tree root — the narrator's cwd. */
	root: string;
	/**
	 * The narrator this tree belongs to.
	 *
	 * Required, not decorative: every mutating entry in the row menu is bounded by this
	 * narrator's writable roots on the server, so a tree without one could only offer
	 * actions that fail.
	 */
	narratorId: string;
	/** Frozen device/revision/context identity supplied by the narrator-bound host. */
	contextKey?: string;
	showHidden: boolean;
	/** Toggle dotfile visibility from the panel toolbar. Omit to render no toggle. */
	onToggleShowHidden?: () => void;
	/** File figures plus pre-aggregated directory figures, keyed by tree-relative path. */
	lineStats?: ReadonlyMap<string, TreeLineStats>;
	changedPaths?: ReadonlySet<string>;
	/** Git returned only a bounded prefix, so directory totals are lower bounds. */
	lineStatsTruncated?: boolean;
	/** Refresh the Git figures alongside a manual directory refresh. */
	onRefreshLineStats?: () => void;
	/** Open a file in the read-only viewer. Absolute path. */
	onOpenFile: (absolutePath: string, fileName: string) => void;
	/**
	 * Optional user-default-routed opener used by row click / Enter. Falls back to
	 * `onOpenFile` when absent so isolated FileTreeContent tests keep their wiring.
	 */
	onOpenFileDefault?: (absolutePath: string, fileName: string) => void;
	/** Live patch feed registration; see `FileTreePanel` for the WS wiring. */
	registerIngest?: (ingest: ReturnType<typeof useFileTree>["ingest"]) => void;
}

/** Build Mantine tree data for one directory level from the store. */
function buildNodes(
	state: TreeState,
	dir: string,
	errors: ReadonlyMap<string, string>,
): TreeNodeData[] {
	const dirState = state.get(dir);
	if (!dirState) return [];

	const shown = dirState.entries.slice(0, MAX_ENTRIES_PER_DIR);
	const hiddenCount = dirState.entries.length - shown.length;

	const nodes: TreeNodeData[] = shown.map((entry) => {
		const children = entry.isDirectory ? buildNodes(state, entry.path, errors) : undefined;
		return {
			value: entry.path,
			label: entry.name,
			nodeProps: { entry },
			// `hasChildren` is what makes a directory expandable BEFORE its listing is
			// known. Deriving it from `children.length` would make every unread directory
			// look like a leaf, so nothing could ever be expanded.
			...(entry.isDirectory ? { hasChildren: true, children: children ?? [] } : {}),
		};
	});

	if (hiddenCount > 0) {
		nodes.push({
			value: `${TRUNCATED_PREFIX}${dir}`,
			label: String(hiddenCount),
			nodeProps: { truncatedCount: hiddenCount },
		});
	}

	return nodes;
}

export function FileTreeContent({
	root,
	narratorId,
	contextKey,
	showHidden,
	onToggleShowHidden,
	lineStats,
	changedPaths,
	lineStatsTruncated = false,
	onRefreshLineStats,
	onOpenFile,
	onOpenFileDefault,
	registerIngest,
}: FileTreeContentProps) {
	const { t } = useTranslation("narrator");
	const { state, loading, errors, load, reload, reloadAll, ingest } = useFileTree(
		root,
		showHidden,
		contextKey,
	);
	const fileScope = useFileReferenceScope();

	// The right-click menu's position and target, and the rename dialog's target. Two
	// pieces of state rather than one "action" because the rename dialog must OUTLIVE the
	// menu: the menu closes on select, the dialog stays up until the rename resolves.
	const [menu, setMenu] = useState<{
		x: number;
		y: number;
		target: FileMenuTarget;
		trigger?: HTMLElement;
	} | null>(null);
	const [renameTarget, setRenameTarget] = useState<FileMenuTarget | null>(null);
	const closeMenu = useCallback(() => {
		setMenu(null);
		// The pointer anchor cannot receive focus. Return it before an action opens its own
		// dialog, not in a delayed callback that could steal focus from the dialog's input.
		const active = document.activeElement;
		if (active === document.body || active?.closest('[role="menu"]')) {
			menu?.trigger?.focus({ preventScroll: true });
		}
	}, [menu]);

	/**
	 * Re-read one directory after a mutation.
	 *
	 * The watcher announces the change too, but it arrives after the round trip and is
	 * coalesced with unrelated paths; re-reading here is what makes the row the user acted
	 * on disappear (or appear) immediately. A root-level change passes "", which IS
	 * `TREE_ROOT_KEY` — the store's key for the root listing.
	 */
	const handleChanged = useCallback(
		(relativeDirectory: string) => {
			void reload(relativeDirectory);
			onRefreshLineStats?.();
		},
		[onRefreshLineStats, reload],
	);

	// Reference-in-composer is offered only when the composer in scope belongs to this
	// narrator: the reference is inserted into that narrator's draft, so a tree shown for a
	// different one would otherwise add a file to somebody else's prompt.
	const canReference = !!fileScope.addReference && fileScope.narratorId === narratorId;
	const referenceFile = useCallback(
		(target: FileMenuTarget) => {
			fileScope.addReference?.({
				id: createFileReferenceId(),
				deviceId: "local",
				path: target.absolutePath,
				label: target.relativePath,
			});
		},
		[fileScope],
	);

	// Hand the patch entry point to the panel, which owns the WS subscription. In an
	// effect rather than the render body: publishing a callback is a side effect, and
	// doing it during render would also fire on every discarded concurrent render.
	useEffect(() => {
		registerIngest?.(ingest);
	}, [ingest, registerIngest]);

	const tree = useTree({
		multiple: false,
		onNodeExpand: (value) => {
			// Reading on expand is what makes this lazy. `load` is a no-op for a level
			// already loaded and fresh, so collapsing and re-expanding costs nothing.
			if (value.startsWith(TRUNCATED_PREFIX)) return;
			void load(value);
		},
	});

	const data = useMemo(() => buildNodes(state, TREE_ROOT_KEY, errors), [state, errors]);

	const entryByPath = useMemo(() => {
		const map = new Map<string, TreeEntry>();
		for (const dirState of state.values()) {
			for (const entry of dirState.entries) {
				map.set(entry.path, entry);
			}
		}
		return map;
	}, [state]);

	// Mantine's Tree handles WAI-ARIA arrow/Home/End roving focus and ArrowRight/Left
	// expand/collapse on each `<li role="treeitem">`. Intercept Enter, Space, and
	// Shift+F10/ContextMenu in the capture phase before Mantine's bubble-phase handler
	// stops propagation on Enter/Space (which otherwise ignores `expandOnClick={false}`
	// directories and never opens files or the file context menu).
	const handleTreeKeyDownCapture = useCallback(
		(event: ReactKeyboardEvent<HTMLUListElement>) => {
			const target = event.target as HTMLElement | null;
			if (!target || target.getAttribute("role") !== "treeitem") return;
			const value = target.dataset.value;
			if (!value || value.startsWith(TRUNCATED_PREFIX)) return;
			const entry = entryByPath.get(value);
			if (!entry) return;

			if (
				(event.key === "Enter" || event.key === " ") &&
				!event.altKey &&
				!event.ctrlKey &&
				!event.metaKey
			) {
				event.preventDefault();
				event.stopPropagation();
				if (entry.isDirectory) {
					tree.toggleExpanded(entry.path);
				} else {
					(onOpenFileDefault ?? onOpenFile)(`${root}/${entry.path}`, entry.name);
				}
				return;
			}

			if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
				if (entry.isDirectory) return;
				event.preventDefault();
				event.stopPropagation();
				const rect = target.getBoundingClientRect();
				setMenu({
					trigger: target,
					x: Math.round(rect.left + Math.min(rect.width / 2, 120)),
					y: Math.round(rect.bottom),
					target: {
						absolutePath: `${root}/${entry.path}`,
						relativePath: entry.path,
						name: entry.name,
					},
				});
			}
		},
		[entryByPath, onOpenFile, onOpenFileDefault, root, tree],
	);

	const rootLoaded = state.has(TREE_ROOT_KEY);
	const rootError = errors.get(TREE_ROOT_KEY);
	const rootLoading = loading.has(TREE_ROOT_KEY);

	// Read the root once a root path exists.
	//
	// In an effect, not the render body: a fetch started during render runs again for
	// every discarded concurrent render, and `load` sets state, which React forbids
	// while rendering. `load` is a no-op once the root is loaded and fresh, so the
	// effect can re-run harmlessly; the error case is excluded so a failed read does
	// not retry in a loop (the error panel offers an explicit retry instead).
	useEffect(() => {
		if (!root || rootLoaded || rootLoading || rootError) return;
		void load(TREE_ROOT_KEY);
	}, [load, root, rootError, rootLoaded, rootLoading]);

	const renderNode = useCallback(
		(payload: RenderTreeNodePayload) => (
			<FileTreeRow
				payload={payload}
				root={root}
				loading={loading}
				errors={errors}
				changedPaths={changedPaths}
				lineStats={lineStats}
				lineStatsTruncated={lineStatsTruncated}
				onOpenFile={onOpenFileDefault ?? onOpenFile}
				onReload={reload}
				onOpenMenu={setMenu}
			/>
		),
		[
			changedPaths,
			errors,
			lineStats,
			lineStatsTruncated,
			loading,
			onOpenFile,
			onOpenFileDefault,
			reload,
			root,
		],
	);
	const refreshAll = useCallback(() => {
		reloadAll();
		onRefreshLineStats?.();
	}, [onRefreshLineStats, reloadAll]);

	if (!root) {
		return (
			<Center h="100%" p="md">
				<Text size="sm" c="dimmed" ta="center">
					{t("fileTree.noRoot")}
				</Text>
			</Center>
		);
	}

	if (rootError) {
		return (
			<Center h="100%" p="md">
				<Group gap="xs" wrap="nowrap">
					<IconAlertTriangle size={16} color="var(--mantine-color-orange-6)" />
					<Text size="sm" c="dimmed">
						{rootError}
					</Text>
					<Tooltip label={t("fileTree.retry")} openDelay={200}>
						<ActionIcon variant="subtle" size="sm" onClick={() => void reload(TREE_ROOT_KEY)}>
							<IconRefresh size={14} />
						</ActionIcon>
					</Tooltip>
				</Group>
			</Center>
		);
	}

	if (!rootLoaded) {
		return (
			<Center h="100%">
				<Loader size="sm" />
			</Center>
		);
	}

	return (
		<Box style={{ height: "100%", overflow: "auto" }} p="xs">
			<Group justify="flex-end" gap={4} mb={4}>
				{onToggleShowHidden && (
					<Tooltip
						label={t(showHidden ? "fileTree.hideHidden" : "fileTree.showHidden")}
						openDelay={200}
					>
						<ActionIcon
							variant="subtle"
							color={showHidden ? "indigo" : "gray"}
							size="sm"
							onClick={onToggleShowHidden}
							aria-pressed={showHidden}
						>
							{showHidden ? <IconEye size={14} /> : <IconEyeOff size={14} />}
						</ActionIcon>
					</Tooltip>
				)}
				<Tooltip label={t("fileTree.refresh")} openDelay={200}>
					<ActionIcon variant="subtle" color="gray" size="sm" onClick={refreshAll}>
						<IconRefresh size={14} />
					</ActionIcon>
				</Tooltip>
			</Group>
			{data.length === 0 ? (
				<Center py="lg">
					<Text size="sm" c="dimmed">
						{t("fileTree.empty")}
					</Text>
				</Center>
			) : (
				<Tree
					data={data}
					store={tree}
					levelOffset="md"
					expandOnClick={false}
					expandOnSpace={false}
					selectOnClick={false}
					withLines
					aria-label={t("fileTree.title")}
					onKeyDownCapture={handleTreeKeyDownCapture}
					renderNode={renderNode}
				/>
			)}
			{menu && (
				<FileContextMenu
					x={menu.x}
					y={menu.y}
					target={menu.target}
					narratorId={narratorId}
					onReference={canReference ? () => referenceFile(menu.target) : null}
					onRename={setRenameTarget}
					onChanged={handleChanged}
					onOpenInternal={(target) => onOpenFile(target.absolutePath, target.name)}
					onClose={closeMenu}
				/>
			)}
			<FileRenameModal
				target={renameTarget}
				narratorId={narratorId}
				onClose={() => setRenameTarget(null)}
				onRenamed={handleChanged}
			/>
		</Box>
	);
}

interface FileTreeRowProps {
	payload: RenderTreeNodePayload;
	root: string;
	loading: ReadonlySet<string>;
	errors: ReadonlyMap<string, string>;
	lineStats?: ReadonlyMap<string, TreeLineStats>;
	changedPaths?: ReadonlySet<string>;
	lineStatsTruncated: boolean;
	onOpenFile: (absolutePath: string, fileName: string) => void;
	onReload: (dir: string) => Promise<void>;
	/** Right-click on a FILE row; directories keep the browser's own menu. */
	onOpenMenu: (menu: { x: number; y: number; target: FileMenuTarget }) => void;
}

function FileTreeRow({
	payload,
	root,
	loading,
	errors,
	lineStats,
	changedPaths,
	lineStatsTruncated,
	onOpenFile,
	onReload,
	onOpenMenu,
}: FileTreeRowProps) {
	const { t } = useTranslation("narrator");
	const { node, expanded, elementProps, store: tree } = payload;
	const props = node.nodeProps as { entry?: TreeEntry; truncatedCount?: number } | undefined;

	// The "N more entries" row: informational, not selectable.
	if (props?.truncatedCount != null) {
		return (
			<Group {...elementProps} gap={6} wrap="nowrap" style={{ cursor: "default" }}>
				<IconEyeOff size={14} style={{ opacity: 0.5, flexShrink: 0 }} />
				<Text size="xs" c="dimmed" fs="italic">
					{t("fileTree.truncated", { count: props.truncatedCount })}
				</Text>
			</Group>
		);
	}

	const entry = props?.entry;
	if (!entry) return null;

	const isLoading = loading.has(entry.path);
	const error = errors.get(entry.path);
	const changed = changedPaths?.has(entry.path);
	const stats = lineStats?.get(entry.path);
	const hasStats = !!stats && (stats.added > 0 || stats.removed > 0);
	const statsAreLowerBound = entry.isDirectory && lineStatsTruncated;

	const handleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
		elementProps.onClick?.(event);
		if (entry.isDirectory) {
			tree.toggleExpanded(entry.path);
			return;
		}
		// The store is keyed relatively; the viewer takes an absolute path.
		onOpenFile(`${root}/${entry.path}`, entry.name);
	};

	/**
	 * Right-click opens the entry menu — for FILES only.
	 *
	 * A directory is left to the browser's own menu on purpose: the menu this offers
	 * (rename against a bounded file, copy, delete, reference in the composer) is defined
	 * per file, and `/api/fs/transfer` and `/api/fs/delete` refuse directories, so offering
	 * it there would only produce refusals.
	 */
	const handleContextMenu = (event: ReactMouseEvent) => {
		if (entry.isDirectory) return;
		event.preventDefault();
		event.stopPropagation();
		onOpenMenu({
			x: event.clientX,
			y: event.clientY,
			target: {
				absolutePath: `${root}/${entry.path}`,
				relativePath: entry.path,
				name: entry.name,
			},
		});
	};

	return (
		<Group
			{...elementProps}
			gap={6}
			wrap="nowrap"
			onClick={handleClick}
			onContextMenu={handleContextMenu}
			style={{ ...elementProps.style, cursor: "pointer" }}
		>
			{entry.isDirectory ? (
				<>
					{isLoading ? (
						<Loader size={12} style={{ flexShrink: 0 }} />
					) : expanded ? (
						<IconChevronDown size={14} style={{ flexShrink: 0, opacity: 0.6 }} />
					) : (
						<IconChevronRight size={14} style={{ flexShrink: 0, opacity: 0.6 }} />
					)}
					<FileTreeIcon name={entry.name} isDirectory expanded={expanded} />
				</>
			) : (
				<>
					<Box style={{ width: 14, flexShrink: 0 }} />
					<FileTreeIcon name={entry.name} isDirectory={false} />
				</>
			)}
			<Text
				size="sm"
				c={changed ? "yellow" : undefined}
				title={changed ? t("fileTree.gitChanged") : undefined}
				data-git-changed={changed || undefined}
				truncate
				style={{
					flex: 1,
					minWidth: 0,
					fontStyle: entry.isSymlink ? "italic" : undefined,
				}}
			>
				{entry.name}
			</Text>
			{hasStats && stats && (
				<Group
					gap={4}
					wrap="nowrap"
					style={{ flexShrink: 0 }}
					title={statsAreLowerBound ? t("fileTree.partialLineStats") : undefined}
					role="note"
					aria-label={`${statsAreLowerBound ? "≥ " : ""}+${stats.added} -${stats.removed}`}
				>
					{statsAreLowerBound && (
						<Text span size="xs" c="dimmed" ff="monospace">
							≥
						</Text>
					)}
					{stats.added > 0 && (
						<Text span size="xs" c="green" fw={600} ff="monospace">
							+{stats.added}
						</Text>
					)}
					{stats.removed > 0 && (
						<Text span size="xs" c="red" fw={600} ff="monospace">
							-{stats.removed}
						</Text>
					)}
				</Group>
			)}
			{/* A failed read must be visible on its own node: rendering the directory as
			    empty would be indistinguishable from it actually being empty. */}
			{error && (
				<Tooltip label={error} openDelay={200} multiline maw={280}>
					<ActionIcon
						variant="subtle"
						color="orange"
						size="xs"
						onClick={(event) => {
							event.stopPropagation();
							void onReload(entry.path);
						}}
					>
						<IconAlertTriangle size={12} />
					</ActionIcon>
				</Tooltip>
			)}
		</Group>
	);
}
