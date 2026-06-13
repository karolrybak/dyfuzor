import { existsSync, readFileSync } from "node:fs"
import { unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { MatrixEvent, Room } from "matrix-js-sdk"
import { type GenerateOptions, generate } from "../ai/generate.ts"
import { complete } from "../ai/llama.ts"
import type { LlamaModelId } from "../ai/llama-models.ts"
import { listLoras } from "../ai/lora.ts"
import { type DyfuzorConfig, models } from "../ai/models.ts"
import {
	chatText as buildChatText,
	cleanPrompt,
	fetchOnThisDay,
	imagePromptInstruction,
	isDateSpec,
	parseDate,
	pickEvent,
} from "../ai/onthisday.ts"
import { type ModelId, modelIds } from "../ai/types.ts"
import { createLogger, type Logger } from "./log.ts"
import { enqueue } from "./queue.ts"

// Models + size for the `!dyfuzor today` / date command (coder = no <think> stall; klein-9b =
// quality). Its own size, independent of the small fast-chat default, so plain `!dyfuzor <prompt>`
// stays quick while the daily image renders at full resolution (matches the daily script).
const OTD_PROMPT_MODEL = (process.env["DYFUZOR_PROMPT_MODEL"] ?? "qwen2.5-coder-7b") as LlamaModelId
const OTD_IMAGE_MODEL = (process.env["DYFUZOR_IMAGE_MODEL"] ?? "klein-9b") as ModelId
const OTD_SIZE = Number(process.env["DYFUZOR_OTD_SIZE"] ?? process.env["DYFUZOR_SIZE"] ?? 1024)

type Sdk = typeof import("matrix-js-sdk")
type MatrixClient = ReturnType<Sdk["createClient"]>
// matrix-js-sdk's `Logger` type isn't re-exported from the root — pull it from createClient's opts.
type MatrixLogger = NonNullable<Exclude<Parameters<Sdk["createClient"]>[0], string>["logger"]>

/** Silences matrix-js-sdk's very chatty internal logging (sync, rust-crypto…); keeps errors. */
const quietLogger: MatrixLogger = {
	trace: () => {},
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: (...msg: unknown[]) => console.error("[matrix]", ...msg),
	getChild: () => quietLogger,
}

/**
 * The trigger predicate: given a message body, return the prompt to generate, or
 * `null` to ignore the message. Swap this out (via `MatrixOptions.match`) to react
 * to a different command/keyword — e.g. `body.startsWith("draw ")` etc.
 */
export type MatchFn = (body: string) => string | null

const TRIGGER = "!dyfuzor"

/** Default trigger: `!dyfuzor <prompt>` → `<prompt>` (case-insensitive). */
export function matchTrigger(body: string): string | null {
	const t = body.trim()
	if (!t.toLowerCase().startsWith(TRIGGER)) return null
	const rest = t.slice(TRIGGER.length)
	// Require a boundary so "!dyfuzorX" doesn't trigger; "!dyfuzor cat" does.
	if (rest && !/^\s/.test(rest)) return null
	return rest.trim() || null
}

/**
 * A parsed `!dyfuzor` command:
 * - `!dyfuzor`                       → `listModels`
 * - `!dyfuzor@<model>`               → `listLoras` for that model
 * - `!dyfuzor@<model> <prompt>`      → `generate` (no LoRA)
 * - `!dyfuzor@<model>:<l1>,<l2> …`   → `generate` with those LoRAs
 * - `!dyfuzor <prompt>`              → `generate` on the default fast model
 */
export type BotCommand =
	| { kind: "listModels" }
	| { kind: "listLoras"; model: string }
	| { kind: "generate"; model: string | null; prompt: string; loras: string[] }
	/** `!dyfuzor today` / `!dyfuzor May 12` — a random Wikipedia "on this day" image. */
	| { kind: "onThisDay"; spec: string }

export function parseCommand(body: string): BotCommand | null {
	const t = body.trim()
	if (!t.toLowerCase().startsWith(TRIGGER)) return null
	let rest = t.slice(TRIGGER.length)
	// Boundary: the trigger must be followed by end, whitespace, or the `@model` selector.
	if (rest && !/^[\s@]/.test(rest)) return null
	rest = rest.trim()
	if (rest === "") return { kind: "listModels" }
	if (rest.startsWith("@")) {
		const after = rest.slice(1)
		const ws = after.search(/\s/)
		const spec = ws === -1 ? after : after.slice(0, ws)
		const prompt = ws === -1 ? "" : after.slice(ws).trim()
		const [modelName, loraStr] = spec.split(":")
		if (!modelName) return { kind: "listModels" }
		const loras = loraStr
			? loraStr
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean)
			: []
		if (!prompt) return { kind: "listLoras", model: modelName }
		return { kind: "generate", model: modelName, prompt, loras }
	}
	// A bare date spec ("today", "May 12") → on-this-day; anything else is a generation prompt.
	// Require parseDate to actually resolve so e.g. "robot 12" (looks date-ish, isn't) still generates.
	if (isDateSpec(rest) && parseDate(rest, new Date())) return { kind: "onThisDay", spec: rest }
	return { kind: "generate", model: null, prompt: rest, loras: [] }
}

