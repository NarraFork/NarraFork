/**
 * The knowledge files as a map: the outline's nodes (`knowledge-outline-model.ts`) as boxes with
 * a line from each to what it holds, and dashed lines for the links written in the texts. Picking
 * a node lights what it is connected to and says what it is.
 *
 * Laid out as the outline's mind map (`shared/outline/layout`), drawn as plain elements in a
 * scroller: panning is scrolling, so touch, trackpad and keyboard need nothing of their own.
 */
import {
	ActionIcon,
	Anchor,
	Button,
	Group,
	Paper,
	Stack,
	Text,
	UnstyledButton,
} from "@mantine/core";
import { type LayoutNode, layoutTree, planVisible } from "@shared/outline/layout";
import { IconMinus, IconPlus, IconZoomReset } from "@tabler/icons-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { wheelZoomFactor } from "../common/pan-zoom-math";
import { OutlineStatusIcon } from "../outline/OutlineStatusIcon";
import { knowledgeConnections, type KnowledgeOutlineNode } from "./knowledge-outline-model";
import type { KnowledgeTreeNode } from "./knowledge-tree-model";
import classes from "./KnowledgeOutline.module.css";

/** Most nodes drawn at once; the rest of a level folds into one "… more". */
const MAP_BUDGET = 800;
const LABEL_MAX = 220;
const PADDING_X = 22;
/** A task's state icon and the gap after it. */
const STATUS_WIDTH = 20;
const LINE = 18;
const EDGE = 48;
const GAP = { gapDepth: 56, gapSibling: 10 };
const clampScale = (scale: number) => Math.min(2, Math.max(0.25, scale));

const widths = new Map<string, number>();
let pen: CanvasRenderingContext2D | null | undefined;
/** Width of a label on one line. Without a canvas (tests) an estimate does. */
function textWidth(text: string, bold: boolean): number {
	const key = `${bold}${text}`;
	const known = widths.get(key);
	if (known !== undefined) return known;
	if (typeof document !== "undefined")
		pen ??= document.createElement("canvas").getContext?.("2d") ?? null;
	let width = 0;
	if (pen) {
		pen.font = `${bold ? 600 : 400} 13px ${getComputedStyle(document.body).fontFamily}`;
		width = pen.measureText(text).width;
	} else for (const char of text) width += char > "\u2e80" ? 13 : 7.5;
	if (widths.size > 5000) widths.clear();
	widths.set(key, width);
	return width;
}

interface Placed extends LayoutNode {
	node?: KnowledgeOutlineNode;
	/** Children not drawn, on the "… more" node. */
	more?: number;
	parent?: Placed;
}

function place(root: KnowledgeOutlineNode) {
	const byId = new Map<string, KnowledgeOutlineNode>();
	const visit = (node: KnowledgeOutlineNode) => {
		byId.set(node.id, node);
		for (const child of node.children) visit(child);
	};
	visit(root);
	const plan = planVisible({
		rootId: root.id,
		children: (id) => byId.get(id)?.children.map((child) => child.id) ?? [],
		collapsed: () => false,
		budget: MAP_BUDGET,
	});
	const all: Placed[] = [];
	const box = (id: string, w: number, h: number, parent?: Placed): Placed => {
		const placed: Placed = { id, w, h, kids: [], x: 0, y: 0, depth: 0, parent };
		all.push(placed);
		return placed;
	};
	const build = (id: string, parent?: Placed): Placed => {
		const node = byId.get(id) as KnowledgeOutlineNode;
		const width = textWidth(node.title, !!node.page || !!node.block?.heading) + 1;
		const lines = width > LABEL_MAX ? 2 : 1;
		const icon = node.block?.status ? STATUS_WIDTH : 0;
		const w = Math.min(width, LABEL_MAX) + PADDING_X + icon;
		const placed = box(id, w, lines * LINE + 10, parent);
		placed.node = node;
		placed.kids = (plan.shown.get(id) ?? []).map((child) => build(child, placed));
		const more = plan.more.get(id);
		if (more) {
			const rest = box(`${id}\nmore`, 110, LINE + 10, placed);
			rest.more = more;
			placed.kids.push(rest);
		}
		return placed;
	};
	const bounds = layoutTree(build(root.id), { dir: "right", ...GAP });
	for (const item of all) {
		item.x += EDGE - bounds.minX;
		item.y += EDGE - bounds.minY;
	}
	return {
		all,
		byId: new Map(all.map((item) => [item.id, item])),
		width: bounds.maxX - bounds.minX + EDGE * 4,
		height: bounds.maxY - bounds.minY + EDGE * 2,
	};
}

