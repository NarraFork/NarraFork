import { pastedTextFilename } from "@shared/composer-paste";

/**
 * A plain-text paste that is handed to the attachment pipeline instead of the document.
 *
 * `text/plain` is what makes the existing ingest path classify it as a text file
 * (`useComposerFileIngest`), so it inherits draft persistence, the streaming upload and
 * the `text_file` message block rather than inventing a second attachment kind.
 */
export function pastedTextFile(text: string, now: Date = new Date()): File {
	return new File([text], pastedTextFilename(now), { type: "text/plain" });
}
