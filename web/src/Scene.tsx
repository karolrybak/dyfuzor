import { Excalidraw } from "@excalidraw/excalidraw"
import "@excalidraw/excalidraw/index.css"
import { useCallback, useRef, useState } from "react"
import type { ModelId } from "../../src/ai/types.ts"
import type { ClientRequest } from "../../src/schema/websocket.ts"
import { type SceneElement, sceneDimensions, sceneToPrompt } from "./scene-to-prompt.ts"
import { initialElements } from "./template.ts"
import { abortAll, runOverWs } from "./ws-client.ts"

interface ExcalidrawApi {
	getSceneElements: () => readonly unknown[]
}

/** Excalidraw scene → Ideogram structured prompt → generate over WS (or copy the JSON). */
export function Scene() {
	const apiRef = useRef<ExcalidrawApi | null>(null)
	const [model, setModel] = useState<ModelId>("ideogram4-q4")
	const [dims, setDims] = useState(() => ({ width: 1024, height: 1024 }))
	const [busy, setBusy] = useState(false)
	const [status, setStatus] = useState("draw a scene, then generate or copy the Ideogram JSON")
	const [imageUrl, setImageUrl] = useState<string | null>(null)
	const [promptJson, setPromptJson] = useState("")

	// Output size = the frame's size (snapped to ×16, 16–2048). Resize the frame to change it.
	const onChange = useCallback((els: readonly unknown[]) => {
		const next = sceneDimensions(els as unknown as SceneElement[])
		setDims((prev) => (prev.width === next.width && prev.height === next.height ? prev : next))
	}, [])

	const build = useCallback(() => {
		const api = apiRef.current
		if (!api) return null
		const r = sceneToPrompt(api.getSceneElements() as unknown as SceneElement[])
		setPromptJson(JSON.stringify(r.prompt, null, 2))
		return r
	}, [])

	const generate = useCallback(async () => {
		const b = build()
		if (!b) return
		setBusy(true)
		setStatus("generating…")
		try {
			const req: ClientRequest = {
				type: "generate",
				model,
				prompt: b.prompt,
				width: b.width,
				height: b.height,
			}
			const res = await runOverWs(req, (l) => setStatus(l.trim().slice(-100)))
			if (res.kind === "image") {
				setImageUrl((prev) => {
					if (prev) URL.revokeObjectURL(prev)
					return URL.createObjectURL(res.blob)
				})
				setStatus(`done — seed ${res.seed}, ${res.totalSec}s`)
			} else {
				setStatus("unexpected text result (Scene expects an image model)")
			}
		} catch (err) {
			setStatus(err instanceof Error ? err.message : String(err))
		} finally {
			setBusy(false)
		}
	}, [build, model])

	const copyJson = useCallback(async () => {
		const b = build()
		if (!b) return
		try {
			await navigator.clipboard.writeText(JSON.stringify(b.prompt, null, 2))
			setStatus("Ideogram JSON copied ✓")
		} catch (err) {
			setStatus(err instanceof Error ? err.message : String(err))
		}
	}, [build])

	return (
		<div className="scene">
			<div className="canvas">
				<Excalidraw
					excalidrawAPI={(api) => {
						apiRef.current = api as unknown as ExcalidrawApi
					}}
					onChange={onChange}
					initialData={{ elements: initialElements(), scrollToContent: true }}
				/>
			</div>
			<aside className="side">
				<div className="row">
					<span>image size</span>
					<strong>
						{dims.width} × {dims.height}
					</strong>
				</div>
				<label className="row">
					<span>model</span>
					<select value={model} onChange={(e) => setModel(e.target.value as ModelId)}>
						<option value="ideogram4-q4">ideogram4-q4 (fast)</option>
						<option value="ideogram4-q8">ideogram4-q8 (quality)</option>
					</select>
				</label>
				<button type="button" className={busy ? "stop" : ""} onClick={busy ? abortAll : generate}>
					{busy ? "Stop" : "Generuj"}
				</button>
				<button type="button" className="secondary" onClick={copyJson}>
					Copy Ideogram JSON
				</button>
				<div className="status">{status}</div>
				{imageUrl && (
					<a href={imageUrl} download="dyfuzor.png">
						<img className="result" src={imageUrl} alt="result" />
					</a>
				)}
				{promptJson && (
					<details>
						<summary>prompt JSON</summary>
						<pre className="result-text">{promptJson}</pre>
					</details>
				)}
			</aside>
		</div>
	)
}