const branch = (from: Placed, to: Placed) => {
	const [x1, y1, x2, y2] = [from.x + from.w, from.y + from.h / 2, to.x, to.y + to.h / 2];
	const middle = (x1 + x2) / 2;
	return `M${x1} ${y1}C${middle} ${y1} ${middle} ${y2} ${x2} ${y2}`;
};

/** Side to side, or around the right of a column, away from the tree's own lines. */
const connection = (a: Placed, b: Placed) => {
	const [left, right] = a.x <= b.x ? [a, b] : [b, a];
	const [y1, y2] = [left.y + left.h / 2, right.y + right.h / 2];
	const x1 = left.x + left.w;
	const bow = 30 + Math.min(130, Math.abs(y2 - y1) / 4);
	if (x1 + 30 > right.x) {
		const x2 = right.x + right.w;
		const out = Math.max(x1, x2) + bow;
		return `M${x1} ${y1}C${out} ${y1} ${out} ${y2} ${x2} ${y2}`;
	}
	return `M${x1} ${y1}C${x1 + bow} ${y1} ${right.x - bow} ${y2} ${right.x} ${y2}`;
};

export function KnowledgeMap({
	root,
	links,
	nodeOf,
	onToggle,
	onPage,
	onRead,
}: {
	root: KnowledgeOutlineNode;
	links: readonly { from: string; to: string }[];
	/** The directory or file a linked path stands at. */
	nodeOf: (path: string) => KnowledgeTreeNode | undefined;
	onToggle: (node: KnowledgeOutlineNode) => void;
	onPage: (page: KnowledgeTreeNode) => void;
	onRead: (page: KnowledgeTreeNode) => void;
}) {
	const { t } = useTranslation("projects");
	const stage = useRef<HTMLDivElement>(null);
	const [scale, setScale] = useState(1);
	const [selected, setSelected] = useState<string>();
	const [dragging, setDragging] = useState(false);
	const map = useMemo(() => place(root), [root]);
	const connections = useMemo(
		() => knowledgeConnections(links, new Set(map.byId.keys()), (path) => nodeOf(path)?.id),
		[links, map, nodeOf],
	);
	const picked = selected ? map.byId.get(selected) : undefined;
	const lit = useMemo(() => {
		if (!picked) return undefined;
		const touching = connections.filter((c) => c.from === picked.id || c.to === picked.id);
		return new Set(touching.flatMap((c) => [c.from, c.to]));
	}, [connections, picked]);

	// A folded or unfolded node stays under the pointer while the map around it moves.
	const anchor = useRef<{ id: string; x: number; y: number }>(undefined);
	const toggle = (item: Placed) => {
		if (!item.node) return;
		const at = stage.current;
		if (at)
			anchor.current = {
				id: item.id,
				x: item.x * scale - at.scrollLeft,
				y: item.y * scale - at.scrollTop,
			};
		onToggle(item.node);
	};
	const rootId = root.id;
	const shownRoot = useRef<string>(undefined);
	useLayoutEffect(() => {
		const at = stage.current;
		if (!at) return;
		const kept = anchor.current && map.byId.get(anchor.current.id);
		if (shownRoot.current !== rootId) {
			const top = map.byId.get(rootId);
			shownRoot.current = rootId;
			at.scrollLeft = 0;
			if (top) at.scrollTop = (top.y + top.h / 2) * scale - at.clientHeight / 2;
		} else if (kept && anchor.current) {
			at.scrollLeft = kept.x * scale - anchor.current.x;
			at.scrollTop = kept.y * scale - anchor.current.y;
			if (!kept.node?.loading) anchor.current = undefined;
		}
	}, [map, rootId, scale]);

	/** Zoom around a point of the stage (its centre by default). */
	const zoom = (factor: number, x?: number, y?: number) => {
		const at = stage.current;
		const next = clampScale(scale * factor);
		if (!at || next === scale) return;
		const [px, py] = [x ?? at.clientWidth / 2, y ?? at.clientHeight / 2];
		const [wx, wy] = [(at.scrollLeft + px) / scale, (at.scrollTop + py) / scale];
		anchor.current = undefined;
		setScale(next);
		requestAnimationFrame(() => {
			at.scrollLeft = wx * next - px;
			at.scrollTop = wy * next - py;
		});
	};
	const zoomRef = useRef(zoom);
	zoomRef.current = zoom;
	useEffect(() => {
		const at = stage.current;
		if (!at) return;
		// Ctrl+wheel (a trackpad pinch) zooms the map, not the page: needs a non-passive listener.
		const onWheel = (event: WheelEvent) => {
			if (!event.ctrlKey && !event.metaKey) return;
			event.preventDefault();
			const box = at.getBoundingClientRect();
			zoomRef.current(
				wheelZoomFactor(event.deltaY, 0.005),
				event.clientX - box.left,
				event.clientY - box.top,
			);
		};
		at.addEventListener("wheel", onWheel, { passive: false });
		return () => at.removeEventListener("wheel", onWheel);
	}, []);
	const drag = (event: React.PointerEvent<HTMLDivElement>) => {
		const at = event.currentTarget;
		if (event.pointerType !== "mouse" || event.button !== 0) return;
		if ((event.target as Element).closest("button")) return;
		const from = { x: event.clientX + at.scrollLeft, y: event.clientY + at.scrollTop };
		at.setPointerCapture(event.pointerId);
		setDragging(true);
		const move = (next: PointerEvent) => {
			at.scrollLeft = from.x - next.clientX;
			at.scrollTop = from.y - next.clientY;
		};
		const end = () => {
			setDragging(false);
			at.removeEventListener("pointermove", move);
			at.removeEventListener("pointerup", end);
			at.removeEventListener("pointercancel", end);
		};
		at.addEventListener("pointermove", move);
		at.addEventListener("pointerup", end);
		at.addEventListener("pointercancel", end);
	};

	return (
		<div className={classes.map} data-testid="knowledge-map">
			<div
				ref={stage}
				className={classes.stage}
				data-dragging={dragging}
				role="group"
				aria-label={t("knowledgeFiles.map")}
				onPointerDown={drag}
			>
				<div style={{ width: map.width * scale, height: map.height * scale }}>
					<div
						className={classes.world}
						style={{ width: map.width, height: map.height, transform: `scale(${scale})` }}
					>
						<svg className={classes.lines} aria-hidden>
							{map.all.map(
								(item) =>
									item.parent && (
										<path key={item.id} className={classes.branch} d={branch(item.parent, item)} />
									),
							)}
							{connections.map(({ from, to }) => {
								const [a, b] = [map.byId.get(from), map.byId.get(to)];
								if (!a || !b) return null;
								return (
									<path
										key={`${from}\n${to}`}
										className={classes.connection}
										data-lit={picked ? from === picked.id || to === picked.id : undefined}
										d={connection(a, b)}
									/>
								);
							})}
						</svg>
						{map.all.map((item) => (
							<MapNode
								key={item.id}
								item={item}
								root={item.id === rootId}
								selected={item === picked}
								lit={lit?.has(item.id) === true}
								onSelect={() => setSelected(item === picked ? undefined : item.id)}
								onToggle={() => toggle(item)}
							/>
						))}
					</div>
				</div>
			</div>
			<Group gap={4} className={classes.controls}>
				<ActionIcon
					variant="default"
					onClick={() => zoom(1 / 1.25)}
					aria-label={t("knowledgeFiles.zoomOut")}
				>
					<IconMinus size={14} aria-hidden />
				</ActionIcon>
				<ActionIcon
					variant="default"
					onClick={() => zoom(1 / scale)}
					aria-label={t("knowledgeFiles.zoomReset")}
				>
					<IconZoomReset size={14} aria-hidden />
				</ActionIcon>
				<ActionIcon
					variant="default"
					onClick={() => zoom(1.25)}
					aria-label={t("knowledgeFiles.zoomIn")}
				>
					<IconPlus size={14} aria-hidden />
				</ActionIcon>
			</Group>
			{picked?.node && (
				<PickedCard
					node={picked.node}
					links={links}
					nodeOf={nodeOf}
					onPage={onPage}
					onRead={onRead}
					isRoot={picked.id === rootId}
				/>
			)}
		</div>
	);
}

