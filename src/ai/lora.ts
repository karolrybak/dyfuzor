import { mkdir, readdir, unlink } from "node:fs/promises"
import type { LoraEntry, LoraMeta } from "./lora-types.ts"
import { type DyfuzorConfig, defaultConfig, models } from "./models.ts"
import type { ModelId } from "./types.ts"

/**
 * LoRA management for the sd.cpp side: list the LoRAs available to a model and import new ones
 * from Civitai by AIR / URL. Each model keeps its LoRAs in `<model>/lora/`; every `.safetensors`
 * may have a sibling `<name>.json` sidecar holding the Civitai metadata (trigger words, base
 * model, suggested strength, preview image). Mirrors the Python `civitai/install.py`, but uses
 * the official REST API (`/api/v1/model-versions/{id}`) instead of scraping `__NEXT_DATA__`.
 *
 * The `LoraEntry`/`LoraMeta` shapes live in the dependency-free `lora-types.ts` so browser code
 * can import them without pulling in this filesystem-backed module.
 */

export type { LoraEntry, LoraMeta } from "./lora-types.ts"

const LORA_EXTS = [".safetensors", ".ckpt", ".gguf", ".pt"]

function isLoraFile(file: string): boolean {
	return LORA_EXTS.some((ext) => file.toLowerCase().endsWith(ext))
}

function stripExt(file: string): string {
	const dot = file.lastIndexOf(".")
	return dot === -1 ? file : file.slice(0, dot)
}

/** List the LoRAs available to a model (scans `<model>/lora/`, reads `<name>.json` sidecars). */
export async function listLoras(
	model: ModelId,
	config?: Partial<DyfuzorConfig>,
): Promise<LoraEntry[]> {
	const cfg: DyfuzorConfig = { ...defaultConfig, ...config }
	const dir = models[model].resolveLoraDir(cfg)
	let files: string[]
	try {
		files = await readdir(dir)
	} catch {
		return [] // no lora dir yet — nothing installed
	}
	const entries: LoraEntry[] = []
	for (const file of files.sort()) {
		if (!isLoraFile(file)) continue
		const name = stripExt(file)
		const sidecar = Bun.file(`${dir}/${name}.json`)
		let meta: LoraMeta | undefined
		if (await sidecar.exists()) {
			try {
				meta = (await sidecar.json()) as LoraMeta
			} catch {
				meta = undefined
			}
		}
		entries.push({ name, file, meta })
	}
	return entries
}

/** Delete a LoRA (its weight file + `<name>.json` sidecar) from a model's `lora/` dir. */
export async function deleteLora(
	model: ModelId,
	name: string,
	config?: Partial<DyfuzorConfig>,
): Promise<{ deleted: boolean; file?: string }> {
	if (/[/\\]|\.\./.test(name)) throw new Error(`invalid lora name "${name}"`)
	const cfg: DyfuzorConfig = { ...defaultConfig, ...config }
	const dir = models[model].resolveLoraDir(cfg)
	let files: string[]
	try {
		files = await readdir(dir)
	} catch {
		return { deleted: false }
	}
	const weight = files.find((f) => isLoraFile(f) && stripExt(f) === name)
	if (weight) await unlink(`${dir}/${weight}`).catch(() => {})
	await unlink(`${dir}/${name}.json`).catch(() => {}) // sidecar (may not exist)
	// Also drop the cached preview so a deleted LoRA leaves nothing behind.
	const preview = files.find((f) => f.startsWith(`${name}.preview.`))
	if (preview) await unlink(`${dir}/${preview}`).catch(() => {})
	return weight ? { deleted: true, file: weight } : { deleted: false }
}

/** Parsed Civitai reference: a version id is enough to fetch everything. */
export interface CivitaiRef {
	modelId?: number
	versionId?: number
}

/**
 * Parse a Civitai reference from any of: an AIR URN (`urn:air:…:civitai:M@V`), the short
 * `civitai:M@V`, a bare `M@V`, or a model URL (`…/models/M?modelVersionId=V`).
 */
