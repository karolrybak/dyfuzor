import { Excalidraw, convertToExcalidrawElements } from "@excalidraw/excalidraw"
import "@excalidraw/excalidraw/index.css"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { PaletteEditor } from "./PaletteEditor.tsx"
import { type SceneElement, type SceneMetadata, SCENE_LINK, readSceneMeta, sceneToPrompt } from "../../src/scene/scene-to-prompt.ts"
import { initialElements } from "./template.ts"

interface ExcalidrawApi {
	getSceneElements: () => readonly unknown[]
	updateScene: (payload: any) => void
}

interface SceneProps {
	/** Receives the serialized Ideogram JSON whenever the scene changes (drives the Tools prompt). */
	onPrompt: (json: string) => void
	/** Receives the frame-derived output size whenever the scene changes (drives the Tools size). */
	onSize: (width: number, height: number) => void
}

export function Scene({ onPrompt, onSize }: SceneProps) {
	const apiRef = useRef<ExcalidrawApi | null>(null)

	const [elements, setElements] = useState<SceneElement[]>(
		() => initialElements() as unknown as SceneElement[]
	)
	const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({})

	// Scene-level fields are seeded from the template frame's customData.scene so an
	// imported/saved scene round-trips its description, not just per-element descriptions.
	const initialMeta = useMemo(
		() => readSceneMeta(initialElements() as unknown as SceneElement[]),
		[]
	)

	const [highLevel, setHighLevel] = useState(initialMeta.highLevel)
	const [background, setBackground] = useState(initialMeta.background)
	const [aesthetics, setAesthetics] = useState(initialMeta.aesthetics)
	const [lighting, setLighting] = useState(initialMeta.lighting)

	const [isPhoto, setIsPhoto] = useState(initialMeta.isPhoto)
	const [photo, setPhoto] = useState(initialMeta.photo)
	const [medium, setMedium] = useState(initialMeta.medium)
	const [artStyle, setArtStyle] = useState(initialMeta.artStyle)

	// Last scene-meta we synced in either direction (serialized), so the persist (state→frame) and
	// hydrate (frame→state) effects below can tell their own writes apart from an external load
	// and never ping-pong.
	const syncedSceneRef = useRef<string>(JSON.stringify(initialMeta))

	// Ensure the scene has a `dyfuzor:scene` frame. Older / hand-made scenes (or ones whose
	// frame uses a different link) have none, which leaves size, palette and scene-meta without
	// an anchor — so we inject a default locked 1024×1024 frame at the origin.
	useEffect(() => {
		const api = apiRef.current
		if (!api) return
		const current = api.getSceneElements() as SceneElement[]
		if (current.some((e) => e.type === "rectangle" && e.link === SCENE_LINK)) return
		const created = convertToExcalidrawElements(
			[
				{
					type: "rectangle",
					x: 0,
					y: 0,
					width: 1024,
					height: 1024,
					strokeColor: "#306c21",
					strokeWidth: 2,
					locked: true,
					link: SCENE_LINK,
				},
			] as any,
			{ regenerateIds: false },
		) as unknown as SceneElement[]
		const next = [...created, ...current]
		api.updateScene({ elements: next })
		setElements(next)
	}, [elements])

	// Persist the scene-level fields onto the locked `dyfuzor:scene` frame element, so
	// saving the .excalidraw file captures the whole scene description alongside the elements.
	useEffect(() => {
		const api = apiRef.current
		if (!api) return
		const scene = { highLevel, background, aesthetics, lighting, isPhoto, photo, medium, artStyle }
		const str = JSON.stringify(scene)
		if (str === syncedSceneRef.current) return // already on the frame (incl. a just-hydrated load)
		const current = api.getSceneElements() as SceneElement[]
		let changed = false
		const next = current.map((el) => {
			if (el.type === "rectangle" && el.link === SCENE_LINK) {
				changed = true
				return { ...el, customData: { ...el.customData, scene } }
			}
			return el
		})
		if (changed) {
			syncedSceneRef.current = str
			api.updateScene({ elements: next })
		}
	}, [highLevel, background, aesthetics, lighting, isPhoto, photo, medium, artStyle])

	// Hydrate the scene-level fields from the frame whenever an externally-loaded scene carries a
	// different `customData.scene` (e.g. opening a saved .excalidraw). Our own persist writes match
	// `syncedSceneRef`, so they're skipped here — only genuine loads re-fill the panel.
	useEffect(() => {
		const meta = readSceneMeta(elements)
		const str = JSON.stringify(meta)
		if (str === syncedSceneRef.current) return
		syncedSceneRef.current = str
		setHighLevel(meta.highLevel)
		setBackground(meta.background)
		setAesthetics(meta.aesthetics)
		setLighting(meta.lighting)
		setIsPhoto(meta.isPhoto)
		setPhoto(meta.photo)
		setMedium(meta.medium)
		setArtStyle(meta.artStyle)
	}, [elements])

	// Memoizacja initialData zapobiega niepotrzebnemu odświeżaniu Excalidraw
	const initialData = useMemo(() => ({
		elements: initialElements(),
		scrollToContent: true
	}), [])

	// Any element can carry a description — not just rectangles. We list everything the user can
	// tag: not the locked frame, and not bound text labels (those belong to their container).
	const { selectableElements, frameElement } = useMemo(() => {
		const frame = elements.find((e) => e.type === "rectangle" && e.link === SCENE_LINK)
		const selectable = elements.filter(
			(e) => !e.locked && e.link !== SCENE_LINK && !e.containerId,
		)
		return { selectableElements: selectable, frameElement: frame }
	}, [elements])

	// Read global palette from locked Frame element
	const globalPalette = useMemo(() => {
		const raw = frameElement?.customData?.palette
		return Array.isArray(raw) ? (raw as string[]) : []
	}, [frameElement])

	const selectedElements = useMemo(() => {
		return selectableElements.filter((el) => !!selectedIds[el.id])
	}, [selectableElements, selectedIds])

	const onChange = useCallback((els: readonly unknown[], appState: any) => {
		const sceneEls = els as SceneElement[]
		setElements(sceneEls)

		// Porównaj stary i nowy stan zaznaczenia (płytkie porównanie), aby uniknąć pętli renderowania
		if (appState && appState.selectedElementIds) {
			setSelectedIds((prev) => {
				const next = appState.selectedElementIds
				const prevKeys = Object.keys(prev)
				const nextKeys = Object.keys(next)
				
				if (prevKeys.length !== nextKeys.length) return next
				for (const key of prevKeys) {
					if (prev[key] !== next[key]) return next
				}
				return prev // Zwrócenie tej samej referencji zapobiega ponownemu renderowaniu w React
			})
		} else {
			setSelectedIds((prev) => (Object.keys(prev).length === 0 ? prev : {}))
		}
	}, [])

	// Merge a patch into one element's customData. Everything that drives the Ideogram
	// JSON (type / text / desc / palette) lives here, so generation never inspects the
	// Excalidraw object kind.
	const patchElementData = useCallback((id: string, data: Record<string, any>) => {
		const api = apiRef.current
		if (!api) return
		const currentElements = api.getSceneElements() as SceneElement[]
		const nextElements = currentElements.map((el) =>
			el.id === id ? { ...el, customData: { ...el.customData, ...data } } : el
		)
		api.updateScene({ elements: nextElements })
		setElements(nextElements)
	}, [])

	// Update global scene palette (linked to Frame)
	const updateFramePalette = useCallback((newPalette: string[]) => {
		const api = apiRef.current
		if (!api) return
		const currentElements = api.getSceneElements() as SceneElement[]
		const nextElements = currentElements.map((el) => {
			if (el.type === "rectangle" && el.link === SCENE_LINK) {
				return { ...el, customData: { ...el.customData, palette: newPalette } }
			}
			return el
		})
		api.updateScene({ elements: nextElements })
		setElements(nextElements)
	}, [])

	// Build the Ideogram prompt + output size continuously from the live scene, then push both
	// up to the Tools panel: the prompt drives its query field, the size drives its W/H inputs.
	const built = useMemo(() => {
		const metadata = {
			highLevel: highLevel.trim() || undefined,
			background: background.trim(),
			aesthetics: aesthetics.trim(),
			lighting: lighting.trim(),
			medium: isPhoto ? "photograph" : medium,
			photo: isPhoto ? photo.trim() : undefined,
			artStyle: isPhoto ? undefined : artStyle.trim(),
		}
		return sceneToPrompt(elements, metadata as SceneMetadata)
	}, [elements, highLevel, background, aesthetics, lighting, isPhoto, photo, medium, artStyle])

	useEffect(() => {
		onPrompt(JSON.stringify(built.prompt, null, 2))
		onSize(built.width, built.height)
	}, [built, onPrompt, onSize])

	return (
		<div className="scene">
			<div className="canvas">
				<Excalidraw
					excalidrawAPI={(api) => {
						apiRef.current = api as unknown as ExcalidrawApi
					}}
					onChange={onChange}
					initialData={initialData}
					onLinkOpen={(_buelement, event) => {
						console.log("LINK OPEN PREVENTED!")
						event.preventDefault();
						return false;
					}}
				/>
			</div>

			<aside className="side">
				<label className="col">
					<span>Global Color Palette (Max 16)</span>
					<PaletteEditor palette={globalPalette} onChange={updateFramePalette} max={16} />
				</label>

				<label className="col">
					<span>High-Level Description</span>
					<textarea
						rows={2}
						value={highLevel}
						onChange={(e) => setHighLevel(e.target.value)}
						placeholder="One-sentence summary of the entire image..."
					/>
				</label>

				<label className="col">
					<span>Background Description</span>
					<textarea
						rows={3}
						value={background}
						onChange={(e) => setBackground(e.target.value)}
						placeholder="Describe the environment or background scene..."
					/>
				</label>

				<div className="row-inputs">
					<label className="col">
						<span>Aesthetics</span>
						<textarea
							rows={3}
							value={aesthetics}
							onChange={(e) => setAesthetics(e.target.value)}
							placeholder="warm, playful, moody"
						/>
					</label>
					<label className="col">
						<span>Lighting</span>
						<textarea
							rows={3}
							value={lighting}
							onChange={(e) => setLighting(e.target.value)}
							placeholder="soft shadows, golden hour"
						/>
					</label>
				</div>

				<label className="row-toggle">
					<input
						type="checkbox"
						checked={isPhoto}
						onChange={(e) => setIsPhoto(e.target.checked)}
					/>
					<span>Photographic Output</span>
				</label>

				{isPhoto ? (
					<label className="col">
						<span>Camera & Lens Details</span>
						<textarea
							rows={4}
							value={photo}
							onChange={(e) => setPhoto(e.target.value)}
							placeholder="shallow depth of field, 85mm lens"
						/>
					</label>
				) : (
					<div className="row-inputs">
						<label className="col">
							<span>Medium</span>
							<select value={medium} onChange={(e) => setMedium(e.target.value)}>
								<option value="illustration">Illustration</option>
								<option value="3d_render">3D Render</option>
								<option value="painting">Painting</option>
								<option value="graphic_design">Graphic Design</option>
							</select>
						</label>
						<label className="col">
							<span>Art Style Description</span>
							<textarea
								rows={3}
								value={artStyle}
								onChange={(e) => setArtStyle(e.target.value)}
								placeholder="flat vector, bold outlines"
							/>
						</label>
					</div>
				)}

				<div className="elements-list">
					{(
						selectedElements.map((el) => {
							const elType: "box" | "text" = el.customData?.type === "text" ? "text" : "box"
							const currentDesc = el.customData?.desc || ""
							const currentText = el.customData?.text || ""
							const rawPalette = el.customData?.palette
							const elementPalette = Array.isArray(rawPalette) ? (rawPalette as string[]) : []

							return (
								<div key={el.id} className="element-row">
									<div className="element-header">
										<select
											className="element-type"
											value={elType}
											onChange={(e) => patchElementData(el.id, { type: e.target.value })}
										>
											<option value="box">Box</option>
											<option value="text">Text</option>
										</select>
										<span className="element-badge">
											Pos: {Math.round(el.x)},{Math.round(el.y)}
											Size: {Math.round(el.width)}x{Math.round(el.height)}
										</span>
									</div>

									{elType === "text" && (
										<input
											type="text"
											placeholder="Literal text to render"
											value={currentText}
											onChange={(e) =>
												patchElementData(el.id, { type: "text", text: e.target.value })
											}
										/>
									)}

									<textarea
										placeholder={
											elType === "text"
												? "Description of text element (Defaults to literal text)"
												: "Description of object (Required)"
										}
										value={currentDesc}
										onChange={(e) =>
											patchElementData(el.id, { desc: e.target.value, type: elType })
										}
									/>

									{/* Element specific color palette editor (Max 5) */}
									<label className="col" style={{ marginTop: "6px" }}>
										<span style={{ fontSize: "11px", fontWeight: "600", color: "#666" }}>
											Element Palette (Max 5)
										</span>
										<PaletteEditor
											palette={elementPalette}
											onChange={(newPal) => patchElementData(el.id, { palette: newPal })}
											max={5}
										/>
									</label>
								</div>
							)
						})
					)}
				</div>
			</aside>
		</div>
	)
}