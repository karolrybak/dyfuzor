import { convertToExcalidrawElements } from "@excalidraw/excalidraw"
import { SCENE_LINK, type SceneElement } from "../../src/scene/scene-to-prompt.ts"

export interface PromptToSceneResult {
	elements: SceneElement[]
	metadata: {
		highLevel: string
		background: string
		aesthetics: string
		lighting: string
		isPhoto: boolean
		photo: string
		medium: string
		artStyle: string
	}
}

function genId(): string {
	return Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15)
}

export function promptToScene(jsonText: string): PromptToSceneResult {
	let prompt: any = {}
	try {
		prompt = JSON.parse(jsonText)
	} catch (err) {
		throw new Error("Invalid JSON structure provided.")
	}

	const style = prompt.style_description || {}
	// Pobranie zaimportowanej palety globalnej
	const globalPalette = style.color_palette || []

	const compDeconstruct = prompt.compositional_deconstruction || {}
	const inputElements = compDeconstruct.elements || []

	const isPhoto = style.medium === "photograph" || !!style.photo

	const metadata = {
		highLevel: prompt.high_level_description || "",
		background: compDeconstruct.background || "",
		aesthetics: style.aesthetics || "",
		lighting: style.lighting || "",
		isPhoto,
		photo: style.photo || "",
		medium: isPhoto ? "photograph" : (style.medium || "illustration"),
		artStyle: style.art_style || "",
	}

	const frameW = 1024
	const frameH = 1024
	const frameId = genId()

	const skeletons: any[] = [
		{
			id: frameId,
			type: "rectangle",
			x: 0,
			y: 0,
			width: frameW,
			height: frameH,
			strokeColor: "#306c21",
            hasBackground: true,
			strokeWidth: 2,
			locked: true,
			link: SCENE_LINK,
			// Globalna paleta + opis sceny zapisane w customData ramki głównej,
			// dzięki czemu wszystko round-trippuje przez plik .excalidraw.
			customData: { palette: globalPalette, scene: metadata }
		}
	]

	for (const inputEl of inputElements) {
		const bbox = inputEl.bbox || [200, 200, 800, 800]
		const [yMin, xMin, yMax, xMax] = bbox

		const x = (xMin / 1000) * frameW
		const y = (yMin / 1000) * frameH
		const w = ((xMax - xMin) / 1000) * frameW
		const h = ((yMax - yMin) / 1000) * frameH

		const rectId = genId()
		const palette = inputEl.color_palette || []
		const strokeColor = "#1e1e1e"

		if (inputEl.type === "text") {
			skeletons.push({
				id: rectId,
				type: "rectangle",
				x,
				y,
				width: w,
				height: h,
				strokeColor,
                backgroundColor: "#cdf5ff",
				customData: {
					type: "text",
					text: inputEl.text || "",
					desc: inputEl.desc || "",
					palette: palette
				},
				label: {
					text: inputEl.text || "TEXT",
					strokeColor,
				},
			})
		} else {
			skeletons.push({
				id: rectId,
				type: "rectangle",
				x,
				y,
				width: w,
				height: h,
				strokeColor,
                backgroundColor: "#55598a",
				customData: {
					type: "box",
					desc: inputEl.desc || "",
					palette: palette
				},
			})
		}
	}

	const elements = convertToExcalidrawElements(skeletons, { regenerateIds: false }) as SceneElement[]

	return {
		elements,
		metadata,
	}
}