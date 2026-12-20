import { ActionIcon, Badge, Box, Button, Group, Text, Tooltip } from "@mantine/core";
import { IconEye, IconEyeOff, IconPlayerPlay, IconTrash } from "@tabler/icons-react";
import React from "react";
import { useTranslation } from "react-i18next";
import type { ModelOption } from "../../lib/constants";
import { ContextWindowField } from "./ContextWindowField";

export type ModelAction = (model: ModelOption, action: "test" | "details") => void;

interface ModelRowProps {
	model: ModelOption;
	isHidden: boolean;
	onToggleHidden: (value: string) => void;
	onModelAction?: ModelAction;
	onRemove?: () => void;
}

export const ModelRow = React.memo(function ModelRow({
	model,
	isHidden,
	onToggleHidden,
	onModelAction,
	onRemove,
}: ModelRowProps) {
	const { t } = useTranslation("settings");
	const { value, label } = model;
	const showId = label !== value && label !== value.slice(value.indexOf(":") + 1);
	const toggle = t(isHidden ? "providerFlowShowModel" : "providerFlowHideModel");
	return (
		<Group
			gap="xs"
			wrap="nowrap"
			data-model-value={value}
			style={isHidden ? { opacity: 0.5 } : undefined}
		>
			<Box style={{ flex: 1, minWidth: 0 }} title={value}>
				<Text size="sm" truncate>
					{label || value}
				</Text>
				{showId && (
					<Text size="xs" c="dimmed" truncate>
						{value}
					</Text>
				)}
				{model.available === false && (
					<Badge size="xs" variant="light" color="yellow">
						{t("providerFlowUnavailable")}
					</Badge>
				)}
			</Box>
			<ContextWindowField modelValue={value} />
			<Group gap={2} wrap="nowrap">
				{onModelAction && (
					<>
						<Button
							size="compact-xs"
							variant="subtle"
							onClick={() => onModelAction(model, "details")}
						>
							{t("providerFlowDetails")}
						</Button>
						<Tooltip label={t("modelTestBtn")}>
							<ActionIcon
								variant="subtle"
								color="teal"
								aria-label={t("modelTestBtn")}
								onClick={() => onModelAction(model, "test")}
							>
								<IconPlayerPlay size={16} />
							</ActionIcon>
						</Tooltip>
					</>
				)}
				<Tooltip label={toggle}>
					<ActionIcon
						variant="subtle"
						aria-label={toggle}
						color={isHidden ? "gray" : "blue"}
						onClick={() => onToggleHidden(value)}
					>
						{isHidden ? <IconEyeOff size={16} /> : <IconEye size={16} />}
					</ActionIcon>
				</Tooltip>
				{onRemove && (
					<Tooltip label={t("providerFlowRemoveModel")}>
						<ActionIcon
							color="red"
							variant="subtle"
							aria-label={t("providerFlowRemoveModel")}
							onClick={onRemove}
						>
							<IconTrash size={14} />
						</ActionIcon>
					</Tooltip>
				)}
			</Group>
		</Group>
	);
});
