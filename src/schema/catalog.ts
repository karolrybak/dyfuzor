import type { LoraEntry } from "../ai/lora-types.ts"

/**
 * Wire types for `GET /catalog` — the server's authoritative task → models + installed-LoRAs
 * capability map. Pure types (no runtime deps) so both the server builder (`src/ai/catalog.ts`)
 * and browser clients can import them. See `buildCatalog` for how they're populated.
 */

export type TaskId = "generate" | "edit" | "vision" | "complete"

/** One selectable model within a task. Image-only and llama-only fields are filled as relevant. */
export interface CatalogModel {
	id: string
	description: string
	/** Image models: `text` takes a plain prompt, `json` takes an Ideogram object. */
	promptKind?: "text" | "json"
	/** Image models: the Civitai base-model family LoRAs must match (when known). */
	baseModel?: string
	/** Llama models: accepts an input image (vision / multimodal). */
	vision?: boolean
}

export interface CatalogTask {
	id: TaskId
	/** Human label, e.g. `generate · text → image`. */
	label: string
	output: "image" | "text"
	/** Requires an input image (edit / vision). */
	needsImage: boolean
	/** Accepts an optional JSON schema to constrain the output. */
	supportsSchema: boolean
	/** Accepts LoRAs (sd.cpp image tasks). */
	supportsLoras: boolean
	models: CatalogModel[]
}

export interface Catalog {
	tasks: CatalogTask[]
	/** Installed LoRAs keyed by image-model id (the same entries `GET /loras` returns). */
	loras: Record<string, LoraEntry[]>
}
