import { unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ArkErrors } from "arktype"
import type { Server, ServerWebSocket } from "bun"
import { type GenerateOptions, generate } from "../ai/generate.ts"
import { type UpscaleOptions, upscale } from "../ai/upscale.ts"
import type { IdeogramPrompt } from "../ai/ideogram.ts"
import type { LlamaModelId } from "../ai/llama-models.ts"
import { buildCatalog } from "../ai/catalog.ts"
import { type CompleteOptions, complete, extractJson } from "../ai/llama.ts"
import { magicPrompt } from "../ai/magic.ts"
import { deleteLora, ensurePreview, importFromCivitai, listLoras } from "../ai/lora.ts"
import { expandByName, listGenerators } from "../ai/promptgen.ts"
import type { DyfuzorConfig } from "../ai/models.ts"
import { type ModelId, modelIds } from "../ai/types.ts"
import {
	ClientRequest,
	type CompleteRequest,
	type GenerateRequest,
	type ServerMessage,
	type UpscaleRequest,
} from "../schema/websocket.ts"
import { BrowserAgentHub } from "./browser-agent.ts"
import { type ReproCommand, formatCommand } from "./command.ts"
import { type Runner, apiError, handleChatCompletion, listModels } from "./openai.ts"
import { type Logger, createLogger } from "./log.ts"
import {
	type MatrixBotHandle,
	type MatrixOptions,
	hasMatrixCreds,
	startMatrixBot,
} from "./matrix.ts"
import { enqueue } from "./queue.ts"

export type { GenerateRequest, ServerMessage } from "../schema/websocket.ts"

/** Built web panel (Vite single-page app) served on `/` alongside the WS endpoint. */
const WEB_DIST = join(import.meta.dir, "../../web/dist")

/** Open CORS so a browser app on any origin can fetch the public capability catalog. */
const CORS_HEADERS = {
	"access-control-allow-origin": "*",
	"access-control-allow-methods": "GET, OPTIONS",
	"access-control-allow-headers": "content-type",
} as const

/** Per-connection data: a normal protocol client, or the Tampermonkey browser agent. */
type WsData = { kind: "client" } | { kind: "agent" }

export interface ServeOptions {
	port?: number
	hostname?: string
	/** Override binary/model locations passed to every generation. */
	config?: Partial<DyfuzorConfig>
	/** Directory for transient output files (default: OS tmpdir). */
	tmpDir?: string
	/** Also run the Matrix bot (`!dyfuzor …` → image). Needs credentials (see `matrix.ts`). */
	matrix?: boolean | MatrixOptions
	/** Silence the timestamped server logs. */
	quiet?: boolean
	/** `-vv`: additionally log every full incoming request (base64 image data redacted). */
	verbose?: boolean
	/** Override the llama context size (`-c`) for every completion. Env: `DYFUZOR_LLAMA_CTX`. */
	llamaCtx?: number
}

/** Redact ONLY base64 image data URLs (can be MBs) — everything else (prompts, schemas) stays full. */
function redact(value: unknown): unknown {
	if (typeof value === "string") {
		return /^data:[^;]*;base64,/i.test(value)
			? `${value.slice(0, 40)}…(${value.length} chars)`
			: value
	}
	if (Array.isArray(value)) return value.map(redact)
	if (value && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v)]))
	}
	return value
}

