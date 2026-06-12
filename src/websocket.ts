import { unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Server, ServerWebSocket } from "bun"
import { type ClipboardOptions, startClipboardWatcher } from "./clipboard.ts"
import { type GenerateOptions, generate } from "./generate.ts"
import type { IdeogramPrompt } from "./ideogram.ts"
import { type Logger, createLogger } from "./log.ts"
import type { DyfuzorConfig } from "./models.ts"
import type { GenerateRequest, ServerMessage } from "./protocol.ts"
import { enqueue } from "./queue.ts"

export type { GenerateRequest, ServerMessage } from "./protocol.ts"

export interface ServeOptions {
	port?: number
	hostname?: string
	/** Override binary/model locations passed to every generation. */
	config?: Partial<DyfuzorConfig>
	/** Directory for transient output files (default: OS tmpdir). */
	tmpDir?: string
	/** Also watch the Wayland clipboard for `dyfuzor://…` prompts. */
	clipboard?: boolean | ClipboardOptions
	/** Silence the timestamped server logs. */
	quiet?: boolean
}

function send(ws: ServerWebSocket<undefined>, message: ServerMessage): void {
	ws.send(JSON.stringify(message))
}

/** Short, single-line summary of a prompt for logging. */
function promptSummary(prompt: string | IdeogramPrompt): string {
	if (typeof prompt === "string") {
		const t = prompt.replace(/\s+/g, " ").trim()
		return t.length > 60 ? `"${t.slice(0, 57)}…"` : `"${t}"`
	}
	const count = prompt.compositional_deconstruction.elements.length
	const hl = prompt.high_level_description?.replace(/\s+/g, " ").trim()
	const head = hl ? (hl.length > 50 ? `"${hl.slice(0, 47)}…"` : `"${hl}"`) : "(no title)"
	return `${head} +${count} element(s)`
}

function buildOptions(req: GenerateRequest, output: string, opts: ServeOptions): GenerateOptions {
	const o: GenerateOptions = { model: req.model, prompt: req.prompt, output }
	if (req.width !== undefined) o.width = req.width
	if (req.height !== undefined) o.height = req.height
	if (req.seed !== undefined) o.seed = req.seed
	if (req.steps !== undefined) o.steps = req.steps
	if (req.cfgScale !== undefined) o.cfgScale = req.cfgScale
	if (req.negativePrompt !== undefined) o.negativePrompt = req.negativePrompt
	if (req.batchCount !== undefined) o.batchCount = req.batchCount
	if (req.maxVram !== undefined) o.maxVram = req.maxVram
	if (req.streamLayers !== undefined) o.streamLayers = req.streamLayers
	if (req.diffusionFlashAttn !== undefined) o.diffusionFlashAttn = req.diffusionFlashAttn
	if (req.offloadToCpu !== undefined) o.offloadToCpu = req.offloadToCpu
	if (req.extraArgs !== undefined) o.extraArgs = req.extraArgs
	if (opts.config) o.config = opts.config
	return o
}

async function handleGenerate(
	ws: ServerWebSocket<undefined>,
	req: GenerateRequest,
	opts: ServeOptions,
	log: Logger,
	id: number,
): Promise<void> {
	const file = join(opts.tmpDir ?? tmpdir(), `dyfuzor-${crypto.randomUUID()}.png`)
	log(`#${id} ▶ generating…`)
	try {
		const genOpts = buildOptions(req, file, opts)
		if (req.verbose) genOpts.onLog = (line) => send(ws, { type: "log", line })

		const result = await generate(genOpts)
		const bytes = await Bun.file(result.outputPath).bytes()
		send(ws, {
			type: "result",
			seed: result.seed,
			samplingSec: result.samplingSec,
			totalSec: result.totalSec,
			mime: "image/png",
			size: bytes.byteLength,
		})
		ws.send(bytes)
		const kb = (bytes.byteLength / 1024).toFixed(0)
		log(
			`#${id} ✓ done — seed ${result.seed}, sampling ${result.samplingSec}s, total ${result.totalSec}s, ${kb} kB`,
		)
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		log(`#${id} ✗ error: ${message.split("\n")[0] ?? message}`)
		send(ws, { type: "error", message })
	} finally {
		// Catapult the temp file to the bin once it's on the wire.
		await unlink(file).catch(() => {})
	}
}

function parseRequest(raw: string | Buffer): GenerateRequest | { error: string } {
	let parsed: unknown
	try {
		parsed = JSON.parse(typeof raw === "string" ? raw : raw.toString())
	} catch {
		return { error: "invalid JSON" }
	}
	if (typeof parsed !== "object" || parsed === null) return { error: "expected a JSON object" }
	const req = parsed as Partial<GenerateRequest>
	if (req.type !== "generate") return { error: "expected { type: 'generate' }" }
	if (typeof req.model !== "string") return { error: "missing 'model'" }
	if (req.prompt === undefined) return { error: "missing 'prompt'" }
	return req as GenerateRequest
}

function armClipboard(options: ServeOptions, log: Logger): void {
	if (!options.clipboard) return
	const clip: ClipboardOptions =
		typeof options.clipboard === "object" ? { ...options.clipboard } : {}
	if (clip.config === undefined && options.config) clip.config = options.config
	if (clip.tmpDir === undefined && options.tmpDir !== undefined) clip.tmpDir = options.tmpDir
	if (clip.onEvent === undefined) {
		clip.onEvent = (event) => {
			if (event.type === "match") log(`clipboard ← ${promptSummary(event.prompt)}`)
			else if (event.type === "done") log(`clipboard ✓ copied image (${event.totalSec}s)`)
			else log(`clipboard ✗ ${event.message.split("\n")[0] ?? event.message}`)
		}
	}
	startClipboardWatcher(clip)
	log('clipboard watcher armed — copy "dyfuzor://your prompt" to generate')
}

/** Start the WebSocket image server. Returns the Bun `Server` (call `.stop()` to close). */
export function startServer(options: ServeOptions = {}): Server<undefined> {
	const log = createLogger("ws", options.quiet)
	let requestCounter = 0

	const server = Bun.serve({
		port: options.port ?? 8787,
		...(options.hostname !== undefined ? { hostname: options.hostname } : {}),
		fetch(req, server): Response | undefined {
			if (server.upgrade(req)) return undefined
			return new Response("dyfuzor websocket server — connect and send a JSON generate request", {
				status: 426,
			})
		},
		websocket: {
			open() {
				log("client connected")
			},
			close() {
				log("client disconnected")
			},
			message(ws, raw) {
				const parsed = parseRequest(raw)
				if ("error" in parsed) {
					log(`✗ bad request: ${parsed.error}`)
					send(ws, { type: "error", message: parsed.error })
					return
				}
				const id = ++requestCounter
				const size = `${parsed.width ?? "auto"}×${parsed.height ?? "auto"}`
				log(
					`#${id} ← generate model=${parsed.model} ${size} prompt=${promptSummary(parsed.prompt)}`,
				)
				void enqueue(() => handleGenerate(ws, parsed, options, log, id))
			},
		},
	})

	log(`listening on ws://localhost:${server.port}`)
	armClipboard(options, log)
	return server
}

if (import.meta.main) {
	const port = Number(process.env["DYFUZOR_PORT"] ?? 8787)
	const clipboard = process.env["DYFUZOR_CLIPBOARD"] !== "0"
	startServer({ port, clipboard })
}
