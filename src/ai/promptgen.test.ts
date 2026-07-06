import { describe, expect, test } from "bun:test"
import { type GenObject, expandByName, expandGenerator } from "./promptgen.ts"

const GRAMMAR: GenObject = {
	_: ["A manga illustration {subject} surrounded by floating {object} and {object} symbols"],
	subject: [{ _: "A woman wearing {clothes}", clothes: ["Long robe", "Armor", "Pajamas"] }, "A man"],
	object: ["gene splicing", "ai apocalypse", "neural implants"],
}

const SUBJECTS = /(A man|A woman wearing (Long robe|Armor|Pajamas))/
const OBJECTS = "(gene splicing|ai apocalypse|neural implants)"
const SHAPE = new RegExp(
	`^A manga illustration .+ surrounded by floating ${OBJECTS} and ${OBJECTS} symbols$`,
)

describe("expandGenerator", () => {
	test("output matches the template shape", () => {
		for (let seed = 0; seed < 50; seed++) {
			const out = expandGenerator(GRAMMAR, seed)
			expect(out).toMatch(SHAPE)
		}
	})

	test("subject resolves to a valid branch (incl. nested {clothes})", () => {
		for (let seed = 0; seed < 50; seed++) {
			const out = expandGenerator(GRAMMAR, seed)
			const mid = out.replace(/^A manga illustration /, "").replace(/ surrounded by.*$/, "")
			expect(mid).toMatch(new RegExp(`^${SUBJECTS.source}$`))
		}
	})

	test("deterministic — same seed yields the same prompt", () => {
		for (const seed of [0, 1, 42, 9999, 123456]) {
			expect(expandGenerator(GRAMMAR, seed)).toBe(expandGenerator(GRAMMAR, seed))
		}
	})

	test("different seeds can yield different prompts (variety)", () => {
		const seen = new Set<string>()
		for (let seed = 0; seed < 60; seed++) seen.add(expandGenerator(GRAMMAR, seed))
		expect(seen.size).toBeGreaterThan(1)
	})

	test("the two {object} slots roll independently", () => {
		// Across seeds, at least one prompt must have two *different* objects.
		let foundDistinct = false
		for (let seed = 0; seed < 200 && !foundDistinct; seed++) {
			const m = expandGenerator(GRAMMAR, seed).match(/floating (.+) and (.+) symbols$/)
			if (m && m[1] !== m[2]) foundDistinct = true
		}
		expect(foundDistinct).toBe(true)
	})

	test("unknown placeholder is left literal", () => {
		expect(expandGenerator({ _: "hi {missing}" }, 1)).toBe("hi {missing}")
	})
})

describe("expandByName", () => {
	test("loads and expands the bundled manga generator", async () => {
		// Don't couple to the file's exact wording (it's user-editable) — just that it expands
		// to a non-trivial string with no leftover placeholders, deterministically.
		const out = await expandByName("manga", 7)
		expect(out.length).toBeGreaterThan(20)
		expect(out).not.toContain("{")
		expect(await expandByName("manga", 7)).toBe(out) // deterministic
	})

	test("rejects an unknown generator", async () => {
		await expect(expandByName("does-not-exist", 1)).rejects.toThrow(/unknown generator/)
	})

	test("rejects an unsafe name", async () => {
		await expect(expandByName("../secret", 1)).rejects.toThrow(/invalid generator name/)
	})
})
