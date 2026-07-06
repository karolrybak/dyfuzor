import { isAbsolute, join } from "node:path"
import { type GenerateOptions, type GenerateResult, generate } from "../ai/generate.ts"
import { models } from "../ai/models.ts"
import type { ModelId } from "../ai/types.ts"
import {
	type SceneElement,
	type SceneMetadata,
	type ScenePanelMeta,
	readSceneMeta,
	sceneToPrompt,
} from "./scene-to-prompt.ts"

/** The json-prompt model the web Tools panel generates with by default. */
const DEFAULT_SCENE_MODEL: ModelId = "ideogram4-q8"

/**
 * Map the panel-shaped scene metadata persisted on the frame to `sceneToPrompt`'s `SceneMetadata`.
 * This mirrors EXACTLY what `web/src/Scene.tsx` builds before calling `sceneToPrompt`, so the CLI
 * and the web UI produce byte-identical prompts from the same `.excalidraw` file.
 */
export function panelMetaToMetadata(meta: ScenePanelMeta): SceneMetadata {
	const metadata: SceneMetadata = {
		background: meta.background.trim(),
		aesthetics: meta.aesthetics.trim(),
		lighting: meta.lighting.trim(),
		medium: meta.isPhoto ? "photograph" : meta.medium,
	}
	const highLevel = meta.highLevel.trim()
	if (highLevel) metadata.highLevel = highLevel
	if (meta.isPhoto) metadata.photo = meta.photo.trim()
	else metadata.artStyle = meta.artStyle.trim()
	return metadata
}

/** Parse a `.excalidraw` file and return its `elements` array. */
export async function loadSceneElements(path: string): Promise<SceneElement[]> {
	const file = Bun.file(path)
	if (!(await file.exists())) throw new Error(`Scene file not found: ${path}`)
	let parsed: unknown
	try {
		parsed = JSON.parse(await file.text())
	} catch {
		throw new Error(`Not valid JSON (expected an .excalidraw file): ${path}`)
	}
	const elements = (parsed as { elements?: unknown })?.elements
	if (!Array.isArray(elements)) throw new Error(`No "elements" array found in: ${path}`)
	return elements as SceneElement[]
}

export interface GenerateFromSceneOptions
	extends Omit<GenerateOptions, "model" | "prompt" | "width" | "height"> {
	/** Must be a `promptKind: "json"` model (e.g. `ideogram4-q8`). Defaults to that. */
	model?: ModelId
	/** Override the scene-derived width (otherwise taken from the locked frame). */
	width?: number
	height?: number
}

/**
 * Build the Ideogram prompt + output size from a saved `.excalidraw` scene and generate an image.
 * Width/height come from the scene's locked frame unless explicitly overridden.
 */
export async function generateFromScene(
	scenePath: string,
	options: GenerateFromSceneOptions,
): Promise<GenerateResult> {
	const model = options.model ?? DEFAULT_SCENE_MODEL
	const def = models[model]
	if (!def) throw new Error(`Unknown image model "${model}"`)
	if (def.promptKind !== "json") {
		throw new Error(
			`Model "${model}" expects a plain text prompt, but scene generation produces an ` +
				`Ideogram JSON prompt. Use a json model such as ${DEFAULT_SCENE_MODEL}.`,
		)
	}

	const elements = await loadSceneElements(scenePath)
	const metadata = panelMetaToMetadata(readSceneMeta(elements))
	const { prompt, width, height } = sceneToPrompt(elements, metadata)

	return generate({
		...options,
		model,
		prompt,
		width: options.width ?? width,
		height: options.height ?? height,
	})
}

if (import.meta.main) {
	const args = process.argv.slice(2)
	const positionals: string[] = []
	const opts: Record<string, string> = {}
	const loraArgs: string[] = []

	for (let i = 0; i < args.length; i++) {
		const arg = args[i]
		if (arg === undefined) continue
		if (arg.startsWith("-")) {
			const key = arg.replace(/^--?/, "")
			const next = args[i + 1]
			const val = next !== undefined && !next.startsWith("-") ? (i++, next) : "true"
			if (key === "lora") loraArgs.push(val)
			else opts[key] = val
		} else {
			positionals.push(arg)
		}
	}

	const [scenePath, outputArg] = positionals
	const num = (k: string): number | undefined =>
		opts[k] !== undefined ? Number(opts[k]) : undefined

	if (!scenePath) {
		const jsonModels = Object.values(models)
			.filter((m) => m.promptKind === "json")
			.map((m) => m.id)
			.join(", ")
		process.stderr.write(
			"usage: bun run generate:scene <scene.excalidraw> [output-path]\n\n" +
				"Builds an Ideogram prompt + output size straight from a saved .excalidraw scene\n" +
				"(same conversion the web UI uses) and generates an image.\n\n" +
				`json models: ${jsonModels}\n\n` +
				"options:\n" +
				`  --model <id>        json image model (default: ${DEFAULT_SCENE_MODEL})\n` +
				"  --width <number>    override scene-derived width\n" +
				"  --height <number>   override scene-derived height\n" +
				"  --seed <number>     override random seed\n" +
				"  --steps <number>    override step count\n" +
				"  --cfg-scale <number> override CFG scale\n" +
				"  --guidance <number> override FLUX guidance\n" +
				"  --lora <name>[:weight]  apply a LoRA (repeatable)\n" +
				"  --out-folder <path> output images root (env: DYFUZOR_OUT_FOLDER)\n",
		)
		process.exit(1)
	}

	const model = (opts["model"] as ModelId | undefined) ?? DEFAULT_SCENE_MODEL
	if (!models[model]) {
		process.stderr.write(`Error: Unknown image model "${model}"\n`)
		process.exit(1)
	}

	const outFolder = opts["out-folder"] ?? opts["outFolder"] ?? process.env["DYFUZOR_OUT_FOLDER"]
	const rawOutput = outputArg || "output.png"
	const output = outFolder && !isAbsolute(rawOutput) ? join(outFolder, rawOutput) : rawOutput

	const sceneOpts: GenerateFromSceneOptions = { model, output }
	const width = num("width") ?? num("W")
	if (width !== undefined) sceneOpts.width = width
	const height = num("height") ?? num("H")
	if (height !== undefined) sceneOpts.height = height
	const seed = num("seed")
	if (seed !== undefined) sceneOpts.seed = seed
	const steps = num("steps")
	if (steps !== undefined) sceneOpts.steps = steps
	const cfgScale = num("cfg-scale") ?? num("cfg")
	if (cfgScale !== undefined) sceneOpts.cfgScale = cfgScale
	const guidance = num("guidance")
	if (guidance !== undefined) sceneOpts.guidance = guidance
	if (loraArgs.length) {
		sceneOpts.loras = loraArgs.map((l) => {
			const [name, weightStr] = l.split(":")
			const weight = weightStr ? Number(weightStr) : undefined
			return weight !== undefined ? { name: name!, weight } : { name: name! }
		})
	}

	try {
		const result = await generateFromScene(scenePath, {
			...sceneOpts,
			onLog: (c) => process.stderr.write(c),
		})
		process.stdout.write(
			`\nSaved to: ${result.outputPath}\n` +
				`Seed: ${result.seed ?? "N/A"}\n` +
				`Timings: sampling ${result.samplingSec ?? "?"}s, total ${result.totalSec ?? "?"}s\n`,
		)
	} catch (err) {
		process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`)
		process.exit(1)
	}
}