/** Image models that can do text-to-image (what `!dyfuzor` lists). */
function generateModels(): ModelId[] {
	return (modelIds as readonly ModelId[]).filter((id) => models[id].modes.includes("generate"))
}

const USAGE =
	"\n\n!dyfuzor <prompt> — quick (default model)\n" +
	"!dyfuzor@<model> <prompt>\n" +
	"!dyfuzor@<model>:<lora> <prompt>\n" +
	"!dyfuzor@<model> — list its LoRAs\n" +
	"!dyfuzor today  ·  !dyfuzor May 12 — a random Wikipedia 'on this day' image"

function modelsMessage(defaultModel: ModelId): string {
	const list = generateModels()
		.map((id) => `• ${id}${id === defaultModel ? " (default)" : ""}`)
		.join("\n")
	return `dyfuzor models:\n${list}${USAGE}`
}

async function lorasMessage(model: ModelId, config?: Partial<DyfuzorConfig>): Promise<string> {
	const entries = await listLoras(model, config)
	if (!entries.length) return `no LoRAs installed for ${model} — import one in the panel`
	const list = entries.map((e) => `• ${e.name}`).join("\n")
	return `LoRAs for ${model}:\n${list}\n\n!dyfuzor@${model}:<lora> <prompt>`
}

export interface MatrixOptions {
	/** Homeserver base URL (default: `MATRIX_HOMESERVER`). */
	homeserver?: string
	/** Bot user id, e.g. `@blondai:matrix.example` (default: `MATRIX_USER_ID`). */
	userId?: string
	/** Access token (default: `MATRIX_ACCESS_TOKEN`). Reused as-is (no fresh login). */
	accessToken?: string
	/**
	 * Password (default: `MATRIX_PASSWORD`). When set, the bot logs in fresh each start to
	 * get a brand-new device — required for ephemeral E2EE (a reused device collides with the
	 * one-time keys the server still holds for it). Takes precedence over `accessToken`.
	 */
	password?: string
	/** Device id — only used with `accessToken` (default: `MATRIX_DEVICE_ID`). */
	deviceId?: string
	/** Decide whether/what to generate from a message. Default: {@link matchTrigger}. */
	match?: MatchFn
	/** Model for bot generations (default `klein-4b`). */
	model?: ModelId
	/** Output size (default 512²; chat turnaround stays fast). */
	width?: number
	height?: number
	/** Auto-join rooms the bot is invited to (default `true`). */
	autoJoin?: boolean
	config?: Partial<DyfuzorConfig>
	tmpDir?: string
	onEvent?: (event: MatrixBotEvent) => void
}

export type MatrixBotEvent =
	| { type: "ready"; userId: string }
	| { type: "match"; roomId: string; prompt: string }
	| { type: "done"; roomId: string; prompt: string; totalSec: number | undefined }
	| { type: "error"; roomId: string; prompt: string; message: string }

interface Creds {
	homeserver: string
	userId: string
	accessToken?: string
	password?: string
	deviceId?: string
}

/** Project-local credentials file (gitignored), used when `MATRIX_CREDENTIALS` is unset. */
const DEFAULT_CREDS_FILE = "matrix-credentials.json"

/** Display name stamped on the bot's device, so we can prune our own stale devices on login. */
const DEVICE_NAME = "dyfuzor-bot"

