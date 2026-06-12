import type { ExcalidrawInitialDataState } from "@excalidraw/excalidraw/types"
// The hand-designed template at the repo root is the starter scene (`?raw` inlines it).
import templateRaw from "../../template.excalidraw?raw"

/** Starter Excalidraw scene; `scene-to-prompt.ts` turns it into an Ideogram prompt. */
export function initialElements(): NonNullable<ExcalidrawInitialDataState["elements"]> {
	const scene = JSON.parse(templateRaw) as ExcalidrawInitialDataState
	return scene.elements ?? []
}
