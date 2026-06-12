/** The local image models we have converted and verified. */
export const modelIds = ["klein-4b", "ideogram4-q8", "ideogram4-q4", "flux-kontext"] as const
export type ModelId = (typeof modelIds)[number]
