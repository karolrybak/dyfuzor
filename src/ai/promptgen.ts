import { readdir } from "node:fs/promises"
import { join } from "node:path"

/**
 * Seeded recursive prompt generator (Tracery-style grammar). A generator file is a JSON object:
 *
 * ```json
 * {
 *   "_": ["A manga illustration of {subject} surrounded by floating {object} symbols"],
 *   "subject": [{ "_": "A woman wearing {clothes}", "clothes": ["robe", "armor"] }, "A man"],
 *   "object": ["gene splicing", "ai apocalypse"]
 * }
 * ```
 *
 * - `_` is the template — a string, or an array of strings (one is picked at random).
 * - Every other key is a list of options. An option is either a literal string (which may itself
 *   contain `{placeholders}`) or a nested object with its own `_` and sub-keys.
 * - `{key}` is resolved against the current object's keys, falling back to enclosing objects (so a
 *   nested template can still reference a top-level key). Each occurrence is rolled independently.
 *
 * All randomness comes from a single integer `seed` via a deterministic PRNG, so the same seed
 * always yields the same prompt — which lets us drive it with the image seed for reproducibility.
 */

/** A template: one string, or several to choose between. */
export type Template = string | string[]
/** One option for a key: a literal (possibly with placeholders) or a nested grammar object. */
export type Option = string | GenObject
export interface GenObject {
	_: Template
	[key: string]: Template | Option[]
}

/** mulberry32 — a tiny, fast, deterministic PRNG seeded from a 32-bit integer. */
function mulberry32(seed: number): () => number {
	let a = seed >>> 0
	return () => {
		a = (a + 0x6d2b79f5) | 0
		let t = Math.imul(a ^ (a >>> 15), 1 | a)
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

interface Scope {
	obj: GenObject
	parent: Scope | null
}

interface State {
	rng: () => number
	depth: number
}

const MAX_DEPTH = 100

function pick<T>(arr: readonly T[], rng: () => number): T {
	return arr[Math.floor(rng() * arr.length)] as T
}

/** Walk the scope chain to find the object that defines `key` (nearest first). */
function findOwner(key: string, scope: Scope): Scope | null {
	for (let s: Scope | null = scope; s; s = s.parent) {
		if (key !== "_" && Object.hasOwn(s.obj, key)) return s
	}
	return null
}

function expandString(str: string, scope: Scope, st: State): string {
	if (st.depth++ > MAX_DEPTH) throw new Error("promptgen: max recursion depth exceeded (cycle?)")
	return str.replace(/\{(\w+)\}/g, (_match, key: string) => {
		const owner = findOwner(key, scope)
		if (!owner) return `{${key}}` // unknown placeholder — leave it literal so the gap is visible
		const raw = owner.obj[key]
		const options: Option[] = Array.isArray(raw) ? (raw as Option[]) : [raw as Option]
		if (!options.length) return ""
		const choice = pick(options, st.rng)
		return typeof choice === "string"
			? expandString(choice, owner, st)
			: expandObject(choice, owner, st)
	})
}

function expandObject(obj: GenObject, parent: Scope | null, st: State): string {
	const scope: Scope = { obj, parent }
	const template = typeof obj._ === "string" ? obj._ : pick(obj._, st.rng)
	return expandString(template, scope, st)
}

/** Expand a grammar object into a concrete prompt string, deterministically from `seed`. */
export function expandGenerator(grammar: GenObject, seed: number): string {
	const out = expandObject(grammar, null, { rng: mulberry32(seed), depth: 0 })
	return out.replace(/\s+/g, " ").trim()
}

/** Throw unless `value` is a usable grammar object (has a non-empty `_` template). */
export function assertGrammar(value: unknown, name: string): asserts value is GenObject {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`generator "${name}": must be a JSON object`)
	}
	const tmpl = (value as Record<string, unknown>)["_"]
	const ok = typeof tmpl === "string" || (Array.isArray(tmpl) && tmpl.every((t) => typeof t === "string"))
	if (!ok) throw new Error(`generator "${name}": missing a "_" template (string or string[])`)
}

// ---- file-backed registry ----

/** Where generator JSON files live (`src/ai/generators/*.json`). */
const GEN_DIR = join(import.meta.dir, "generators")

/** A safe generator name: letters, digits, dash, underscore (no path traversal). */
function isSafeName(name: string): boolean {
	return /^[\w-]+$/.test(name)
}

/** List the available generator names (file stems), sorted. Empty if the dir is missing. */
export async function listGenerators(): Promise<string[]> {
	let entries: string[]
	try {
		entries = await readdir(GEN_DIR)
	} catch {
		return []
	}
	return entries
		.filter((f) => f.endsWith(".json"))
		.map((f) => f.slice(0, -5))
		.filter(isSafeName)
		.sort()
}

/** Load and validate a generator by name. Throws on unknown name or invalid JSON. */
export async function loadGenerator(name: string): Promise<GenObject> {
	if (!isSafeName(name)) throw new Error(`invalid generator name "${name}"`)
	const file = join(GEN_DIR, `${name}.json`)
	if (!(await Bun.file(file).exists())) throw new Error(`unknown generator "${name}"`)
	let parsed: unknown
	try {
		parsed = JSON.parse(await Bun.file(file).text())
	} catch (err) {
		throw new Error(`generator "${name}": invalid JSON (${err instanceof Error ? err.message : err})`)
	}
	assertGrammar(parsed, name)
	return parsed
}

/** Load generator `name` and expand it with `seed` — the one call the server needs. */
export async function expandByName(name: string, seed: number): Promise<string> {
	return expandGenerator(await loadGenerator(name), seed)
}
