/** A configured model exists independently of the optional catalog and of any particular account. */
export interface LibrarySource {
	value: string;
	/** Per-binding preference. A provider exclusion always wins. */
	automatic: boolean;
	excluded?: boolean;
	unavailable?: boolean;
}
export interface LibraryModel {
	id: string;
	name: string;
	family?: string;
	renamed?: boolean;
	aliases?: string[];
	sources: LibrarySource[];
	/** Strongly suggested destination for this independent source, not a routing decision. */
	suggestion?: string;
}
export interface ModelLibrary {
	revision: string;
	models: LibraryModel[];
	canUndo: boolean;
}
/** Why the last discovery left sources out. The saved library and automatic list still work. */
export type ModelLibraryIssue = "limit" | "unreadable" | "failed";
export type ModelLibraryAction =
	| { action: "rename"; modelId: string; name: string }
	| { action: "move"; source: string; targetId: string }
	| { action: "split"; source: string; name: string }
	| { action: "dismiss"; source: string }
	| { action: "automatic"; source: string; enabled: boolean }
	| { action: "undo" };
export type ModelLibraryChange = ModelLibraryAction & { revision: string };
