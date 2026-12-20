export type LocaleResourceModule = { default: Record<string, unknown> };
export type LocaleResourceLoaders = Record<string, () => Promise<LocaleResourceModule>>;

/**
 * Vite and Bun 1.5 expand this literal call into lazy imports, including in `bun test`.
 * Don't guard it with `typeof import.meta.glob`: the property can be absent in the
 * bundle even when the call has been expanded. Keep this module separate so tests
 * can substitute delayed or failing loaders without mocking the i18n backend.
 */
function resolveLocaleLoaders(): LocaleResourceLoaders {
	try {
		return import.meta.glob<LocaleResourceModule>("../locales/*/*.json");
	} catch (error) {
		// Plain Node can import the untransformed source but cannot load translations.
		if (!(error instanceof TypeError)) throw error;
		return {};
	}
}

export const localeLoaders = resolveLocaleLoaders();
