import { copyFile, mkdir, writeFile } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { ArkErrors } from "arktype"
import { type IdeogramPrompt, serializeIdeogramPrompt } from "./ideogram.ts"
import { type DyfuzorConfig, defaultConfig, models } from "./models.ts"
import { Prompt as PromptSchema } from "../schema/ideogram.ts"
import type { ModelId } from "./types.ts"

export interface GenerateOptions {
	model: ModelId
	/** Plain string for klein; an Ideogram object (or pre-serialized string) for ideogram. */
	prompt: string | IdeogramPrompt
	/** Output image path, e.g. `out.png`. */
	output: string
	width?: number
	height?: number
	/** Omit for a random seed. */
	seed?: number
	/** Overrides the model's default step count. */
	steps?: number
	cfgScale?: number
	/** Distilled guidance scale for FLUX models (`--guidance`); overrides the model default. */
	guidance?: number
	negativePrompt?: string
	batchCount?: number
	/**
	 * LoRAs to apply. Each `name` is a file in the model's `lora/` dir (without extension);
	 * sd.cpp loads it via `<lora:name:weight>` in the prompt. `weight` defaults to 1.
	 */
	loras?: { name: string; weight?: number }[]
	/** Reference image(s) for an edit model (`-r`), e.g. flux-kontext. */
	refImages?: string[]
	/** Init image for img2img (`--init-img`), paired with `strength`. */
	initImage?: string
	/** img2img noising strength (`--strength`, default 0.75). */
	strength?: number
	/** Mask image for inpainting (`--mask`). */
	maskImage?: string
	/** VRAM budget (GiB) for segmented execution; overrides the model default. */
	maxVram?: number
	streamLayers?: boolean
	diffusionFlashAttn?: boolean
	offloadToCpu?: boolean
	/** Decode the VAE in tiles (`--vae-tiling`) — slashes peak VRAM at decode, avoids decode-time OOM. */
	vaeTiling?: boolean
	/** Extra raw flags appended verbatim, e.g. `["--vae-on-cpu"]`. */
	extraArgs?: string[]
	config?: Partial<DyfuzorConfig>
	/** Receives raw log chunks as the process runs. */
	onLog?: (chunk: string) => void
	/** Abort the run (kills the child process). */
	signal?: AbortSignal
}

export interface GenerateResult {
	outputPath: string
	seed: number | undefined
	samplingSec: number | undefined
	totalSec: number | undefined
	/** The exact argv that was spawned. */
	command: string[]
	/** Full combined stdout+stderr. */
	log: string
	/**
	 * Absolute path to the archived PNG copy (`<archiveDir>/<stem>.png`).
	 * Undefined when archiving is disabled (`archiveDir` is empty) or the archive write failed.
	 * Used by the Matrix bot's ❤️ favorite reaction — avoids re-downloading the uploaded media.
	 */
	archivedPath?: string
}

async function pump(
	stream: ReadableStream<Uint8Array>,
	onLog: ((chunk: string) => void) | undefined,
): Promise<string> {
	const reader = stream.getReader()
	const decoder = new TextDecoder()
	let acc = ""
	for (;;) {
		const { done, value } = await reader.read()
		if (done) break
		const chunk = decoder.decode(value, { stream: true })
		acc += chunk
		onLog?.(chunk)
	}
	return acc
}

function tail(text: string, lines: number): string {
	return text.trimEnd().split("\n").slice(-lines).join("\n")
}

/** Effective (post-default) values worth recording in the sidecar that the argv alone obscures. */
interface ResolvedParams {
	steps: number
	cfgScale: number | undefined
	guidance: number | undefined
}

/**
 * Persist a finished generation to `dir`: the PNG plus a `<stem>.json` sidecar of the options it was
 * made with (resolved seed + effective params + the exact `sd-cli` argv, so it's fully reproducible).
 * Best-effort — a failure here is logged but never fails the generation itself.
 * Returns the absolute path of the archived PNG so callers can reference it later (e.g. favorite).
 */
