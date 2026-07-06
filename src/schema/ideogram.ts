import { scope } from "arktype"

/**
 * Authoritative Ideogram-4 prompt schema (arktype) — single source of truth for
 * both the runtime validator and the inferred TypeScript types.
 */
export const ideogram = scope({
	// Helpers
	HexColor: "/^#[0-9A-F]{6}$/",
	BboxCoord: "0 <= number <= 1000",
	// Tuples are array literals in arktype, not strings.
	Bbox: ["BboxCoord", "BboxCoord", "BboxCoord", "BboxCoord"],

	// Photographic style (requires `photo`, no `art_style`)
	PhotoStyle: {
		aesthetics: "string",
		lighting: "string",
		medium: "'photograph'",
		photo: "string",
		"color_palette?": "HexColor[] <= 16",
	},

	// Graphic / artistic style (requires `art_style`, no `photo`)
	ArtStyle: {
		aesthetics: "string",
		lighting: "string",
		medium: "string",
		art_style: "string",
		"color_palette?": "HexColor[] <= 16",
	},

	StyleDescription: "PhotoStyle | ArtStyle",

	// Composition elements (discriminated on `type`)
	ObjElement: {
		type: "'obj'",
		"bbox?": "Bbox",
		desc: "string",
		"color_palette?": "HexColor[] <= 5",
	},

	TextElement: {
		type: "'text'",
		"bbox?": "Bbox",
		text: "string",
		desc: "string",
		"color_palette?": "HexColor[] <= 5",
	},

	Element: "ObjElement | TextElement",

	CompositionalDeconstruction: {
		background: "string",
		elements: "Element[]",
	},

	// Top-level prompt
	Prompt: {
		"high_level_description?": "string",
		"style_description?": "StyleDescription",
		compositional_deconstruction: "CompositionalDeconstruction",
	},
})

export const {Prompt, StyleDescription} = ideogram.export()
export type Prompt = typeof Prompt.infer
export type StyleDescription = typeof StyleDescription.infer
