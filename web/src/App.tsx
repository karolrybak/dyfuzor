import { Excalidraw } from "@excalidraw/excalidraw"
import "@excalidraw/excalidraw/index.css"
import { useCallback, useRef, useState } from "react"
import type { GenerateRequest } from "../../src/protocol.ts"
import type { ModelId } from "../../src/types.ts"
import {
	type SceneElement,
	sceneDimensions,
	sceneToPrompt,
	type SizePreset,
} from "./scene-to-prompt.ts"
import { initialElements } from "./template.ts"
import { generateOverWs } from "./ws-client.ts"

const WS_URL = "ws://localhost:8787"

/** `local` drives the GPU over the WS server; `online` only copies the prompt JSON. */
type Mode = "local" | "online"
const DEFAULT_MODE: Mode = import.meta.env.VITE_DYFUZOR_MODE === "online" ? "online" : "local"

interface ExcalidrawApi {
	getSceneElements: () => readonly unknown[]
}

/** A square glyph whose size encodes the small/medium/large preset. */
function SizeGlyph({ px }: { px: number }) {
	const off = (20 - px) / 2
	return (
		<svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
			<rect x={off} y={off} width={px} height={px} rx="2" fill="currentColor" />
		</svg>
	)
}

const SIZE_PRESETS: { id: SizePreset; label: string; px: number }[] = [
	{ id: "small", label: "small (≤512)", px: 8 },
	{ id: "medium", label: "medium (~1 MP)", px: 13 },
	{ id: "large", label: "large (≤2048)", px: 18 },
]

export function App() {
	const apiRef = useRef<ExcalidrawApi | null>(null)
	const [mode, setMode] = useState<Mode>(DEFAULT_MODE)
	const [model, setModel] = useState<ModelId>("ideogram4-q4")
	const [busy, setBusy] = useState(false)
	const [imageUrl, setImageUrl] = useState<string | null>(null)
	const [status, setStatus] = useState("draw a scene, then generate or copy the prompt")
	const [promptJson, setPromptJson] = useState("")
	const [dims, setDims] = useState(() => ({ width: 1024, height: 1024 }))
	const [sizePreset, setSizePresetState] = useState<SizePreset>("medium")
	// Mirror the preset in a ref so the stable `onChange`/`buildPrompt` callbacks see it.
	const sizePresetRef = useRef<SizePreset>("medium")

	// Live image size from the scene frame's aspect ratio (cheap; no prompt build).
	const onSceneChange = useCallback((elements: readonly unknown[]) => {
		const next = sceneDimensions(elements as unknown as SceneElement[], sizePresetRef.current)
		setDims((prev) => (prev.width === next.width && prev.height === next.height ? prev : next))
	}, [])

	const setSizePreset = useCallback((preset: SizePreset) => {
		sizePresetRef.current = preset
		setSizePresetState(preset)
		const elements = apiRef.current?.getSceneElements()
		if (elements) setDims(sceneDimensions(elements as unknown as SceneElement[], preset))
	}, [])

	const buildPrompt = useCallback(() => {
		const api = apiRef.current
		if (!api) return null
		const elements = api.getSceneElements() as unknown as SceneElement[]
		const result = sceneToPrompt(elements, sizePresetRef.current)
		setPromptJson(JSON.stringify(result.prompt, null, 2))
		return result
	}, [])

	const generate = useCallback(async () => {
		const built = buildPrompt()
		if (!built) return
		const request: GenerateRequest = {
			type: "generate",
			model,
			prompt: built.prompt,
			width: built.width,
			height: built.height,
		}
		setBusy(true)
		setStatus("generating…")
		try {
			const result = await generateOverWs(WS_URL, request, (line) =>
				setStatus(line.trim().slice(-90)),
			)
			setImageUrl((prev) => {
				if (prev) URL.revokeObjectURL(prev)
				return URL.createObjectURL(result.blob)
			})
			setStatus(`done — seed ${result.seed}, ${result.totalSec}s`)
		} catch (err) {
			setStatus(err instanceof Error ? err.message : String(err))
		} finally {
			setBusy(false)
		}
	}, [buildPrompt, model])

	const copyPrompt = useCallback(async () => {
		const built = buildPrompt()
		if (!built) return
		try {
			await navigator.clipboard.writeText(JSON.stringify(built.prompt, null, 2))
			setStatus("prompt copied to clipboard ✓")
		} catch (err) {
			setStatus(err instanceof Error ? err.message : String(err))
		}
	}, [buildPrompt])

	return (
		<div className="app">
			<div className="canvas">
				<Excalidraw
					excalidrawAPI={(api) => {
						apiRef.current = api as unknown as ExcalidrawApi
					}}
					onChange={onSceneChange}
					initialData={{ elements: initialElements(), scrollToContent: true }}
				/>
			</div>
			<aside className="panel">
				<h1>dyfuzor</h1>
				<div className="row">
					<span>image size</span>
					<strong>
						{dims.width} × {dims.height}
					</strong>
				</div>
				<div className="sizes">
					{SIZE_PRESETS.map((p) => (
						<button
							key={p.id}
							type="button"
							className={sizePreset === p.id ? "active" : ""}
							title={p.label}
							aria-label={p.label}
							aria-pressed={sizePreset === p.id}
							onClick={() => setSizePreset(p.id)}
						>
							<SizeGlyph px={p.px} />
						</button>
					))}
				</div>
				<div className="modes">
					<button
						type="button"
						className={mode === "local" ? "active" : ""}
						onClick={() => setMode("local")}
					>
						Local (GPU)
					</button>
					<button
						type="button"
						className={mode === "online" ? "active" : ""}
						onClick={() => setMode("online")}
					>
						Online (copy)
					</button>
				</div>

				{mode === "local" ? (
					<>
						<label className="row">
							<span>model</span>
							<select value={model} onChange={(e) => setModel(e.target.value as ModelId)}>
								<option value="ideogram4-q4">ideogram4-q4 (fast)</option>
								<option value="ideogram4-q8">ideogram4-q8 (quality)</option>
							</select>
						</label>
						<button type="button" onClick={generate} disabled={busy}>
							{busy ? "generating…" : "Generuj"}
						</button>
					</>
				) : (
					<button type="button" onClick={copyPrompt}>
						Kopiuj prompt do schowka
					</button>
				)}

				<div className="status">{status}</div>

				{mode === "local" && imageUrl && (
					<a href={imageUrl} download="dyfuzor.png">
						<img className="result" src={imageUrl} alt="generated result" />
					</a>
				)}
				{promptJson && (
					<details open={mode === "online"}>
						<summary>prompt JSON</summary>
						<pre>{promptJson}</pre>
					</details>
				)}
			</aside>
		</div>
	)
}