async function archiveGeneration(
	dir: string,
	options: GenerateOptions,
	resolved: ResolvedParams,
	result: GenerateResult,
): Promise<string> {
	await mkdir(dir, { recursive: true })
	// Sortable, collision-free stem: ISO timestamp (fs-safe) + model + seed + a short random suffix.
	const ts = new Date().toISOString().replace(/[:.]/g, "-")
	const stem = `${ts}-${options.model}-${result.seed ?? "seed"}-${crypto.randomUUID().slice(0, 8)}`
	const pngPath = join(dir, `${stem}.png`)
	await copyFile(result.outputPath, pngPath)
	// JSON.stringify drops `undefined` fields, so optional params simply don't appear when unused.
	const meta = {
		createdAt: new Date().toISOString(),
		file: `${stem}.png`,
		model: options.model,
		prompt: options.prompt,
		seed: result.seed,
		width: options.width,
		height: options.height,
		steps: resolved.steps,
		cfgScale: resolved.cfgScale,
		guidance: resolved.guidance,
		negativePrompt: options.negativePrompt,
		loras: options.loras,
		strength: options.strength,
		initImage: options.initImage,
		refImages: options.refImages,
		maskImage: options.maskImage,
		samplingSec: result.samplingSec,
		totalSec: result.totalSec,
		command: result.command,
	}
	await writeFile(join(dir, `${stem}.json`), JSON.stringify(meta, null, 2))
	return pngPath
}