export function parseCivitaiRef(input: string): CivitaiRef {
	const s = input.trim()
	// `civitai:MODEL@VERSION` (also matches inside a full `urn:air:…` URN).
	const air = s.match(/civitai:(\d+)@(\d+)/i)
	if (air?.[1] && air[2]) return { modelId: Number(air[1]), versionId: Number(air[2]) }
	// Bare `MODEL@VERSION`.
	const at = s.match(/^(\d+)@(\d+)$/)
	if (at?.[1] && at[2]) return { modelId: Number(at[1]), versionId: Number(at[2]) }
	// A model URL, with or without `modelVersionId`.
	const url = s.match(/models\/(\d+)/i)
	const ver = s.match(/modelVersionId=(\d+)/i)
	const ref: CivitaiRef = {}
	if (url?.[1]) ref.modelId = Number(url[1])
	if (ver?.[1]) ref.versionId = Number(ver[1])
	if (ref.modelId !== undefined || ref.versionId !== undefined) return ref
	// Last resort: a lone number is treated as a model id.
	const lone = s.match(/^(\d+)$/)
	if (lone?.[1]) return { modelId: Number(lone[1]) }
	return {}
}

const CIVITAI_API = "https://civitai.com/api/v1"
const DEFAULT_TOKEN_FILE = "civitai_api_key.txt"

/**
 * Resolve the Civitai API key, in order: explicit arg → `CIVITAI_TOKEN` env → a token file
 * (`tokenFile` arg, `CIVITAI_TOKEN_FILE` env, or `civitai_api_key.txt` in the cwd). The file lets
 * a personal server pick up the key once without re-pasting it per request.
 */
export async function resolveToken(
	token?: string,
	tokenFile?: string,
): Promise<string | undefined> {
	if (token?.trim()) return token.trim()
	const env = process.env["CIVITAI_TOKEN"]
	if (env?.trim()) return env.trim()
	const path = tokenFile ?? process.env["CIVITAI_TOKEN_FILE"] ?? DEFAULT_TOKEN_FILE
	const file = Bun.file(path)
	if (await file.exists()) {
		const text = (await file.text()).trim()
		if (text) return text
	}
	return undefined
}

function civitaiHeaders(token?: string): Record<string, string> {
	const h: Record<string, string> = { "user-agent": "dyfuzor/0.1 (+civitai-import)" }
	if (token) h["authorization"] = `Bearer ${token}`
	return h
}

interface CivitaiFile {
	name?: string
	downloadUrl?: string
	type?: string
	primary?: boolean
	sizeKB?: number
}
interface CivitaiVersion {
	id?: number
	modelId?: number
	name?: string
	air?: string
	baseModel?: string
	trainedWords?: string[]
	description?: string
	downloadUrl?: string
	model?: { name?: string; description?: string }
	files?: CivitaiFile[]
	images?: { url?: string }[]
	settings?: { strength?: number }
}

/**
 * Fetch following redirects MANUALLY. Bun's automatic redirect for Civitai's 307 → Backblaze B2
 * signed URL hangs; doing the hop ourselves (with no auth header carried across) works. Returns
 * the final non-redirect response.
 */
async function fetchFollow(url: string, maxHops = 5): Promise<Response> {
	let current = url
	const headers = { "user-agent": "dyfuzor/0.1 (+civitai-import)" }
	for (let hop = 0; hop <= maxHops; hop++) {
		const res = await fetch(current, { redirect: "manual", headers })
		if (res.status >= 300 && res.status < 400) {
			const loc = res.headers.get("location")
			if (!loc) return res
			current = new URL(loc, current).toString()
			continue
		}
		return res
	}
	throw new Error(`too many redirects (>${maxHops})`)
}

