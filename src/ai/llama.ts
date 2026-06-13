import {
	type LlamaConfig,
	llamaDefaultConfig,
	type LlamaModelId,
	llamaModels,
} from "./llama-models.ts"

export interface CompleteOptions {
	model: LlamaModelId
	/** The user prompt. */
	prompt: string
	/**
	 * JSON schema to constrain the output (passed to `llama-completion -j`). When set, the raw
	 * JSON output is parsed into `result.json`. Accepts a schema object or a pre-serialized string.
	 */
	schema?: Record<string, unknown> | string
	/** Raw GBNF grammar (alternative to `schema`). */
	grammar?: string
	/**
	 * Image file path(s) for a vision model (e.g. `qwen3-vl-8b`) — routes through
	 * `llama-mtmd-cli` with the model's `--mmproj`. Only valid for models that declare an mmproj.
	 */
	image?: string | string[]
	/** Optional system prompt (`-sys`). */
	system?: string
	/** Token budget (`-n`); overrides the model default. */
	maxTokens?: number
	/** Context size (`-c`); overrides the model default. Raise it for long agent prompts. */
	ctxSize?: number
	/** Sampling temperature; overrides the model default. */
	temperature?: number
	/** Omit for a random seed. */
	seed?: number
	/** Layers on GPU (`-ngl`); overrides the model default. */
	gpuLayers?: number
	/** Extra raw flags appended verbatim. */
	extraArgs?: string[]
	config?: Partial<LlamaConfig>
	/** Receives raw log chunks as the process runs. */
	onLog?: (chunk: string) => void
	/** Receives generated-text chunks (stdout only) as they stream — for SSE. */
	onToken?: (chunk: string) => void
	/** Abort the run (kills the child process). */
	signal?: AbortSignal
}

