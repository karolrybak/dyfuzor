import { existsSync, readFileSync } from "node:fs"
import { copyFile, mkdir, unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import type { MatrixEvent, Room } from "matrix-js-sdk"
import { type GenerateOptions, generate } from "../ai/generate.ts"
import { upscale } from "../ai/upscale.ts"
import { magicPrompt } from "../ai/magic.ts"
import type { IdeogramPrompt } from "../ai/ideogram.ts"
import { complete } from "../ai/llama.ts"
import type { LlamaModelId } from "../ai/llama-models.ts"
import { listLoras } from "../ai/lora.ts"
import { expandByName, listGenerators } from "../ai/promptgen.ts"
import { type DyfuzorConfig, defaultConfig, models } from "../ai/models.ts"
import {
	chatText as buildChatText,
	cleanPrompt,
	fetchOnThisDay,
	imagePromptInstruction,
	parseDate,
	pickEvent,
} from "../ai/onthisday.ts"
import { type ModelId, modelIds } from "../ai/types.ts"
import {
	type ReproCommand,
	type ReproLora,
	TRIGGER,
	USAGE,
	formatCommand,
	parseCommand,
} from "./command.ts"
import { createLogger, type Logger } from "./log.ts"
import { enqueue } from "./queue.ts"

// Models + size for the `!dyfuzor today` / date command (coder = no <think> stall; klein-9b =
// quality). Its own size, independent of the small fast-chat default, so plain `!dyfuzor <prompt>`
// stays quick while the daily image renders at full resolution (matches the daily script).
const OTD_PROMPT_MODEL = (process.env["DYFUZOR_PROMPT_MODEL"] ?? "qwen2.5-coder-7b") as LlamaModelId
const OTD_IMAGE_MODEL = (process.env["DYFUZOR_IMAGE_MODEL"] ?? "krea2-turbo") as ModelId
const OTD_SIZE = 1024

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

/** Default trigger: `!dyfuzor <prompt>` → `<prompt>` (case-insensitive). */
export function matchTrigger(body: string): string | null {
	const t = body.trim()
	if (!t.toLowerCase().startsWith(TRIGGER)) return null
	const rest = t.slice(TRIGGER.length)
	// Require a boundary so "!dyfuzorX" doesn't trigger; "!dyfuzor cat" does.
	if (rest && !/^\s/.test(rest)) return null
	return rest.trim() || null
}

/** Image models that can do text-to-image (what `!dyfuzor` lists). */
function generateModels(): ModelId[] {
	return (modelIds as readonly ModelId[]).filter((id) => models[id].modes.includes("generate"))
}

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
	/** Model for bot generations (default `krea2-turbo` — distilled, few-step, fast). */
	model?: ModelId
	/** Output size (default 1024×512; `krea2-turbo` keeps turnaround fast even at this size). */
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

interface GenSpec {
	prompt: string | IdeogramPrompt
	loras: ReproLora[]
	label?: string
	seed?: number
	width?: number
	height?: number
	steps?: number
	cfgScale?: number
	guidance?: number
	negativePrompt?: string
}

/**
 * Everything needed to reroll or favorite an image the bot posted.
 * Keyed by the Matrix event_id of the image message.
 */
interface PostedImage {
	roomId: string
	model: ModelId
	prompt: string | IdeogramPrompt
	loras: ReproLora[]
	seed: number | undefined
	width: number | undefined
	height: number | undefined
	steps?: number
	cfgScale?: number
	guidance?: number
	negativePrompt?: string
	/** Absolute path to the archived PNG; undefined when archiving was disabled or failed. */
	archivedPath?: string
}

/**
 * Bounded FIFO map of images the bot has posted (event_id → spec).
 * Gating: only image event_ids present here trigger reroll/random-lora/favorite;
 * reactions to command messages or other users' messages are silently ignored.
 * Capped at POSTED_IMAGES_LIMIT to prevent unbounded memory growth on long uptime.
 */
const POSTED_IMAGES_LIMIT = 500
const postedImages = new Map<string, PostedImage>()

function registerPostedImage(eventId: string, spec: PostedImage): void {
	// FIFO evict: delete the oldest entry when we hit the cap.
	if (postedImages.size >= POSTED_IMAGES_LIMIT) {
		const oldest = postedImages.keys().next().value
		if (oldest !== undefined) postedImages.delete(oldest)
	}
	postedImages.set(eventId, spec)
}

/**
 * Per-command reaction status tracker. Holds the current reaction event id and lets callers
 * advance through stages by calling `set(emoji)`. Each `set` redacts the previous reaction
 * (best-effort) and sends a new one, then remembers the new event id.
 *
 * All Matrix calls inside are fire-and-forget — a failed reaction must never break generation.
 */
interface StatusReaction {
	set: (emoji: string) => Promise<void>
}

function makeStatus(
	client: MatrixClient,
	roomId: string,
	targetEventId: string,
): StatusReaction {
	let prevEventId: string | undefined

	const set = async (emoji: string): Promise<void> => {
		try {
			if (prevEventId) {
				await client.redactEvent(roomId, prevEventId).catch(() => {})
				prevEventId = undefined
			}
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const res = await (client.sendEvent as (r: string, t: string, c: unknown) => Promise<{ event_id: string }>)(
				roomId,
				"m.reaction",
				{ "m.relates_to": { rel_type: "m.annotation", event_id: targetEventId, key: emoji } },
			)
			prevEventId = res.event_id
		} catch {
			// Best-effort: swallow errors so reactions never break generation
		}
	}

	return { set }
}

/** Generate from a GenSpec (on `model`) and post the PNG + repro command back to the room. */
async function runOne(
	client: MatrixClient,
	roomId: string,
	model: ModelId,
	gen: GenSpec,
	cfg: RunConfig,
	emit: (e: MatrixBotEvent) => void,
	status?: StatusReaction,
): Promise<void> {
	const file = join(cfg.tmpDir ?? tmpdir(), `dyfuzor-matrix-${crypto.randomUUID()}.png`)
	const width = gen.width ?? cfg.width
	const height = gen.height ?? cfg.height
	const label = gen.label ?? (typeof gen.prompt === "string" ? gen.prompt : "magic")
	await status?.set("🎨")
	try {
		const opts: GenerateOptions = {
			model,
			prompt: gen.prompt,
			output: file,
			width,
			height,
		}
		if (gen.loras.length) opts.loras = gen.loras
		if (gen.seed !== undefined) opts.seed = gen.seed
		if (gen.steps !== undefined) opts.steps = gen.steps
		if (gen.cfgScale !== undefined) opts.cfgScale = gen.cfgScale
		if (gen.guidance !== undefined) opts.guidance = gen.guidance
		if (gen.negativePrompt !== undefined) opts.negativePrompt = gen.negativePrompt
		if (cfg.config) opts.config = cfg.config
		const result = await generate(opts)
		const bytes = await Bun.file(result.outputPath).bytes()
		const up = await client.uploadContent(bytes, { type: "image/png", name: "dyfuzor.png" })
		// NOTE: in encrypted rooms the event is encrypted but the media itself is a plain
		// mxc:// (not an encrypted attachment) — simplest path. Upgrade to encrypted files
		// later if the image bytes must stay E2EE too.
		const imgMsg = await (client.sendImageMessage as (r: string, u: string, i: unknown, n: string) => Promise<{ event_id: string }>)(
			roomId,
			up.content_uri,
			{ mimetype: "image/png", w: width, h: height, size: bytes.byteLength },
			"dyfuzor.png",
		)
		// Register the posted image so emoji reactions (🎲 reroll, 🎰 random-lora, ❤️ favorite)
		// can reference it. Uses the RESOLVED seed so a reroll's "same prompt" is honest.
		// exactOptionalPropertyTypes requires conditional assignment for optional fields.
		if (imgMsg.event_id) {
			const posted: PostedImage = {
				roomId,
				model,
				prompt: gen.prompt,
				loras: gen.loras,
				seed: result.seed,
				width,
				height,
			}
			if (gen.steps !== undefined) posted.steps = gen.steps
			if (gen.cfgScale !== undefined) posted.cfgScale = gen.cfgScale
			if (gen.guidance !== undefined) posted.guidance = gen.guidance
			if (gen.negativePrompt !== undefined) posted.negativePrompt = gen.negativePrompt
			if (result.archivedPath !== undefined) posted.archivedPath = result.archivedPath
			registerPostedImage(imgMsg.event_id, posted)
		}
		if (result.seed !== undefined && typeof gen.prompt === "string") {
			const repro: ReproCommand = { model, prompt: gen.prompt, seed: result.seed, width, height }
			if (gen.loras.length) repro.loras = gen.loras
			if (gen.steps !== undefined) repro.steps = gen.steps
			if (gen.cfgScale !== undefined) repro.cfgScale = gen.cfgScale
			if (gen.guidance !== undefined) repro.guidance = gen.guidance
			if (gen.negativePrompt !== undefined) repro.negativePrompt = gen.negativePrompt
			await client.sendTextMessage(roomId, formatCommand(repro)).catch(() => {})
		}
		await status?.set("✅")
		// Add hint reactions after all text messages are sent so the SDK queue doesn't race.
		if (imgMsg.event_id) void addHintReactions(client, roomId, imgMsg.event_id).catch(() => {})
		emit({ type: "done", roomId, prompt: label, totalSec: result.totalSec })
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		await status?.set("❌")
		emit({ type: "error", roomId, prompt: label, message })
		await client.sendTextMessage(roomId, `dyfuzor ✗ ${message.split("\n")[0]}`).catch(() => {})
	} finally {
		await unlink(file).catch(() => {})
	}
}

/** Magic prompt: expand `idea` into a full prompt for `model`, then generate + post like runOne. */
async function runMagic(
	client: MatrixClient,
	roomId: string,
	model: ModelId,
	idea: string,
	cfg: RunConfig,
	emit: (e: MatrixBotEvent) => void,
	status?: StatusReaction,
): Promise<void> {
	try {
		const prompt = await magicPrompt(model, idea)
		await runOne(client, roomId, model, { prompt, loras: [], label: idea }, cfg, emit, status)
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		await status?.set("❌")
		emit({ type: "error", roomId, prompt: `magic: ${idea}`, message })
		await client.sendTextMessage(roomId, `dyfuzor ✗ ${message.split("\n")[0]}`).catch(() => {})
	}
}

const randomSeed = (): number => Math.floor(Math.random() * 0x7fffffff)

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
	status?: StatusReaction,
): Promise<void> {
	const file = join(cfg.tmpDir ?? tmpdir(), `dyfuzor-otd-${crypto.randomUUID()}.png`)
	const date = parseDate(spec, new Date())
	if (!date) {
		await client
			.sendTextMessage(roomId, `dyfuzor ✗ couldn't read the date "${spec}"`)
			.catch(() => {})
		return
	}
	await status?.set("🎨")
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
		const otdMsg = await (client.sendImageMessage as (r: string, u: string, i: unknown, n: string) => Promise<{ event_id: string }>)(
			roomId,
			up.content_uri,
			{ mimetype: "image/png", w: OTD_SIZE, h: OTD_SIZE, size: bytes.byteLength },
			"dyfuzor.png",
		)
		// Register the OTD image for emoji reactions (reroll, favorite) just like runOne does.
		if (otdMsg.event_id) {
			const posted: PostedImage = {
				roomId,
				model: OTD_IMAGE_MODEL,
				prompt: imagePrompt,
				loras: [],
				seed: result.seed,
				width: OTD_SIZE,
				height: OTD_SIZE,
			}
			if (result.archivedPath !== undefined) posted.archivedPath = result.archivedPath
			registerPostedImage(otdMsg.event_id, posted)
		}
		// Let a caption-send failure surface as an error (don't report `done` if the text never lands).
		await client.sendTextMessage(roomId, buildChatText(ev, date.label))
		if (result.seed !== undefined) {
			await client.sendTextMessage(roomId, formatCommand({ model: OTD_IMAGE_MODEL, prompt: imagePrompt, seed: result.seed, width: OTD_SIZE, height: OTD_SIZE })).catch(() => {})
		}
		await status?.set("✅")
		if (otdMsg.event_id) void addHintReactions(client, roomId, otdMsg.event_id).catch(() => {})
		emit({ type: "done", roomId, prompt: `on this day: ${date.label}`, totalSec: result.totalSec })
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		await status?.set("❌")
		emit({ type: "error", roomId, prompt: `on this day: ${spec}`, message })
		await client.sendTextMessage(roomId, `dyfuzor ✗ ${message.split("\n")[0]}`).catch(() => {})
	} finally {
		await unlink(file).catch(() => {})
	}
}