function send(ws: ServerWebSocket<WsData>, message: ServerMessage): void {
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

const randomSeed = (): number => Math.floor(Math.random() * 0x7fffffff)

function buildOptions(req: GenerateRequest, output: string, opts: ServeOptions): GenerateOptions {
	const o: GenerateOptions = { model: req.model, prompt: req.prompt, output }
	if (req.width !== undefined) o.width = req.width
	if (req.height !== undefined) o.height = req.height
	if (req.seed !== undefined) o.seed = req.seed
	if (req.steps !== undefined) o.steps = req.steps
	if (req.cfgScale !== undefined) o.cfgScale = req.cfgScale
	if (req.guidance !== undefined) o.guidance = req.guidance
	if (req.strength !== undefined) o.strength = req.strength
	if (req.negativePrompt !== undefined) o.negativePrompt = req.negativePrompt
	if (req.batchCount !== undefined) o.batchCount = req.batchCount
	if (req.loras !== undefined) o.loras = req.loras
	if (req.maxVram !== undefined) o.maxVram = req.maxVram
	if (req.streamLayers !== undefined) o.streamLayers = req.streamLayers
	if (req.diffusionFlashAttn !== undefined) o.diffusionFlashAttn = req.diffusionFlashAttn
	if (req.offloadToCpu !== undefined) o.offloadToCpu = req.offloadToCpu
	if (req.extraArgs !== undefined) o.extraArgs = req.extraArgs
	if (opts.config) o.config = opts.config
	return o
}

async function handleGenerate(
	ws: ServerWebSocket<WsData>,
	req: GenerateRequest,
	opts: ServeOptions,
	log: Logger,
	id: number,
	signal: AbortSignal,
): Promise<void> {
	const file = join(opts.tmpDir ?? tmpdir(), `dyfuzor-${crypto.randomUUID()}.png`)
	const tmp = opts.tmpDir ?? tmpdir()
	// Decoded-input temp files to clean up — populated inside the try so a decode error still unlinks.
	const tmpImages: string[] = []
	log(`#${id} ▶ generating…`)
	try {
		// Edit inputs may arrive as base64 data URLs (browser) — decode them to temp files.
		const refs = await materializeImages(req.refImages, tmp)
		const init = await materializeImages(req.initImage, tmp)
		const mask = await materializeImages(req.maskImage, tmp)
		tmpImages.push(...refs.temp, ...init.temp, ...mask.temp)
		const genOpts = buildOptions(req, file, opts)
		genOpts.signal = signal
		if (refs.paths.length) genOpts.refImages = refs.paths
		if (init.paths[0]) genOpts.initImage = init.paths[0]
		if (mask.paths[0]) genOpts.maskImage = mask.paths[0]
		if (req.verbose) genOpts.onLog = (line) => send(ws, { type: "log", line })

		// When a generator is selected, expand it with the (resolved) seed and use that as the prompt —
		// the SAME seed drives both the prompt roll and the image, so a seed reproduces both.
		let usedPrompt: string | IdeogramPrompt = req.prompt
		if (req.generator) {
			// The grammar expands to a plain string, which `generate()` accepts for every model —
			// json/Ideogram models take it as a free-text prompt instead of a structured object.
			const seed = req.seed ?? randomSeed()
			const expanded = await expandByName(req.generator, seed)
			genOpts.prompt = expanded
			genOpts.seed = seed
			usedPrompt = expanded
		}

		const result = await generate(genOpts)
		const bytes = await Bun.file(result.outputPath).bytes()
		let command: string | undefined
		if (
			typeof usedPrompt === "string" &&
			result.seed !== undefined &&
			req.refImages === undefined &&
			req.initImage === undefined &&
			req.maskImage === undefined
		) {
			const repro: ReproCommand = { model: req.model, prompt: usedPrompt, seed: result.seed }
			if (req.width !== undefined) repro.width = req.width
			if (req.height !== undefined) repro.height = req.height
			if (req.steps !== undefined) repro.steps = req.steps
			if (req.cfgScale !== undefined) repro.cfgScale = req.cfgScale
			if (req.guidance !== undefined) repro.guidance = req.guidance
			if (req.negativePrompt !== undefined) repro.negativePrompt = req.negativePrompt
			if (req.loras !== undefined && req.loras.length) repro.loras = req.loras
			command = formatCommand(repro)
		}
		send(ws, {
			type: "result",
			seed: result.seed,
			samplingSec: result.samplingSec,
			totalSec: result.totalSec,
			mime: "image/png",
			size: bytes.byteLength,
			...(command !== undefined ? { command } : {}),
			...(req.generator && typeof usedPrompt === "string" ? { prompt: usedPrompt } : {}),
		})
		ws.send(bytes)
		const kb = (bytes.byteLength / 1024).toFixed(0)
		log(
			`#${id} ✓ done — seed ${result.seed}, sampling ${result.samplingSec}s, total ${result.totalSec}s, ${kb} kB`,
		)
	} catch (err) {
		if (signal.aborted) {
			log(`#${id} ⊘ aborted`)
			try {
				send(ws, { type: "error", message: "aborted" })
			} catch {}
		} else {
			const message = err instanceof Error ? err.message : String(err)
			log(`#${id} ✗ error: ${message.split("\n")[0] ?? message}`)
			send(ws, { type: "error", message })
		}
	} finally {
		// Catapult the temp output + any decoded input images to the bin.
		for (const f of [file, ...tmpImages]) await unlink(f).catch(() => {})
	}
}

async function handleUpscale(
	ws: ServerWebSocket<WsData>,
	req: UpscaleRequest,
	opts: ServeOptions,
	log: Logger,
	id: number,
	signal: AbortSignal,
): Promise<void> {
	const file = join(opts.tmpDir ?? tmpdir(), `dyfuzor-upscale-${crypto.randomUUID()}.png`)
	const tmp = opts.tmpDir ?? tmpdir()
	const tmpImages: string[] = []
	log(`#${id} ▶ upscaling…`)
	try {
		const { paths, temp } = await materializeImages(req.image, tmp)
		tmpImages.push(...temp)
		const input = paths[0]
		if (!input) throw new Error("upscale: no input image provided")
		const upscaleOpts: UpscaleOptions = { input, output: file, signal }
		if (opts.config) upscaleOpts.config = opts.config
		if (req.model) upscaleOpts.model = req.model
		if (req.verbose) upscaleOpts.onLog = (line) => send(ws, { type: "log", line })
		const result = await upscale(upscaleOpts)
		const bytes = await Bun.file(result.outputPath).bytes()
		send(ws, {
			type: "result",
			totalSec: result.totalSec,
			mime: "image/png",
			size: bytes.byteLength,
		})
		ws.send(bytes)
		const kb = (bytes.byteLength / 1024).toFixed(0)
		log(`#${id} ✓ upscale done — total ${result.totalSec}s, ${kb} kB`)
	} catch (err) {
		if (signal.aborted) {
			log(`#${id} ⊘ aborted`)
			try {
				send(ws, { type: "error", message: "aborted" })
			} catch {}
		} else {
			const message = err instanceof Error ? err.message : String(err)
			log(`#${id} ✗ error: ${message.split("\n")[0] ?? message}`)
			send(ws, { type: "error", message })
		}
	} finally {
		for (const f of [file, ...tmpImages]) await unlink(f).catch(() => {})
	}
}

const DATA_URL_RE = /^data:(image\/[a-z0-9.+-]+)?;base64,(.*)$/is
const MIME_EXT: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/jpg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif",
}

