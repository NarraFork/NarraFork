/** Shared by the early CLI dispatch and the exporter; must not initialize settings or a DB. */
export const EXPORT_ZIP_FLAG = "--data-export-zip-worker";
export const EXPORT_ZIP_JOB = "NARRAFORK_EXPORT_ZIP_JOB";
export const EXPORT_DIR_PREFIX = "narrafork-export-";
export const EXPORT_ZIP_NAME = "narrafork-export.zip";
export const SEALED_KEYS_ENTRY = "provider-keys.sealed.json";
/** Same cap for writing and importing the small JSON entries. */
export const MAX_SMALL_ENTRY_BYTES = 16 * 1024 * 1024;
export const ZIP_TIMEOUT_MS = 5 * 60_000;

export interface ExportZipJob {
	/** Only the generated basename, never arbitrary source or destination paths. */
	directory: string;
	snapshot: boolean;
	sealed: boolean;
}
