import {
	CUSTOM_FILE_OPENER_ID_PREFIX,
	type CustomFileOpener,
	type FileOpenCategory,
	type FileOpenConfig,
	isValidOpenerCommand,
	MAX_CUSTOM_FILE_OPENERS,
	parseOpenerArgs,
} from "@shared/file-open";

export type FileOpenerDraftError = "label" | "command" | "args" | "limit";

export interface FileOpenerDraft {
	label: string;
	command: string;
	args: string;
}

export function validateFileOpenerDraft(
	draft: FileOpenerDraft,
	isNew: boolean,
	currentCount: number,
): FileOpenerDraftError | null {
	if (isNew && currentCount >= MAX_CUSTOM_FILE_OPENERS) return "limit";
	const label = draft.label.trim();
	if (!label || label.length > 60) return "label";
	if (!isValidOpenerCommand(draft.command)) return "command";
	if (draft.args.length > 500 || /[;\0\r\n]/u.test(draft.args)) return "args";
	try {
		parseOpenerArgs(draft.args);
	} catch {
		return "args";
	}
	return null;
}

export function buildCustomOpenerId(existing: readonly CustomFileOpener[]): string {
	let id = "";
	do {
		const suffix = Math.random().toString(36).slice(2, 9);
		id = `${CUSTOM_FILE_OPENER_ID_PREFIX}${suffix}`;
	} while (existing.some((o) => o.id === id));
	return id;
}

export function addOrUpdateOpener(
	config: FileOpenConfig,
	draft: FileOpenerDraft,
	editingId: string | null,
	idFactory: () => string = () => buildCustomOpenerId(config.openers),
): FileOpenConfig {
	if (editingId) {
		return {
			...config,
			openers: config.openers.map((o) =>
				o.id === editingId
					? { ...o, label: draft.label.trim(), command: draft.command.trim(), args: draft.args }
					: o,
			),
		};
	}
	return {
		...config,
		openers: [
			...config.openers,
			{
				id: idFactory(),
				label: draft.label.trim(),
				command: draft.command.trim(),
				args: draft.args,
			},
		],
	};
}

export function removeCustomOpener(config: FileOpenConfig, id: string): FileOpenConfig {
	const defaults = Object.fromEntries(
		Object.entries(config.defaults).filter(([, ref]) => ref !== id),
	);
	return { defaults, openers: config.openers.filter((o) => o.id !== id) };
}

export function withCategoryDefault(
	config: FileOpenConfig,
	category: FileOpenCategory,
	openerId: string,
): FileOpenConfig {
	return { ...config, defaults: { ...config.defaults, [category]: openerId } };
}