/**
 * Strip the Unicode variation selector U+FE0F from an emoji string so that
 * `❤️` (U+2764 U+FE0F) and `❤` (U+2764) compare equal.  🎲 / 🎰 are
 * single codepoints and need no normalisation, but this is applied uniformly.
 */
function normalizeEmoji(s: string): string {
	return s.replace(/️/g, "")
}

const EMOJI_REROLL = normalizeEmoji("🎲")
const EMOJI_RANDOM_LORA = normalizeEmoji("🎰")
const EMOJI_FAVORITE = normalizeEmoji("❤️")
const EMOJI_UPSCALE = normalizeEmoji("⬆️")

/** The hint row the bot adds to its own image — shows users what reactions are available. */
const HINT_EMOJIS = [EMOJI_REROLL, EMOJI_RANDOM_LORA, EMOJI_FAVORITE, EMOJI_UPSCALE]

/**
 * Wait until an event the bot itself just sent is fully reconciled on the room timeline — i.e. the
 * remote echo has come back through `/sync` and `MatrixEvent.status` is `null` (no longer a pending
 * local echo). Reacting before that point attaches the annotation to a transient local-echo id that
 * gets swapped out from under it, so the hint reactions never land. This is exactly why reactions to
 * USER messages always worked: those events are only ever seen *after* sync, already settled.
 *
 * Best-effort: resolves after `timeoutMs` regardless, so a missed/slow sync degrades to "react anyway"
 * rather than dropping the hint row forever.
 */
