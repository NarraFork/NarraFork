import { ActionIcon, Box, Group, Text, Tooltip } from "@mantine/core";
import { IconX } from "@tabler/icons-react";
import { usePanelHeaderControls } from "./panel-header-controls";

/**
 * Shared header bar for tool panels — the SINGLE title bar for a docked panel.
 * Layout: [grip icon] [title …flex…] [actions] [× close].
 *
 * Panels render chromeless (no own title bar) inside the dock; their small
 * header controls (badges, save/reload) are hoisted here via `actions` so every
 * docked panel shares one uniform header. Full toolbars (terminal tabs, spec
 * file tabs) stay as the panel's content top row, not here.
 */
export function ToolPanelHeader({
	title,
	icon,
	actions,
	onPointerDown,
	onClose,
}: {
	title: string;
	icon?: React.ReactNode;
	actions?: React.ReactNode;
	onPointerDown: (e: React.PointerEvent) => void;
	onClose: () => void;
}) {
	const controls = usePanelHeaderControls();
	return (
		<Group
			gap="xs"
			px="md"
			py="xs"
			wrap="nowrap"
			className="nf-panel-header"
			onPointerDown={(e) => {
				// Don't start a drag when the pointer lands on an interactive
				// element (e.g. the close button), so its click is not swallowed.
				const el = e.target as HTMLElement;
				if (el.closest("button, a, input, select, textarea, [role='button']")) return;
				onPointerDown(e);
			}}
			style={{
				flexShrink: 0,
				borderBottom: "1px solid var(--mantine-color-default-border)",
				cursor: "grab",
			}}
		>
			{icon ? <Box style={{ display: "flex", flexShrink: 0 }}>{icon}</Box> : null}
			<Text size="sm" fw={600} truncate style={{ flex: 1 }}>
				{title}
			</Text>
			{/* `nodrag` on the interactive parts, matching the pointerdown guard above but
			    for React Flow: when this header is a detached canvas node's dragHandle,
			    RF's drag filter is purely class-based and would otherwise start a node
			    drag from a button, since the button is a descendant of the handle. */}
			{actions ? (
				<Group className="nodrag" gap={4} wrap="nowrap" style={{ flexShrink: 0 }}>
					{actions}
				</Group>
			) : null}
			{controls?.pinAction}
			<Tooltip label="Close" withinPortal>
				<ActionIcon className="nodrag" size="sm" variant="subtle" color="gray" onClick={onClose}>
					<IconX size={16} />
				</ActionIcon>
			</Tooltip>
		</Group>
	);
}
