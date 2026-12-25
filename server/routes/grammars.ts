/**
 * Grammar management for structural parsing (`/api/grammars`).
 *
 * Non-builtin grammars are downloaded on demand rather than bundled.
 * Installing one is an explicit user action on the settings page —
 * never something a tool call triggers behind the model's back.
 *
 * Any authenticated user may install or remove grammars: the cache is a shared
 * parser asset like ripgrep, not instance configuration, and gating it on admin
 * would leave non-admin users permanently stuck with heuristic outlines. The
 * `:lang` parameter is checked against the manifest allow-list before it reaches
 * the filesystem, so it can never name a path of the caller's choosing.
 */
import { Hono } from "hono";
import {
	downloadGrammar,
	EXCLUDED_GRAMMARS,
	getGrammarEntry,
	grammarCacheSize,
	invalidateParser,
	isKnownGrammarLanguage,
	listGrammarStatus,
	removeGrammar,
} from "../lib/agent/structural";
import { ValidationError } from "../lib/errors";
import { proxiedFetch } from "../lib/net/proxied-fetch";
import { settings } from "../lib/settings";
import { requireAuth } from "../middleware/auth";

export const grammarRoutes = new Hono();

grammarRoutes.use("/*", requireAuth);

function requireKnownLanguage(lang: string | undefined): string {
	if (!lang || !isKnownGrammarLanguage(lang)) {
		throw new ValidationError(`Unknown grammar language: ${lang ?? "(missing)"}`);
	}
	return lang;
}

/** GET /api/grammars — supported languages, install state, cache size, exclusions. */
grammarRoutes.get("/", async (c) => {
	const [grammars, cacheBytes] = await Promise.all([listGrammarStatus(), grammarCacheSize()]);
	// `excluded` is returned so the UI can explain why a language the user expected is
	// absent. Without it, a missing entry is indistinguishable from an oversight, and the
	// next person would re-add the ones that actively break.
	return c.json({ grammars, cacheBytes, excluded: EXCLUDED_GRAMMARS });
});

/** POST /api/grammars/:lang/download — fetch, verify and cache one grammar. */
grammarRoutes.post("/:lang/download", async (c) => {
	const lang = requireKnownLanguage(c.req.param("lang"));
	// bypassFailureCache: this is an explicit user retry, so a previous timeout must
	// not short-circuit the attempt they just asked for.
	const result = await downloadGrammar(lang, {
		bypassFailureCache: true,
		fetchImpl: (url, init) => proxiedFetch(url, init, settings.update?.proxy),
	});
	if (!result.ok) {
		return c.json({ ok: false, error: result.error ?? "Download failed" }, 502);
	}
	// A freshly downloaded grammar has to displace the negative cache entry left by
	// earlier calls, or parsing stays degraded until the process restarts.
	invalidateParser(lang);
	return c.json({ ok: true, languageId: result.languageId, sizeBytes: result.sizeBytes });
});

/** DELETE /api/grammars/:lang — drop the cached grammar. */
grammarRoutes.delete("/:lang", async (c) => {
	const lang = requireKnownLanguage(c.req.param("lang"));
	// A builtin cannot be removed. Refused explicitly rather than reported as
	// `removed: false`, which reads like "there was nothing there" — and without
	// dropping a working parser from the pool on the way out.
	if (getGrammarEntry(lang)?.builtin) {
		throw new ValidationError(`${lang} ships with the app and cannot be removed.`);
	}
	const removed = removeGrammar(lang);
	invalidateParser(lang);
	return c.json({ ok: true, removed });
});
