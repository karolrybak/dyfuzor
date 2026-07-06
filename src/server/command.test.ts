import { describe, expect, test } from "bun:test"
import { type ReproCommand, formatCommand, parseCommand } from "./command.ts"

describe("parseCommand", () => {
	test("bare trigger → listModels", () => {
		expect(parseCommand("!dyfuzor")).toEqual({ kind: "listModels" })
	})

	test("@model with no prompt → listLoras", () => {
		expect(parseCommand("!dyfuzor@klein-9b")).toEqual({ kind: "listLoras", model: "klein-9b" })
	})

	test("non-trigger → null", () => {
		expect(parseCommand("hello there")).toBeNull()
		expect(parseCommand("!dyfuzorX cat")).toBeNull()
	})

	test("plain prompt → default-model generate", () => {
		expect(parseCommand("!dyfuzor a fluffy cat")).toEqual({
			kind: "generate",
			model: null,
			prompt: "a fluffy cat",
			loras: [],
		})
	})

	test("@model:loras with weights", () => {
		expect(parseCommand("!dyfuzor@klein-4b:detail=0.8,anime a cat")).toEqual({
			kind: "generate",
			model: "klein-4b",
			prompt: "a cat",
			loras: [{ name: "detail", weight: 0.8 }, { name: "anime" }],
		})
	})

	test("leading flags then prompt", () => {
		expect(parseCommand("!dyfuzor@klein-4b --seed 42 --size 768x512 --cfg 5 a robot")).toEqual({
			kind: "generate",
			model: "klein-4b",
			prompt: "a robot",
			loras: [],
			seed: 42,
			width: 768,
			height: 512,
			cfgScale: 5,
		})
	})

	test("square --size sets both dims", () => {
		const cmd = parseCommand("!dyfuzor --size 512 cat")
		expect(cmd).toMatchObject({ width: 512, height: 512 })
	})

	test("negative prompt after ||", () => {
		expect(parseCommand("!dyfuzor --seed 1 a cat || blurry, ugly")).toMatchObject({
			prompt: "a cat",
			negativePrompt: "blurry, ugly",
			seed: 1,
		})
	})

	test("a prompt word that looks flag-ish isn't consumed", () => {
		// `--unknown` is not a known flag, so the whole thing is the prompt.
		expect(parseCommand("!dyfuzor --unknown thing")).toMatchObject({
			prompt: "--unknown thing",
		})
	})

	test("date spec → onThisDay", () => {
		expect(parseCommand("!dyfuzor today")).toEqual({ kind: "onThisDay", spec: "today" })
	})

	test("#generator → generate with a generator prompt source, default model/params", () => {
		expect(parseCommand("!dyfuzor #manga")).toEqual({
			kind: "generate",
			model: null,
			prompt: "",
			loras: [],
			generator: "manga",
		})
	})

	test("#generator with @model and flags leaves model/params untouched", () => {
		expect(parseCommand("!dyfuzor@wai-anima --seed 42 #manga")).toEqual({
			kind: "generate",
			model: "wai-anima",
			prompt: "",
			loras: [],
			generator: "manga",
			seed: 42,
		})
	})

	test("#generator with flags AFTER the token (any order)", () => {
		expect(parseCommand("!dyfuzor@krea2-turbo #manga --seed 1454890253 --size 1024x512")).toEqual({
			kind: "generate",
			model: "krea2-turbo",
			prompt: "",
			loras: [],
			generator: "manga",
			seed: 1454890253,
			width: 1024,
			height: 512,
		})
	})

	test("a #hashtag inside a real prompt is not a generator", () => {
		expect(parseCommand("!dyfuzor a #manga style robot")).toEqual({
			kind: "generate",
			model: null,
			prompt: "a #manga style robot",
			loras: [],
		})
	})
})

describe("magic command", () => {
	test("@model + idea", () => {
		expect(parseCommand("!dyfuzor-magic@wai-anima ładne dziewczę")).toEqual({
			kind: "magic",
			model: "wai-anima",
			idea: "ładne dziewczę",
		})
	})

	test("default model (no @)", () => {
		expect(parseCommand("!dyfuzor-magic a cat astronaut")).toEqual({
			kind: "magic",
			model: null,
			idea: "a cat astronaut",
		})
	})

	test("ignores LoRA spec on the model", () => {
		expect(parseCommand("!dyfuzor-magic@klein-9b:detail a robot")).toEqual({
			kind: "magic",
			model: "klein-9b",
			idea: "a robot",
		})
	})

	test("no idea → null (ignored)", () => {
		expect(parseCommand("!dyfuzor-magic")).toBeNull()
		expect(parseCommand("!dyfuzor-magic@wai-anima")).toBeNull()
	})

	test("does not collide with the plain trigger", () => {
		// A plain generate must NOT be parsed as magic.
		expect(parseCommand("!dyfuzor a cat")).toMatchObject({ kind: "generate", prompt: "a cat" })
		// And `!dyfuzor-magicX` (no boundary) is not a command.
		expect(parseCommand("!dyfuzor-magicfoo bar")).toBeNull()
	})
})

describe("formatCommand round-trip", () => {
	const roundTrip = (p: ReproCommand) => parseCommand(formatCommand(p))

	test("bot-style: model + seed + square size", () => {
		const p: ReproCommand = { model: "klein-4b", prompt: "a fluffy cat", seed: 12345, width: 512, height: 512 }
		expect(formatCommand(p)).toBe("!dyfuzor@klein-4b --seed 12345 --size 512 a fluffy cat")
		expect(roundTrip(p)).toMatchObject({
			model: "klein-4b",
			prompt: "a fluffy cat",
			seed: 12345,
			width: 512,
			height: 512,
		})
	})

	test("full web-UI params round-trip", () => {
		const p: ReproCommand = {
			model: "klein-9b",
			prompt: "a robot in a field",
			seed: 99,
			width: 1024,
			height: 768,
			steps: 30,
			cfgScale: 4.5,
			guidance: 3.5,
			negativePrompt: "blurry, low quality",
			loras: [{ name: "detail", weight: 0.7 }, { name: "anime" }],
		}
		expect(roundTrip(p)).toMatchObject({
			model: "klein-9b",
			prompt: "a robot in a field",
			seed: 99,
			width: 1024,
			height: 768,
			steps: 30,
			cfgScale: 4.5,
			guidance: 3.5,
			negativePrompt: "blurry, low quality",
			loras: [{ name: "detail", weight: 0.7 }, { name: "anime" }],
		})
	})

	test("weight of 1 is omitted from the spec", () => {
		const out = formatCommand({ model: "klein-4b", prompt: "x", seed: 1, loras: [{ name: "a", weight: 1 }] })
		expect(out).toContain("@klein-4b:a ")
		expect(out).not.toContain("a=1")
	})
})
