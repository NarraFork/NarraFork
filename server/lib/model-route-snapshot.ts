import { ROUTING_FACTORS } from "@shared/model-routing";
import { z } from "zod/v4";

/** Whitelist at both the recording and history boundaries. Never copy request options,
 * credentials, prompts, provider-supplied diagnostics or future fields into the result. */
export const modelRouteSnapshotSchema = z.object({
	startedAt: z.iso.datetime().max(32),
	selection: z.string().min(1).max(1024).optional().catch(undefined),
	routeReason: z
		.enum([...ROUTING_FACTORS, "order", "only", "availability", "fallback", "unavailable"])
		.optional()
		.catch(undefined),
});
export type ModelRouteSnapshot = z.infer<typeof modelRouteSnapshotSchema>;

/** Only used when the request has no error diagnostics of its own. Keep the schema
 * first in the serialized object so usage lists can identify it without loading JSON. */
export const ROUTE_ONLY_SCHEMA = "narrafork.model-route.v1";
export const ROUTE_ONLY_PREFIX = `{"schema":"${ROUTE_ONLY_SCHEMA}",`;
