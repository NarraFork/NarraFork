import { MultiSelect } from "@mantine/core";
import type { CodexAccountGroups } from "@shared/codex-groups";
import { useTranslation } from "react-i18next";

/** Pick accounts for a group. One already in another group says so: choosing it moves it. */
export function CodexGroupAccountsSelect({
	data,
	groupId,
	value,
	onChange,
	disabled,
}: {
	data: CodexAccountGroups | undefined;
	/** The group being edited, whose own accounts carry no note. */
	groupId?: string;
	value: string[];
	onChange: (ids: string[]) => void;
	disabled?: boolean;
}) {
	const { t } = useTranslation("settings");
	const names = new Map(data?.groups.map((group) => [group.id, group.name]));
	return (
		<MultiSelect
			label={t("codexGroupAccounts")}
			description={t("codexGroupAccountsDesc")}
			placeholder={value.length ? undefined : t("codexGroupAccountsPlaceholder")}
			searchable
			hidePickedOptions
			disabled={disabled}
			value={value}
			onChange={onChange}
			data={(data?.accounts ?? []).map((account) => {
				const other =
					account.groupId && account.groupId !== groupId ? names.get(account.groupId) : undefined;
				return {
					value: account.id,
					label: other
						? t("codexGroupAccountIn", { name: account.label, group: other })
						: account.label,
				};
			})}
		/>
	);
}
