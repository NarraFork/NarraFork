/** An extra Codex account group as every signed-in user sees it in the settings response. */
export interface CodexGroupOption {
	id: string;
	/** Model prefix, as in `codex-2:gpt-5.5`; fixed once created. */
	prefix: string;
	name: string;
	/** Whether it has an account that can serve a request now. */
	available: boolean;
}

/** What the settings page shows about Codex account groups. No tokens or other secrets. */
export interface CodexAccountGroupInfo extends Omit<CodexGroupOption, "available"> {
	/** Accounts that can serve a request now. */
	available: number;
}

export interface CodexGroupAccount {
	id: string;
	label: string;
	plan?: string;
	disabled: boolean;
	archived: boolean;
	/** The extra group holding the account; null is the built-in Codex group. */
	groupId: string | null;
}

export interface CodexAccountGroups {
	groups: CodexAccountGroupInfo[];
	accounts: CodexGroupAccount[];
}
