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
] as const
export type ModelId = (typeof modelIds)[number]
