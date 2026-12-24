/** Enough to fill the widest panel; a heredoc must not put its whole body in the row. */
const COMMAND_LINE_MAX_CHARS = 400;

/**
 * What a bash task does, in words, or null when nobody said.
 *
 * The server stores the Bash call's `description` as the row title and falls back
 * to the first 80 characters of the command, so a title that merely starts the
 * command is not a description.
 */
export function bashTaskDescription(task: {
	title: string | null;
	command: string | null;
}): string | null {
	const title = task.title?.trim();
	if (!title || task.command?.trim().startsWith(title)) return null;
	return title;
}

/** The command on one line: line breaks and indentation become single spaces. */
export function bashTaskCommandLine(command: string): string {
	return command.trim().slice(0, COMMAND_LINE_MAX_CHARS).replace(/\s+/g, " ");
}