/** Generate an image by driving `sd-cli`. Resolves with the output path and timings. */
export async function generate(options: GenerateOptions): Promise<GenerateResult> {
	const cfg: DyfuzorConfig = { ...defaultConfig, ...options.config }
	const def = models[options.model]
	if (!def) throw new Error(`Unknown image model "${options.model}"`)

	if (typeof options.prompt !== "string") {
		if (def.promptKind !== "json") {
			throw new Error(
				`Model "${options.model}" expects a text prompt, not a structured Ideogram object.`,
			)
		}
		const validated = PromptSchema(options.prompt)
		if (validated instanceof ArkErrors) {
			throw new Error(`Invalid Ideogram prompt:\n${validated.summary}`)
		}
	}

	const basePrompt =
		typeof options.prompt === "string" ? options.prompt : serializeIdeogramPrompt(options.prompt)
	// sd.cpp applies LoRAs through `<lora:name:weight>` tags embedded in the prompt; the files
	// are looked up in `--lora-model-dir`. Append a tag per requested LoRA.
	const loraTags = (options.loras ?? []).map((l) => `<lora:${l.name}:${l.weight ?? 1}>`).join(" ")
	const promptStr = loraTags ? `${basePrompt} ${loraTags}` : basePrompt

	const files = def.resolveFiles(cfg)
	const toCheck = [files.diffusionModel, files.vae, cfg.binPath]
	if (files.uncondDiffusionModel) toCheck.push(files.uncondDiffusionModel)
	if (files.llm) toCheck.push(files.llm)
	if (files.llmVision) toCheck.push(files.llmVision)
	if (files.clipL) toCheck.push(files.clipL)
	if (files.t5xxl) toCheck.push(files.t5xxl)
	if (options.initImage) toCheck.push(options.initImage)
	if (options.maskImage) toCheck.push(options.maskImage)
	for (const path of [...toCheck, ...(options.refImages ?? [])]) {
		if (!(await Bun.file(path).exists())) {
			throw new Error(`Missing required file: ${path}`)
		}
	}

	const d = def.defaults
	const steps = options.steps ?? d.steps
	const cfgScale = options.cfgScale ?? d.cfgScale
	const guidance = options.guidance ?? d.guidance
	const maxVram = options.maxVram ?? d.maxVram
	const streamLayers = options.streamLayers ?? d.streamLayers ?? false
	const diffusionFa = options.diffusionFlashAttn ?? d.diffusionFlashAttn
	const offloadToCpu = options.offloadToCpu ?? d.offloadToCpu
	const diffusionType = d.diffusionType
	// VAE tiling is on by default for every model (slashes peak VRAM at decode, avoids decode-time
	// OOM) — klein's defaults don't set it, so this fallback carries it. Pass `vaeTiling: false` to opt out.
	const vaeTiling = options.vaeTiling ?? d.vaeTiling ?? true

	const argv: string[] = [cfg.binPath, "--diffusion-model", files.diffusionModel]
	if (files.uncondDiffusionModel) {
		argv.push("--uncond-diffusion-model", files.uncondDiffusionModel)
	}
	// Text encoders: a single `--llm` (klein/ideogram) or FLUX.1's `--clip_l` + `--t5xxl` (kontext).
	if (files.llm) argv.push("--llm", files.llm)
	if (files.llmVision) argv.push("--llm_vision", files.llmVision)
	if (files.clipL) argv.push("--clip_l", files.clipL)
	if (files.t5xxl) argv.push("--t5xxl", files.t5xxl)
	argv.push("--vae", files.vae, "-p", promptStr)
	// Edit inputs: reference image(s) for kontext, or init/mask for img2img/inpaint.
	for (const ref of options.refImages ?? []) argv.push("-r", ref)
	if (options.initImage) {
		// Always pass an explicit strength so `result.command` records the effective value rather
		// than silently inheriting sd.cpp's hidden default (0.75).
		argv.push("--init-img", options.initImage, "--strength", String(options.strength ?? 0.75))
	}
	if (options.maskImage) argv.push("--mask", options.maskImage)
	if (options.loras?.length) argv.push("--lora-model-dir", def.resolveLoraDir(cfg))
	if (options.width !== undefined) argv.push("-W", String(options.width))
	if (options.height !== undefined) argv.push("-H", String(options.height))
	argv.push("--steps", String(steps))
	if (cfgScale !== undefined) argv.push("--cfg-scale", String(cfgScale))
	if (guidance !== undefined) argv.push("--guidance", String(guidance))
	// sd.cpp defaults `--seed` to a FIXED 42 (→ identical images). Use -1 (random) unless pinned;
	// sd-cli logs the seed it picked, which we parse back into `result.seed` for reproducibility.
	argv.push("--seed", options.seed !== undefined ? String(options.seed) : "-1")
	if (options.batchCount !== undefined) argv.push("-b", String(options.batchCount))
	if (options.negativePrompt !== undefined) {
		argv.push("--negative-prompt", options.negativePrompt)
	}
	if (diffusionType) argv.push("--type", diffusionType)
	if (diffusionFa) argv.push("--diffusion-fa")
	if (offloadToCpu) argv.push("--offload-to-cpu")
	if (maxVram !== undefined) argv.push("--max-vram", String(maxVram))
	if (streamLayers) argv.push("--stream-layers")
	if (vaeTiling) argv.push("--vae-tiling")
	if (options.extraArgs) argv.push(...options.extraArgs)
	argv.push("-o", options.output)

	// Bail before spawning if already aborted (e.g. the client disconnected while queued).
	if (options.signal?.aborted) throw new Error("aborted")
	const proc = Bun.spawn({ cmd: argv, stdout: "pipe", stderr: "pipe" })
	if (options.signal) {
		options.signal.addEventListener("abort", () => proc.kill(), { once: true })
	}

	const [stderr, stdout] = await Promise.all([
		pump(proc.stderr, options.onLog),
		pump(proc.stdout, options.onLog),
	])
	const log = stderr + stdout
	const exitCode = await proc.exited

	if (exitCode !== 0) {
		const oom = /out of memory|failed to allocate/i.test(log)
		const hint = oom
			? " — CUDA out of memory: lower maxVram, reduce resolution, or free the GPU"
			: ""
		throw new Error(`sd-cli exited with code ${exitCode}${hint}\n${tail(log, 20)}`)
	}

	// Last match wins: the per-image generation line comes after sd.cpp's prompt/options echo, which
	// can also contain "seed …", so an unanchored first-match could capture a number from the prompt.
	const seedMatch = [...log.matchAll(/\bseed[:\s]+(\d+)/gi)].pop()
	const samplingMatch = log.match(/sampling completed, taking ([\d.]+)s/)
	const totalMatch = log.match(/generate_image completed in ([\d.]+)s/)
	const savedMatch = log.match(/save result image \d+ to '(.+?)' \(success\)/)

	const result: GenerateResult = {
		outputPath: savedMatch?.[1] ?? options.output,
		seed: options.seed ?? (seedMatch?.[1] !== undefined ? Number(seedMatch[1]) : undefined),
		samplingSec: samplingMatch?.[1] !== undefined ? Number(samplingMatch[1]) : undefined,
		totalSec: totalMatch?.[1] !== undefined ? Number(totalMatch[1]) : undefined,
		command: argv,
		log,
	}

	// Archive every successful generation (PNG + options sidecar), unless archiving is disabled.
	// The returned path is stored on the result so callers (e.g. the Matrix ❤️ favorite reaction)
	// can copy the already-archived file without re-downloading the uploaded media.
	if (cfg.archiveDir) {
		try {
			result.archivedPath = await archiveGeneration(cfg.archiveDir, options, { steps, cfgScale, guidance }, result)
		} catch (err) {
			console.error(`[dyfuzor] archive failed: ${err instanceof Error ? err.message : String(err)}`)
		}
	}

	return result
}