/** Resolve credentials from options → JSON file (`MATRIX_CREDENTIALS` or the default) → env vars. */
function resolveCreds(o: MatrixOptions): Creds {
	const file =
		process.env["MATRIX_CREDENTIALS"] ??
		(existsSync(DEFAULT_CREDS_FILE) ? DEFAULT_CREDS_FILE : undefined)
	const f: Record<string, string> = file ? JSON.parse(readFileSync(file, "utf8")) : {}
	const homeserver = o.homeserver ?? process.env["MATRIX_HOMESERVER"] ?? f["homeserver"]
	const userId = o.userId ?? process.env["MATRIX_USER_ID"] ?? f["user_id"]
	const accessToken = o.accessToken ?? process.env["MATRIX_ACCESS_TOKEN"] ?? f["access_token"]
	const password = o.password ?? process.env["MATRIX_PASSWORD"] ?? f["password"]
	const deviceId = o.deviceId ?? process.env["MATRIX_DEVICE_ID"] ?? f["device_id"]
	if (!homeserver || !userId || !(accessToken || password)) {
		throw new Error(
			"matrix: missing credentials (need homeserver + userId + (accessToken or password) via " +
				"options, MATRIX_* env vars, or a MATRIX_CREDENTIALS / matrix-credentials.json file)",
		)
	}
	const c: Creds = { homeserver, userId }
	if (accessToken) c.accessToken = accessToken
	if (password) c.password = password
	if (deviceId) c.deviceId = deviceId
	return c
}

/** Best-effort: delete our own previously-created bot devices (keeping `keep`), to avoid buildup. */
async function pruneOwnDevices(
	client: MatrixClient,
	userId: string,
	password: string,
	keep: string,
): Promise<void> {
	const { devices } = await client.getDevices()
	const stale = devices
		.filter((d) => d.device_id !== keep && d.display_name === DEVICE_NAME)
		.map((d) => d.device_id)
	if (!stale.length) return
	await client.deleteMultipleDevices(stale, {
		type: "m.login.password",
		identifier: { type: "m.id.user", user: userId },
		password,
	})
}

/** True if Matrix credentials are resolvable (used to auto-arm the bot only when configured). */
export function hasMatrixCreds(options: MatrixOptions = {}): boolean {
	try {
		resolveCreds(options)
		return true
	} catch {
		return false
	}
}

interface RunConfig {
	/** Default model for a bare `!dyfuzor <prompt>`. */
	model: ModelId
	width: number
	height: number
	config?: Partial<DyfuzorConfig>
	tmpDir?: string
}

/** Generate from a prompt (on `model`, optional `loras`) and post the PNG back as an `m.image`. */
async function runOne(
	client: MatrixClient,
	roomId: string,
	prompt: string,
	model: ModelId,
	loras: string[],
	cfg: RunConfig,
	emit: (e: MatrixBotEvent) => void,
): Promise<void> {
	const file = join(cfg.tmpDir ?? tmpdir(), `dyfuzor-matrix-${crypto.randomUUID()}.png`)
	try {
		const opts: GenerateOptions = {
			model,
			prompt,
			output: file,
			width: cfg.width,
			height: cfg.height,
		}
		if (loras.length) opts.loras = loras.map((name) => ({ name }))
		if (cfg.config) opts.config = cfg.config
		const result = await generate(opts)
		const bytes = await Bun.file(result.outputPath).bytes()
		const up = await client.uploadContent(bytes, { type: "image/png", name: "dyfuzor.png" })
		// NOTE: in encrypted rooms the event is encrypted but the media itself is a plain
		// mxc:// (not an encrypted attachment) — simplest path. Upgrade to encrypted files
		// later if the image bytes must stay E2EE too.
		await client.sendImageMessage(
			roomId,
			up.content_uri,
			{ mimetype: "image/png", w: cfg.width, h: cfg.height, size: bytes.byteLength },
			"dyfuzor.png",
		)
		emit({ type: "done", roomId, prompt, totalSec: result.totalSec })
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		emit({ type: "error", roomId, prompt, message })
		await client.sendTextMessage(roomId, `dyfuzor ✗ ${message.split("\n")[0]}`).catch(() => {})
	} finally {
		await unlink(file).catch(() => {})
	}
}

/**
 * `!dyfuzor today` / `<date>`: pick a random Wikipedia "on this day" event, turn it into a prompt
 * (OTD_PROMPT_MODEL), generate the image (OTD_IMAGE_MODEL), and post the text + image to the room.
 */
