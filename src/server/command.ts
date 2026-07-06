import { isDateSpec, parseDate } from "../ai/onthisday.ts"
import type { ModelId } from "../ai/types.ts"

/** The chat trigger word. A message must start with this (case-insensitive) to be a command. */
export const TRIGGER = "!dyfuzor"

/** Magic-prompt trigger: an LLM expands a short idea into a full, model-tuned prompt before generating. */
export const MAGIC_TRIGGER = "!dyfuzor-magic"

/** One LoRA in a command: a file name (no extension) at an optional weight (default 1). */
export interface ReproLora {
	name: string
	weight?: number
}

/**
 * A parsed `!dyfuzor` command. The `generate` variant carries the full set of reproducible
 * parameters so a {@link formatCommand} string round-trips back into the same image:
 * - `!dyfuzor`                                   → `listModels`
 * - `!dyfuzor@<model>`                           → `listLoras` for that model
 * - `!dyfuzor@<model>:<l1>=0.8,<l2> <prompt>`    → `generate` with weighted LoRAs
 * - `!dyfuzor@<model> --seed N --size WxH …`     → `generate` with pinned params
 * - `!dyfuzor <prompt> || <negative>`            → `generate` (negative after `||`)
 * - `!dyfuzor today` / `!dyfuzor May 12`         → `onThisDay`
 */
export type BotCommand =
	| { kind: "listModels" }
	| { kind: "listLoras"; model: string }
	| {
			kind: "generate"
			model: string | null
			prompt: string
			loras: ReproLora[]
			/**
			 * A lone `#name` prompt: expand the named grammar (`src/ai/generators/<name>.json`)
			 * into the prompt at run time. Purely a prompt source — model / LoRAs / sampling come
			 * from the rest of the command (or defaults), left untouched.
			 */
			generator?: string
			seed?: number
			width?: number
			height?: number
			steps?: number
			cfgScale?: number
			guidance?: number
			negativePrompt?: string
	  }
	/** `!dyfuzor-magic@<model> <idea>` — expand `idea` into a full prompt via an LLM, then generate. */
	| { kind: "magic"; model: string | null; idea: string }
	/** `!dyfuzor today` / `!dyfuzor May 12` — a random Wikipedia "on this day" image. */
	| { kind: "onThisDay"; spec: string }

/** Leading flags a `generate` command understands (everything else starts the prompt). */
const KNOWN_FLAGS = new Set(["seed", "size", "steps", "cfg", "cfg-scale", "guidance"])

/** Parse `lora1=0.8,lora2` (the part after `:` in `@model:…`) into LoRA selectors. */
function parseLoras(spec: string | undefined): ReproLora[] {
	if (!spec) return []
	return spec
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean)
		.map((entry) => {
			const [name, weightStr] = entry.split("=")
			const weight = weightStr !== undefined && weightStr !== "" ? Number(weightStr) : undefined
			return weight !== undefined && Number.isFinite(weight)
				? { name: name!, weight }
				: { name: name! }
		})
}

/**
 * Parse the tail of a generate command: a head of `--flag value` tokens and an optional `#generator`
 * token (in any order), then the free-text prompt, then an optional ` || <negative>`. Head parsing
 * stops at the first token that's neither a known flag nor `#name`, so a prompt that happens to start
 * with a word — or contains a `#hashtag` later on — is never mistaken for a flag or generator.
 */
function parseGenerate(text: string, model: string | null, loras: ReproLora[]): BotCommand {
	const cmd: Extract<BotCommand, { kind: "generate" }> = { kind: "generate", model, prompt: "", loras }
	let rest = text.trim()
	for (;;) {
		// A leading `#name` token → named prompt generator. Only a prompt source: every other
		// parameter (model, LoRAs, seed, size, sampling) comes from the flags/defaults, untouched.
		// Flags may sit on either side (`#manga --size 1024` == `--size 1024 #manga`).
		const g = /^#([\w-]+)(?=\s|$)/.exec(rest)
		if (g && cmd.generator === undefined) {
			cmd.generator = g[1]!
			rest = rest.slice(g[0].length).trimStart()
			continue
		}
		const m = /^--([a-z-]+)\s+(\S+)/.exec(rest)
		if (!m || !KNOWN_FLAGS.has(m[1]!)) break
		const [, name, value] = m as unknown as [string, string, string]
		switch (name) {
			case "seed": {
				const n = Number(value)
				if (Number.isFinite(n)) cmd.seed = n
				break
			}
			case "size": {
				const sm = /^(\d+)(?:x(\d+))?$/i.exec(value)
				if (sm) {
					cmd.width = Number(sm[1])
					cmd.height = sm[2] !== undefined ? Number(sm[2]) : Number(sm[1])
				}
				break
			}
			case "steps": {
				const n = Number(value)
				if (Number.isFinite(n)) cmd.steps = n
				break
			}
			case "cfg":
			case "cfg-scale": {
				const n = Number(value)
				if (Number.isFinite(n)) cmd.cfgScale = n
				break
			}
			case "guidance": {
				const n = Number(value)
				if (Number.isFinite(n)) cmd.guidance = n
				break
			}
		}
		rest = rest.slice(m[0].length).trimStart()
	}
	// Everything left is the prompt; a `||` splits off the negative prompt.
	const parts = rest.split(/\s*\|\|\s*/)
	cmd.prompt = (parts[0] ?? "").trim()
	if (parts.length > 1) {
		const neg = parts.slice(1).join(" || ").trim()
		if (neg) cmd.negativePrompt = neg
	}
	// A `#generator` supplies its own prompt (expanded at run time), so any stray text left after the
	// token is meaningless — drop it so the repro command stays clean.
	if (cmd.generator) cmd.prompt = ""
	return cmd
}

