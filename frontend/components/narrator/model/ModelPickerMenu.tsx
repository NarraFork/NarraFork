import { ActionIcon, Button, Group, Input, Menu, Popover, Text } from "@mantine/core";
import { IconChevronDown, IconDots, IconPin } from "@tabler/icons-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useInputMenu } from "../../../hooks/useInputMenu";
import { useAutoSourcePreview, useRuntimeModel } from "../../../hooks/useModelCatalog";
import { useModelRuntimeSettings } from "../../../hooks/useModels";
import {
	FOLLOW_DEFAULT_MODEL,
	FOLLOW_PARENT_MODEL,
	FOLLOW_SUMMARY_MODEL,
	isAutoModelOptionValue,
} from "../../../lib/constants";
import { followDefaultLabel } from "../../../lib/follow-model-label";
import {
	MODEL_MENU_POSITIONING,
	modelMenuRuntime,
	modelMenuSelection,
	modelMenuSourceLabel,
	modelMenuTriggerLabel,
	modelProviderPrefix,
} from "./model-menu-selection";
import { ModelMenuDialog, useModelMenuDialogs } from "./ModelMenuDialog";
import { ModelMenuItems } from "./ModelMenuItems";
import {
	hasModelQuickActions,
	ModelQuickActions,
	useModelQuickTriggers,
} from "./ModelQuickActions";
import { useModelMenuCatalog } from "./use-model-menu-catalog";

/** Draft-only picker for the dashboard and new session form. A preview may name a
 * source, but only an explicit selection can change the stored draft value. */