/**
 * Turn the request's `image` field into server-side file paths. A `data:image/…;base64,…`
 * URL (what a browser produces) is decoded to a temp file; any other string is treated as an
 * existing path. Returns the paths plus the temp files to delete afterwards.
 */
async function materializeImages(
	image: string | string[] | undefined,
	tmpDir: string,
): Promise<{ paths: string[]; temp: string[] }> {
	if (image === undefined) return { paths: [], temp: [] }
	const list = Array.isArray(image) ? image : [image]
	const paths: string[] = []
	const temp: string[] = []
	for (const item of list) {
		const m = DATA_URL_RE.exec(item)
		if (m) {
			const ext = MIME_EXT[m[1] ?? ""] ?? "png"
			const file = join(tmpDir, `dyfuzor-img-${crypto.randomUUID()}.${ext}`)
			await writeFile(file, Buffer.from(m[2] ?? "", "base64"))
			paths.push(file)
			temp.push(file)
		} else {
			paths.push(item)
		}
	}
	return { paths, temp }
}

async function handleComplete(
	ws: ServerWebSocket<WsData>,
	req: CompleteRequest,
	opts: ServeOptions,
	log: Logger,
	id: number,
	signal: AbortSignal,
	hub: BrowserAgentHub,
): Promise<void> {
	log(`#${id} ▶ completing…`)
	const { paths, temp } = await materializeImages(req.image, opts.tmpDir ?? tmpdir())
	try {
		// `browser` is proxied to a connected Tampermonkey agent instead of a local llama model.
		if (req.model === "browser") {
			const text = await hub.complete(req.prompt, req.schema, signal)
			const json = req.schema !== undefined ? extractJson(text) : undefined
			send(ws, { type: "completion", text, json: json ?? null, tokens: undefined })
			log(`#${id} ✓ completion (browser) — ${text.length} chars`)
			return
		}
		const o: CompleteOptions = { model: req.model, prompt: req.prompt, signal }
		if (req.schema !== undefined) o.schema = req.schema
		if (req.grammar !== undefined) o.grammar = req.grammar
		if (paths.length) o.image = paths
		if (req.system !== undefined) o.system = req.system
		if (req.maxTokens !== undefined) o.maxTokens = req.maxTokens
		if (req.temperature !== undefined) o.temperature = req.temperature
		if (req.seed !== undefined) o.seed = req.seed
		if (opts.config) o.config = opts.config
		if (req.verbose) o.onLog = (line) => send(ws, { type: "log", line })

		const result = await complete(o)
		send(ws, {
			type: "completion",
			text: result.text,
			json: result.json ?? null,
			tokens: result.tokens,
		})
		log(`#${id} ✓ completion — ${result.tokens ?? "?"} tokens, ${result.text.length} chars`)
	} catch (err) {
		if (signal.aborted) {
			log(`#${id} ⊘ aborted`)
			try {
				send(ws, { type: "error", message: "aborted" })
			} catch {}
		} else {
			const message = err instanceof Error ? err.message : String(err)
			log(`#${id} ✗ error: ${message.split("\n")[0] ?? message}`)
			send(ws, { type: "error", message })
		}
	} finally {
		for (const f of temp) await unlink(f).catch(() => {})
	}
}

