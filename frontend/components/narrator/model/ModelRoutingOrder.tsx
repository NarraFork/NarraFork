import { ActionIcon, Group, Switch, Text } from "@mantine/core";
import type { RoutingSource } from "@shared/model-routing";
import { IconChevronDown, IconChevronUp, IconGripVertical, IconLock } from "@tabler/icons-react";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { moveRow, type RoutingDraft } from "./model-routing-draft";
import classes from "./ModelRoutingEditor.module.css";

interface Props {
	draft: RoutingDraft;
	onChange: (draft: RoutingDraft) => void;
	disabled: boolean;
	sources: RoutingSource[];
	manualSources?: string[];
	label: (value: string) => string;
}

export function ModelRoutingOrder({
	draft,
	onChange,
	disabled,
	sources,
	manualSources,
	label,
}: Props) {
	const { t } = useTranslation("settings");
	const drag = useRef<number | null>(null);
	const smart = draft.mode === "smart";
	const byValue = new Map(sources.map((source) => [source.value, source]));
	const rows = smart ? draft.factors.map((factor) => factor.key) : draft.sources;
	const move = (from: number, to: number) => {
		if (disabled) return;
		onChange(
			smart
				? { ...draft, factors: moveRow(draft.factors, from, to) }
				: { ...draft, sources: moveRow(draft.sources, from, to) },
		);
	};
	return (
		<div>
			<Text size="xs" c="dimmed" mb={3}>
				{!smart
					? t("routing.orderHint")
					: draft.factors.some((item) => item.enabled)
						? t("routing.smartHint")
						: t("routing.reason.fallback")}
			</Text>
			{rows.map((key, index) => {
				const factor = smart ? draft.factors[index] : undefined;
				const source = !smart && byValue.get(key);
				const name = factor ? t(`routing.factor.${factor.key}`) : label(key);
				return (
					<div
						key={key}
						className={classes.row}
						draggable={!disabled && rows.length > 1}
						onDragStart={(event) => {
							drag.current = index;
							event.dataTransfer.effectAllowed = "move";
							event.dataTransfer.setData("text/plain", name);
						}}
						onDragOver={(event) => {
							if (drag.current !== null) event.preventDefault();
						}}
						onDrop={(event) => {
							if (drag.current === null) return;
							event.preventDefault();
							move(drag.current, index);
							drag.current = null;
						}}
						onDragEnd={() => {
							drag.current = null;
						}}
					>
						<IconGripVertical size={15} color="var(--mantine-color-dimmed)" />
						<Text
							size="sm"
							flex={1}
							miw={0}
							c={factor?.enabled === false ? "dimmed" : undefined}
							title={source ? key : undefined}
						>
							{name}
						</Text>
						{source && (!source.available || source.unreachable || source.inputLimited) && (
							<Text size="xs" c="orange">
								{t(
									!source.available
										? "modelFlow.unavailable"
										: source.unreachable
											? "narrator:autoSourceUnreachable"
											: "narrator:autoSourceInputLimited",
								)}
							</Text>
						)}
						{factor && (
							<Switch
								size="xs"
								mr={4}
								aria-label={name}
								checked={factor.enabled}
								disabled={disabled}
								onChange={() =>
									onChange({
										...draft,
										factors: draft.factors.map((item) =>
											item === factor ? { ...item, enabled: !item.enabled } : item,
										),
									})
								}
							/>
						)}
						{[-1, 1].map((by) => (
							<ActionIcon
								key={by}
								size="sm"
								variant="subtle"
								aria-label={
									by < 0 ? t("routing.moveUp", { name }) : t("routing.moveDown", { name })
								}
								disabled={disabled || index + by < 0 || index + by >= rows.length}
								onClick={() => move(index, index + by)}
							>
								{by < 0 ? <IconChevronUp size={15} /> : <IconChevronDown size={15} />}
							</ActionIcon>
						))}
					</div>
				);
			})}
			{!smart &&
				manualSources?.map((value) => (
					<Group key={value} gap={5} c="dimmed" py={4} wrap="nowrap">
						<IconLock size={14} />
						<Text size="xs" title={value}>
							{t("routing.manualOnly", { source: label(value) })}
						</Text>
					</Group>
				))}
		</div>
	);
}
