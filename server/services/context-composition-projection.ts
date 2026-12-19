import {
	CONTEXT_CATEGORIES,
	type ContextSegment,
	safeCharacters,
} from "@shared/context-composition";
import { createContextToolBudget, readSegmentTools } from "@shared/context-usage";

/** Only persisted statistics are accepted; never infer them from a body. */
export function readContextSegments(json: string | null): ContextSegment[] {
	if (!json) return [];
	try {
		const value = JSON.parse(json);
		const segments = Array.isArray(value) ? value : value?.segments;
		if (!Array.isArray(segments)) return [];
		const reserve = createContextToolBudget();
		return segments.flatMap((segment): ContextSegment[] => {
			if (
				!segment ||
				!CONTEXT_CATEGORIES.includes(segment.category) ||
				typeof segment.chars !== "number"
			)
				return [];
			// Request pins are arrays; message envelopes contain only numeric stats and lookup markers.
			const tools = Array.isArray(value) ? readSegmentTools(segment, reserve) : undefined;
			return [
				{
					category: segment.category,
					chars: safeCharacters(segment.chars),
					...(tools && { tools }),
					...(segment.category === "toolCall" && typeof segment.toolUseId === "string"
						? { toolUseId: segment.toolUseId }
						: {}),
				},
			];
		});
	} catch {
		return [];
	}
}