/** Run a completion (browser agent or local llama) — shared by the OpenAI HTTP endpoint. */
async function runComplete(
	a: Parameters<Runner>[0],
	hub: BrowserAgentHub,
	opts: ServeOptions,
): Promise<{ text: string; json: unknown; tokens: number | undefined }> {
	if (a.model === "browser") {
		const text = await hub.complete(a.prompt, a.schema, a.signal)
		return { text, json: a.schema ? extractJson(text) : undefined, tokens: undefined }
	}
	const co: CompleteOptions = { model: a.model as LlamaModelId, prompt: a.prompt, signal: a.signal }
	if (a.schema) co.schema = a.schema
	if (a.onToken) co.onToken = a.onToken
	if (a.system) co.system = a.system
	if (a.temperature !== undefined) co.temperature = a.temperature
	if (a.maxTokens !== undefined) co.maxTokens = a.maxTokens
	if (a.seed !== undefined) co.seed = a.seed
	if (opts.llamaCtx !== undefined) co.ctxSize = opts.llamaCtx
	if (opts.config) co.config = opts.config
	const r = await complete(co) // throws on an unknown model id → surfaced as an API error
	return { text: r.text, json: r.json, tokens: r.tokens }
}

function isModelId(value: unknown): value is ModelId {
	return typeof value === "string" && (modelIds as readonly string[]).includes(value)
}

