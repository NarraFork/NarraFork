import {
	artifactBrowserHref,
	ArtifactLinkContext,
} from "@frontend/components/artifacts/artifact-links";
import {
	canvasBrowserHref,
	CanvasHostContext,
} from "@frontend/components/gen-ui/canvas-navigation";
import {
	handleMarkdownAnchorClick,
	markdownLinkTargetProps,
} from "@frontend/lib/markdown-anchor-scroll";
import { isAgentReference, parseAgentReference } from "@shared/agent-reference";
import { parseArtifactHref } from "@shared/artifact-tool";
import { parseCanvasHref } from "@shared/canvas";
import {
	fileLinkLineSuffix,
	filePathFromHref,
	fileSelectionLineSuffix,
	fileTargetFromHref,
	isLocalFileHref,
	localFileHref,
} from "@shared/markdown-file-path";
import { type ComponentPropsWithoutRef, useContext } from "react";
import { isOutlineReferenceHref } from "../../../lib/outline-href";
import { useOutlineLinkProps } from "../../../lib/outline-opener";
import { useFileReferenceScope } from "../composer/FileReferenceScope";
import { AgentReferenceLink } from "./AgentReferenceLink";

/** Shared by flowing markdown and every measured visual fragment of a vlist link. */
export function MarkdownLink({
	href,
	children,
	className,
	linkClassName,
	style,
	title,
	labelText = "",
	lineNumbersInChildren = false,
	occupiedWidth,
}: Pick<ComponentPropsWithoutRef<"a">, "href" | "children" | "className" | "style" | "title"> & {
	linkClassName?: string;
	/** Original visible label, before streaming animation wraps its text nodes. */
	labelText?: string;
	/** The exact renderer appended the suffix before measurement; never decorate fragments again. */
	lineNumbersInChildren?: boolean;
	/** Complete premeasured atom width for an agent reference. */
	occupiedWidth?: number;
}) {
	const scope = useFileReferenceScope();
	// An outline link inside a host that opens outline panels (a session surface, the outline
	// page): open it beside, never as a page navigation or as a file. Elsewhere a page link stays
	// an ordinary link, and a tool card's reference (which only an outline host can open) is
	// plain text. Checked before files because `/outline/…` also reads as an absolute path.
	const outlineLink = useOutlineLinkProps(href);
	const canvas = useContext(CanvasHostContext);
	const openArtifact = useContext(ArtifactLinkContext);
	if (href?.startsWith("nf-canvas:")) {
		const link = parseCanvasHref(href);
		if (!canvas || !link) return <span style={style}>{children}</span>;
		return (
			<a
				data-canvas-link=""
				href={canvasBrowserHref(canvas.narratorId, link)}
				className={linkClassName ?? className}
				style={style}
				title={title}
				onClick={(event) => {
					if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
					event.preventDefault();
					event.stopPropagation();
					canvas.open(link);
				}}
			>
				{children}
			</a>
		);
	}
	if (href?.startsWith("nf-artifact:")) {
		const id = parseArtifactHref(href);
		if (!openArtifact || !id) return <span style={style}>{children}</span>;
		return (
			<a
				data-artifact-link=""
				href={artifactBrowserHref(id)}
				className={linkClassName ?? className}
				style={style}
				title={title}
				onClick={(event) => {
					if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
					event.preventDefault();
					event.stopPropagation();
					openArtifact(id);
				}}
			>
				{children}
			</a>
		);
	}
	const agentId = parseAgentReference(href);
	if (agentId) {
		return (
			<AgentReferenceLink
				id={agentId}
				className={linkClassName ?? className}
				style={style}
				label={labelText || (typeof children === "string" ? children : "")}
				occupiedWidth={occupiedWidth}
			/>
		);
	}
	if (isAgentReference(href)) return <span style={style}>{children}</span>;
	if (outlineLink) {
		return (
			<a
				href={outlineLink.href}
				className={linkClassName ?? className}
				style={style}
				title={title}
				data-outline-link=""
				onClick={outlineLink.onClick}
			>
				{children}
			</a>
		);
	}
	if (outlineLink === null && isOutlineReferenceHref(href)) {
		return (
			<span className={className?.replace(/\bis-link\b/g, "").trim()} style={style}>
				{children}
			</span>
		);
	}
	const target = fileTargetFromHref(href, scope.context);
	const fileCandidate = filePathFromHref(href) !== null;
	const fileScoped = scope.context !== undefined || !!scope.narratorId || !!scope.openFile;
	const lineSuffix = lineNumbersInChildren ? "" : fileLinkLineSuffix(href, labelText);
	const content = (
		<>
			{children}
			{lineSuffix && <span data-file-line-suffix="">{lineSuffix}</span>}
		</>
	);
	// The same bytes can be an application route or a local path. Only a known
	// file target in a file-capable host is intercepted; ordinary anchors/URLs
	// keep their original navigation. Internal references never reach a browser.
	if (isLocalFileHref(href) || (fileScoped && (target || fileCandidate))) {
		if (!target || !scope.openFile) {
			return (
				<span className={className?.replace(/\bis-link\b/g, "").trim()} style={style}>
					{content}
				</span>
			);
		}
		const openFile = scope.openFile;
		return (
			<a
				href={localFileHref(target)}
				className={linkClassName ?? className}
				style={style}
				title={`${target.path}${fileSelectionLineSuffix(target.selection)}`}
				onClick={(event) => {
					event.preventDefault();
					event.stopPropagation();
					openFile(target);
				}}
				onAuxClick={(event) => event.preventDefault()}
			>
				{content}
			</a>
		);
	}
	return (
		<a
			href={href}
			className={linkClassName ?? className}
			style={style}
			title={title}
			{...markdownLinkTargetProps(href)}
			onClick={(event) => {
				handleMarkdownAnchorClick(event, href, event.currentTarget.closest("[data-md-body]"));
			}}
		>
			{content}
		</a>
	);
}
