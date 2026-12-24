/**
 * The permission form's button row, with keyboard-driven focus (shared by the plain permission
 * form and an outline plan's approval, `OutlinePlanApproval`).
 *
 * Two things point at "the button Enter presses": the ⏎ highlight (`focusIndex`, which the
 * panel's Enter shortcut runs, `usePermissionFocusNav`) and the browser's own focus. They are kept
 * on the same button, so what Enter does is what the reader sees:
 *   - keyboard focus entering the row (Tab, Shift+Tab) lands on the highlighted button;
 *   - focus moving inside the row (Tab between its buttons) moves the highlight with it;
 *   - the arrow keys move the highlight (the panel's shortcut), and the focus follows it while it
 *     is in the row.
 * Enter on a focused button of the active row runs the highlighted decision (the panel's handler
 * prevents the native click), so even a focus the row did not place (a mouse press dragged off a
 * button) cannot press a different button than the ⏎ one. While focus is on a control elsewhere
 * that owns Enter (a link, a tab, a plan tree's toggle) or a modal dialog is open, the hint is
 * hidden: Enter would not decide there.
 */
import { Badge, Button, Group, Text } from "@mantine/core";
import { typographyMetrics } from "@shared/pretext-layout/pretext-fonts";
import {
	type CSSProperties,
	type FocusEvent,
	type Ref,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { enterTakenFromPermission, PERM_BUTTON_BAR_ATTR } from "../interaction/enter-ownership";
import {
	PLAN_BUTTON_CHROME,
	type PlanButtonLabel,
	planButtonWidth,
	usePlanFeedbackRows,
} from "./plan-form-layout";

/** A revision replaces the unavailable reflection action, never a keyboard target. */
interface PlanStatus {
	label: string;
	status: string | null;
	disabled: true;
}

interface PermAction {
	label: string;
	ref?: Ref<HTMLButtonElement>;
	/** Immutable labels used by the transcript model even as the visible text changes. */
	planLabel?: PlanButtonLabel;
	/** These two actions survive an incoming draft, though their navigation indexes change. */
	planAction?: "edit" | "deny";
	/** Retain a locked action's footprint, but omit it from keyboard navigation. */
	disabled?: boolean;
	color: string;
	variant?: string;
	onClick: () => void;
}

export type PermButton = PermAction | PlanStatus;

/** Navigation indexes count only the actions currently registered for Enter. */
function buttonAt(row: HTMLElement | null, index: number): HTMLButtonElement | null {
	return row?.querySelectorAll<HTMLButtonElement>(":scope > button:not([disabled])")[index] ?? null;
}

/** Whether the element's focus came from the keyboard (`:focus-visible`; false where unknown). */
function focusVisible(el: Element): boolean {
	try {
		return el.matches(":focus-visible");
	} catch {
		return false;
	}
}

/** Whether Enter is taken by a control elsewhere (the hint then hides), followed as focus moves. */
function useEnterTakenElsewhere(active: boolean): boolean {
	const [taken, setTaken] = useState(false);
	useEffect(() => {
		if (!active || typeof document === "undefined") {
			setTaken(false);
			return;
		}
		const doc = document;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const update = () => {
			clearTimeout(timer);
			// After the focus has landed (a focusout alone leaves the body focused).
			timer = setTimeout(() => setTaken(enterTakenFromPermission(doc)), 0);
		};
		update();
		doc.addEventListener("focusin", update);
		doc.addEventListener("focusout", update);
		return () => {
			clearTimeout(timer);
			doc.removeEventListener("focusin", update);
			doc.removeEventListener("focusout", update);
		};
	}, [active]);
	return taken;
}

/**
 * Renders a row of permission buttons with keyboard-driven focus highlight.
 * Reports button count to the parent via setButtonCount so the global
 * keydown handler knows the navigation range.
 */
export function PermButtonBar({
	buttons,
	disabled = false,
	title,
	focusIndex,
	setFocusIndex,
	setButtonCount,
	registerActions,
}: {
	buttons: PermButton[];
	/** Suspend both pointer and keyboard decisions while busy or editing a plan. */
	disabled?: boolean;
	/** Why the row is locked, when the form itself does not show it. */
	title?: string;
	focusIndex: number | null;
	/** Move the highlight (the active permission's; absent for an inactive one). */
	setFocusIndex?: (index: number | null) => void;
	setButtonCount: (n: number) => void;
	registerActions: (actions: (() => void)[]) => void;
}) {
	const active = !disabled && focusIndex !== null;
	const previous = useRef<{ count: number; action: PermAction["planAction"] } | null>(null);
	useLayoutEffect(() => {
		const enabled = disabled ? [] : buttons.filter((btn): btn is PermAction => !btn.disabled);
		// A shared draft can move Edit from index 2 to 0 and back. Enter must stay on
		// Edit, not start executing the plan when another editor discards the draft.
		const prior = previous.current;
		previous.current = active
			? { count: enabled.length, action: enabled[focusIndex]?.planAction }
			: null;
		if (active && prior && prior.count !== enabled.length) {
			const index = enabled.findIndex((btn) => btn.planAction === (prior.action ?? "edit"));
			if (index >= 0 && index !== focusIndex) setFocusIndex?.(index);
		}
		setButtonCount(enabled.length);
		registerActions(enabled.map((btn) => btn.onClick));
		// A form that is gone (decided, or its dialog closed) must not leave Enter its decision.
		return () => registerActions([]);
	}, [active, buttons, disabled, focusIndex, setFocusIndex, setButtonCount, registerActions]);

	const row = useRef<HTMLDivElement>(null);

	// The arrow keys moved the highlight: the focus follows it while it is in the row.
	useEffect(() => {
		if (focusIndex === null) return;
		const focused = document.activeElement;
		if (!focused || !row.current?.contains(focused)) return;
		const target = buttonAt(row.current, focusIndex);
		if (target && target !== focused) target.focus();
	}, [focusIndex]);
	const onFocusButton = (index: number) => (e: FocusEvent<HTMLButtonElement>) => {
		if (focusIndex === null) return;
		const from = e.relatedTarget as Node | null;
		if (from && row.current?.contains(from)) {
			// Moving inside the row (Tab between its buttons): the highlight goes with the focus.
			if (index !== focusIndex) setFocusIndex?.(index);
			return;
		}
		// Keyboard focus entering the row lands on the highlighted button. (A mouse press is the
		// reader's own choice of button: it is left where it is, and its click decides.)
		if (index !== focusIndex && focusVisible(e.currentTarget))
			buttonAt(row.current, focusIndex)?.focus();
	};
	const hintTaken = useEnterTakenElsewhere(active);
	const measuredPlan = usePlanFeedbackRows() !== undefined;
	const font = typographyMetrics().size.sm;
	let enabledIndex = 0;

	return (
		<Group
			gap="sm"
			ref={row}
			title={title}
			{...{ [PERM_BUTTON_BAR_ATTR]: active ? "active" : "idle" }}
		>
			{buttons.map((btn, i) => {
				const label = "planLabel" in btn && btn.planLabel ? btn.planLabel : btn.label;
				const width = measuredPlan ? planButtonWidth(label, font, i === 0) : undefined;
				if ("status" in btn) {
					return (
						<span
							key={btn.label}
							style={{ width, maxWidth: "100%", height: 36, display: "grid", placeItems: "center" }}
						>
							{btn.status && (
								<Badge color="indigo" variant="light" tt="none">
									{btn.status}
								</Badge>
							)}
						</span>
					);
				}
				const index = btn.disabled ? -1 : enabledIndex++;
				const focused = active && index >= 0 && focusIndex === index;
				// Only shrink when a label would exceed the whole row. Its advance in ems
				// already includes the reader's letter spacing; leave 2px for glyph rounding.
				const em = width && (width - PLAN_BUTTON_CHROME) / font;
				return (
					<Button
						key={`${typeof label === "string" ? label : label[0]}-${btn.color}`}
						ref={btn.ref}
						title={title ?? (measuredPlan ? btn.label : undefined)}
						styles={
							em
								? {
										root: { width, maxWidth: "100%" },
										label: {
											fontSize: `min(1em, calc((100cqi - ${PLAN_BUTTON_CHROME + 2}px) / ${em}))`,
										},
									}
								: undefined
						}
						size="sm"
						color={btn.color}
						variant={btn.variant as "light" | "subtle" | undefined}
						disabled={disabled || btn.disabled}
						onClick={btn.onClick}
						onFocus={onFocusButton(index)}
						data-perm-button={focused ? "highlighted" : ""}
						className={focused && !hintTaken ? "perm-btn-pulse" : undefined}
						style={
							focused && !hintTaken
								? ({
										"--perm-pulse-color": `var(--mantine-color-${btn.color}-filled)`,
									} as CSSProperties)
								: undefined
						}
					>
						{btn.label}
						{/* Keep the hint inside the padding on every measured button. */}
						{focused && !hintTaken && (
							<Text
								span
								size="xs"
								ml={4}
								opacity={0.7}
								style={
									measuredPlan
										? {
												position: "absolute",
												insetInlineEnd: 3,
												fontSize: 12,
												letterSpacing: 0,
												lineHeight: 1,
											}
										: undefined
								}
							>
								⏎
							</Text>
						)}
					</Button>
				);
			})}
		</Group>
	);
}
