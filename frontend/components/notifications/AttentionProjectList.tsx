import {
	Badge,
	Button,
	Divider,
	Group,
	Paper,
	Stack,
	Text,
	TextInput,
	UnstyledButton,
} from "@mantine/core";
import type { HumanAttentionItem } from "@shared/human-attention";
import { IconChevronDown, IconChevronUp, IconFolder, IconSearch } from "@tabler/icons-react";
import { useTranslation } from "react-i18next";
import { OwnerLink, outlineRowText } from "../narrator/question/GlobalQuestionInbox";
import { type AttentionFilter, type AttentionProject, attentionFilters } from "./attention-round";

export function AttentionFilters({
	search,
	filter,
	onChange,
}: {
	search: string;
	filter: AttentionFilter;
	onChange: (filter: AttentionFilter, search: string) => void;
}) {
	const { t } = useTranslation("nav");
	return (
		<Stack gap="xs">
			<TextInput
				type="search"
				leftSection={<IconSearch size={16} />}
				placeholder={t("attention.search")}
				aria-label={t("attention.search")}
				value={search}
				onChange={(event) => onChange(filter, event.currentTarget.value)}
			/>
			<Group gap={4} role="group" aria-label={t("attention.filter")}>
				{attentionFilters.map((value) => (
					<Button
						key={value}
						variant={filter === value ? "light" : "subtle"}
						color={filter === value ? undefined : "gray"}
						radius="xl"
						size="xs"
						px={6}
						aria-pressed={filter === value}
						onClick={() => onChange(value, search)}
					>
						{t(`attention.${value}`)}
					</Button>
				))}
			</Group>
		</Stack>
	);
}

export function AttentionProjectRow({
	project,
	resumeId,
	partial,
	expanded,
	toggle,
	open,
}: {
	project: AttentionProject;
	resumeId?: string;
	partial: boolean;
	expanded: boolean;
	toggle: () => void;
	open: (first?: string) => void;
}) {
	const { t } = useTranslation("nav");
	const { t: n } = useTranslation("narrator");
	const { items, name } = project;
	const preview = items.find((item) => item.id === resumeId) ?? items[0];
	const summary = (item: HumanAttentionItem) =>
		outlineRowText(n, item) || n(`humanAttentionKind.${item.kind}`);
	const waiting = items.some((item) => item.blocking && item.canAct);
	const Chevron = expanded ? IconChevronUp : IconChevronDown;
	return (
		<Paper withBorder radius="md" data-attention-project={project.key}>
			<Group gap={0} wrap="nowrap" pe={4}>
				<UnstyledButton
					data-attention-start={project.key}
					style={{ flex: 1, minWidth: 0 }}
					p="sm"
					onClick={() => open()}
				>
					<Group gap="xs" wrap="nowrap">
						<IconFolder
							size={19}
							color="var(--mantine-primary-color-light-color)"
							style={{ flexShrink: 0 }}
						/>
						<Stack gap={3} style={{ flex: 1, minWidth: 0 }}>
							<Group gap={6} wrap="nowrap">
								<Text component="span" fw={600} size="sm" truncate>
									{name}
								</Text>
								{(resumeId || waiting) && (
									<Text
										component="span"
										size="xs"
										c={resumeId ? "indigo" : "yellow"}
										style={{ flexShrink: 0 }}
									>
										{t(resumeId ? "attention.resume" : "attention.waiting")}
									</Text>
								)}
							</Group>
							{!expanded && (
								<Text component="span" size="xs" c="dimmed" truncate>
									{summary(preview)}
								</Text>
							)}
						</Stack>
						<Badge variant="light" style={{ flexShrink: 0 }}>
							{items.length}
							{partial && "+"}
						</Badge>
					</Group>
				</UnstyledButton>
				<Button
					variant="subtle"
					color="gray"
					size="xs"
					px={6}
					aria-expanded={expanded}
					rightSection={<Chevron size={13} />}
					aria-label={`${name} · ${t(expanded ? "attention.collapse" : "attention.details")}`}
					onClick={toggle}
				>
					{t(expanded ? "attention.collapse" : "attention.details")}
				</Button>
			</Group>
			{expanded &&
				items.map((item) => (
					<div key={item.id} data-attention-id={item.id}>
						<Divider />
						<Group gap="xs" wrap="nowrap" pe="xs">
							<UnstyledButton
								p="sm"
								style={{ minWidth: 0, flex: 1 }}
								data-attention-jump={item.id}
								onClick={() => open(item.id)}
							>
								<Text
									component="span"
									display="block"
									size="sm"
									style={{ overflowWrap: "anywhere" }}
								>
									{summary(item)}
								</Text>
								<Text component="span" display="block" size="xs" c="dimmed" truncate>
									{[
										n(`humanAttentionKind.${item.kind}`),
										item.outline?.sessionHidden
											? n("outlineAttention.fromHidden")
											: item.narratorTitle,
										!item.canAct
											? n("humanAttentionReadOnly")
											: item.blocking && n("humanAttentionBlocking"),
									]
										.filter(Boolean)
										.join(" · ")}
								</Text>
							</UnstyledButton>
							{item.narratorId && !item.outline?.sessionHidden && <OwnerLink item={item} />}
						</Group>
					</div>
				))}
		</Paper>
	);
}
