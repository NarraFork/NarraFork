/**
 * A team's base branch field (P3a): a picker over the repository's branches that still takes any
 * typed ref (local branches first, the checked-out one marked, then `origin/*` and other remotes),
 * or a plain text field when there is nothing to list from or the listing failed. The server
 * checks the value either way (`TEAM_BASE_BRANCH_UNRESOLVED`).
 *
 * Presentational: the caller reads the branches (`useNarratorBaseBranches` with a session,
 * `useProjectBaseBranches` without one) and passes their state.
 */
import { Autocomplete, Badge, Group, Text, TextInput } from "@mantine/core";
import { TEAM_BRANCH_MAX_LENGTH } from "@shared/project-teams";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { type BaseBranchesState, baseBranchChoices, filterBaseOptions } from "./team-draft";

/** Most options the picker renders at once (the listing has up to 300 of each kind). */
const PICKER_LIMIT = 200;

const monospace = { input: { fontFamily: "var(--mantine-font-family-monospace)" } };

export function TeamBaseBranchField({
	value,
	onChange,
	branches,
	label,
	description,
	error,
	testId,
	autoFocus,
}: {
	value: string;
	onChange: (value: string) => void;
	branches: BaseBranchesState;
	label: ReactNode;
	description?: ReactNode;
	error?: ReactNode;
	testId: string;
	autoFocus?: boolean;
}) {
	const { t } = useTranslation("projects");
	if (branches.status === "none" || branches.status === "unlisted")
		return (
			<TextInput
				label={label}
				description={
					branches.status === "unlisted" ? (
						<>
							{description} {t("teams.create.baseBranchUnlisted")}
						</>
					) : (
						description
					)
				}
				value={value}
				maxLength={TEAM_BRANCH_MAX_LENGTH}
				onChange={(event) => onChange(event.currentTarget.value)}
				error={error}
				styles={monospace}
				data-autofocus={autoFocus || undefined}
				data-testid={testId}
				data-branches={branches.status}
			/>
		);
	const choices = branches.listing ? baseBranchChoices(branches.listing) : null;
	const data = choices
		? [
				...(choices.local.length > 0
					? [{ group: t("teams.create.baseBranchLocal"), items: choices.local }]
					: []),
				...(choices.remote.length > 0
					? [{ group: t("teams.create.baseBranchRemote"), items: choices.remote }]
					: []),
			]
		: [];
	return (
		<Autocomplete
			label={label}
			description={description}
			value={value}
			onChange={onChange}
			data={data}
			limit={PICKER_LIMIT}
			maxDropdownHeight={280}
			filter={({ options, search }) => filterBaseOptions(options, search)}
			renderOption={({ option }) => (
				<Group gap={6} wrap="nowrap">
					<Text size="sm" ff="monospace">
						{option.value}
					</Text>
					{option.value === choices?.current && (
						<Badge size="xs" variant="light">
							{t("teams.create.baseBranchCurrent")}
						</Badge>
					)}
				</Group>
			)}
			maxLength={TEAM_BRANCH_MAX_LENGTH}
			error={error}
			styles={monospace}
			data-autofocus={autoFocus || undefined}
			data-testid={testId}
			data-branches={branches.status}
		/>
	);
}