async function waitForOwnEventSettled(
	client: MatrixClient,
	roomId: string,
	eventId: string,
	timeoutMs = 15000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs
	for (;;) {
		const ev = client.getRoom(roomId)?.findEventById(eventId)
		// status === null means the event came back via sync (settled); a pending local echo is non-null.
		if (ev && ev.status == null) return
		if (Date.now() >= deadline) return
		await new Promise((r) => setTimeout(r, 250))
	}
}

/**
 * React to `eventId` with each hint emoji (best-effort; never throws). Waits for the bot's own
 * message to settle on the timeline first (see {@link waitForOwnEventSettled}) — otherwise the
 * annotations race the local echo and break.
 */
async function addHintReactions(client: MatrixClient, roomId: string, eventId: string): Promise<void> {
	await waitForOwnEventSettled(client, roomId, eventId)
	// Call sendEvent INLINE (don't hoist it into a local) so `this` stays bound to `client`. A
	// detached `const send = client.sendEvent` loses `this`, and sendEvent throws *synchronously*
	// (`this.addThreadRelationIfNeeded` on undefined) before returning a Promise — so `.catch()`
	// can't see it and the throw crashes the whole process. This is why hint reactions never landed.
	const send = (key: string): Promise<unknown> =>
		(client.sendEvent as (r: string, t: string, c: unknown) => Promise<unknown>)(roomId, "m.reaction", {
			"m.relates_to": { rel_type: "m.annotation", event_id: eventId, key },
		})
	for (const key of HINT_EMOJIS) {
		await send(key).catch(() => {})
	}
}

