/**
 * mermaid-geometry.ts — The one height a collapsed mermaid diagram ever occupies.
 *
 * The exact list reserves `MERMAID_COLLAPSED_HEIGHT` for a ```mermaid block, and the
 * renderer paints EVERY non-expanded state at exactly that height: the lazy chunk
 * still loading, mermaid still rendering, the rendered diagram in "fit" mode, and
 * the raw-source fallback for a diagram that failed or is too large. Only the
 * reader's own "actual size" toggle may change the row's height.
 *
 * Before this was one number, the arithmetic reserved 240px, the loading states
 * painted whatever their text needed (the whole source while the chunk loaded, one
 * line while mermaid rendered), and the fit view painted up to 320px plus a
 * theme-scaled padding. A diagram finishing its load therefore resized a committed
 * row with nobody touching it, which breaks the vlist rule: no user action, no
 * height change.
 *
 * Kept in its own dependency-free module so the diagram component can import the
 * numbers without pulling the markdown parser into its chunk.
 */

/** Inner padding of the collapsed box, in px (fixed, not theme-scaled). */
export const MERMAID_COLLAPSED_PADDING = 10;

/** Height cap of the diagram itself in "fit" mode, in px. */
export const MERMAID_FIT_MAX_HEIGHT = 320;

/** Total height of a collapsed diagram box (and of the vlist reservation), in px. */
export const MERMAID_COLLAPSED_HEIGHT = MERMAID_FIT_MAX_HEIGHT + 2 * MERMAID_COLLAPSED_PADDING;
