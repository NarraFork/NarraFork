/**
 * The fields of a new team (name, base branch, brief): the project page's "new team" dialog and
 * the new-session dialog's "start as a team" both fill the team route's body with them.
 *
 * Kept free of query hooks and router imports, so the new-session dialog can render them without
 * pulling the team page's data layer into its bundle: the dialog reads the branches for the base
 * picker itself (P3a) and passes them in, with the base to suggest.
 */
import type { CreateTeamPayload } from "@frontend/lib/api/teams";
import { Stack, Textarea, TextInput } from "@mantine/core";
import { TEAM_NAME_MAX_LENGTH } from "@shared/project-teams";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { TeamBaseBranchField } from "./TeamBaseBranchField";
import { type BaseBranchesState, checkTeamDraft, draftBaseBranch } from "./team-draft";

export interface TeamDraft {
	name: string;
	baseBranch: string;
	/** Someone typed or picked the base (false: it is still the suggestion, or empty). */
	baseBranchTyped: boolean;
	brief: string;
	setName: (value: string) => void;
	setBaseBranch: (value: string) => void;
	setBrief: (value: string) => void;
	/** Shown once a submit was attempted with a draft the team route would refuse. */
	nameError: string | null;
	baseBranchError: string | null;
	briefError: string | null;
	/**
	 * Marks the draft as submitted and returns the route body, or null while a field breaks the
	 * route's own rules (`checkTeamDraft`): then nothing may be sent.
	 */
	submit: () => CreateTeamPayload | null;
	reset: () => void;
}

/**
 * `initialName` prefills the name as a real value (the upgrade dialog's session title).
 * `suggestedBaseBranch` fills the base until someone types in it (P3a: the project's default
 * branch for a new team, the session's checkout branch for an upgrade); it may arrive later.
 */
export function useTeamDraft({
	initialName = "",
	suggestedBaseBranch,
}: {
	initialName?: string;
	suggestedBaseBranch?: string | null;
} = {}): TeamDraft {
	const { t } = useTranslation("projects");
	const [name, setName] = useState(initialName);
	const [typedBase, setBaseBranch] = useState<string | null>(null);
	const baseBranch = draftBaseBranch(typedBase, suggestedBaseBranch);
	const [brief, setBrief] = useState("");
	const [touched, setTouched] = useState(false);
	const check = checkTeamDraft({ name, baseBranch, brief });
	const errors = touched && !check.ok ? check.errors : {};
	return {
		name,
		baseBranch,
		baseBranchTyped: typedBase !== null,
		brief,
		setName,
		setBaseBranch,
		setBrief,
		nameError:
			errors.name === "required"
				? t("teams.create.nameRequired")
				: errors.name
					? t("teams.create.nameInvalid", { max: TEAM_NAME_MAX_LENGTH })
					: null,
		baseBranchError: errors.baseBranch ? t("teams.create.baseBranchInvalid") : null,
		briefError: errors.brief ? t("teams.create.briefTooLong") : null,
		submit: () => {
			setTouched(true);
			return check.ok ? check.payload : null;
		},
		reset: () => {
			setName(initialName);
			setBaseBranch(null);
			setBrief("");
			setTouched(false);
		},
	};
}

export function TeamCreateFields({
	draft,
	autoFocus = true,
	branches = { status: "none", listing: null },
}: {
	draft: TeamDraft;
	autoFocus?: boolean;
	/** The base picker's branches (P3a); without them the base is a plain text field. */
	branches?: BaseBranchesState;
}) {
	const { t } = useTranslation("projects");
	return (
		<Stack>
			<TextInput
				label={t("teams.create.name")}
				description={t("teams.create.nameDescription")}
				placeholder={t("teams.create.namePlaceholder")}
				value={draft.name}
				maxLength={TEAM_NAME_MAX_LENGTH}
				onChange={(event) => draft.setName(event.currentTarget.value)}
				error={draft.nameError}
				data-autofocus={autoFocus || undefined}
				data-testid="create-team-name"
			/>
			<TeamBaseBranchField
				label={t("teams.create.baseBranch")}
				description={t("teams.create.baseBranchDescription")}
				value={draft.baseBranch}
				onChange={draft.setBaseBranch}
				branches={branches}
				error={draft.baseBranchError}
				testId="create-team-base-branch"
			/>
			<Textarea
				label={t("teams.create.brief")}
				description={t("teams.create.briefDescription")}
				value={draft.brief}
				autosize
				minRows={3}
				maxRows={8}
				onChange={(event) => draft.setBrief(event.currentTarget.value)}
				error={draft.briefError}
				data-testid="create-team-brief"
			/>
		</Stack>
	);
}