/** Rewrite a Civitai CDN image URL to a fixed-width, non-animated thumbnail (cheaper to store). */
function civitaiThumb(url: string, width: number): string {
	return url.replace(/\/(original=true|width=\d+[^/]*|anim=[^/]*)\//, `/width=${width},anim=false/`)
}

const PREVIEW_MIME: Record<string, string> = {
	jpg: "image/jpeg",
	webp: "image/webp",
	png: "image/png",
	gif: "image/gif",
}
const MIME_PREVIEW: Record<string, string> = {
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/png": "png",
	"image/gif": "gif",
}

function previewExt(file: string): string {
	return file.slice(file.lastIndexOf(".") + 1).toLowerCase()
}

/** Find an existing `<name>.preview.*` file in a lora dir. */
async function findPreview(dir: string, name: string): Promise<string | null> {
	try {
		const files = await readdir(dir)
		return files.find((f) => f.startsWith(`${name}.preview.`)) ?? null
	} catch {
		return null
	}
}

/**
 * Resolve a LoRA's local preview image, downloading + caching it next to the file the first time
 * (from the sidecar's `image` URL). Returns the on-disk path + mime, or null if there's no image.
 * This is what makes previews fast: after the first hit they're served straight from disk.
 */
export async function ensurePreview(
	model: ModelId,
	name: string,
	config?: Partial<DyfuzorConfig>,
): Promise<{ path: string; mime: string } | null> {
	if (/[/\\]|\.\./.test(name)) return null
	const cfg: DyfuzorConfig = { ...defaultConfig, ...config }
	const dir = models[model].resolveLoraDir(cfg)
	const existing = await findPreview(dir, name)
	if (existing)
		return { path: `${dir}/${existing}`, mime: PREVIEW_MIME[previewExt(existing)] ?? "image/jpeg" }

	const sidecar = Bun.file(`${dir}/${name}.json`)
	if (!(await sidecar.exists())) return null
	let url: unknown
	try {
		url = ((await sidecar.json()) as { image?: unknown }).image
	} catch {
		return null
	}
	if (typeof url !== "string" || !url) return null
	try {
		const res = await fetchFollow(civitaiThumb(url, 512))
		if (!res.ok) return null
		const mime = (res.headers.get("content-type") ?? "image/jpeg").split(";")[0] ?? "image/jpeg"
		const ext = MIME_PREVIEW[mime] ?? "jpg"
		const path = `${dir}/${name}.preview.${ext}`
		await Bun.write(path, await res.arrayBuffer())
		return { path, mime }
	} catch {
		return null
	}
}

async function getJson(url: string, token?: string): Promise<unknown> {
	const res = await fetch(url, { headers: civitaiHeaders(token) })
	if (!res.ok) throw new Error(`Civitai API ${res.status} for ${url}`)
	return res.json()
}

/** Resolve a `CivitaiRef` to a concrete version id (fetches the model when only an id is known). */
async function resolveVersionId(ref: CivitaiRef, token?: string): Promise<number> {
	if (ref.versionId !== undefined) return ref.versionId
	if (ref.modelId === undefined) throw new Error("no Civitai model or version id in input")
	const model = (await getJson(`${CIVITAI_API}/models/${ref.modelId}`, token)) as {
		modelVersions?: { id?: number }[]
	}
	const id = model.modelVersions?.[0]?.id
	if (id === undefined) throw new Error(`Civitai model ${ref.modelId} has no versions`)
	return id
}

/** Pick the LoRA weight file from a version's file list (prefer the primary `Model` safetensors). */
function pickFile(version: CivitaiVersion): CivitaiFile {
	const files = version.files ?? []
	const safetensors = files.filter((f) => f.name?.toLowerCase().endsWith(".safetensors"))
	const pool = safetensors.length ? safetensors : files
	return pool.find((f) => f.primary) ?? pool.find((f) => f.type === "Model") ?? pool[0] ?? {}
}

export interface ImportResult {
	entry: LoraEntry
	/** True when the LoRA's base model matches what the target model expects. */
	compatible: boolean
	/** Human-readable note when `compatible` is false (or unknown). */
	compatNote?: string
	path: string
}

/** Fetch a version's metadata and shape it into our sidecar form. */
export async function fetchCivitaiMeta(input: string, token?: string): Promise<LoraMeta> {
	const ref = parseCivitaiRef(input)
	const versionId = await resolveVersionId(ref, token)
	const v = (await getJson(`${CIVITAI_API}/model-versions/${versionId}`, token)) as CivitaiVersion
	const file = pickFile(v)
	const meta: LoraMeta = {
		name: v.model?.name ?? v.name ?? `civitai-${versionId}`,
		trigger: v.trainedWords ?? [],
		strength: v.settings?.strength ?? 1,
		file: file.name ?? `${versionId}.safetensors`,
		source: "civitai",
		versionId,
	}
	if (v.air !== undefined) meta.air = v.air
	if (v.name !== undefined) meta.versionName = v.name
	if (v.baseModel !== undefined) meta.baseModel = v.baseModel
	if (v.images?.[0]?.url !== undefined) meta.image = v.images[0].url
	if (v.model?.description !== undefined) meta.description = v.model.description
	const modelId = v.modelId ?? ref.modelId
	if (modelId !== undefined) meta.modelId = modelId
	return meta
}

/**
 * Import a LoRA from Civitai into a model's `lora/` dir: fetch metadata, download the weight file,
 * and write the `<name>.json` sidecar. `now` is the ISO timestamp to stamp (caller supplies it).
 */
export async function importFromCivitai(
	input: string,
	model: ModelId,
	opts: {
		config?: Partial<DyfuzorConfig>
		token?: string
		/** Path to a file holding the Civitai API key (default `CIVITAI_TOKEN_FILE` or `civitai_api_key.txt`). */
		tokenFile?: string
		now?: string
		onLog?: (m: string) => void
	} = {},
): Promise<ImportResult> {
	const cfg: DyfuzorConfig = { ...defaultConfig, ...opts.config }
	const token = await resolveToken(opts.token, opts.tokenFile)
	const def = models[model]
	const dir = def.resolveLoraDir(cfg)
	await mkdir(dir, { recursive: true })

	opts.onLog?.(`fetching metadata for "${input}"…`)
	const meta = await fetchCivitaiMeta(input, token)
	if (opts.now !== undefined) meta.importedAt = opts.now

	const ref = parseCivitaiRef(input)
	const versionId = meta.versionId ?? (await resolveVersionId(ref, token))
	// The metadata's file name is authoritative; download via the version download endpoint.
	let downloadUrl = `https://civitai.com/api/download/models/${versionId}`
	if (token) downloadUrl += `?token=${encodeURIComponent(token)}`
	const filePath = `${dir}/${meta.file}`

	opts.onLog?.(`downloading ${meta.file}…`)
	if (!token) {
		throw new Error(
			"no Civitai API key — downloads require auth. Put your key in civitai_api_key.txt, " +
				"set CIVITAI_TOKEN, or pass a token. (Get one at civitai.com → Account → API Keys.)",
		)
	}
	// Auth via the `?token=` query ONLY (Civitai's endpoint accepts it), and follow the redirect to
	// the Backblaze B2 signed URL manually — Bun's automatic redirect for this 307 hangs.
	const res = await fetchFollow(downloadUrl)
	if (!res.ok) {
		throw new Error(
			`download failed (${res.status})${res.status === 401 || res.status === 403 ? " — bad or missing Civitai API key" : ""}`,
		)
	}
	// A bad key redirects to the HTML login page (200) instead of the file — don't save that as a model.
	const ctype = res.headers.get("content-type") ?? ""
	if (ctype.includes("text/html")) {
		throw new Error(
			"got an HTML page, not the file — the Civitai API key is likely invalid/expired",
		)
	}
	// Buffer fully before writing: streaming the B2 response straight into `Bun.write` hangs.
	await Bun.write(filePath, await res.arrayBuffer())

	const name = stripExt(meta.file)
	await Bun.write(`${dir}/${name}.json`, JSON.stringify(meta, null, 2))
	opts.onLog?.(`saved ${filePath} (+ ${name}.json)`)
	// Cache the preview image next to the file so the panel never has to hit Civitai's CDN. On a
	// re-import, drop any stale cached preview first so the thumbnail actually refreshes.
	if (meta.image) {
		const stale = await findPreview(dir, name)
		if (stale) await unlink(`${dir}/${stale}`).catch(() => {})
		await ensurePreview(model, name, opts.config).catch(() => {})
	}

	const compatible =
		def.baseModel === undefined ||
		meta.baseModel === undefined ||
		def.baseModel.toLowerCase() === meta.baseModel.toLowerCase()
	const result: ImportResult = {
		entry: { name, file: meta.file, meta },
		compatible,
		path: filePath,
	}
	if (!compatible) {
		result.compatNote = `LoRA base model "${meta.baseModel}" may not match ${model} (expects "${def.baseModel}")`
	}
	return result
}

if (import.meta.main) {
	// Usage: bun run src/ai/lora.ts list <model>
	//        bun run src/ai/lora.ts import <model> <civitai-url-or-air>
	const [cmd, model, arg] = process.argv.slice(2)
	if (cmd === "list" && model) {
		const entries = await listLoras(model as ModelId)
		for (const e of entries) {
			const t = e.meta?.trigger?.length ? ` — triggers: ${e.meta.trigger.join(", ")}` : ""
			const b = e.meta?.baseModel ? ` [${e.meta.baseModel}]` : ""
			process.stdout.write(`${e.name}${b}${t}\n`)
		}
		if (!entries.length) process.stdout.write("(no loras installed)\n")
	} else if (cmd === "import" && model && arg) {
		const r = await importFromCivitai(arg, model as ModelId, {
			now: new Date().toISOString(),
			onLog: (m) => process.stderr.write(`${m}\n`),
		})
		process.stdout.write(`${JSON.stringify(r, null, 2)}\n`)
		if (!r.compatible) process.stderr.write(`⚠ ${r.compatNote}\n`)
	} else {
		process.stderr.write(
			"usage:\n  bun run src/ai/lora.ts list <model>\n  bun run src/ai/lora.ts import <model> <civitai-url-or-air>\n",
		)
		process.exit(1)
	}
}