export function ModelPickerMenu({
	value,
	onChange,
	position = "bottom-start",
	label,
	description,
	onDialogChange,
}: {
	value: string;
	onChange: (model: string) => void;
	onDialogChange?: (opened: boolean) => void;
	position?: "bottom-start" | "top-end";
	label?: string;
	description?: string;
}) {
	const { t } = useTranslation("narrator");
	const id = useId();
	const trigger = useRef<HTMLButtonElement>(null);
	const inputMenu = useInputMenu();
	const [panel, setPanel] = useState<"menu" | "quick">();
	const size = label ? "sm" : "xs";
	const { defaultModelValue, summaryModelValue, settingsData } = useModelRuntimeSettings();
	const { data: summary } = useRuntimeModel({
		model: value,
		revision: settingsData?.revision == null ? undefined : String(settingsData.revision),
		enabled: !!settingsData,
	});
	const { observedModel, observedReason } = modelMenuRuntime(value, summary);
	const { dialog, closeDialog, showDetails, editLibrary } = useModelMenuDialogs(
		() => setPanel(undefined),
		observedModel,
	);
	// Mantine listens for Escape on window in capture phase. Only the top dialog
	// should close, including while changing from details to the source editor.
	useLayoutEffect(() => {
		if (!dialog || !onDialogChange) return;
		onDialogChange(true);
		return () => onDialogChange(false);
	}, [dialog, onDialogChange]);
	const catalog = useModelMenuCatalog(!!panel);
	const reference =
		value === FOLLOW_SUMMARY_MODEL ? summaryModelValue || FOLLOW_DEFAULT_MODEL : value;
	const configured = reference === FOLLOW_DEFAULT_MODEL ? defaultModelValue : reference;
	const target = modelMenuSelection(summary?.selection.target ?? configured, catalog.aliases);
	const pinned = modelProviderPrefix(target);
	const auto = isAutoModelOptionValue(target);
	const { data: preview } = useAutoSourcePreview(auto ? target : undefined, auto && !observedModel);
	const option = catalog.allModels.find((row) => row.value === target);
	const name = modelMenuTriggerLabel(
		target,
		option?.label ??
			(summary?.selection.label !== value || value === target
				? summary?.selection.label
				: undefined),
	);
	let caption = name;
	if (value === FOLLOW_DEFAULT_MODEL) caption = followDefaultLabel(t, configured && name);
	if (value === FOLLOW_PARENT_MODEL) caption = t("followParent");
	if (value === FOLLOW_SUMMARY_MODEL)
		caption = configured ? `${t("modelGroupSummary")} · ${name}` : t("followSummaryUnset");
	const provider = pinned ?? modelProviderPrefix(observedModel);
	let source: string | undefined;
	if (provider) {
		const name =
			catalog.providerLabels[provider] ||
			(summary?.provider?.prefix === provider && summary.provider.name) ||
			provider;
		source = modelMenuSourceLabel(
			name,
			pinned ? target : observedModel,
			catalog.allModels,
			summary,
		);
	} else if (auto) {
		const expected = preview?.name || preview?.provider;
		if (preview?.reason === "unavailable") source = t("autoReasonNoneAvailable");
		else if (expected)
			source = t("modelSourcePreview", {
				name: modelMenuSourceLabel(expected, preview?.value, catalog.allModels),
			});
		else source = t("autoSourceAuto");
	}
	const accessible = [label ?? t("modelTooltip"), caption, pinned && t("modelMenuFixed"), source]
		.filter(Boolean)
		.join(" · ");
	const current = option ?? {
		value: target,
		label: name,
		provider: pinned ?? undefined,
	};
	const actions = {
		...catalog.refreshProps,
		allModels: catalog.allModels,
		providerLabels: catalog.providerLabels,
		canManageModels: !!catalog.refreshProps.onOpenProviderSettings,
		defaultModelValue,
		summaryModelValue,
		observedModel,
		observedReason,
		library: catalog.library,
		onShowPrice: showDetails,
		onEditLibrary: editLibrary,
	};
	const quick = hasModelQuickActions(current, actions);
	const gestures = useModelQuickTriggers(quick ? () => setPanel("quick") : undefined);
	const toggle = (next: "menu" | "quick", opened: boolean) =>
		setPanel((active) => (opened ? next : active === next ? undefined : active));
	const controls = (
		<Group gap={3} wrap="nowrap" miw={0}>
			<Menu
				id={id}
				position={position}
				{...inputMenu.menuProps}
				{...MODEL_MENU_POSITIONING}
				withinPortal
				opened={panel === "menu"}
				onChange={(opened) => toggle("menu", opened)}
			>
				<div {...gestures} style={{ flex: 1, minWidth: 0 }}>
					<Menu.Target>
						<Button
							{...inputMenu.targetProps}
							ref={trigger}
							type="button"
							variant="default"
							size={size}
							fullWidth
							px="xs"
							data-draft-model={value}
							aria-label={accessible}
							aria-describedby={description ? `${id}-description` : undefined}
							aria-keyshortcuts={quick ? "Shift+F10" : undefined}
							title={accessible}
							onKeyDown={(event) => {
								inputMenu.targetProps.onKeyDown();
								if (event.key === "ArrowDown" || event.key === "ArrowUp") {
									event.preventDefault();
									setPanel("menu");
								}
							}}
							styles={{ label: { minWidth: 0, width: "100%", gap: 6, WebkitTouchCallout: "none" } }}
						>
							<Text
								span
								size={size}
								truncate
								style={{ flex: 1, textAlign: "start" }}
								data-draft-name
							>
								{caption}
							</Text>
							{source && (
								<Group
									component="span"
									gap={3}
									wrap="nowrap"
									c="dimmed"
									miw={0}
									maw="48%"
									pl={6}
									style={{
										borderInlineStart: "1px solid var(--mantine-color-default-border)",
										flexShrink: 0,
									}}
								>
									{pinned && <IconPin size={12} aria-hidden style={{ flexShrink: 0 }} />}
									<Text span size="xs" truncate data-draft-source>
										{source}
									</Text>
								</Group>
							)}
							<IconChevronDown size={13} aria-hidden style={{ flexShrink: 0 }} />
						</Button>
					</Menu.Target>
				</div>
				<Menu.Dropdown data-model-menu-scroll style={{ maxHeight: "60vh", overflowY: "auto" }}>
					<ModelMenuItems
						{...actions}
						opened={panel === "menu"}
						aliases={catalog.aliases}
						currentModel={value}
						totalCostUsd={null}
						onSelect={onChange}
						providerBadges={catalog.providerBadges}
						providerBalances={catalog.providerBalances}
					/>
				</Menu.Dropdown>
			</Menu>
			{quick && (
				<Popover
					{...inputMenu.menuProps}
					position={position}
					width="min(298px, calc(100vw - 16px))"
					withinPortal
					opened={panel === "quick"}
					onChange={(opened) => toggle("quick", opened)}
				>
					{/* Flex keeps the button centred; in a block it would sit on the text baseline. */}
					<div {...gestures} style={{ display: "flex" }}>
						<Popover.Target>
							<ActionIcon
								{...inputMenu.targetProps}
								size={label ? "md" : "sm"}
								variant="subtle"
								color="gray"
								aria-label={t("modelQuickActions", { model: caption })}
								onClick={() => toggle("quick", panel !== "quick")}
							>
								<IconDots size={16} />
							</ActionIcon>
						</Popover.Target>
					</div>
					<Popover.Dropdown p={4} style={{ maxHeight: "60dvh", overflowY: "auto" }}>
						{panel === "quick" && (
							<ModelQuickActions
								{...actions}
								model={current}
								role={value}
								onClose={() => setPanel(undefined)}
							/>
						)}
					</Popover.Dropdown>
				</Popover>
			)}
		</Group>
	);
	return (
		<>
			{label ? (
				<Input.Wrapper id={id} label={label} description={description}>
					{controls}
				</Input.Wrapper>
			) : (
				controls
			)}
			{dialog && (
				<ModelMenuDialog
					dialog={dialog}
					onClose={() => {
						closeDialog();
						trigger.current?.focus({ preventScroll: true });
					}}
					onUseModel={onChange}
				/>
			)}
		</>
	);
}
