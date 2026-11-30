/**
 * The team page's frame (the redesign R): the header, 「等你处理」 when anything waits, then two
 * columns: the coordinator's conversation on the left (about 60%) and the right column (about
 * 40%) with its 「工作 | 动态」 switch. Narrow frames (a phone, or a desktop window whose sidebar
 * leaves little room) show 「对话 | 工作 (N)」 tabs instead; the work tab keeps the same switch.
 *
 * The layout follows the frame's own width, not the viewport's (the app sidebar takes some). The
 * conversation sits at ONE place in the React tree in every layout; only CSS and the tab bar
 * change around it, so a resize never remounts the session view (which would reload it and lose
 * its scroll position). A compact header (`conversationHeader`, the coordinator's line) sits above
 * the conversation, whose own toolbar the page leaves out; an overlay (the starting state's prompt)
 * can sit over the conversation's empty message area without covering that header or the
 * composer.
 *
 * Layout only: the page fills the slots, so the browser fixture can render the frame without a
 * live session.
 */
import { NarratorPanelVisibilityProvider } from "@frontend/components/narrator/narrator-panel-visibility";
import { isVirtualKeyboardOpen } from "@frontend/lib/safe-area";
import { Box, Group, ScrollArea, SegmentedControl, Stack, Text } from "@mantine/core";
import { useElementSize } from "@mantine/hooks";
import { type ReactNode, type RefObject, useEffect, useReducer, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	attentionFolds,
	TEAM_CONVERSATION_MIN_HEIGHT,
	type TeamPhoneTab,
	teamWorkspaceLayout,
} from "./team-page-model";
import { TABULAR } from "./team-page-ui";

export type SideTab = "work" | "activity";

/**
 * How 「等你处理」 is drawn: folded to its title line on a short tabs frame (`onToggle` is set
 * there; it opens and folds the band again).
 */
export interface AttentionFold {
	folded: boolean;
	onToggle?: () => void;
}

/**
 * Whether 「等你处理」 folds (`attentionFolds`), judged by the frame as it is without the virtual
 * keyboard. The shell shrinks to the keyboard's top edge while it is up (`--app-viewport-bottom`),
 * which on a portrait phone takes the frame below `TEAM_SHORT_FRAME_HEIGHT`: deciding by that
 * height would fold the band the moment someone starts typing (in 「自己写…」, unmounting the field
 * under their fingers, or in the composer, moving the page about 200px) and open it again when the
 * keyboard closes. So while the keyboard is up the last height measured without it stands in (the
 * frame's width unchanged: a rotation measures afresh). And while focus is inside the band, the
 * fold never changes on its own: a frame that changes under a focused field (a keyboard the tracker
 * does not report, a rotation) waits until focus leaves.
 *
 * Reads the document while rendering (the keyboard flag, the focused element): both are settled
 * before the resize that renders this, and the band's blur renders again to release a held fold.
 */
function useAttentionFolds(
	measured: boolean,
	layout: "split" | "tabs",
	width: number,
	height: number,
	slot: RefObject<HTMLDivElement | null>,
): boolean {
	const resting = useRef({ width: 0, height: 0 });
	if (
		height > 0 &&
		(resting.current.height === 0 || resting.current.width !== width || !isVirtualKeyboardOpen())
	)
		resting.current = { width, height };
	const wanted = measured && attentionFolds(layout, resting.current.height);
	const held = useRef(wanted);
	const focusInBand =
		typeof document !== "undefined" && !!slot.current?.contains(document.activeElement);
	if (!focusInBand) held.current = wanted;
	return held.current;
}

/**
 * The height 「等你处理」's slot and the columns share (the frame below the header and the tabs),
 * from their border boxes. The columns take what the slot leaves, so the sum stays the same when
 * the slot's cap changes: capping it never feeds back into the measurement. 0 until measured.
 */
