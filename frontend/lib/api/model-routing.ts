import type {
	RoutingChange,
	RoutingQuery,
	RoutingSave,
	RoutingUndo,
	RoutingView,
} from "@shared/model-routing";
import { request } from "./client";

const root = "/model-catalog/routing";

function options(signal?: AbortSignal) {
	const timeout = AbortSignal.timeout(15_000);
	return {
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		maxResponseBytes: 2 * 1024 * 1024,
	};
}

export const modelRoutingApi = {
	getGrant: (signal?: AbortSignal) =>
		request<{ enabled: boolean }>(`${root}/grant`, options(signal)),
	setGrant: (input: { enabled: boolean; expected: boolean }, signal?: AbortSignal) =>
		request<{ enabled: boolean }>(`${root}/grant`, {
			...options(signal),
			method: "PUT",
			body: JSON.stringify(input),
		}),
	get({ modelId, stickyProvider }: RoutingQuery = {}, signal?: AbortSignal) {
		const query = new URLSearchParams();
		if (modelId) query.set("modelId", modelId);
		if (stickyProvider) query.set("stickyProvider", stickyProvider);
		return request<RoutingView>(query.size ? `${root}?${query}` : root, options(signal));
	},
	preview: (input: RoutingChange, signal?: AbortSignal) =>
		request<RoutingView>(`${root}/preview`, {
			...options(signal),
			method: "POST",
			body: JSON.stringify(input),
		}),
	save: (input: RoutingSave) =>
		request<RoutingView>(root, {
			...options(),
			method: "PUT",
			body: JSON.stringify(input),
		}),
	undo: (input: RoutingUndo) =>
		request<RoutingView>(`${root}/undo`, {
			...options(),
			method: "POST",
			body: JSON.stringify(input),
		}),
};
