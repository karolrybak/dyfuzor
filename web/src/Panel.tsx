import { useCallback, useEffect, useRef, useState } from "react"
import type { CatalogTask } from "../../src/schema/catalog.ts"
import type { ClientRequest } from "../../src/schema/websocket.ts"
import { type LoraSel, LoraPicker } from "./LoraPicker.tsx"
import { MaskPainter } from "./MaskPainter.tsx"
import { abortAll, fileToDataUrl, runOverWs } from "./ws-client.ts"

// Quick presets; the W/H inputs are freely editable (any multiple of 16, 16–2048).
const SIZE_PRESETS = [512, 768, 1024, 1536] as const
/** Snap to a multiple of 16, clamped to the sd.cpp-supported range. */
const snap16 = (n: number) => Math.max(16, Math.min(2048, Math.round(n / 16) * 16))

type Result = { kind: "image"; url: string; command?: string; prompt?: string } | { kind: "text"; text: string } | null

interface PanelProps {
	/** Prompt is lifted to App so the Stage can drive it for Ideogram models. */
	prompt: string
	onPromptChange: (prompt: string) => void
	/** Output size is lifted too so the Stage can sync the frame-derived dimensions. */
	width: number
	height: number
	onSizeChange: (width: number, height: number) => void
	/** Report the current task/model up so App can decide whether to show the Stage. */
	onSelectionChange: (task: string, model: string) => void
}

