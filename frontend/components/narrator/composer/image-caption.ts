/** Border-box geometry of the composer image atom, also reserved by the sent-message layout. */
export const COMPOSER_IMAGE_WIDTH = 96;
export const COMPOSER_IMAGE_HEIGHT = 64;
export const COMPOSER_IMAGE_MARGIN = 4;

/** Clipboard names carry no useful caption. Keep the original asset name for download and alt text. */
export function imageCaption(name: string | null | undefined): string {
	if (!name || /^(?:image|pasted-image-\d+)\.(?:png|jpe?g|gif|webp|avif|bmp|heic|svg)$/i.test(name))
		return "";
	return name;
}
