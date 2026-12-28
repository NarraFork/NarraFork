import { useChatDirectory } from "@frontend/hooks/useChat";
import { useCurrentUser } from "@frontend/hooks/useCurrentUser";
import { useNarratorsPaginated } from "@frontend/hooks/useNarrator";
import { useProjects } from "@frontend/hooks/useProjects";
import { Anchor, Select, type SelectProps, SimpleGrid, Stack } from "@mantine/core";
import { useDebouncedValue } from "@mantine/hooks";
import {
	type Artifact,
	ARTIFACT_FORMATS,
	type ArtifactFormat,
	type ArtifactQuery,
	type ArtifactUsage,
} from "@shared/artifacts";
import { useState } from "react";
import { useTranslation } from "react-i18next";

type Choice = { value: string; label: string };
interface SelectorProps {
	label: string;
	value: string | null;
	onChange: (value: string | null) => void;
	required?: boolean;
	error?: string;
	disabled?: boolean;
}

export function SessionSelect({
	sources = [],
	...props
}: SelectorProps & {
	sources?: Pick<Artifact, "narratorId" | "narratorTitle">[];
	description?: string;
	comboboxProps?: SelectProps["comboboxProps"];
}) {
	const { t } = useTranslation("artifacts");
	const sessions = useNarratorsPaginated({ limit: 50 });
	const choices = new Map<string, string>();
	for (const source of sources) {
		if (source.narratorId)
			choices.set(source.narratorId, source.narratorTitle || source.narratorId);
	}
	for (const page of sessions.data?.pages ?? []) {
		for (const session of page.items) choices.set(session.id, session.title || session.id);
	}
	return (
		<Stack gap="xs" align="stretch">
			<Select
				{...props}
				data={Array.from(choices, ([value, label]) => ({ value, label }))}
				placeholder={t(props.required ? "pickSession" : "all")}
				nothingFoundMessage={t(sessions.isLoading ? "loading" : "noOptions")}
				clearable={!props.required}
				allowDeselect={!props.required}
				searchable
				openOnFocus={false}
				error={props.error || (sessions.isError && t("optionsFailed"))}
			/>
			{sessions.hasNextPage && (
				<Anchor
					component="button"
					type="button"
					size="xs"
					ta="start"
					disabled={sessions.isFetchingNextPage || props.disabled}
					onClick={() => void sessions.fetchNextPage()}
				>
					{t("moreSessions")}
				</Anchor>
			)}
		</Stack>
	);
}

export function PersonSelect(props: SelectorProps) {
	const { t } = useTranslation("artifacts");
	const [search, setSearch] = useState("");
	const [query] = useDebouncedValue(search, 250);
	const directory = useChatDirectory(query);
	const { data: user } = useCurrentUser();
	const [chosen, setChosen] = useState<Choice | null>(null);
	const choices = new Map<string, string>();
	if (!props.required && user) choices.set(user.id, user.username);
	if (chosen && chosen.value === props.value) choices.set(chosen.value, chosen.label);
	for (const person of directory.data ?? []) {
		if (!person.isBot && !person.isGuest && person.id !== user?.id)
			choices.set(person.id, person.username);
	}
	return (
		<Select
			{...props}
			searchable
			openOnFocus={false}
			placeholder={t(props.required ? "pickUser" : "all")}
			clearable={!props.required}
			allowDeselect={!props.required}
			onSearchChange={setSearch}
			onChange={(value, option) => {
				setChosen(option);
				props.onChange(value);
			}}
			data={Array.from(choices, ([value, label]) => ({ value, label }))}
			nothingFoundMessage={t(directory.isLoading ? "loading" : "noOptions")}
			error={props.error || (directory.isError && t("optionsFailed"))}
		/>
	);
}

export type Filters = Pick<
	ArtifactQuery,
	"usage" | "format" | "projectId" | "narratorId" | "creatorId" | "sharing"
> & { days?: number };

export function ArtifactFilters({
	filters,
	onChange,
	items,
}: {
	filters: Filters;
	onChange: (next: Filters) => void;
	items: Artifact[];
}) {
	const { t } = useTranslation("artifacts");
	const projects = useProjects();
	return (
		<SimpleGrid type="container" cols={{ base: 2, "40rem": 4 }} spacing="xs">
			<Select<ArtifactUsage>
				clearable
				label={t("usageLabel")}
				placeholder={t("all")}
				value={filters.usage ?? null}
				data={[
					{ value: "long_term", label: t("usage.long_term") },
					{ value: "temporary", label: t("usage.temporary") },
				]}
				onChange={(usage) => onChange({ ...filters, usage: usage ?? undefined })}
			/>
			<Select<ArtifactFormat>
				clearable
				label={t("format")}
				placeholder={t("all")}
				value={filters.format ?? null}
				data={ARTIFACT_FORMATS.map((value) => ({ value, label: t(`formats.${value}`) }))}
				onChange={(value) => onChange({ ...filters, format: value ?? undefined })}
			/>
			<Select<"sent" | "received">
				clearable
				label={t("sharing")}
				placeholder={t("all")}
				value={filters.sharing ?? null}
				data={[
					{ value: "sent", label: t("sent") },
					{ value: "received", label: t("received") },
				]}
				onChange={(value) => onChange({ ...filters, sharing: value ?? undefined })}
			/>
			<Select<number>
				clearable
				label={t("updated")}
				placeholder={t("anyTime")}
				value={filters.days ?? null}
				data={[1, 7, 30, 90].map((value) => ({ value, label: t(`recent.${value}`) }))}
				onChange={(value) => onChange({ ...filters, days: value ?? undefined })}
			/>
			<Select
				clearable
				searchable
				label={t("project")}
				placeholder={t("all")}
				value={filters.projectId ?? null}
				data={projects.data?.map((project) => ({ value: project.id, label: project.name }))}
				error={projects.isError && t("optionsFailed")}
				nothingFoundMessage={t(projects.isLoading ? "loading" : "noOptions")}
				onChange={(value) => onChange({ ...filters, projectId: value ?? undefined })}
			/>
			<PersonSelect
				label={t("creator")}
				value={filters.creatorId ?? null}
				onChange={(value) => onChange({ ...filters, creatorId: value ?? undefined })}
			/>
			<SessionSelect
				sources={items}
				label={t("source")}
				value={filters.narratorId ?? null}
				onChange={(value) => onChange({ ...filters, narratorId: value ?? undefined })}
			/>
			{Object.values(filters).some(Boolean) && (
				<Anchor component="button" type="button" size="sm" mt="lg" onClick={() => onChange({})}>
					{t("reset")}
				</Anchor>
			)}
		</SimpleGrid>
	);
}
