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

	const argv: string[] = [cfg.binPath, "--diffusion-model", files.diffusionModel]
	if (files.uncondDiffusionModel) {
		argv.push("--uncond-diffusion-model", files.uncondDiffusionModel)
	}
	// Text encoders: a single `--llm` (klein/ideogram) or FLUX.1's `--clip_l` + `--t5xxl` (kontext).
	if (files.llm) argv.push("--llm", files.llm)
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
	if (diffusionFa) argv.push("--diffusion-fa")
	if (offloadToCpu) argv.push("--offload-to-cpu")
	if (maxVram !== undefined) argv.push("--max-vram", String(maxVram))
	if (streamLayers) argv.push("--stream-layers")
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

	return {
		outputPath: savedMatch?.[1] ?? options.output,
		seed: options.seed ?? (seedMatch?.[1] !== undefined ? Number(seedMatch[1]) : undefined),
		samplingSec: samplingMatch?.[1] !== undefined ? Number(samplingMatch[1]) : undefined,
		totalSec: totalMatch?.[1] !== undefined ? Number(totalMatch[1]) : undefined,
		command: argv,
		log,
	}
}
