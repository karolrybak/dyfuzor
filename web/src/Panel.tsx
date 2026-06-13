import { useCallback, useEffect, useRef, useState } from "react"
import type { ClientRequest } from "../../src/schema/websocket.ts"
import { type LoraSel, LoraPicker } from "./LoraPicker.tsx"
import { abortAll, fileToDataUrl, runOverWs } from "./ws-client.ts"

type Task = "generate" | "edit" | "vision" | "complete"

interface TaskDef {
	label: string
	models: string[]
	/** Does this task take an input image? */
	image: boolean
	output: "image" | "text"
	/** Show the optional JSON-schema field? */
	schema: boolean
}

const TASKS: Record<Task, TaskDef> = {
	generate: {
		label: "generate · text → image",
		models: ["klein-4b", "ideogram4-q4", "ideogram4-q8", "wai-anima"],
		image: false,
		output: "image",
		schema: false,
	},
	edit: {
		label: "edit · image + text → image",
		models: ["flux-kontext"],
		image: true,
		output: "image",
		schema: false,
	},
	vision: {
		label: "vision · image + text → JSON",
		models: ["qwen3-vl-8b"],
		image: true,
		output: "text",
		schema: true,
	},
	complete: {
		label: "complete · text → JSON",
		models: ["qwen3.5-4b", "qwen3.5-2b", "qwen3.5-9b", "qwen2.5-coder-7b", "gemma4-12b", "browser"],
		image: false,
		output: "text",
		schema: true,
	},
}

const SIZES = { small: 512, medium: 1024, large: 1536 } as const
type Size = keyof typeof SIZES

type Result = { kind: "image"; url: string } | { kind: "text"; text: string } | null

export function Panel() {
	const [task, setTask] = useState<Task>("generate")
	const [model, setModel] = useState<string>(TASKS.generate.models[0] ?? "")
	const [size, setSize] = useState<Size>("medium")
	const [prompt, setPrompt] = useState("")
	const [schema, setSchema] = useState("")
	const [maxTokens, setMaxTokens] = useState(512)
	const [image, setImage] = useState<string | null>(null)
	const [loras, setLoras] = useState<LoraSel[]>([])
	const [busy, setBusy] = useState(false)
	const [status, setStatus] = useState("pick a task, type a prompt, run")
	const [result, setResult] = useState<Result>(null)
	const fileRef = useRef<HTMLInputElement>(null)

	const def = TASKS[task]

	const chooseTask = useCallback((t: Task) => {
		setTask(t)
		setModel(TASKS[t].models[0] ?? "")
		setResult(null)
	}, [])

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
		const req: Record<string, unknown> =
			def.output === "image"
				? { type: "generate", model, prompt }
				: { type: "complete", model, prompt }
		if (task === "generate") {
			req.width = SIZES[size]
			req.height = SIZES[size]
		}
		if (task === "edit" && image) req.refImages = image
		if (task === "vision" && image) req.image = image
		if (def.output === "image" && loras.length) req.loras = loras
		if (def.schema && schema.trim()) req.schema = schema.trim()
		if (def.output === "text") req.maxTokens = maxTokens
		return req as unknown as ClientRequest
	}, [def, task, model, prompt, size, image, loras, schema, maxTokens])

	const run = useCallback(async () => {
		if (def.image && !image) {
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

	return (
		<div className="app">
			<div className="selects">
				<label>
					<span>task</span>
					<select value={task} onChange={(e) => chooseTask(e.target.value as Task)}>
						{(Object.keys(TASKS) as Task[]).map((t) => (
							<option key={t} value={t}>
								{TASKS[t].label}
							</option>
						))}
					</select>
				</label>
				<label>
					<span>model</span>
					<select value={model} onChange={(e) => setModel(e.target.value)}>
						{def.models.map((m) => (
							<option key={m} value={m}>
								{m}
							</option>
						))}
					</select>
				</label>
				<label>
					<span>size</span>
					<select
						value={size}
						disabled={task !== "generate"}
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

			{def.image && (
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
				placeholder={task === "edit" ? "describe the edit…" : "prompt…"}
				value={prompt}
				onChange={(e) => setPrompt(e.target.value)}
			/>

			{def.output === "image" && <LoraPicker model={model} value={loras} onChange={setLoras} />}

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

			{def.schema && (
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