/** ⬆️ upscale — run ESRGAN on the archived PNG and post the result. */
async function runUpscale(
	client: MatrixClient,
	roomId: string,
	posted: PostedImage,
	cfg: RunConfig,
	emit: (e: MatrixBotEvent) => void,
	status: StatusReaction,
): Promise<void> {
	const file = join(cfg.tmpDir ?? tmpdir(), `dyfuzor-upscale-${crypto.randomUUID()}.png`)
	try {
		const upscaleOpts: Parameters<typeof upscale>[0] = { input: posted.archivedPath!, output: file }
		if (cfg.config) upscaleOpts.config = cfg.config
		const result = await upscale(upscaleOpts)
		const bytes = await Bun.file(result.outputPath).bytes()
		const up = await client.uploadContent(bytes, { type: "image/png", name: "upscaled.png" })
		const imgMsg = await (client.sendImageMessage as (r: string, u: string, i: unknown, n: string) => Promise<{ event_id: string }>)(
			roomId,
			up.content_uri,
			{ mimetype: "image/png", size: bytes.byteLength },
			"upscaled.png",
		)
		// Register the upscaled image so it can itself be rerolled or favorited.
		if (imgMsg.event_id) {
			const upscaledPosted: PostedImage = { ...posted }
			if (result.archivedPath !== undefined) upscaledPosted.archivedPath = result.archivedPath
			registerPostedImage(imgMsg.event_id, upscaledPosted)
		}
		await status.set("✅")
		if (imgMsg.event_id) void addHintReactions(client, roomId, imgMsg.event_id).catch(() => {})
		emit({ type: "done", roomId, prompt: "⬆️ upscale", totalSec: result.totalSec })
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		await status.set("❌")
		emit({ type: "error", roomId, prompt: "⬆️ upscale", message })
		await client.sendTextMessage(roomId, `dyfuzor ✗ upscale failed: ${message.split("\n")[0]}`).catch(() => {})
	} finally {
		await unlink(file).catch(() => {})
	}
}

