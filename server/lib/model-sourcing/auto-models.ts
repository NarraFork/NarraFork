import { autoCandidates, type AutoModelInfo, autoModelValue } from "@shared/auto-model";
import { orderAutoCandidates } from "@shared/auto-route-strategy";
import { routingRule } from "@shared/model-routing";
import { autoSourcePreview } from "../agent/auto-route-signals";
import { autoCandidateGroups, autoRoutingSources, settings } from "../settings";

const MAX_AUTO_MODELS = 500;
/** Snapshot all visible identities once; don't rescan the directory for every logical model. */
export function listAutoModels(
	nameOf: (modelId: string) => string | undefined,
	familyOf: (modelId: string) => string | undefined = () => undefined,
) {
	const models: AutoModelInfo[] = [];
	const now = Date.now();
	// Weak matches contribute a family label only. They remain distinct concrete choices.
	const families = new Map<string, string>();
	const familyById = new Map<string, string | undefined>();
	const groups = autoCandidateGroups(undefined, (value, id) => {
		if (families.size >= 2048 || value.length > 1024) return;
		if (!familyById.has(id)) familyById.set(id, familyOf(id));
		const name = familyById.get(id);
		if (name) families.set(value, name);
	});
	for (const [modelId, { inputs, manual }] of groups) {
		if (!inputs.length) continue;
		const values = autoCandidates(modelId, inputs).map((c) => c.value);
		// Other aliases remain selectable; only the representative enters the strategy.
		if (inputs.length !== values.length) {
			const elected = new Set(values);
			for (const { value } of inputs) if (!elected.has(value)) manual.push(value);
		}
		const sources = autoRoutingSources(modelId, values);
		const byValue = new Map(sources.map((s) => [s.value, s]));
		const rule = routingRule(settings.agent.modelRouting, modelId);
		const family = familyById.get(modelId) ?? familyOf(modelId);
		for (const value of values) families.delete(value);
		models.push({
			value: autoModelValue(modelId),
			modelId,
			name: nameOf(modelId) ?? modelId,
			...(family && { family }),
			...(manual.length && { manualSources: manual }),
			...(sources.length > 1 && {
				routingRule:
					rule.mode === "ordered"
						? { mode: "ordered", sources: rule.sources.filter((v) => byValue.has(v)) }
						: rule,
			}),
			sources: orderAutoCandidates(sources, rule).map((value) => {
				const source = byValue.get(value)!;
				const preview = autoSourcePreview(source.provider, now);
				return {
					...source,
					...(preview?.label ? { credentialLabel: preview.label } : {}),
					...(preview?.resetsAt ? { resetsAt: preview.resetsAt } : {}),
				};
			}),
		});
		if (models.length >= MAX_AUTO_MODELS) break;
	}
	return {
		models: models.sort((a, b) => a.name.localeCompare(b.name)),
		families: Object.fromEntries(families),
	};
}
