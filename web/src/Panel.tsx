import { useCallback, useEffect, useRef, useState } from "react"
import type { CatalogTask } from "../../src/schema/catalog.ts"
import type { ClientRequest } from "../../src/schema/websocket.ts"
import { type LoraSel, LoraPicker } from "./LoraPicker.tsx"
import { abortAll, fileToDataUrl, runOverWs } from "./ws-client.ts"

const SIZES = { small: 512, medium: 1024, large: 1536 } as const
type Size = keyof typeof SIZES

type Result = { kind: "image"; url: string } | { kind: "text"; text: string } | null

export function Panel() {
	// The server's /catalog is the single source of truth for tasks → models (and which inputs each
	// needs). We fetch it once and build every selector from it, so nothing here is hand-kept.
	const [tasks, setTasks] = useState<CatalogTask[] | null>(null)
	const [task, setTask] = useState<string>("")
	const [model, setModel] = useState<string>("")
	const [size, setSize] = useState<Size>("medium")
	const [prompt, setPrompt] = useState("")
	const [schema, setSchema] = useState("")
	const [maxTokens, setMaxTokens] = useState(512)
	const [image, setImage] = useState<string | null>(null)
	const [loras, setLoras] = useState<LoraSel[]>([])
	const [busy, setBusy] = useState(false)
	const [status, setStatus] = useState("loading catalog…")
	const [result, setResult] = useState<Result>(null)
	const fileRef = useRef<HTMLInputElement>(null)

	const def = tasks?.find((t) => t.id === task)

	// Load the catalog on mount and select the first task/model.
	useEffect(() => {
		void (async () => {
			try {
				const res = await fetch("/catalog")
				const data = (await res.json()) as { tasks: CatalogTask[] }
				setTasks(data.tasks)
				const first = data.tasks[0]
				if (first) {
					setTask(first.id)
					setModel(first.models[0]?.id ?? "")
				}
				setStatus("pick a task, type a prompt, run")
			} catch (err) {
				setStatus(`failed to load catalog: ${err instanceof Error ? err.message : String(err)}`)
			}
		})()
	}, [])

	const chooseTask = useCallback(
		(id: string) => {
			setTask(id)
			setModel(tasks?.find((t) => t.id === id)?.models[0]?.id ?? "")
			setResult(null)
		},
		[tasks],
	)

	const loadImage = useCallback(async (file: Blob | undefined) => {
		if (file && file.type.startsWith("image/")) setImage(await fileToDataUrl(file))
	}, [])

	// Ctrl+V anywhere pastes an image.
	useEffect(() => {
		const onPaste = (e: ClipboardEvent) => {
			const item = Array.from(e.clipboardData?.items ?? []).find((i) => i.type.startsWith("image/"))
			void loadImage(item?.getAsFile() ?? undefined)
		}
		document.addEventListener("paste", onPaste)
		return () => document.removeEventListener("paste", onPaste)
	}, [loadImage])

	const buildRequest = useCallback((): ClientRequest => {
		if (!def) throw new Error("no task selected")
		const req: Record<string, unknown> =
			def.output === "image"
				? { type: "generate", model, prompt }
				: { type: "complete", model, prompt }
		// Only plain text-to-image takes a size; edit derives it from the reference image.
		if (def.id === "generate") {
			req.width = SIZES[size]
			req.height = SIZES[size]
		}
		if (def.id === "edit" && image) req.refImages = image
		if (def.id === "vision" && image) req.image = image
		if (def.supportsLoras && loras.length) req.loras = loras
		if (def.supportsSchema && schema.trim()) req.schema = schema.trim()
		if (def.output === "text") req.maxTokens = maxTokens
		return req as unknown as ClientRequest
	}, [def, model, prompt, size, image, loras, schema, maxTokens])

	const run = useCallback(async () => {
		if (!def) return
		if (def.needsImage && !image) {
			setStatus("this task needs an input image")
			return
		}
		setBusy(true)
		setStatus("running…")
		setResult(null)
		try {
			const res = await runOverWs(buildRequest(), (line) => setStatus(line.trim().slice(-120)))
			if (res.kind === "image") {
				setResult((prev) => {
					if (prev?.kind === "image") URL.revokeObjectURL(prev.url)
					return { kind: "image", url: URL.createObjectURL(res.blob) }
				})
				setStatus(`done — seed ${res.seed}, ${res.totalSec}s`)
			} else {
				const text = res.json != null ? JSON.stringify(res.json, null, 2) : res.text
				setResult({ kind: "text", text })
				setStatus(`done — ${res.tokens ?? "?"} tokens`)
			}
		} catch (err) {
			setStatus(err instanceof Error ? err.message : String(err))
		} finally {
			setBusy(false)
		}
	}, [def, image, buildRequest])

	if (!tasks || !def) {
		return (
			<div className="app">
				<div className="status">{status}</div>
			</div>
		)
	}

	return (
		<div className="app">
			<div className="selects">
				<label>
					<span>task</span>
					<select value={task} onChange={(e) => chooseTask(e.target.value)}>
						{tasks.map((t) => (
							<option key={t.id} value={t.id}>
								{t.label}
							</option>
						))}
					</select>
				</label>
				<label>
					<span>model</span>
					<select value={model} onChange={(e) => setModel(e.target.value)}>
						{def.models.map((m) => (
							<option key={m.id} value={m.id} title={m.description}>
								{m.id}
							</option>
						))}
					</select>
				</label>
				<label>
					<span>size</span>
					<select
						value={size}
						disabled={def.id !== "generate"}
						onChange={(e) => setSize(e.target.value as Size)}
					>
						{(Object.keys(SIZES) as Size[]).map((s) => (
							<option key={s} value={s}>
								{s} ({SIZES[s]}²)
							</option>
						))}
					</select>
				</label>
			</div>

			{def.needsImage && (
				// biome-ignore lint/a11y/noStaticElementInteractions: drop zone is a convenience target
				<div
					className="drop"
					onClick={() => fileRef.current?.click()}
					onDragOver={(e) => e.preventDefault()}
					onDrop={(e) => {
						e.preventDefault()
						void loadImage(e.dataTransfer.files[0])
					}}
				>
					{image ? (
						<img src={image} alt="input" />
					) : (
						<span>drop · paste · click to add an image</span>
					)}
					<input
						ref={fileRef}
						type="file"
						accept="image/*"
						hidden
						onChange={(e) => void loadImage(e.target.files?.[0])}
					/>
				</div>
			)}

			<textarea
				className="prompt"
				placeholder={def.id === "edit" ? "describe the edit…" : "prompt…"}
				value={prompt}
				onChange={(e) => setPrompt(e.target.value)}
			/>

			{def.supportsLoras && (
				<LoraPicker
					model={model}
					value={loras}
					onChange={setLoras}
					onInsertPrompt={(t) => setPrompt((p) => (p.trim() ? `${p.trimEnd()}, ${t}` : t))}
				/>
			)}

			{def.output === "text" && (
				<label className="numfield">
					<span>max length</span>
					<input
						type="number"
						min={16}
						max={8192}
						step={16}
						value={maxTokens}
						onChange={(e) => setMaxTokens(Number(e.target.value) || 512)}
					/>
					<span className="unit">tokens</span>
				</label>
			)}

			{def.supportsSchema && (
				<textarea
					className="schema"
					placeholder="optional JSON schema to constrain the output…"
					value={schema}
					onChange={(e) => setSchema(e.target.value)}
				/>
			)}

			<button type="button" className={busy ? "run stop" : "run"} onClick={busy ? abortAll : run}>
				{busy ? "Stop" : "Run"}
			</button>

			<div className="status">{status}</div>

			{result?.kind === "image" && (
				<a href={result.url} download="dyfuzor.png">
					<img className="result" src={result.url} alt="result" />
				</a>
			)}
			{result?.kind === "text" && <pre className="result-text">{result.text}</pre>}
		</div>
	)
}