async function runOnThisDay(
	client: MatrixClient,
	roomId: string,
	spec: string,
	cfg: RunConfig,
	emit: (e: MatrixBotEvent) => void,
): Promise<void> {
	const file = join(cfg.tmpDir ?? tmpdir(), `dyfuzor-otd-${crypto.randomUUID()}.png`)
	const date = parseDate(spec, new Date())
	if (!date) {
		await client
			.sendTextMessage(roomId, `dyfuzor ✗ couldn't read the date "${spec}"`)
			.catch(() => {})
		return
	}
	try {
		const events = await fetchOnThisDay(date.month, date.day)
		const ev = pickEvent(events)
		if (!ev) throw new Error(`no events for ${date.label}`)

		let imagePrompt = ""
		for (let attempt = 0; attempt < 3 && !imagePrompt; attempt++) {
			const r = await complete({
				model: OTD_PROMPT_MODEL,
				prompt: imagePromptInstruction(ev.text),
				maxTokens: 300,
			})
			imagePrompt = cleanPrompt(r.text)
		}
		if (!imagePrompt) imagePrompt = ev.text // fallback: drive straight from the event text

		const opts: GenerateOptions = {
			model: OTD_IMAGE_MODEL,
			prompt: imagePrompt,
			output: file,
			width: OTD_SIZE,
			height: OTD_SIZE,
		}
		if (cfg.config) opts.config = cfg.config
		const result = await generate(opts)
		const bytes = await Bun.file(result.outputPath).bytes()
		const up = await client.uploadContent(bytes, { type: "image/png", name: "dyfuzor.png" })
		await client.sendImageMessage(
			roomId,
			up.content_uri,
			{ mimetype: "image/png", w: OTD_SIZE, h: OTD_SIZE, size: bytes.byteLength },
			"dyfuzor.png",
		)
		// Let a caption-send failure surface as an error (don't report `done` if the text never lands).
		await client.sendTextMessage(roomId, buildChatText(ev, date.label))
		emit({ type: "done", roomId, prompt: `on this day: ${date.label}`, totalSec: result.totalSec })
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		emit({ type: "error", roomId, prompt: `on this day: ${spec}`, message })
		await client.sendTextMessage(roomId, `dyfuzor ✗ ${message.split("\n")[0]}`).catch(() => {})
	} finally {
		await unlink(file).catch(() => {})
	}
}

/** Handle returned by {@link startMatrixBot} — stop the bot or push a message to its rooms. */
export interface MatrixBotHandle {
	stop: () => void
	/** Post `text` and/or an image (base64 data URL) to every joined room, or just `roomId`. */
	sendToChat: (text?: string, imageDataUrl?: string, roomId?: string) => Promise<number>
	/** The room ids the bot is currently joined to. */
	rooms: () => string[]
}

/**
 * Start a Matrix bot that listens in every room it's in and reacts to `!dyfuzor` commands
 * (list models / list a model's LoRAs / generate, optionally `@model:lora`). A bare
 * `!dyfuzor <prompt>` runs the default fast model. E2EE is on via an ephemeral in-memory
 * rust-crypto store. Returns a {@link MatrixBotHandle} (stop + push-to-chat).
 */
