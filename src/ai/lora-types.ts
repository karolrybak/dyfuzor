/**
 * Pure LoRA types (no runtime deps) so browser clients and the catalog wire types can import them
 * without pulling in the filesystem-backed `lora.ts`. The implementations live in `lora.ts`.
 */

/** Distilled metadata stored next to a LoRA file as `<name>.json`. */
export interface LoraMeta {
	/** Civitai AIR URN, e.g. `urn:air:flux1:lora:civitai:123@456`. */
	air?: string
	/** Model (not version) display name. */
	name: string
	/** Version display name, e.g. "v2.0". */
	versionName?: string
	/** Civitai base-model family, e.g. `Flux.1 D` — used for compatibility hints. */
	baseModel?: string
	/** Trigger / activation words. */
	trigger: string[]
	/** Suggested strength from the uploader (defaults to 1). */
	strength: number
	/** The downloaded file name (with extension). */
	file: string
	/** Preview image URL. */
	image?: string
	description?: string
	source: "civitai"
	modelId?: number
	versionId?: number
	/** ISO timestamp; supplied by the caller (the workflow runtime has no clock). */
	importedAt?: string
}

/** A LoRA on disk: its bare name (used in `<lora:name:weight>`) and any sidecar metadata. */
export interface LoraEntry {
	/** File name without extension — what goes in the prompt tag. */
	name: string
	file: string
	meta: LoraMeta | undefined
}