if (import.meta.main) {
	const args = process.argv.slice(2)
	const positionals: string[] = []
	const options: Record<string, string[]> = {}

	for (let i = 0; i < args.length; i++) {
		const arg = args[i]
		if (arg === undefined) continue
		if (arg.startsWith("-")) {
			const key = arg.replace(/^--?/, "")
			const val = args[i + 1]
			if (val !== undefined && !val.startsWith("-")) {
				if (!options[key]) options[key] = []
				options[key].push(val)
				i++
			} else {
				if (!options[key]) options[key] = []
				options[key].push("true")
			}
		} else {
			positionals.push(arg)
		}
	}

	const [model, promptArg, outputArg, imageArg, maskOrStrengthArg, strengthArg] = positionals

	const getOpt = (keys: string[]): string | undefined => {
		for (const k of keys) {
			const optArr = options[k]
			if (optArr?.[0]) return optArr[0]
		}
		return undefined
	}

	const getNumOpt = (keys: string[]): number | undefined => {
		const val = getOpt(keys)
		return val !== undefined ? Number(val) : undefined
	}

	if (!model || !promptArg) {
		const modelList = Object.keys(models).join(", ")
		process.stderr.write(
			"usage: bun run generate <model> <prompt> [output-path] [image-path] [mask-path-or-strength] [strength]\n\n" +
				`models: ${modelList}\n\n` +
				"options:\n" +
				"  --steps <number>        override step count\n" +
				"  --cfg-scale <number>    override CFG scale\n" +
				"  --guidance <number>     override FLUX guidance\n" +
				"  --seed <number>         override random seed\n" +
				"  --width <number>        override image width\n" +
				"  --height <number>       override image height\n" +
				"  --lora <name>[:weight]  apply a LoRA (can be specified multiple times)\n" +
				"  --ref <path>            explicit reference image path (for edit mode)\n" +
				"  --init <path>           explicit init image path (for img2img/inpaint)\n" +
				"  --mask <path>           explicit mask image path (for inpainting)\n" +
				"  --strength <number>     explicit denoising strength (for img2img)\n" +
				"  --in-folder <path>      input images root directory (env: DYFUZOR_IN_FOLDER)\n" +
				"  --out-folder <path>     output images root directory (env: DYFUZOR_OUT_FOLDER)\n",
		)
		process.exit(1)
	}

	const def = models[model as ModelId]
	if (!def) {
		process.stderr.write(`Error: Unknown image model "${model}"\n`)
		process.exit(1)
	}

	const inFolder = getOpt(["in-folder", "inFolder"]) || process.env["DYFUZOR_IN_FOLDER"]
	const outFolder = getOpt(["out-folder", "outFolder"]) || process.env["DYFUZOR_OUT_FOLDER"]

	const resolveInputPath = (p: string): string => {
		if (inFolder && !isAbsolute(p)) {
			return join(inFolder, p)
		}
		return p
	}

	const resolveOutputPath = (p: string): string => {
		if (outFolder && !isAbsolute(p)) {
			return join(outFolder, p)
		}
		return p
	}

	let prompt: string | IdeogramPrompt = promptArg
	if (def.promptKind === "json") {
		try {
			const resolvedPromptPath = resolveInputPath(promptArg)
			const promptContent = (await Bun.file(resolvedPromptPath).exists())
				? await Bun.file(resolvedPromptPath).text()
				: promptArg
			prompt = JSON.parse(promptContent)
		} catch (err) {
			process.stderr.write(
				`Error: Model "${model}" requires a valid JSON prompt (or path to a JSON file).\n`,
			)
			process.exit(1)
		}
	}

	const output = resolveOutputPath(outputArg || "output.png")
	const opts: GenerateOptions = {
		model: model as ModelId,
		prompt,
		output,
	}

	const steps = getNumOpt(["steps"])
	if (steps !== undefined) opts.steps = steps

	const cfgScale = getNumOpt(["cfg-scale", "cfg"])
	if (cfgScale !== undefined) opts.cfgScale = cfgScale

	const guidance = getNumOpt(["guidance"])
	if (guidance !== undefined) opts.guidance = guidance

	const seed = getNumOpt(["seed"])
	if (seed !== undefined) opts.seed = seed

	const width = getNumOpt(["width", "W"])
	if (width !== undefined) opts.width = width

	const height = getNumOpt(["height", "H"])
	if (height !== undefined) opts.height = height

	const loraOpts = options["lora"] || []
	if (loraOpts.length) {
		opts.loras = loraOpts.map((l) => {
			const [name, weightStr] = l.split(":")
			const weight = weightStr ? Number(weightStr) : undefined
			return weight !== undefined ? { name: name!, weight } : { name: name! }
		})
	}

	const refFlags = options["ref"]
	if (refFlags?.length) {
		opts.refImages = refFlags.map(resolveInputPath)
	}
	const initFlag = getOpt(["init", "init-img"])
	if (initFlag) {
		opts.initImage = resolveInputPath(initFlag)
	}
	const maskFlag = getOpt(["mask"])
	if (maskFlag) {
		opts.maskImage = resolveInputPath(maskFlag)
	}
	const strengthFlag = getNumOpt(["strength", "s"])
	if (strengthFlag !== undefined) {
		opts.strength = strengthFlag
	}

	if (imageArg) {
		const isEditModel = def.modes.includes("edit") && !def.modes.includes("img2img")
		if (isEditModel) {
			if (!opts.refImages) {
				opts.refImages = [resolveInputPath(imageArg)]
			}
		} else {
			if (!opts.initImage) {
				opts.initImage = resolveInputPath(imageArg)
			}
			if (maskOrStrengthArg) {
				if (/^\d+(\.\d+)?$/.test(maskOrStrengthArg)) {
					if (opts.strength === undefined) {
						opts.strength = Number(maskOrStrengthArg)
					}
				} else {
					if (!opts.maskImage) {
						opts.maskImage = resolveInputPath(maskOrStrengthArg)
					}
					if (strengthArg && opts.strength === undefined) {
						opts.strength = Number(strengthArg)
					}
				}
			}
		}
	}

	try {
		const result = await generate({ ...opts, onLog: (c) => process.stderr.write(c) })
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
