import {
	buildCachedPrefixForkParams,
	type CachedPrefixForkAnchor,
	forgetCachedPrefixAnchor,
	getCachedPrefixAnchor,
	rememberCachedPrefixAnchor,
	requireCachedPrefixAnchor,
} from "./cached-prefix-fork";
import type { ChatParams } from "./provider";

export type ModelTraceRequest = CachedPrefixForkAnchor;

export const rememberModelTraceRequest = rememberCachedPrefixAnchor;
export const getModelTraceRequest = getCachedPrefixAnchor;
export const requireModelTraceAnchor = requireCachedPrefixAnchor;
export const forgetModelTraceRequest = forgetCachedPrefixAnchor;

export function buildModelTraceProbeParams(
	anchor: ModelTraceRequest,
	transportSessionKey: string,
	signal: AbortSignal,
	prompt: string,
): ChatParams {
	return buildCachedPrefixForkParams(anchor, {
		transportSessionKey,
		signal,
		prompt,
	});
}