export async function startMatrixBot(options: MatrixOptions = {}): Promise<MatrixBotHandle> {
	const sdk = await import("matrix-js-sdk")
	const { ClientEvent, RoomEvent, MsgType } = sdk
	const creds = resolveCreds(options)
	const autoJoin = options.autoJoin ?? true
	const emit = options.onEvent ?? (() => {})

	const runCfg: RunConfig = {
		model: options.model ?? "klein-4b",
		width: options.width ?? 512,
		height: options.height ?? 512,
	}
	if (options.config) runCfg.config = options.config
	if (options.tmpDir) runCfg.tmpDir = options.tmpDir

	// Auth. With a password we log in FRESH each start → a brand-new device, which is required
	// for ephemeral E2EE: a reused device collides with the one-time keys the server still holds
	// ("M_UNKNOWN: one time key … already exists"). We then prune our own past bot devices.
	let accessToken = creds.accessToken
	let userId = creds.userId
	let deviceId = creds.deviceId
	if (creds.password) {
		const boot = sdk.createClient({ baseUrl: creds.homeserver, logger: quietLogger })
		const res = await boot.login("m.login.password", {
			identifier: { type: "m.id.user", user: creds.userId },
			password: creds.password,
			initial_device_display_name: DEVICE_NAME,
		})
		accessToken = res.access_token
		userId = res.user_id
		deviceId = res.device_id
		await pruneOwnDevices(boot, creds.userId, creds.password, deviceId).catch(() => {})
	}

	const client = sdk.createClient({
		baseUrl: creds.homeserver,
		userId,
		logger: quietLogger,
		...(accessToken ? { accessToken } : {}),
		...(deviceId ? { deviceId } : {}),
	})
	// Ephemeral in-memory crypto store — no IndexedDB needed outside the browser.
	await client.initRustCrypto({ useIndexedDB: false })

	let ready = false
	client.on(ClientEvent.Sync, (state: string) => {
		if (!ready && (state === "PREPARED" || state === "SYNCING")) {
			ready = true
			emit({ type: "ready", userId: creds.userId })
		}
	})

	if (autoJoin) {
		client.on(RoomEvent.MyMembership, (room: Room, membership: string) => {
			if (membership === "invite") void client.joinRoom(room.roomId).catch(() => {})
		})
	}

	client.on(
		RoomEvent.Timeline,
		(event: MatrixEvent, room: Room | undefined, toStartOfTimeline: boolean | undefined) => {
			// Ignore backfill/pagination and anything before the first live sync.
			if (toStartOfTimeline || !ready) return
			if (event.getSender() === client.getUserId()) return
			void handleEvent(event, room)
		},
	)

	const resolveModel = (name: string): ModelId | null =>
		(modelIds as readonly string[]).includes(name) ? (name as ModelId) : null
	const say = (roomId: string, text: string) => client.sendTextMessage(roomId, text).catch(() => {})

	const handleEvent = async (event: MatrixEvent, room: Room | undefined): Promise<void> => {
		await client.decryptEventIfNeeded(event)
		if (event.getType() !== "m.room.message") return
		const content = event.getContent()
		const body = content["body"]
		if (content.msgtype !== MsgType.Text || typeof body !== "string") return
		const roomId = room?.roomId ?? event.getRoomId()
		if (!roomId) return

		// A custom MatchFn (legacy) overrides command parsing: it yields just a prompt.
		if (options.match) {
			const prompt = options.match(body)
			if (!prompt) return
			emit({ type: "match", roomId, prompt })
			await enqueue(() => runOne(client, roomId, prompt, runCfg.model, [], runCfg, emit))
			return
		}

		const cmd = parseCommand(body)
		if (!cmd) return
		if (cmd.kind === "listModels") {
			await say(roomId, modelsMessage(runCfg.model))
			return
		}
		if (cmd.kind === "listLoras") {
			const model = resolveModel(cmd.model)
			if (!model)
				return void say(roomId, `unknown model "${cmd.model}"\n${modelsMessage(runCfg.model)}`)
			await say(roomId, await lorasMessage(model, runCfg.config))
			return
		}
		if (cmd.kind === "onThisDay") {
			emit({ type: "match", roomId, prompt: `on this day: ${cmd.spec}` })
			await enqueue(() => runOnThisDay(client, roomId, cmd.spec, runCfg, emit))
			return
		}
		// generate
		const model = cmd.model ? resolveModel(cmd.model) : runCfg.model
		if (!model)
			return void say(roomId, `unknown model "${cmd.model}"\n${modelsMessage(runCfg.model)}`)
		emit({ type: "match", roomId, prompt: cmd.prompt })
		await enqueue(() => runOne(client, roomId, cmd.prompt, model, cmd.loras, runCfg, emit))
	}

	const joinedRooms = (): string[] =>
		client
			.getRooms()
			.filter((r) => r.getMyMembership() === "join")
			.map((r) => r.roomId)

	const sendToChat = async (
		text?: string,
		imageDataUrl?: string,
		roomId?: string,
	): Promise<number> => {
		const targets = roomId ? [roomId] : joinedRooms()
		for (const rid of targets) {
			if (imageDataUrl) {
				const m = imageDataUrl.match(/^data:(image\/[a-z0-9.+-]+);base64,(.*)$/is)
				if (m?.[1] && m[2]) {
					const bytes = Buffer.from(m[2], "base64")
					const up = await client.uploadContent(bytes, { type: m[1], name: "dyfuzor.png" })
					await client.sendImageMessage(
						rid,
						up.content_uri,
						{ mimetype: m[1], size: bytes.byteLength },
						"dyfuzor.png",
					)
				}
			}
			if (text) await client.sendTextMessage(rid, text)
		}
		return targets.length
	}

	await client.startClient({ initialSyncLimit: 1 })
	return { stop: () => client.stopClient(), sendToChat, rooms: joinedRooms }
}

if (import.meta.main) {
	const log: Logger = createLogger("matrix")
	startMatrixBot({
		onEvent: (e) => {
			if (e.type === "ready") log(`ready as ${e.userId} — listening for "${TRIGGER} …"`)
			else if (e.type === "match") log(`${e.roomId} ← "${e.prompt}"`)
			else if (e.type === "done") log(`${e.roomId} ✓ image posted (${e.totalSec}s)`)
			else log(`${e.roomId} ✗ ${e.message.split("\n")[0]}`)
		},
	}).catch((err) => {
		log(`fatal: ${err instanceof Error ? err.message : String(err)}`)
		process.exit(1)
	})
}
