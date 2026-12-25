/**
 * The knowledge files read as one outline (`knowledge-outline-model.ts`): a directory or file at
 * the top, everything inside it below as nested rows that fold. A closed file is one row with its
 * summary; opening it brings its headings and lists into place. A page's title goes to that page,
 * which becomes the new top.
 */
import { UnstyledButton } from "@mantine/core";
import type { KnowledgeFile } from "@shared/project-knowledge";
import {
	IconBrush,
	IconChevronDown,
	IconChevronRight,
	IconLoader2,
	IconWorld,
} from "@tabler/icons-react";
import { memo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { OutlineBlockBody } from "../outline/OutlineBlockBody";
import { OutlineStatusIcon } from "../outline/OutlineStatusIcon";
import type { KnowledgeOutlineNode } from "./knowledge-outline-model";
import type { KnowledgeTreeNode } from "./knowledge-tree-model";
import classes from "./KnowledgeOutline.module.css";

const INDENT_PX = 18;
/** Indentation stops growing here, so a deep outline stays inside a phone's width. */
const MAX_DEPTH = 8;

export function KindIcon({ kind }: { kind: KnowledgeFile["kind"] }) {
	const { t } = useTranslation("projects");
	if (kind === "canvas") return <IconBrush size={14} aria-label={t("knowledgeFiles.canvas")} />;
	if (kind === "html") return <IconWorld size={14} aria-label={t("knowledgeFiles.html")} />;
	return null;
}

interface OutlineProps {
	root: KnowledgeOutlineNode;
	onToggle: (node: KnowledgeOutlineNode) => void;
	onPage: (page: KnowledgeTreeNode) => void;
	/** Where the links of a text written in `path` go. */
	scope: (path: string, children: ReactNode) => ReactNode;
}

export function KnowledgeOutline({ root, onToggle, onPage, scope }: OutlineProps) {
	const rows: ReactNode[] = [];
	const add = (node: KnowledgeOutlineNode, depth: number) => {
		const open = node.children.length > 0 || node.loading === true;
		rows.push(
			<OutlineRow
				key={node.id}
				node={node}
				open={open}
				depth={Math.min(depth, MAX_DEPTH)}
				onToggle={onToggle}
				onPage={onPage}
				scope={scope}
			/>,
		);
		for (const child of node.children) add(child, depth + 1);
	};
	for (const child of root.children) add(child, 0);
	return <div data-testid="knowledge-outline">{rows}</div>;
}

const OutlineRow = memo(function OutlineRow({
	node,
	open,
	depth,
	onToggle,
	onPage,
	scope,
}: Omit<OutlineProps, "root"> & { node: KnowledgeOutlineNode; open: boolean; depth: number }) {
	const { t } = useTranslation(["projects", "outline"]);
	const { page, block } = node;
	const label = t(open ? "knowledgeFiles.fold" : "knowledgeFiles.unfold", { title: node.title });
	return (
		<div className={classes.row} data-node={node.id} data-depth={depth}>
			{depth > 0 && <span className={classes.guides} style={{ width: depth * INDENT_PX }} />}
			{node.folds ? (
				<UnstyledButton
					className={classes.toggle}
					aria-label={label}
					aria-expanded={open}
					onClick={() => onToggle(node)}
				>
					{node.loading ? (
						<IconLoader2 size={14} aria-hidden />
					) : open ? (
						<IconChevronDown size={14} aria-hidden />
					) : (
						<IconChevronRight size={14} aria-hidden />
					)}
				</UnstyledButton>
			) : (
				<span className={classes.toggle} />
			)}
			<span className={classes.bullet}>
				{block?.status ? (
					<OutlineStatusIcon
						status={block.status}
						size={16}
						label={t(`outline:board.status.${block.status}`)}
					/>
				) : (
					<span className={classes.dot} data-closed={node.folds && !open} />
				)}
			</span>
			<div className={classes.content} data-heading={block?.heading}>
				{page && (
					<>
						<UnstyledButton fz="inherit" className={classes.page} onClick={() => onPage(page)}>
							{page.title} {page.file && <KindIcon kind={page.file.kind} />}
						</UnstyledButton>
						{page.file?.summary && !open && (
							<div style={{ color: "var(--mantine-color-dimmed)", fontSize: "0.9em" }}>
								{page.file.summary}
							</div>
						)}
					</>
				)}
				{block && scope(block.path, <OutlineBlockBody content={block.content} />)}
			</div>
		</div>
	);
});