/** Parse the `@model` selector at the start of `rest`, returning the model and the remaining text. */
function splitModel(rest: string): { model: string | null; tail: string } {
	if (!rest.startsWith("@")) return { model: null, tail: rest.trim() }
	const after = rest.slice(1)
	const ws = after.search(/\s/)
	const spec = ws === -1 ? after : after.slice(0, ws)
	const tail = ws === -1 ? "" : after.slice(ws).trim()
	// Magic ignores LoRAs — the expanded prompt drives generation; keep only the model name.
	return { model: spec.split(":")[0] || null, tail }
}

/** Parse a chat message into a {@link BotCommand}, or `null` if it isn't a `!dyfuzor` command. */
export function parseCommand(body: string): BotCommand | null {
	const t = body.trim()
	// `!dyfuzor-magic` must be checked first: it also starts with the plain `!dyfuzor` trigger.
	if (t.toLowerCase().startsWith(MAGIC_TRIGGER)) {
		let rest = t.slice(MAGIC_TRIGGER.length)
		if (rest && !/^[\s@]/.test(rest)) return null
		const { model, tail } = splitModel(rest.trim())
		if (!tail) return null // no idea to expand → ignore
		return { kind: "magic", model, idea: tail }
	}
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
		const tail = ws === -1 ? "" : after.slice(ws).trim()
		const [modelName, loraStr] = spec.split(":")
		if (!modelName) return { kind: "listModels" }
		const loras = parseLoras(loraStr)
		if (!tail) return { kind: "listLoras", model: modelName }
		return parseGenerate(tail, modelName, loras)
	}
	// A bare date spec ("today", "May 12") → on-this-day; anything else is a generation prompt.
	// Require parseDate to actually resolve so e.g. "robot 12" (looks date-ish, isn't) still generates.
	if (isDateSpec(rest) && parseDate(rest, new Date())) return { kind: "onThisDay", spec: rest }
	return parseGenerate(rest, null, [])
}

/** The pinned parameters needed to reproduce one image as a chat command. */
export interface ReproCommand {
	model: ModelId | string
	prompt: string
	/** The resolved seed (`result.seed`) — required to pin the exact image. */
	seed: number
	width?: number
	height?: number
	/** Only the explicitly-overridden values are emitted; omitted ones fall back to model defaults. */
	steps?: number
	cfgScale?: number
	guidance?: number
	negativePrompt?: string
	loras?: ReproLora[]
}

/**
 * Build the `!dyfuzor …` command that regenerates a given image. The output round-trips through
 * {@link parseCommand}. Always pins the model, seed, and size; emits steps/cfg/guidance/negative
 * only when supplied (a bot generation, run at model defaults, yields a short `@model --seed --size`
 * command, while a fully-tuned web-UI generation yields every flag it needs).
 */
export function formatCommand(p: ReproCommand): string {
	let head = `${TRIGGER}@${p.model}`
	if (p.loras?.length) {
		const spec = p.loras
			.map((l) => (l.weight !== undefined && l.weight !== 1 ? `${l.name}=${l.weight}` : l.name))
			.join(",")
		head += `:${spec}`
	}
	const flags = [`--seed ${p.seed}`]
	if (p.width !== undefined && p.height !== undefined) {
		flags.push(`--size ${p.width === p.height ? p.width : `${p.width}x${p.height}`}`)
	}
	if (p.steps !== undefined) flags.push(`--steps ${p.steps}`)
	if (p.cfgScale !== undefined) flags.push(`--cfg ${p.cfgScale}`)
	if (p.guidance !== undefined) flags.push(`--guidance ${p.guidance}`)
	let out = `${head} ${flags.join(" ")} ${p.prompt.trim()}`
	const neg = p.negativePrompt?.trim()
	if (neg) out += ` || ${neg}`
	return out
}

/** Help text appended to the model list — documents the full command grammar. */
export const USAGE =
	"\n\n!dyfuzor <prompt> — quick (default model)\n" +
	"!dyfuzor@<model> <prompt>\n" +
	"!dyfuzor@<model>:<lora>[=<weight>] <prompt>\n" +
	"!dyfuzor@<model> --seed N --size WxH [--steps N] [--cfg F] [--guidance F] <prompt>\n" +
	"<prompt> || <negative> — text after || is the negative prompt\n" +
	"!dyfuzor-magic@<model> <idea> — an LLM expands <idea> into a full prompt, then generates\n" +
	"!dyfuzor[@<model>] #<generator> — roll a named prompt grammar into the prompt (model/params untouched)\n" +
	"!dyfuzor@<model> — list its LoRAs\n" +
	"!dyfuzor today  ·  !dyfuzor May 12 — a random Wikipedia 'on this day' image"