/** `POST /send-to-chat {text?, image?, roomId?}` — push a message into the Matrix bot's rooms. */
async function handleSendToChat(
	req: Request,
	bot: MatrixBotHandle | null,
	log: Logger,
): Promise<Response> {
	if (!bot) return apiError("matrix bot is not running (no credentials?)", 503, "unavailable")
	let body: { text?: unknown; image?: unknown; roomId?: unknown }
	try {
		body = (await req.json()) as typeof body
	} catch {
		return apiError("invalid JSON body")
	}
	const text = typeof body.text === "string" ? body.text : undefined
	const image = typeof body.image === "string" ? body.image : undefined
	const roomId = typeof body.roomId === "string" ? body.roomId : undefined
	if (!text && !image) return apiError("provide 'text' and/or 'image'")
	try {
		const rooms = await bot.sendToChat(text, image, roomId)
		log(`chat ✉ sent to ${rooms} room(s)`)
		return Response.json({ ok: true, rooms })
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		log(`chat ✗ ${message.split("\n")[0] ?? message}`)
		return apiError(message, 502, "upstream_error")
	}
}

/**
 * `GET /loras?model=<id>` lists a model's LoRAs; `DELETE /loras?model=<id>&name=<lora>` removes one;
 * `POST /loras/import {model, air}` imports one from Civitai.
 */
async function handleLoras(
	req: Request,
	path: string,
	opts: ServeOptions,
	log: Logger,
): Promise<Response> {
	const cfg = opts.config
	if (path === "/loras") {
		const params = new URL(req.url).searchParams
		const model = params.get("model")
		if (!isModelId(model)) return apiError(`unknown or missing model "${model}"`)
		if (req.method === "GET") return Response.json({ model, loras: await listLoras(model, cfg) })
		if (req.method === "DELETE") {
			const name = params.get("name")
			if (!name) return apiError("missing 'name'")
			try {
				const res = await deleteLora(model, name, cfg)
				log(`lora ${res.deleted ? "🗑 deleted" : "✗ not found"} ${model}/${name}`)
				return Response.json({ ok: res.deleted, ...res })
			} catch (err) {
				return apiError(err instanceof Error ? err.message : String(err))
			}
		}
		return apiError(`use GET or DELETE for /loras (got ${req.method})`, 405)
	}
	// /loras/import
	if (req.method !== "POST") return apiError(`use POST for /loras/import (got ${req.method})`, 405)
	let body: { model?: unknown; air?: unknown; token?: unknown }
	try {
		body = (await req.json()) as typeof body
	} catch {
		return apiError("invalid JSON body")
	}
	if (!isModelId(body.model)) return apiError(`unknown or missing model "${String(body.model)}"`)
	if (typeof body.air !== "string" || !body.air.trim())
		return apiError("missing 'air' (Civitai URL, AIR, or model@version)")
	const model = body.model
	const air = body.air.trim()
	// Token precedence: request body → server env (CIVITAI_TOKEN). Needed for gated downloads.
	const token = typeof body.token === "string" && body.token.trim() ? body.token.trim() : undefined
	log(`lora import → ${model} ← ${air}`)
	try {
		const result = await importFromCivitai(air, model, {
			...(cfg ? { config: cfg } : {}),
			...(token ? { token } : {}),
			now: new Date().toISOString(),
			onLog: (m) => log(`lora: ${m}`),
		})
		log(`lora ✓ ${result.entry.name}${result.compatible ? "" : ` ⚠ ${result.compatNote}`}`)
		return Response.json(result)
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		log(`lora ✗ ${message.split("\n")[0] ?? message}`)
		return apiError(message, 502, "upstream_error")
	}
}

function parseRequest(raw: string | Buffer): ClientRequest | { error: string } {
	let parsed: unknown
	try {
		parsed = JSON.parse(typeof raw === "string" ? raw : raw.toString())
	} catch {
		return { error: "invalid JSON" }
	}
	// The arktype protocol schema IS the validator (single source of truth, src/schema/websocket.ts).
	const out = ClientRequest(parsed)
	if (out instanceof ArkErrors) return { error: out.summary }
	return out
}