function MapNode({
	item,
	root,
	selected,
	lit,
	onSelect,
	onToggle,
}: {
	item: Placed;
	root: boolean;
	selected: boolean;
	lit: boolean;
	onSelect: () => void;
	onToggle: () => void;
}) {
	const { t } = useTranslation(["projects", "outline"]);
	const { node, x, y, w, h } = item;
	if (!node)
		return (
			<div
				className={classes.node}
				data-kind="text"
				style={{ left: x, top: y, width: w, height: h }}
			>
				{t("knowledgeFiles.more", { count: item.more })}
			</div>
		);
	const open = node.children.length > 0;
	return (
		<>
			<UnstyledButton
				className={classes.node}
				data-node={node.id}
				data-kind={node.page ? "page" : node.block?.heading ? "heading" : "text"}
				data-selected={selected}
				data-lit={lit}
				aria-pressed={selected}
				style={{ left: x, top: y, width: w, height: h }}
				onClick={onSelect}
			>
				{node.block?.status && (
					<span className={classes.status}>
						<OutlineStatusIcon
							status={node.block.status}
							size={14}
							label={t(`outline:board.status.${node.block.status}`)}
						/>
					</span>
				)}
				<span className={classes.label}>{node.title}</span>
			</UnstyledButton>
			{node.folds && !root && (
				<UnstyledButton
					className={classes.fold}
					style={{ left: x + w, top: y + h / 2 }}
					aria-expanded={open}
					aria-label={t(open ? "knowledgeFiles.fold" : "knowledgeFiles.unfold", {
						title: node.title,
					})}
					onClick={onToggle}
				>
					{node.loading ? "…" : open ? "−" : "+"}
				</UnstyledButton>
			)}
		</>
	);
}

