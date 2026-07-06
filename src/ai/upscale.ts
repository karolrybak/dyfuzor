import { copyFile, mkdir, readdir } from "node:fs/promises"
import { join } from "node:path"
import { type DyfuzorConfig, defaultConfig } from "./models.ts"

export interface UpscaleOptions {
	/** Absolute path to the input image. */
	input: string
	/** Absolute path to write the upscaled PNG to. */
	output: string
	/** ESRGAN model filename (with extension) from `upscalerDir`. Defaults to the first available model. */
	model?: string
	config?: Partial<DyfuzorConfig>
	onLog?: (chunk: string) => void
	signal?: AbortSignal
}

export interface UpscaleResult {
	outputPath: string
	totalSec: number | undefined
	command: string[]
	log: string
	/** Archived PNG path, if archiving is enabled. */
	archivedPath?: string
}

/** List available ESRGAN model filenames (.gguf) from `upscalerDir`. */
export async function listUpscalers(config?: Partial<DyfuzorConfig>): Promise<string[]> {
	const dir = config?.upscalerDir ?? defaultConfig.upscalerDir
	if (!dir) return []
	try {
		const entries = await readdir(dir)
		return entries.filter((f) => f.endsWith(".gguf")).sort()
	} catch {
		return []
	}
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

/**
 * Upscale an image via `sd-cli -M upscale` with the ESRGAN model from `upscalerDir`.
 * The scale factor is implicit in the model (all bundled models are 4×).
 */
export async function upscale(options: UpscaleOptions): Promise<UpscaleResult> {
	const cfg: DyfuzorConfig = { ...defaultConfig, ...options.config }

	if (!cfg.upscalerDir) throw new Error("upscalerDir is not configured — cannot upscale")

	// Resolve the model: use the requested name or fall back to the first available file.
	let modelFile = options.model
	if (!modelFile) {
		const available = await listUpscalers(options.config)
		if (!available.length) throw new Error(`no ESRGAN models found in ${cfg.upscalerDir}`)
		modelFile = available[0]!
	}
	const modelPath = join(cfg.upscalerDir, modelFile)
	if (!(await Bun.file(modelPath).exists())) {
		throw new Error(`ESRGAN model not found: ${modelPath}`)
	}
	if (!(await Bun.file(options.input).exists())) {
		throw new Error(`input image not found: ${options.input}`)
	}

	const argv: string[] = [
		cfg.binPath,
		"-M", "upscale",
		"--upscale-model", modelPath,
		"-i", options.input,
		"-o", options.output,
	]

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
		const tail = log.trimEnd().split("\n").slice(-20).join("\n")
		throw new Error(`sd-cli upscale exited with code ${exitCode}\n${tail}`)
	}

	// sd-cli logs the output path after writing it.
	const savedMatch = log.match(/save result image \d+ to '(.+?)' \(success\)/)
	const totalMatch = log.match(/upscale completed in ([\d.]+)s/)

	const result: UpscaleResult = {
		outputPath: savedMatch?.[1] ?? options.output,
		totalSec: totalMatch?.[1] !== undefined ? Number(totalMatch[1]) : undefined,
		command: argv,
		log,
	}

	if (cfg.archiveDir) {
		try {
			await mkdir(cfg.archiveDir, { recursive: true })
			const ts = new Date().toISOString().replace(/[:.]/g, "-")
			const stem = `upscale-${ts}-${crypto.randomUUID().slice(0, 8)}`
			const dest = join(cfg.archiveDir, `${stem}.png`)
			await copyFile(result.outputPath, dest)
			result.archivedPath = dest
		} catch (err) {
			console.error(`[dyfuzor] upscale archive failed: ${err instanceof Error ? err.message : String(err)}`)
		}
	}

	return result
}