function armMatrix(
	options: ServeOptions,
	log: Logger,
	onReady: (handle: MatrixBotHandle) => void,
): void {
	if (!options.matrix) return
	const bot: MatrixOptions = typeof options.matrix === "object" ? { ...options.matrix } : {}
	if (bot.config === undefined && options.config) bot.config = options.config
	if (bot.tmpDir === undefined && options.tmpDir !== undefined) bot.tmpDir = options.tmpDir
	if (!hasMatrixCreds(bot)) {
		log("matrix: no credentials found — bot not started (see matrix-credentials.json)")
		return
	}
	if (bot.onEvent === undefined) {
		bot.onEvent = (e) => {
			if (e.type === "ready") log(`matrix ready as ${e.userId} — listening for "!dyfuzor …"`)
			else if (e.type === "match") log(`matrix ${e.roomId} ← "${e.prompt}"`)
			else if (e.type === "done") log(`matrix ${e.roomId} ✓ image posted (${e.totalSec}s)`)
			else log(`matrix ${e.roomId} ✗ ${e.message.split("\n")[0]}`)
		}
	}
	startMatrixBot(bot)
		.then(onReady)
		.catch((err) =>
			log(`matrix ✗ ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`),
		)
}

/** Start the WebSocket image server. Returns the Bun `Server` (call `.stop()` to close). */
export function startServer(options: ServeOptions = {}): Server<WsData> {
	const log = createLogger("ws", options.quiet)
	const startedAt = Date.now()
	let requestCounter = 0
	// In-flight jobs per connection (a client can have several — e.g. a queued generate plus an
	// out-of-queue `browser` complete). Aborting a controller kills its child process (sd-cli/llama).
	const inflight = new Map<ServerWebSocket<WsData>, Set<AbortController>>()
	// Bridges the `browser` complete-model to a Tampermonkey agent on `/tm-agent`.
	const hub = new BrowserAgentHub(log)
	// Set once the Matrix bot finishes login/sync; powers `POST /send-to-chat`.
	let matrixBot: MatrixBotHandle | null = null

	const server = Bun.serve<WsData>({
		port: options.port ?? 8787,
		...(options.hostname !== undefined ? { hostname: options.hostname } : {}),
		async fetch(req, server): Promise<Response | undefined> {
			// Normalise the path so routing tolerates a trailing slash and a missing `/v1` prefix
			// (clients differ on whether the base URL already includes `/v1`).
			const rawPath = new URL(req.url).pathname
			const path = rawPath !== "/" ? rawPath.replace(/\/+$/, "") : rawPath
			// The Tampermonkey browser agent connects here; everything else is a protocol client.
			if (path === "/tm-agent") {
				if (server.upgrade(req, { data: { kind: "agent" } })) return undefined
				return new Response("expected a websocket", { status: 426 })
			}
			// OpenAI-compatible HTTP API. Accept with or without the `/v1` prefix.
			const isChat = path === "/v1/chat/completions" || path === "/chat/completions"
			const isModels = path === "/v1/models" || path === "/models"
			if (isChat || isModels) {
				log(`http ${req.method} ${rawPath}`)
				if (isChat) {
					if (req.method !== "POST")
						return apiError(`use POST for ${path} (got ${req.method})`, 405)
					return handleChatCompletion(req, (a) => runComplete(a, hub, options), log)
				}
				if (req.method !== "GET") return apiError(`use GET for ${path} (got ${req.method})`, 405)
				return listModels()
			}
			// Any other `/v1/*` path is an API miss — answer JSON, never the HTML panel.
			if (path.startsWith("/v1/")) {
				log(`http ${req.method} ${rawPath} → 404 (no such API route)`)
				return apiError(`no such route: ${path}`, 404, "not_found")
			}
			// Liveness probe — cheap way to confirm the server is up (used by the daily script/timer).
			if (path === "/health") {
				return Response.json({
					ok: true,
					uptimeSec: Math.round((Date.now() - startedAt) / 1000),
					matrixBot: matrixBot !== null,
					browserAgent: hub.connected(),
				})
			}
			// Capability catalog: task → models + installed LoRAs (a client builds selectors from this).
			if (path === "/catalog") {
				if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS })
				if (req.method !== "GET") return apiError(`use GET for /catalog (got ${req.method})`, 405)
				log(`http ${req.method} ${rawPath}`)
				return Response.json(await buildCatalog(options.config), { headers: CORS_HEADERS })
			}
			// `GET /generators` lists generator names; `GET /generators?name=X&seed=N` previews the
			// prompt that name+seed expands to (same code the real generation uses → exact preview).
			if (path === "/generators") {
				if (req.method !== "GET") return apiError(`use GET for /generators (got ${req.method})`, 405)
				const params = new URL(req.url).searchParams
				const name = params.get("name")
				if (name === null) {
					log(`http ${req.method} ${rawPath}`)
					return Response.json({ generators: await listGenerators() })
				}
				const seedRaw = params.get("seed")
				const seed = seedRaw !== null && seedRaw.trim() !== "" ? Number(seedRaw) : Number.NaN
				if (!Number.isFinite(seed)) return apiError("need a numeric 'seed' to expand a generator")
				try {
					return Response.json({ prompt: await expandByName(name, Math.floor(seed)) })
				} catch (err) {
					return apiError(err instanceof Error ? err.message : String(err))
				}
			}
			// `POST /magic { model, idea }` — expand a short idea into a full, model-tuned prompt via the
			// LLM "magic prompt" guide. Runs on the GPU queue (it's a llama job). Returns `{ prompt }`.
			if (path === "/magic") {
				if (req.method !== "POST") return apiError(`use POST for /magic (got ${req.method})`, 405)
				log(`http ${req.method} ${rawPath}`)
				let body: { model?: unknown; idea?: unknown }
				try {
					body = (await req.json()) as typeof body
				} catch {
					return apiError("invalid JSON body")
				}
				if (!isModelId(body.model)) return apiError(`unknown or missing model "${String(body.model)}"`)
				if (typeof body.idea !== "string" || !body.idea.trim()) return apiError("missing 'idea'")
				const model = body.model
				const idea = body.idea.trim()
				try {
					const result = await enqueue(() => magicPrompt(model, idea))
					const prompt = typeof result === "string" ? result : JSON.stringify(result, null, 2)
					return Response.json({ prompt })
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err)
					log(`magic ✗ ${message.split("\n")[0] ?? message}`)
					return apiError(message, 502, "upstream_error")
				}
			}
			// Push a message (and/or image) into the Matrix bot's rooms.
			if (path === "/send-to-chat") {
				if (req.method !== "POST") return apiError(`use POST for /send-to-chat`, 405)
				log(`http ${req.method} ${rawPath}`)
				return handleSendToChat(req, matrixBot, log)
			}
			// Local LoRA preview image (downloaded + cached from Civitai on first request).
			if (path === "/loras/preview") {
				if (req.method !== "GET") return apiError(`use GET for /loras/preview`, 405)
				const params = new URL(req.url).searchParams
				const model = params.get("model")
				const name = params.get("name")
				if (!isModelId(model) || !name) return apiError("need model and name")
				const preview = await ensurePreview(model, name, options.config)
				if (!preview) return new Response("no preview", { status: 404 })
				return new Response(Bun.file(preview.path), {
					headers: { "content-type": preview.mime, "cache-control": "max-age=86400" },
				})
			}
			// LoRA management: list a model's LoRAs, or import one from Civitai.
			if (path === "/loras" || path === "/loras/import") {
				log(`http ${req.method} ${rawPath}`)
				return handleLoras(req, path, options, log)
			}
			if (server.upgrade(req, { data: { kind: "client" } })) return undefined
			// Otherwise serve the built web panel (single-page app) from `web/dist`.
			if (path.includes("..")) return new Response("forbidden", { status: 403 })
			const asset = Bun.file(join(WEB_DIST, path === "/" ? "index.html" : path))
			if (await asset.exists()) return new Response(asset)
			const index = Bun.file(join(WEB_DIST, "index.html"))
			if (await index.exists()) return new Response(index) // SPA fallback
			return new Response("dyfuzor: run `bun run web:build` to build the web panel", {
				status: 404,
			})
		},
		websocket: {
			// Browser clients send images inline as base64 data URLs — allow a generous frame.
			maxPayloadLength: 64 * 1024 * 1024,
			open(ws) {
				if (ws.data.kind === "agent") return // the hub registers it on its `hello`
				log("client connected")
			},
			close(ws) {
				if (ws.data.kind === "agent") {
					hub.onClose(ws)
					return
				}
				log("client disconnected")
				// Client gone (closed tab / changed their mind) → kill all of its in-flight jobs.
				for (const ac of inflight.get(ws) ?? []) {
					if (!ac.signal.aborted) ac.abort()
				}
				inflight.delete(ws)
			},
			message(ws, raw) {
				if (ws.data.kind === "agent") {
					hub.onMessage(ws, raw)
					return
				}
				const parsed = parseRequest(raw)
				if ("error" in parsed) {
					log(`✗ bad request: ${parsed.error}`)
					send(ws, { type: "error", message: parsed.error })
					return
				}
				if (parsed.type === "abort") {
					// Explicit "stop everything" — cancel every in-flight + queued job.
					let n = 0
					for (const set of inflight.values()) {
						for (const ac of set) {
							if (!ac.signal.aborted) {
								ac.abort()
								n++
							}
						}
					}
					inflight.clear()
					log(`⊘ abort — cancelled ${n} job(s)`)
					return
				}
				const id = ++requestCounter
				if (options.verbose)
					log(`#${id} ⋮ raw request:\n${JSON.stringify(redact(parsed), null, 2)}`)
				// Track an AbortController for this job so a disconnect (`close`) can cancel it.
				const ac = new AbortController()
				let set = inflight.get(ws)
				if (!set) {
					set = new Set()
					inflight.set(ws, set)
				}
				set.add(ac)
				const clear = () => {
					const s = inflight.get(ws)
					if (s) {
						s.delete(ac)
						if (s.size === 0) inflight.delete(ws)
					}
				}
				if (parsed.type === "complete") {
					const kind = (parsed.schema ?? parsed.grammar) ? " (structured)" : ""
					log(
						`#${id} ← complete model=${parsed.model}${kind} prompt=${promptSummary(parsed.prompt)}`,
					)
					const job = () => handleComplete(ws, parsed, options, log, id, ac.signal, hub)
					// `browser` isn't a GPU job — run it outside the GPU queue (can overlap generations).
					if (parsed.model === "browser") void job().finally(clear)
					else void enqueue(job).finally(clear)
					return
				}
				if (parsed.type === "upscale") {
					log(`#${id} ← upscale model=${parsed.model ?? "default"}`)
					void enqueue(() => handleUpscale(ws, parsed, options, log, id, ac.signal)).finally(clear)
					return
				}
				const size = `${parsed.width ?? "auto"}×${parsed.height ?? "auto"}`
				log(
					`#${id} ← generate model=${parsed.model} ${size} prompt=${promptSummary(parsed.prompt)}`,
				)
				void enqueue(() => handleGenerate(ws, parsed, options, log, id, ac.signal)).finally(clear)
			},
		},
	})

	log(`listening on ws://localhost:${server.port}`)
	armMatrix(options, log, (handle) => {
		matrixBot = handle
	})
	return server
}

if (import.meta.main) {
	const port = Number(process.env["DYFUZOR_PORT"] ?? 8787)
	const matrix = process.env["DYFUZOR_MATRIX"] !== "0"
	// `-vv` (or DYFUZOR_VERBOSE=1) also dumps full incoming requests.
	const verbose = process.argv.includes("-vv") || process.env["DYFUZOR_VERBOSE"] === "1"
	// Override the llama context for every completion, e.g. `DYFUZOR_LLAMA_CTX=16384 bun run serve`.
	const ctxEnv = Number(process.env["DYFUZOR_LLAMA_CTX"])
	const opts: ServeOptions = { port, matrix, verbose }
	if (Number.isFinite(ctxEnv) && ctxEnv > 0) opts.llamaCtx = ctxEnv
	startServer(opts)
}
