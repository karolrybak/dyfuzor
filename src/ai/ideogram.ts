import type { Prompt } from "../schema/ideogram.ts"

/**
 * Typed builders for Ideogram-4 prompts. Types are derived from the arktype
 * schema (`../schema/ideogram.ts`) — the single source of truth — and re-exported under the
 * names used across the codebase.
 */

export type IdeogramPrompt = Prompt
export type IdeogramComposition = Prompt["compositional_deconstruction"]
export type IdeogramElement = IdeogramComposition["elements"][number]
export type ObjElement = Extract<IdeogramElement, { type: "obj" }>
export type TextElement = Extract<IdeogramElement, { type: "text" }>
export type IdeogramStyle = NonNullable<Prompt["style_description"]>

/** Uppercase hex color, e.g. `#00F0FF`. */
export type HexColor = `#${string}`
/** Bounding box `[y_min, x_min, y_max, x_max]` on a 0..1000 grid. */
export type BBox = [number, number, number, number]

export interface ElementOptions {
	bbox?: BBox
	colorPalette?: HexColor[]
}

/** A standard visual object element (`desc` describes it). */
export function obj(desc: string, opts: ElementOptions = {}): ObjElement {
	return {
		type: "obj",
		...(opts.bbox ? { bbox: opts.bbox } : {}),
		desc,
		...(opts.colorPalette ? { color_palette: opts.colorPalette } : {}),
	} as ObjElement
}

/** A typography element — `text` is the literal string to render, `desc` describes it. */
export function text(textVal: string, desc: string, opts: ElementOptions = {}): TextElement {
	return {
		type: "text",
		...(opts.bbox ? { bbox: opts.bbox } : {}),
		text: textVal,
		desc,
		...(opts.colorPalette ? { color_palette: opts.colorPalette } : {}),
	} as TextElement
}

export interface IdeogramPromptInput {
	/** 1-2 sentence summary of the whole scene. Strongly recommended. */
	highLevel?: string
	style?: IdeogramStyle
	background: string
	elements: IdeogramElement[]
}

/** Build a prompt from a flat, ergonomic input with guaranteed strict key ordering. */
export function ideogramPrompt(input: IdeogramPromptInput): IdeogramPrompt {
	return {
		...(input.highLevel ? { high_level_description: input.highLevel } : {}),
		...(input.style ? { style_description: input.style } : {}),
		compositional_deconstruction: {
			background: input.background,
			elements: input.elements,
		},
	}
}

export function serializeIdeogramPrompt(prompt: IdeogramPrompt): string {
	return JSON.stringify(prompt)
}