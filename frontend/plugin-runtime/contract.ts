/** Shared by the iframe vendor and the Bun-only plugin compiler. */
/** Version 2 exposes Mantine 10 (including the Tree store API) to plugin bundles. */
export const PLUGIN_UI_RUNTIME_VERSION = 2;

export const PLUGIN_UI_SHARED_MODULES = {
	react: "React",
	"react/jsx-runtime": "JsxRuntime",
	"react-dom/client": "ReactDOMClient",
	"@mantine/core": "MantineCore",
	"@mantine/hooks": "MantineHooks",
} as const;