/** What the picked node is, where it leads, and the files it is linked with, also outside the map. */
function PickedCard({
	node,
	links,
	nodeOf,
	onPage,
	onRead,
	isRoot,
}: {
	node: KnowledgeOutlineNode;
	links: readonly { from: string; to: string }[];
	nodeOf: (path: string) => KnowledgeTreeNode | undefined;
	onPage: (page: KnowledgeTreeNode) => void;
	onRead: (page: KnowledgeTreeNode) => void;
	isRoot: boolean;
}) {
	const { t } = useTranslation("projects");
	const { page } = node;
	const linked = useMemo(() => {
		if (!page) return [];
		const out = new Map<string, KnowledgeTreeNode>();
		for (const { from, to } of links) {
			const [a, b] = [nodeOf(from), nodeOf(to)];
			const other = a?.id === page.id ? b : b?.id === page.id ? a : undefined;
			if (other && other.id !== page.id) out.set(other.id, other);
		}
		return [...out.values()];
	}, [links, nodeOf, page]);
	return (
		<Paper withBorder shadow="sm" p="sm" className={classes.card} data-testid="knowledge-picked">
			<Stack gap={6}>
				<Text size="sm" fw={600} lineClamp={3}>
					{node.title}
				</Text>
				{page?.file?.summary && (
					<Text size="xs" c="dimmed">
						{page.file.summary}
					</Text>
				)}
				{node.block && (
					<Text size="xs" c="dimmed">
						{node.block.path}
					</Text>
				)}
				{page && (
					<Group gap="xs">
						{page.file && (
							<Button size="compact-xs" onClick={() => onRead(page)}>
								{t("knowledgeFiles.read")}
							</Button>
						)}
						{!isRoot && node.folds && (
							<Button size="compact-xs" variant="default" onClick={() => onPage(page)}>
								{t("knowledgeFiles.centre")}
							</Button>
						)}
					</Group>
				)}
				{linked.length > 0 && (
					<>
						<Text size="xs" fw={600}>
							{t("knowledgeFiles.linked", { count: linked.length })}
						</Text>
						{linked.map((other) => (
							<Anchor
								key={other.id}
								component="button"
								size="xs"
								ta="start"
								onClick={() => onPage(other)}
							>
								{other.title}
							</Anchor>
						))}
					</>
				)}
			</Stack>
		</Paper>
	);
}
