/** The local image models we have converted and verified. */
export const modelIds = [
	"klein-4b",
	"klein-4b-base",
	"klein-9b",
	"klein-9b-base",
	"ideogram4-q8",
	"ideogram4-q4",
	"flux-kontext",
	"wai-anima",
	"krea2-raw",
	"krea2-turbo",
	"boogu-edit",
] as const
export type ModelId = (typeof modelIds)[number]

/**
 * Image-input modes a model can serve (it may serve several):
 * - `generate` — text → image (txt2img)
 * - `edit`     — reference image (`-r`) + prompt → image (FLUX.2 ref / Kontext)
 * - `img2img`  — init image + denoise `strength` + prompt → image
 * - `inpaint`  — init image + mask (white = repaint) + prompt → image
 */
export type ImageMode = "generate" | "edit" | "img2img" | "inpaint"