export function Panel({
	prompt,
	onPromptChange,
	width,
	height,
	onSizeChange,
	onSelectionChange,
}: PanelProps) {
	// The server's /catalog is the single source of truth for tasks → models (and which inputs each
	// needs). We fetch it once and build every selector from it, so nothing here is hand-kept.
	const [tasks, setTasks] = useState<CatalogTask[] | null>(null)
	const [task, setTask] = useState<string>("")
	const [model, setModel] = useState<string>("")
	const [negative, setNegative] = useState("")
	// Empty string = "use the model default" (the server fills it in).
	const [seed, setSeed] = useState("")
	const [steps, setSteps] = useState("")
	const [cfg, setCfg] = useState("")
	const [strength, setStrength] = useState(0.6)
	const [schema, setSchema] = useState("")
	const [maxTokens, setMaxTokens] = useState(512)
	const [image, setImage] = useState<string | null>(null)
	const [maskData, setMaskData] = useState<string | null>(null)
	const [loras, setLoras] = useState<LoraSel[]>([])
	const [busy, setBusy] = useState(false)
	const [status, setStatus] = useState("loading catalog…")
	const [result, setResult] = useState<Result>(null)
	const [chatText, setChatText] = useState("")
	const [chatImg, setChatImg] = useState(true)
	const [chatMsg, setChatMsg] = useState("")
	const [generators, setGenerators] = useState<string[]>([])
	const [generator, setGenerator] = useState("")
	const [genPreview, setGenPreview] = useState("")
	const [magicBusy, setMagicBusy] = useState(false)
	const fileRef = useRef<HTMLInputElement>(null)

	const def = tasks?.find((t) => t.id === task)

	// Report the current task/model up so App can switch the Stage in/out for Ideogram.
	useEffect(() => {
		onSelectionChange(task, model)
	}, [task, model, onSelectionChange])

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

	// Load the list of seeded prompt generators on mount.
	useEffect(() => {
		void (async () => {
			try {
				const r = await fetch("/generators")
				if (r.ok) {
					const j = (await r.json()) as { generators?: string[] }
					setGenerators(j.generators ?? [])
				}
			} catch {
				// generators are optional — silently ignore failures
			}
		})()
	}, [])

	// Live-preview the expanded prompt when a generator + numeric seed are both set.
	useEffect(() => {
		if (generator === "") {
			setGenPreview("")
			return
		}
		const parsed = seed.trim() !== "" && Number.isFinite(Number(seed)) ? Number(seed) : undefined
		if (parsed === undefined) {
			setGenPreview("")
			return
		}
		let ignore = false
		const timer = setTimeout(() => {
			void (async () => {
				try {
					const r = await fetch(
						`/generators?name=${encodeURIComponent(generator)}&seed=${parsed}`,
					)
					const j = (await r.json()) as { prompt?: string; error?: { message: string } }
					if (!ignore) setGenPreview(r.ok ? (j.prompt ?? "") : "")
				} catch {
					if (!ignore) setGenPreview("")
				}
			})()
		}, 200)
		return () => {
			ignore = true
			clearTimeout(timer)
		}
	}, [generator, seed])

	const chooseTask = useCallback(
		(id: string) => {
			setTask(id)
			setModel(tasks?.find((t) => t.id === id)?.models[0]?.id ?? "")
			setMaskData(null)
			setResult(null)
			// Reset per-generation overrides so a stale seed/steps/cfg/negative doesn't leak across tasks.
			setSeed("")
			setSteps("")
			setCfg("")
			setNegative("")
		},
		[tasks],
	)

	const loadImage = useCallback(async (file: Blob | undefined) => {
		if (!file || !file.type.startsWith("image/")) return
		const url = await fileToDataUrl(file)
		setImage(url)
		setMaskData(null)
		// Match the output size to the input so img2img / inpaint don't rescale it.
		const probe = new Image()
		probe.onload = () => {
			onSizeChange(snap16(probe.naturalWidth), snap16(probe.naturalHeight))
		}
		probe.onerror = () => setStatus("couldn't read image dimensions — output size unchanged")
		probe.src = url
	}, [onSizeChange])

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
		if (def.id === "upscale") {
			if (!image) throw new Error("upscale needs an input image")
			return { type: "upscale", image, model: model || undefined } as unknown as ClientRequest
		}
		const req: Record<string, unknown> =
			def.output === "image"
				? { type: "generate", model, prompt }
				: { type: "complete", model, prompt }
		// txt2img / img2img take an explicit size; edit derives it from the reference image.
		if (def.supportsSize) {
			req.width = width
			req.height = height
		}
		// The input image goes to the field the task declares (refImages / initImage / image).
		if (def.imageField && image) req[def.imageField] = image
		if (def.needsMask && maskData) req.maskImage = maskData
		if (def.supportsStrength) req.strength = strength
		if (def.supportsLoras && loras.length) req.loras = loras
		// Optional per-generation overrides (blank → server uses the model default).
		if (def.output === "image") {
			const num = (s: string) =>
				s.trim() !== "" && Number.isFinite(Number(s)) ? Number(s) : undefined
			const s = num(seed)
			const st = num(steps)
			const cf = num(cfg)
			if (s !== undefined) req.seed = s
			if (st !== undefined) req.steps = st
			if (cf !== undefined) req.cfgScale = cf
			if (negative.trim()) req.negativePrompt = negative.trim()
		}
		if (def.output === "image" && generator) req.generator = generator
		if (def.supportsSchema && schema.trim()) req.schema = schema.trim()
		if (def.output === "text") req.maxTokens = maxTokens
		return req as unknown as ClientRequest
	}, [
		def,
		model,
		prompt,
		width,
		height,
		image,
		maskData,
		strength,
		loras,
		seed,
		steps,
		cfg,
		negative,
		generator,
		schema,
		maxTokens,
	])

	const run = useCallback(async () => {
		if (!def) return
		if (def.needsImage && !image) {
			setStatus("this task needs an input image")
			return
		}
		if (def.needsMask && !maskData) {
			setStatus("paint a mask over the area to repaint")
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
					const r: Result = { kind: "image", url: URL.createObjectURL(res.blob) }
					if (res.command) r.command = res.command
					if (res.prompt) r.prompt = res.prompt
					return r
				})
				setStatus(res.seed !== undefined ? `done — seed ${res.seed}, ${res.totalSec}s` : `done — ${res.totalSec}s`)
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
	}, [def, image, maskData, buildRequest])

	// Test the bot's broadcast endpoint: push text (+ the current result image) to its rooms.
	const sendToChat = useCallback(async () => {
		const body: { text?: string; image?: string } = {}
		let text = chatText.trim()
		if (chatImg && result?.kind === "image" && result.command) {
			text = text ? `${text}\n${result.command}` : result.command
		}
		if (text) body.text = text
		if (chatImg && result?.kind === "image") {
			body.image = await fileToDataUrl(await (await fetch(result.url)).blob())
		}
		if (!body.text && !body.image) {
			setChatMsg("type a message or generate an image first")
			return
		}
		setChatMsg("sending…")
		try {
			const res = await fetch("/send-to-chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			})
			const data = (await res.json()) as {
				ok?: boolean
				rooms?: number
				error?: { message: string }
			}
			setChatMsg(
				res.ok ? `✓ sent to ${data.rooms} room(s)` : `✗ ${data.error?.message ?? res.statusText}`,
			)
			if (res.ok) setChatText("")
		} catch (err) {
			setChatMsg(`✗ ${err instanceof Error ? err.message : String(err)}`)
		}
	}, [chatText, chatImg, result])

	const runMagic = useCallback(async () => {
		if (!prompt.trim() || magicBusy) return
		setMagicBusy(true)
		setStatus("✨ expanding prompt…")
		try {
			const res = await fetch("/magic", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model, idea: prompt }),
			})
			const json = (await res.json()) as { prompt?: string; error?: { message: string } }
			if (res.ok && json.prompt) {
				onPromptChange(json.prompt)
				setStatus("✨ prompt expanded")
			} else {
				setStatus(`✨ magic failed: ${json.error?.message ?? res.statusText}`)
			}
		} catch (err) {
			setStatus(`✨ magic failed: ${err instanceof Error ? err.message : String(err)}`)
		} finally {
			setMagicBusy(false)
		}
	}, [prompt, magicBusy, model, onPromptChange])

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
								{def.id === "upscale" ? (m.description || m.id) : m.id}
							</option>
						))}
					</select>
				</label>
			</div>

			{def.supportsSize && (
				<div className="dims">
					<div className="dim-inputs">
						<label>
							<span>width</span>
							<input
								type="number"
								min={16}
								max={2048}
								step={16}
								value={width}
								onChange={(e) => onSizeChange(Number(e.target.value) || 16, height)}
								onBlur={(e) => onSizeChange(snap16(Number(e.target.value) || 16), height)}
							/>
						</label>
						<span className="dim-x">×</span>
						<label>
							<span>height</span>
							<input
								type="number"
								min={16}
								max={2048}
								step={16}
								value={height}
								onChange={(e) => onSizeChange(width, Number(e.target.value) || 16)}
								onBlur={(e) => onSizeChange(width, snap16(Number(e.target.value) || 16))}
							/>
						</label>
						<button
							type="button"
							className="dim-swap"
							title="swap width / height"
							onClick={() => onSizeChange(height, width)}
						>
							⇄
						</button>
					</div>
					<div className="presets">
						{SIZE_PRESETS.map((s) => (
							<button
								key={s}
								type="button"
								className={width === s && height === s ? "on" : ""}
								onClick={() => onSizeChange(s, s)}
							>
								{s}²
							</button>
						))}
					</div>
				</div>
			)}

			{def.needsImage &&
				(def.needsMask && image ? (
					<div className="maskwrap">
						<MaskPainter image={image} onMask={setMaskData} />
						<button type="button" className="link" onClick={() => fileRef.current?.click()}>
							change image
						</button>
						<input
							ref={fileRef}
							type="file"
							accept="image/*"
							hidden
							onChange={(e) => void loadImage(e.target.files?.[0])}
						/>
					</div>
				) : (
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
				))}

			{def.supportsStrength && (
				<label className="strength">
					<span>strength</span>
					<input
						type="range"
						min={0.1}
						max={1}
						step={0.05}
						value={strength}
						onChange={(e) => setStrength(Number(e.target.value))}
					/>
					<span className="strength-val">{strength.toFixed(2)}</span>
					<span className="strength-hint">{strength < 0.5 ? "stay close" : "more change"}</span>
				</label>
			)}

			{def.id !== "upscale" && (
				<div className="prompt-wrap">
					<textarea
						className="prompt"
						placeholder={generator ? `prompt set by generator "${generator}"` : def.id === "edit" ? "describe the edit…" : "prompt…"}
						disabled={generator !== ""}
						value={prompt}
						onChange={(e) => onPromptChange(e.target.value)}
					/>
					{def.output === "image" && def.models.find((m) => m.id === model)?.promptKind !== "json" && generator === "" && (
						<button
							type="button"
							className="magic-wand"
							title="expand this idea into a full prompt"
							disabled={magicBusy || !prompt.trim()}
							onClick={() => void runMagic()}
						>
							{magicBusy ? "⏳" : "🪄"}
						</button>
					)}
				</div>
			)}

			{def.output === "image" && def.id !== "upscale" && (
				<>
					<textarea
						className="prompt negative"
						placeholder="negative prompt (optional)…"
						value={negative}
						onChange={(e) => setNegative(e.target.value)}
					/>
					<div className="genrow">
						<label>
							<span>seed</span>
							<input
								type="number"
								placeholder="random"
								value={seed}
								onChange={(e) => setSeed(e.target.value)}
							/>
						</label>
						<label>
							<span>steps</span>
							<input
								type="number"
								min={1}
								max={100}
								placeholder="default"
								value={steps}
								onChange={(e) => setSteps(e.target.value)}
							/>
						</label>
						<label>
							<span>cfg</span>
							<input
								type="number"
								min={0}
								max={20}
								step={0.5}
								placeholder="default"
								value={cfg}
								onChange={(e) => setCfg(e.target.value)}
							/>
						</label>
					</div>
					{generators.length > 0 && (
						<div className="genrow">
							<label className="genrow-generator">
								<span>generator</span>
								<select value={generator} onChange={(e) => setGenerator(e.target.value)}>
									<option value="">(none)</option>
									{generators.map((g) => (
										<option key={g} value={g}>{g}</option>
									))}
								</select>
							</label>
						</div>
					)}
					{generator !== "" && (
						genPreview
							? (
								<div className="gen-preview">
									<span className="gen-preview-label">preview (seed {seed})</span>
									<code className="gen-preview-text">{genPreview}</code>
								</div>
							)
							: (
								<div className="gen-preview gen-preview-hint">
									set a seed to preview the prompt (blank = random each generation)
								</div>
							)
					)}
				</>
			)}

			{def.supportsLoras && (
				<LoraPicker
					model={model}
					value={loras}
					onChange={setLoras}
					onInsertPrompt={(t) => onPromptChange(prompt.trim() ? `${prompt.trimEnd()}, ${t}` : t)}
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

			{result?.kind === "image" && result.command && (
				<div className="repro-cmd">
					<code className="repro-cmd-text">{result.command}</code>
					<button
						type="button"
						className="repro-cmd-copy"
						title="copy the regeneration command"
						onClick={() => void navigator.clipboard.writeText(result.command ?? "")}
					>
						copy
					</button>
				</div>
			)}

			{result?.kind === "image" && result.prompt && (
				<div className="gen-prompt">
					<span className="gen-prompt-label">expanded prompt</span>
					<code className="gen-prompt-text">{result.prompt}</code>
				</div>
			)}

			{result?.kind === "image" && (
				<a href={result.url} download="dyfuzor.png">
					<img className="result" src={result.url} alt="result" />
				</a>
			)}
			{result?.kind === "text" && <pre className="result-text">{result.text}</pre>}

			<div className="broadcast">
				<div className="broadcast-head">send to chat (matrix rooms)</div>
				<div className="broadcast-row">
					<input
						placeholder="message…"
						value={chatText}
						onChange={(e) => setChatText(e.target.value)}
						onKeyDown={(e) => e.key === "Enter" && void sendToChat()}
					/>
					{result?.kind === "image" && (
						<label className="broadcast-img" title="attach the current result image">
							<input
								type="checkbox"
								checked={chatImg}
								onChange={(e) => setChatImg(e.target.checked)}
							/>
							image
						</label>
					)}
					<button type="button" onClick={() => void sendToChat()}>
						send
					</button>
				</div>
				{chatMsg && <div className="broadcast-msg">{chatMsg}</div>}
			</div>
		</div>
	)
}
