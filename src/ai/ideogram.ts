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
	const el: ObjElement = { type: "obj", desc }
	if (opts.bbox) el.bbox = opts.bbox
	if (opts.colorPalette) el.color_palette = opts.colorPalette
	return el
}

/** A typography element — `text` is the literal string to render, `desc` describes it. */
export function text(text: string, desc: string, opts: ElementOptions = {}): TextElement {
	const el: TextElement = { type: "text", text, desc }
	if (opts.bbox) el.bbox = opts.bbox
	if (opts.colorPalette) el.color_palette = opts.colorPalette
	return el
}

export interface IdeogramPromptInput {
	/** 1-2 sentence summary of the whole scene. Strongly recommended. */
	highLevel?: string
	style?: IdeogramStyle
	background: string
	elements: IdeogramElement[]
}

/** Build a prompt from a flat, ergonomic input. */
export function ideogramPrompt(input: IdeogramPromptInput): IdeogramPrompt {
	const prompt: IdeogramPrompt = {
		compositional_deconstruction: {
			background: input.background,
			elements: input.elements,
		},
	}
	if (input.highLevel) prompt.high_level_description = input.highLevel
	if (input.style) prompt.style_description = input.style
	return prompt
}

export function serializeIdeogramPrompt(prompt: IdeogramPrompt): string {
	return JSON.stringify(prompt)
}
