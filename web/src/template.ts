import type { ExcalidrawInitialDataState } from "@excalidraw/excalidraw/types"
// The hand-designed Excalidraw template (repo root) is the single source of truth for
// the starter scene. `?raw` inlines it as a string at build time (see vite-env / fs.allow).
import templateRaw from "../../template.excalidraw?raw"

/**
 * Starter scene loaded from `template.excalidraw`: a locked `dyfuzor:scene` frame on the
 * right (its aspect ratio drives output size), a left-hand panel of linked fields
 * (`dyfuzor:title|aesthetics|lighting|medium|art_style|photo`), a `dyfuzor:palette` box of
 * color swatches, and a few example elements inside the frame. Edit the boxes; the mapper
 * in `scene-to-prompt.ts` turns the scene into an Ideogram prompt.
 */
export function initialElements(): NonNullable<ExcalidrawInitialDataState["elements"]> {
	const scene = JSON.parse(templateRaw) as ExcalidrawInitialDataState
	return scene.elements ?? []
}