/**
 * React to an emoji on an image the bot posted.
 * 🎲 reroll — same prompt/model/LoRAs, new random seed.
 * 🎰 random-lora — same prompt/model/seed, one extra LoRA picked at random.
 * ❤️ favorite — copy the archived PNG + JSON sidecar into `favorites/`.
 * ⬆️ upscale — run ESRGAN on the archived PNG and post the 4× result.
 */
async function handleReaction(
	event: MatrixEvent,
	room: Room | undefined,
	client: MatrixClient,
	runCfg: RunConfig,
	emit: (e: MatrixBotEvent) => void,
): Promise<void> {
	const rel = event.getContent()["m.relates_to"] as
		| { rel_type: string; event_id: string; key: string }
		| undefined
	if (!rel || rel.rel_type !== "m.annotation") return

	const targetEventId = rel.event_id
	const emoji = normalizeEmoji(rel.key ?? "")
	const roomId = room?.roomId ?? event.getRoomId()
	if (!roomId) return

	// The map gates: only react to images the bot itself posted; ignore everything else silently.
	const posted = postedImages.get(targetEventId)
	if (!posted) return

	const say = (text: string) => client.sendTextMessage(roomId, text).catch(() => {})

	if (emoji === EMOJI_REROLL) {
		// Reroll: same prompt / model / LoRAs, fresh seed.
		// exactOptionalPropertyTypes: build base and add optional fields only when defined.
		const genSpec: GenSpec = {
			prompt: posted.prompt,
			loras: posted.loras,
			seed: randomSeed(),
			label: typeof posted.prompt === "string" ? posted.prompt : "magic",
		}
		if (posted.width !== undefined) genSpec.width = posted.width
		if (posted.height !== undefined) genSpec.height = posted.height
		if (posted.steps !== undefined) genSpec.steps = posted.steps
		if (posted.cfgScale !== undefined) genSpec.cfgScale = posted.cfgScale
		if (posted.guidance !== undefined) genSpec.guidance = posted.guidance
		if (posted.negativePrompt !== undefined) genSpec.negativePrompt = posted.negativePrompt
		emit({ type: "match", roomId, prompt: "🎲 reroll" })
		const status = makeStatus(client, roomId, targetEventId)
		await status.set("⏳")
		await enqueue(() => runOne(client, roomId, posted.model, genSpec, runCfg, emit, status))
	} else if (emoji === EMOJI_RANDOM_LORA) {
		// Random-lora: same prompt / model / seed, plus one extra LoRA from the model's library.
		const taken = new Set(posted.loras.map((l) => l.name))
		const pool = (await listLoras(posted.model, runCfg.config))
			.map((e) => e.name)
			.filter((name) => !taken.has(name))
		if (!pool.length) {
			await say(`dyfuzor ✗ no spare LoRAs available for ${posted.model}`)
			return
		}
		const picked = pool[Math.floor(Math.random() * pool.length)]!
		const newLoras: ReproLora[] = [...posted.loras, { name: picked }]
		// exactOptionalPropertyTypes: build base and add optional fields only when defined.
		const genSpec: GenSpec = {
			prompt: posted.prompt,
			loras: newLoras,
			label: typeof posted.prompt === "string" ? posted.prompt : "magic",
		}
		if (posted.seed !== undefined) genSpec.seed = posted.seed
		if (posted.width !== undefined) genSpec.width = posted.width
		if (posted.height !== undefined) genSpec.height = posted.height
		if (posted.steps !== undefined) genSpec.steps = posted.steps
		if (posted.cfgScale !== undefined) genSpec.cfgScale = posted.cfgScale
		if (posted.guidance !== undefined) genSpec.guidance = posted.guidance
		if (posted.negativePrompt !== undefined) genSpec.negativePrompt = posted.negativePrompt
		emit({ type: "match", roomId, prompt: "🎰 +lora" })
		const status = makeStatus(client, roomId, targetEventId)
		await status.set("⏳")
		await enqueue(() => runOne(client, roomId, posted.model, genSpec, runCfg, emit, status))
	} else if (emoji === EMOJI_FAVORITE) {
		// Favorite: copy the already-archived PNG + sidecar JSON into favorites/.
		// We avoid re-downloading from Matrix — the archived copy was written at generation time.
		const archiveDir = runCfg.config?.archiveDir ?? defaultConfig.archiveDir
		if (!archiveDir || !posted.archivedPath) {
			await say("dyfuzor ✗ favorites need archiving enabled")
			return
		}
		try {
			const favDir = join(archiveDir, "favorites")
			await mkdir(favDir, { recursive: true })
			const stem = basename(posted.archivedPath, ".png")
			await copyFile(posted.archivedPath, join(favDir, `${stem}.png`))
			// Copy the JSON sidecar if it exists (same stem, .json extension).
			const srcJson = join(archiveDir, `${stem}.json`)
			await copyFile(srcJson, join(favDir, `${stem}.json`)).catch(() => {})
			// Confirm with a 💾 reaction (one-shot, not the swapping status).
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			await (client.sendEvent as (r: string, t: string, c: unknown) => Promise<unknown>)(
				roomId,
				"m.reaction",
				{ "m.relates_to": { rel_type: "m.annotation", event_id: targetEventId, key: "💾" } },
			).catch(() => {})
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err)
			await say(`dyfuzor ✗ favorite failed: ${message.split("\n")[0]}`)
		}
	} else if (emoji === EMOJI_UPSCALE) {
		const archiveDir = runCfg.config?.archiveDir ?? defaultConfig.archiveDir
		if (!archiveDir || !posted.archivedPath) {
			await say("dyfuzor ✗ upscale needs archiving enabled")
			return
		}
		emit({ type: "match", roomId, prompt: "⬆️ upscale" })
		const status = makeStatus(client, roomId, targetEventId)
		await status.set("⏳")
		await enqueue(() => runUpscale(client, roomId, posted, runCfg, emit, status))
	}
	// Any other emoji on a posted image is silently ignored.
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
		model: options.model ?? "krea2-turbo",
		width: options.width ?? 1024,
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
		// Reactions on images the bot posted drive reroll / random-lora / favorite.
		if (event.getType() === "m.reaction") {
			void handleReaction(event, room, client, runCfg, emit)
			return
		}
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
			const targetEventId = event.getId()
			const status = targetEventId ? makeStatus(client, roomId, targetEventId) : undefined
			emit({ type: "match", roomId, prompt })
			await status?.set("⏳")
			await enqueue(() => runOne(client, roomId, runCfg.model, { prompt, loras: [] }, runCfg, emit, status))
			return
		}

		const cmd = parseCommand(body)
		if (!cmd) return
		if (cmd.kind === "listModels") {
			const gens = await listGenerators()
			const genLine = gens.length ? `\n\ngenerators: ${gens.map((n) => `#${n}`).join(", ")}` : ""
			await say(roomId, modelsMessage(runCfg.model) + genLine)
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
			const targetEventId = event.getId()
			const status = targetEventId ? makeStatus(client, roomId, targetEventId) : undefined
			emit({ type: "match", roomId, prompt: `on this day: ${cmd.spec}` })
			await status?.set("⏳")
			await enqueue(() => runOnThisDay(client, roomId, cmd.spec, runCfg, emit, status))
			return
		}
		if (cmd.kind === "magic") {
			const model = cmd.model ? resolveModel(cmd.model) : runCfg.model
			if (!model)
				return void say(roomId, `unknown model "${cmd.model}"\n${modelsMessage(runCfg.model)}`)
			if (!models[model].modes.includes("generate"))
				return void say(roomId, `"${model}" is edit-only — magic prompt needs a text-to-image model`)
			const targetEventId = event.getId()
			const status = targetEventId ? makeStatus(client, roomId, targetEventId) : undefined
			emit({ type: "match", roomId, prompt: `magic: ${cmd.idea}` })
			await status?.set("⏳")
			await enqueue(() => runMagic(client, roomId, model, cmd.idea, runCfg, emit, status))
			return
		}
		// generate
		const model = cmd.model ? resolveModel(cmd.model) : runCfg.model
		if (!model)
			return void say(roomId, `unknown model "${cmd.model}"\n${modelsMessage(runCfg.model)}`)
		// A `#name` prompt is a named generator: expand its grammar (seeded) into the prompt now, and
		// pin that seed so the same command reproduces both the prompt and the image. Everything else
		// (model, LoRAs, size, sampling) stays exactly as the command parsed it.
		let prompt = cmd.prompt
		let seed = cmd.seed
		let label = cmd.prompt
		if (cmd.generator) {
			seed = cmd.seed ?? randomSeed()
			try {
				prompt = await expandByName(cmd.generator, seed)
			} catch (err) {
				return void say(roomId, `dyfuzor ✗ ${err instanceof Error ? err.message : String(err)}`)
			}
			label = `#${cmd.generator}`
		}
		const targetEventId = event.getId()
		const status = targetEventId ? makeStatus(client, roomId, targetEventId) : undefined
		emit({ type: "match", roomId, prompt: label })
		await status?.set("⏳")
		const genSpec: GenSpec = { prompt, loras: cmd.loras }
		if (cmd.generator) genSpec.label = label
		if (seed !== undefined) genSpec.seed = seed
		if (cmd.width !== undefined) genSpec.width = cmd.width
		if (cmd.height !== undefined) genSpec.height = cmd.height
		if (cmd.steps !== undefined) genSpec.steps = cmd.steps
		if (cmd.cfgScale !== undefined) genSpec.cfgScale = cmd.cfgScale
		if (cmd.guidance !== undefined) genSpec.guidance = cmd.guidance
		if (cmd.negativePrompt !== undefined) genSpec.negativePrompt = cmd.negativePrompt
		await enqueue(() => runOne(client, roomId, model, genSpec, runCfg, emit, status))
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