export interface CompleteResult {
	/** The raw generated text (trailers stripped). */
	text: string
	/** Parsed JSON, when a `schema`/`grammar` was given and the output parsed. */
	json: unknown | undefined
	model: LlamaModelId
	/** Generated token count, parsed from the perf log. */
	tokens: number | undefined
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

/**
 * Strip llama.cpp's terminal markers (`[end of text]`, the `> EOF by user` trailer) and any
 * reasoning block — these are one-shot calls, so we only want the answer.
 * - Qwen3 models emit an empty `<think></think>` by default; this drops it.
 * - Gemma-4 (heretic) emits a thought channel `<|channel>thought … <channel|>answer`; keep only
 *   what follows the closing `<channel|>` marker.
 */
function cleanOutput(stdout: string): string {
	let s = stdout
		.replace(/\n>\s*EOF by user[\s\S]*$/i, "")
		.replace(/\s*\[end of text\]\s*$/i, "")
		.replace(/<think>[\s\S]*?<\/think>/gi, "")
		.replace(/<\|channel>[\s\S]*?<channel\|>/gi, "")
	// A reasoning block left unclosed (generation hit the token budget mid-thought) — drop it
	// rather than leak the raw control markers into the answer.
	const open = s.search(/<think>|<\|channel>/i)
	if (open !== -1) s = s.slice(0, open)
	return s.trim()
}

/** Extract the first balanced JSON value ({…} or […]) from `text`, or undefined. */
export function extractJson(text: string): unknown | undefined {
	const start = text.search(/[[{]/)
	if (start === -1) return undefined
	const open = text[start]
	const close = open === "{" ? "}" : "]"
	let depth = 0
	let inStr = false
	let escaped = false
	for (let i = start; i < text.length; i++) {
		const ch = text[i]
		if (inStr) {
			if (escaped) escaped = false
			else if (ch === "\\") escaped = true
			else if (ch === '"') inStr = false
			continue
		}
		if (ch === '"') inStr = true
		else if (ch === open) depth++
		else if (ch === close) {
			depth--
			if (depth === 0) {
				try {
					return JSON.parse(text.slice(start, i + 1))
				} catch {
					return undefined
				}
			}
		}
	}
	return undefined
}

/**
 * Run a (optionally schema-constrained) completion by driving llama.cpp.
 * Mirrors `generate()` for sd.cpp: builds the argv, spawns the binary, streams logs, and
 * returns the text plus the parsed JSON when a `schema`/`grammar` was supplied.
 *
 * Text-only models go through `llama-completion`. Vision models (those declaring an `mmproj`,
 * e.g. `qwen3-vl-8b`) go through `llama-mtmd-cli` with `--mmproj`, and accept `image` file(s).
 */
export async function complete(options: CompleteOptions): Promise<CompleteResult> {
	const cfg: LlamaConfig = { ...llamaDefaultConfig, ...options.config }
	const def = llamaModels[options.model]
	if (!def) throw new Error(`Unknown llama model "${options.model}"`)

	const images =
		options.image === undefined
			? []
			: Array.isArray(options.image)
				? options.image
				: [options.image]
	const isVision = def.mmproj !== undefined
	if (images.length && !isVision) {
		throw new Error(`Model "${options.model}" has no vision projector — pick a VL model for images`)
	}
	const bin = isVision ? cfg.mtmdBinPath : cfg.binPath

	const modelFile = def.resolveFile(cfg)
	const required = [modelFile, bin, ...images]
	if (def.mmproj) required.push(def.mmproj(cfg))
	for (const path of required) {
		if (!(await Bun.file(path).exists())) throw new Error(`Missing required file: ${path}`)
	}

	const d = def.defaults
	const argv: string[] = [bin, "-m", modelFile]
	if (def.mmproj) argv.push("--mmproj", def.mmproj(cfg))
	for (const img of images) argv.push("--image", img)
	argv.push("-p", options.prompt)
	if (options.system !== undefined) argv.push("-sys", options.system)
	if (options.schema !== undefined) {
		const schemaStr =
			typeof options.schema === "string" ? options.schema : JSON.stringify(options.schema)
		argv.push("-j", schemaStr)
	} else if (options.grammar !== undefined) {
		argv.push("--grammar", options.grammar)
	}
	// `llama-completion` echoes the prompt unless suppressed; `llama-mtmd-cli` doesn't take these.
	if (!isVision) argv.push("--no-display-prompt", "-st")
	// Gemma's chat template isn't supported by the C++ parser — use the GGUF's embedded jinja one.
	if (def.needsJinja) argv.push("--jinja")
	argv.push(
		"-ngl",
		String(options.gpuLayers ?? d.gpuLayers),
		"-n",
		String(options.maxTokens ?? d.maxTokens),
		"--temp",
		String(options.temperature ?? d.temperature),
	)
	const ctxSize = options.ctxSize ?? d.ctxSize
	if (ctxSize !== undefined) argv.push("-c", String(ctxSize))
	if (d.flashAttn) argv.push("-fa", "on")
	if (d.kvQuant !== undefined) argv.push("-ctk", d.kvQuant, "-ctv", d.kvQuant)
	if (options.seed !== undefined) argv.push("--seed", String(options.seed))
	if (options.extraArgs) argv.push(...options.extraArgs)

	// Bail before spawning if already aborted (e.g. the client disconnected while queued).
	if (options.signal?.aborted) throw new Error("aborted")
	const proc = Bun.spawn({ cmd: argv, stdout: "pipe", stderr: "pipe" })
	if (options.signal) {
		options.signal.addEventListener("abort", () => proc.kill(), { once: true })
	}

	const [stderr, stdout] = await Promise.all([
		pump(proc.stderr, options.onLog),
		pump(proc.stdout, (c) => {
			options.onLog?.(c)
			options.onToken?.(c)
		}),
	])
	const log = stderr + stdout
	const exitCode = await proc.exited
	if (exitCode !== 0) {
		const oom = /out of memory|failed to allocate|cudaMalloc/i.test(log)
		const hint = oom
			? " — CUDA out of memory: lower the model's ctxSize, free the GPU, or pick a smaller model"
			: ""
		const binName = bin.split("/").pop() ?? "llama"
		throw new Error(`${binName} exited with code ${exitCode}${hint}\n${tail(log, 20)}`)
	}

	const text = cleanOutput(stdout)
	const wantsJson = options.schema !== undefined || options.grammar !== undefined
	const tokensMatch = log.match(/eval time =.*?\/\s*(\d+)\s+runs/)
	return {
		text,
		json: wantsJson ? extractJson(text) : undefined,
		model: options.model,
		tokens: tokensMatch?.[1] !== undefined ? Number(tokensMatch[1]) : undefined,
		command: argv,
		log,
	}
}

if (import.meta.main) {
	// Usage: bun run src/ai/llama.ts <model> <prompt> [schema-file|inline-schema] [image]
	// For a vision model (qwen3-vl-8b) pass an image path; use "" or "{}" to skip the schema.
	const [model, prompt, schemaArg, imageArg] = process.argv.slice(2)
	if (!model || !prompt) {
		process.stderr.write(
			"usage: bun run src/ai/llama.ts <model> <prompt> [schema-file|inline-schema] [image]\n" +
				`models: ${Object.keys(llamaModels).join(", ")}\n`,
		)
		process.exit(1)
	}
	let schema: Record<string, unknown> | string | undefined
	if (schemaArg) {
		schema = (await Bun.file(schemaArg).exists()) ? await Bun.file(schemaArg).text() : schemaArg
	}
	const opts: CompleteOptions = { model: model as LlamaModelId, prompt }
	if (schema !== undefined) opts.schema = schema
	if (imageArg) opts.image = imageArg
	const result = await complete({ ...opts, onLog: (c) => process.stderr.write(c) })
	process.stdout.write(
		`${result.json !== undefined ? JSON.stringify(result.json, null, 2) : result.text}\n`,
	)
}