function useSharedHeight(
	slot: RefObject<HTMLDivElement | null>,
	columns: RefObject<HTMLDivElement | null>,
): number {
	const [height, setHeight] = useState(0);
	useEffect(() => {
		const a = slot.current;
		const b = columns.current;
		if (!a || !b || typeof ResizeObserver === "undefined") return;
		const measure = () =>
			setHeight(Math.floor(a.getBoundingClientRect().height + b.getBoundingClientRect().height));
		const observer = new ResizeObserver(measure);
		observer.observe(a);
		observer.observe(b);
		measure();
		return () => observer.disconnect();
	}, [slot, columns]);
	return height;
}

export function TeamWorkspace({
	header,
	attention,
	conversation,
	conversationHeader,
	conversationOverlay,
	work,
	activity,
	openCount,
	focusConversation = 0,
	initialTab = "conversation",
	onLayout,
}: {
	header: (layout: "split" | "tabs") => ReactNode;
	attention: (layout: "split" | "tabs", fold: AttentionFold) => ReactNode;
	conversation: ReactNode;
	/** Above the conversation: the coordinator's compact header. */
	conversationHeader?: ReactNode;
	/** Drawn over the conversation's message area (the starting state). */
	conversationOverlay?: ReactNode;
	work: ReactNode;
	activity: ReactNode;
	/** Unfinished work items, for 「工作 (N)」 and 「N 项未完成」. */
	openCount: number;
	/** Bumped to bring the conversation into view (and focus its composer). */
	focusConversation?: number;
	initialTab?: TeamPhoneTab;
	onLayout?: (layout: "split" | "tabs") => void;
}) {
	const { t } = useTranslation("projects");
	const { ref, width, height } = useElementSize();
	const measured = width > 0;
	const layout = measured ? teamWorkspaceLayout(width) : "split";
	const tabs = measured && layout === "tabs";
	// A landscape phone: the band folds to one line, so the composer keeps its place; opened,
	// the cards take their room and the conversation gives way until it is folded again.
	const attentionSlot = useRef<HTMLDivElement | null>(null);
	const [, refreshFold] = useReducer((count: number) => count + 1, 0);
	const short = useAttentionFolds(measured, layout, width, height, attentionSlot);
	const [attentionOpen, setAttentionOpen] = useState(false);
	const attentionFold: AttentionFold = short
		? { folded: !attentionOpen, onToggle: () => setAttentionOpen((open) => !open) }
		: { folded: false };
	const attentionShown = short && attentionOpen;
	const [tab, setTab] = useState<TeamPhoneTab>(initialTab);
	const [side, setSide] = useState<SideTab>("work");
	const conversationRef = useRef<HTMLDivElement | null>(null);
	const columnsRef = useRef<HTMLDivElement | null>(null);
	const shared = useSharedHeight(attentionSlot, columnsRef);
	// The columns get whatever the frame has left below the header (and the tabs): never a floor
	// that would run them past the page's bottom edge, where the page clips them (a short frame's
	// work list could not scroll to its end). The composer's room is kept by capping the band
	// instead: with its cards showing it leaves the columns TEAM_CONVERSATION_MIN_HEIGHT when the
	// frame has that much. Folded it is one line and stays whole; opened, the conversation yields.
	const attentionCap =
		shared > 0 && !short ? Math.max(0, shared - TEAM_CONVERSATION_MIN_HEIGHT) : undefined;

	useEffect(() => {
		if (measured) onLayout?.(layout);
	}, [measured, layout, onLayout]);

	// Bring the conversation forward, then focus its composer once it is shown (after the tab
	// switch has rendered, not in the same frame).
	const [focusWanted, setFocusWanted] = useState(0);
	useEffect(() => {
		if (!focusConversation) return;
		setTab("conversation");
		setFocusWanted(focusConversation);
	}, [focusConversation]);
	useEffect(() => {
		if (!focusWanted || (tabs && tab !== "conversation")) return;
		const frame = requestAnimationFrame(() => {
			const element = conversationRef.current;
			if (!element) return;
			element.scrollIntoView({ block: "nearest" });
			element.querySelector<HTMLElement>("textarea, [contenteditable=true]")?.focus();
			setFocusWanted(0);
		});
		return () => cancelAnimationFrame(frame);
	}, [focusWanted, tabs, tab]);

	const conversationShown = !tabs || tab === "conversation";
	const sideShown = !tabs || tab === "work";

	const sideSwitch = (
		<Group justify="space-between" wrap="nowrap" px="sm" py={8}>
			<SegmentedControl
				size="xs"
				value={side}
				onChange={(value) => setSide(value as SideTab)}
				data={[
					{ value: "work", label: t("teams.page.work.work") },
					{ value: "activity", label: t("teams.page.work.activity") },
				]}
				data-testid="team-side-switch"
			/>
			{openCount > 0 && (
				<Text size="xs" c="dimmed" style={TABULAR} data-testid="team-open-count">
					{t("teams.page.work.openCount", { count: openCount })}
				</Text>
			)}
		</Group>
	);

	return (
		<Stack
			ref={ref}
			gap={0}
			h="100%"
			style={{ minWidth: 0, visibility: measured ? undefined : "hidden" }}
			data-testid="team-workspace"
			data-layout={measured ? layout : "measuring"}
		>
			{header(layout)}
			{/*
			 * 「等你处理」 is capped by the viewport (40vh of cards) and, on a frame too short for
			 * that, shrinks further and scrolls inside itself (`attentionCap`): the columns below keep
			 * TEAM_CONVERSATION_MIN_HEIGHT where the frame has it, so the composer stays on the page.
			 */}
			<Box
				ref={attentionSlot}
				// Focus leaving the band lets a fold it held back take effect.
				onBlur={refreshFold}
				style={{
					flex: attentionShown ? "0 0 auto" : "0 1 auto",
					minHeight: 0,
					maxHeight: attentionCap,
					display: "flex",
					flexDirection: "column",
				}}
				data-testid="team-attention-slot"
			>
				{attention(layout, attentionFold)}
			</Box>
			{tabs && (
				<Box px="sm" pt="sm">
					<SegmentedControl
						fullWidth
						value={tab}
						onChange={(value) => setTab(value as TeamPhoneTab)}
						data={[
							{ value: "conversation", label: t("teams.tabs.conversation") },
							{
								value: "work",
								label: t("teams.page.work.phoneWork", { count: openCount }),
							},
						]}
						data-testid="team-phone-tabs"
					/>
				</Box>
			)}
			<Box
				ref={columnsRef}
				style={{
					flex: 1,
					minHeight: 0,
					display: "flex",
					alignItems: "stretch",
					paddingTop: tabs ? undefined : "var(--mantine-spacing-xs)",
				}}
			>
				<Box
					ref={conversationRef}
					style={{
						display: conversationShown ? "flex" : "none",
						flexDirection: "column",
						flex: tabs ? 1 : "3 1 0",
						minWidth: 0,
						minHeight: 0,
					}}
					data-testid="team-conversation"
				>
					{conversationHeader}
					<Box style={{ flex: 1, minHeight: 0, position: "relative" }}>
						{/* Hidden but mounted: the session stops what only a visible panel needs. */}
						<NarratorPanelVisibilityProvider value={conversationShown}>
							{conversation}
						</NarratorPanelVisibilityProvider>
						{conversationOverlay}
					</Box>
				</Box>
				<Stack
					gap={0}
					style={{
						display: sideShown ? undefined : "none",
						flex: tabs ? 1 : "2 1 0",
						minWidth: tabs ? 0 : 320,
						maxWidth: tabs ? undefined : 560,
						minHeight: 0,
						borderLeft: tabs ? undefined : "1px solid var(--mantine-color-default-border)",
					}}
					data-testid="team-side"
				>
					{sideSwitch}
					<ScrollArea style={{ flex: 1, minHeight: 0 }} type="auto">
						<Box px={6} pb="md">
							{side === "work" ? work : activity}
						</Box>
					</ScrollArea>
				</Stack>
			</Box>
		</Stack>
	);
}
