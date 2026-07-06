import {
	type BBox,
	type IdeogramElement,
	type IdeogramPrompt,
	type IdeogramPromptInput,
	type IdeogramStyle,
	ideogramPrompt,
} from "../ai/ideogram.ts"

export const SCENE_LINK = "dyfuzor:scene"

export interface SceneElement {
	id: string
	type: string
	x: number
	y: number
	width: number
	height: number
	link?: string | null
	containerId?: string | null
	text?: string
	originalText?: string | null
	strokeColor?: string | null
	backgroundColor?: string | null
	locked?: boolean
	customData?: Record<string, any> | null
}

interface Frame {
	x: number
	y: number
	w: number
	h: number
}

export interface SceneResult {
	prompt: IdeogramPrompt
	width: number
	height: number
	aspectRatio?: string
}

export interface SceneMetadata {
	highLevel?: string
	background: string
	aesthetics: string
	lighting: string
	medium: string
	photo?: string
	artStyle?: string
}

/**
 * The scene-level panel fields, stored on the locked `dyfuzor:scene` frame element's
 * `customData.scene` so they round-trip through the saved `.excalidraw` file just like
 * per-element descriptions do.
 */
export interface ScenePanelMeta {
	highLevel: string
	background: string
	aesthetics: string
	lighting: string
	isPhoto: boolean
	photo: string
	medium: string
	artStyle: string
}

export const SCENE_META_DEFAULTS: ScenePanelMeta = {
	highLevel: "",
	background: "",
	aesthetics: "",
	lighting: "",
	isPhoto: true,
	photo: "",
	medium: "illustration",
	artStyle: "",
}

/** Read the scene-level metadata persisted on the frame element (defaults if absent). */
export function readSceneMeta(elements: SceneElement[]): ScenePanelMeta {
	const raw = findFrameElement(elements)?.customData?.["scene"]
	return raw && typeof raw === "object"
		? { ...SCENE_META_DEFAULTS, ...raw }
		: { ...SCENE_META_DEFAULTS }
}

/** Is this customData.type a scene element we should emit? The Excalidraw shape is irrelevant. */
function isSceneType(t: unknown): t is "box" | "text" {
	return t === "box" || t === "text"
}

function clamp1000(value: number): number {
	return Math.max(0, Math.min(1000, Math.round(value)))
}

function toBBox(el: SceneElement, frame: Frame): BBox {
	const x0 = ((el.x - frame.x) / frame.w) * 1000
	const y0 = ((el.y - frame.y) / frame.h) * 1000
	const x1 = ((el.x + el.width - frame.x) / frame.w) * 1000
	const y1 = ((el.y + el.height - frame.y) / frame.h) * 1000
	return [clamp1000(y0), clamp1000(x0), clamp1000(y1), clamp1000(x1)]
}

function centerInside(el: SceneElement, f: Frame): boolean {
	const cx = el.x + el.width / 2
	const cy = el.y + el.height / 2
	return cx >= f.x && cx <= f.x + f.w && cy >= f.y && cy <= f.y + f.h
}

function normHex(color: string | null | undefined): string | null {
	if (!color) return null
	let s = color.trim().toLowerCase()
	if (!s || s === "transparent") return null
	if (/^#[0-9a-f]{3}$/.test(s)) {
		s = `#${s
			.slice(1)
			.split("")
			.map((c) => c + c)
			.join("")}`
	}
	if (!/^#[0-9a-f]{6}$/.test(s)) return null
	return s.toUpperCase()
}

function findFrameElement(elements: SceneElement[]): SceneElement | undefined {
	const sceneRects = elements.filter(
		(e) => e.type === "rectangle" && e.link === SCENE_LINK,
	)
	return sceneRects.find((e) => e.locked) ?? sceneRects[0]
}

function frameDimensions(frame: Frame): { width: number; height: number } {
	const snap = (n: number) => Math.min(2048, Math.max(16, Math.round(n / 16) * 16))
	return { width: snap(frame.w), height: snap(frame.h) }
}

export function sceneDimensions(elements: SceneElement[]): { width: number; height: number } {
	const frameEl = findFrameElement(elements)
	const frame = frameEl 
		? { x: frameEl.x, y: frameEl.y, w: frameEl.width, h: frameEl.height }
		: { x: 0, y: 0, w: 1000, h: 1000 }
	return frameDimensions(frame)
}

export function sceneToPrompt(
	elements: SceneElement[],
	metadata: SceneMetadata,
): SceneResult {
	const frameEl = findFrameElement(elements)
	const frame = frameEl 
		? { x: frameEl.x, y: frameEl.y, w: frameEl.width, h: frameEl.height }
		: { x: 0, y: 0, w: 1000, h: 1000 }

	const objects: IdeogramElement[] = []
	const texts: IdeogramElement[] = []

	// Fully metadata-driven: an element is part of the prompt purely because its
	// customData.type is "box" or "text" — its Excalidraw object kind is never inspected.
	const drawn = elements.filter(
		(e) => isSceneType(e.customData?.["type"]) && centerInside(e, frame),
	)

	for (const el of drawn) {
		const bbox = toBBox(el, frame)

		// Element palette from customData (or fall back to its own stroke/fill swatches).
		const customPalette = el.customData?.["palette"]
		const swatches = Array.isArray(customPalette) && customPalette.length > 0
			? (customPalette.map((c) => normHex(c)).filter(Boolean) as string[]) : []
		const colorPalette = swatches.length > 0
			? { color_palette: swatches.slice(0, 5) as `#${string}`[] }
			: {}

		const desc = String(el.customData?.["desc"] ?? "").replace(/\s+/g, " ").trim()

		if (el.customData?.["type"] === "text") {
			const textVal = String(el.customData?.["text"] ?? "").trim()
			if (!textVal) continue
			// Zachowanie dokładnego schematu i kolejności kluczy dla elementu tekstowego
			texts.push({
				type: "text",
				bbox,
				text: textVal,
				desc: desc || textVal,
				...colorPalette,
			})
		} else {
			if (!desc) continue
			// Zachowanie dokładnego schematu i kolejności kluczy dla elementu graficznego
			objects.push({
				type: "obj",
				bbox,
				desc,
				...colorPalette,
			})
		}
	}

	const input: IdeogramPromptInput = {
		background: metadata.background,
		elements: [...objects, ...texts],
	}
	if (metadata.highLevel) {
		input.highLevel = metadata.highLevel
	}

	// 1. Wyciągnięcie palety globalnej ze struktury customData ramki
	const globalPalRaw = frameEl?.customData?.["palette"]
	const stylePalette = Array.isArray(globalPalRaw) && globalPalRaw.length > 0
		? { color_palette: globalPalRaw.map(c => normHex(c)).filter(Boolean).slice(0, 16) as `#${string}`[] }
		: {}

	// 2. Budowanie struktury stylu z rygorystyczną kolejnością kluczy
	let style: IdeogramStyle | undefined

	if (metadata.photo) {
		style = {
			aesthetics: metadata.aesthetics,
			lighting: metadata.lighting,
			photo: metadata.photo,
			medium: "photograph",
			...stylePalette,
		}
	} else if (metadata.artStyle && metadata.medium) {
		style = {
			aesthetics: metadata.aesthetics,
			lighting: metadata.lighting,
			medium: metadata.medium,
			art_style: metadata.artStyle,
			...stylePalette,
		}
	}

	if (style) {
		input.style = style
	}

	return { prompt: ideogramPrompt(input), ...frameDimensions(frame) }
}