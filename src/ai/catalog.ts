import { llamaModels } from "./llama-models.ts"
import { type LoraEntry, listLoras } from "./lora.ts"
import { type DyfuzorConfig, models } from "./models.ts"
import { type ModelId, modelIds } from "./types.ts"

/**
 * The server's authoritative capability catalog: which models serve each task, plus the LoRAs
 * installed for every image model. A client fetches this once (`GET /catalog`) and builds its
 * task/model/LoRA selectors from it — so adding a model or importing a LoRA on the server can
 * never desync the client. Derived entirely from the model registries (no hand-kept duplicate).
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

const TASK_META: Record<TaskId, Omit<CatalogTask, "models">> = {
	generate: {
		id: "generate",
		label: "generate · text → image",
		output: "image",
		needsImage: false,
		supportsSchema: false,
		supportsLoras: true,
	},
	edit: {
		id: "edit",
		label: "edit · image + text → image",
		output: "image",
		needsImage: true,
		supportsSchema: false,
		supportsLoras: true,
	},
	vision: {
		id: "vision",
		label: "vision · image + text → JSON",
		output: "text",
		needsImage: true,
		supportsSchema: true,
		supportsLoras: false,
	},
	complete: {
		id: "complete",
		label: "complete · text → JSON",
		output: "text",
		needsImage: false,
		supportsSchema: true,
		supportsLoras: false,
	},
}

function imageModel(id: ModelId): CatalogModel {
	const def = models[id]
	const m: CatalogModel = { id: def.id, description: def.description, promptKind: def.promptKind }
	if (def.baseModel !== undefined) m.baseModel = def.baseModel
	return m
}

/**
 * Build the full catalog. LoRA scanning hits the filesystem, so this is async; pass `config` to
 * point at a non-default models dir (the server forwards its `ServeOptions.config`).
 */
export async function buildCatalog(config?: Partial<DyfuzorConfig>): Promise<Catalog> {
	const imageIds = modelIds as readonly ModelId[]
	const generate = imageIds.filter((id) => models[id].task === "generate")
	const edit = imageIds.filter((id) => models[id].task === "edit")

	const llamaIds = Object.keys(llamaModels) as (keyof typeof llamaModels)[]
	const visionModels: CatalogModel[] = []
	const completeModels: CatalogModel[] = []
	for (const id of llamaIds) {
		const def = llamaModels[id]
		const isVision = def.mmproj !== undefined
		const m: CatalogModel = { id: def.id, description: def.description }
		if (isVision) {
			m.vision = true
			visionModels.push(m)
		} else {
			completeModels.push(m)
		}
	}
	// `browser` is a complete-task model proxied to a connected Tampermonkey agent.
	completeModels.push({
		id: "browser",
		description: "Browser agent (AI Studio via Tampermonkey) — text/JSON, when connected",
	})

	const tasks: CatalogTask[] = [
		{ ...TASK_META.generate, models: generate.map(imageModel) },
		{ ...TASK_META.edit, models: edit.map(imageModel) },
		{ ...TASK_META.vision, models: visionModels },
		{ ...TASK_META.complete, models: completeModels },
	]

	// LoRAs for every image model (generate + edit), keyed by model id.
	const loras: Record<string, LoraEntry[]> = {}
	await Promise.all(
		[...generate, ...edit].map(async (id) => {
			loras[id] = await listLoras(id, config)
		}),
	)

	return { tasks, loras }
}
