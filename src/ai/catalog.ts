import type { Catalog, CatalogModel, CatalogTask, TaskId } from "../schema/catalog.ts"
import { llamaModels } from "./llama-models.ts"
import { type LoraEntry, listLoras } from "./lora.ts"
import { type DyfuzorConfig, models } from "./models.ts"
import { listUpscalers } from "./upscale.ts"
import { type ModelId, modelIds } from "./types.ts"

/**
 * Builds the server's authoritative capability catalog: which models serve each task, plus the
 * LoRAs installed for every image model. A client fetches this once (`GET /catalog`) and builds
 * its task/model/LoRA selectors from it — so adding a model or importing a LoRA on the server can
 * never desync the client. Derived entirely from the model registries (no hand-kept duplicate).
 * The wire types live in `../schema/catalog.ts`.
 */

const TASK_META: Record<TaskId, Omit<CatalogTask, "models">> = {
	generate: {
		id: "generate",
		label: "generate · text → image",
		output: "image",
		needsImage: false,
		supportsSchema: false,
		supportsLoras: true,
		supportsSize: true,
		supportsStrength: false,
		needsMask: false,
	},
	edit: {
		id: "edit",
		label: "edit · ref image + text → image",
		output: "image",
		needsImage: true,
		supportsSchema: false,
		supportsLoras: true,
		supportsSize: false,
		supportsStrength: false,
		needsMask: false,
		imageField: "refImages",
	},
	img2img: {
		id: "img2img",
		label: "img2img · image + strength → image",
		output: "image",
		needsImage: true,
		supportsSchema: false,
		supportsLoras: true,
		supportsSize: true,
		supportsStrength: true,
		needsMask: false,
		imageField: "initImage",
	},
	inpaint: {
		id: "inpaint",
		label: "inpaint · paint a mask → repaint",
		output: "image",
		needsImage: true,
		supportsSchema: false,
		supportsLoras: true,
		supportsSize: true,
		supportsStrength: true,
		needsMask: true,
		imageField: "initImage",
	},
	vision: {
		id: "vision",
		label: "vision · image + text → JSON",
		output: "text",
		needsImage: true,
		supportsSchema: true,
		supportsLoras: false,
		supportsSize: false,
		supportsStrength: false,
		needsMask: false,
		imageField: "image",
	},
	complete: {
		id: "complete",
		label: "complete · text → JSON",
		output: "text",
		needsImage: false,
		supportsSchema: true,
		supportsLoras: false,
		supportsSize: false,
		supportsStrength: false,
		needsMask: false,
	},
	upscale: {
		id: "upscale",
		label: "upscale · ESRGAN super-resolution",
		output: "image",
		needsImage: true,
		imageField: "image",
		supportsSchema: false,
		supportsLoras: false,
		supportsSize: false,
		supportsStrength: false,
		needsMask: false,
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
	const withMode = (mode: "generate" | "edit" | "img2img" | "inpaint") =>
		imageIds.filter((id) => models[id].modes.includes(mode))
	const generate = withMode("generate")
	const edit = withMode("edit")
	const img2img = withMode("img2img")
	const inpaint = withMode("inpaint")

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

	const esrganModels = await listUpscalers(config)
	const upscaleModels: CatalogModel[] = esrganModels.map((f) => ({
		id: f,
		description: f.replace(/\.gguf$/i, "").replace(/-F16$/, ""),
	}))

	const tasks: CatalogTask[] = [
		{ ...TASK_META.generate, models: generate.map(imageModel) },
		{ ...TASK_META.edit, models: edit.map(imageModel) },
		{ ...TASK_META.img2img, models: img2img.map(imageModel) },
		{ ...TASK_META.inpaint, models: inpaint.map(imageModel) },
		{ ...TASK_META.vision, models: visionModels },
		{ ...TASK_META.complete, models: completeModels },
		{ ...TASK_META.upscale, models: upscaleModels },
	].filter((t) => t.output === "text" || t.models.length > 0) // hide empty image tasks

	// LoRAs for every image model, keyed by model id.
	const loras: Record<string, LoraEntry[]> = {}
	await Promise.all(
		[...new Set([...generate, ...edit, ...img2img, ...inpaint])].map(async (id) => {
			loras[id] = await listLoras(id, config)
		}),
	)

	return { tasks, loras }
}
