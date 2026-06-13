import { useCallback, useEffect, useState } from "react"

export interface LoraSel {
	name: string
	weight: number
}

interface LoraMeta {
	name?: string
	trigger?: string[]
	baseModel?: string
	image?: string
	strength?: number
}
interface LoraEntry {
	name: string
	file: string
	meta?: LoraMeta
}

/** LoRA picker for the sd.cpp image tasks: a thumbnail grid over `<model>/lora/`, plus Civitai import. */
export function LoraPicker({
	model,
	value,
	onChange,
	onInsertPrompt,
}: {
	model: string
	value: LoraSel[]
	onChange: (loras: LoraSel[]) => void
	/** Append text (a trigger word) to the prompt. */
	onInsertPrompt?: (text: string) => void
}) {
	const [available, setAvailable] = useState<LoraEntry[]>([])
	const [importUrl, setImportUrl] = useState("")
	const [token, setToken] = useState("")
	const [busy, setBusy] = useState(false)
	const [msg, setMsg] = useState("")
	const [imgErr, setImgErr] = useState<Set<string>>(new Set())

	const refresh = useCallback(async () => {
		try {
			const res = await fetch(`/loras?model=${encodeURIComponent(model)}`)
			const data = (await res.json()) as { loras?: LoraEntry[] }
			setAvailable(data.loras ?? [])
		} catch {
			setAvailable([])
			setMsg("✗ couldn't load LoRAs")
		}
	}, [model])

	// Reload the list (and clear the selection + stale thumbnail-error state) when the model changes.
	useEffect(() => {
		onChange([])
		setImgErr(new Set())
		void refresh()
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [model])

	const weightOf = (name: string) => value.find((l) => l.name === name)?.weight
	const toggle = (name: string) => {
		const on = value.some((l) => l.name === name)
		onChange(on ? value.filter((l) => l.name !== name) : [...value, { name, weight: 1 }])
	}
	const setWeight = (name: string, weight: number) => {
		onChange(value.map((l) => (l.name === name ? { name, weight } : l)))
	}

	const remove = useCallback(
		async (name: string) => {
			if (!confirm(`Delete LoRA "${name}"? This removes the file from disk.`)) return
			try {
				const res = await fetch(
					`/loras?model=${encodeURIComponent(model)}&name=${encodeURIComponent(name)}`,
					{ method: "DELETE" },
				)
				const data = (await res.json()) as { ok?: boolean; error?: { message: string } }
				if (!res.ok || !data.ok) {
					setMsg(`✗ ${data.error?.message ?? "delete failed"}`)
					return
				}
				onChange(value.filter((l) => l.name !== name)) // drop from selection if active
				setMsg(`🗑 deleted ${name}`)
				await refresh()
			} catch (err) {
				setMsg(`✗ ${err instanceof Error ? err.message : String(err)}`)
			}
		},
		[model, value, onChange, refresh],
	)

	const runImport = useCallback(async () => {
		if (!importUrl.trim()) return
		setBusy(true)
		setMsg("importing…")
		try {
			const res = await fetch("/loras/import", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model,
					air: importUrl.trim(),
					...(token.trim() ? { token: token.trim() } : {}),
				}),
			})
			const data = (await res.json()) as {
				error?: { message: string }
				entry?: LoraEntry
				compatible?: boolean
				compatNote?: string
			}
			if (!res.ok || data.error) {
				setMsg(`✗ ${data.error?.message ?? res.statusText}`)
			} else {
				setMsg(
					`✓ ${data.entry?.name ?? "imported"}${data.compatible === false ? ` ⚠ ${data.compatNote}` : ""}`,
				)
				setImportUrl("")
				await refresh()
			}
		} catch (err) {
			setMsg(`✗ ${err instanceof Error ? err.message : String(err)}`)
		} finally {
			setBusy(false)
		}
	}, [importUrl, token, model, refresh])

	return (
		<div className="loras">
			<div className="loras-head">
				<span>LoRA</span>
				{value.length > 0 && <span className="loras-count">{value.length} active</span>}
			</div>

			{available.length === 0 ? (
				<div className="loras-empty">none in {model}/lora — import one below</div>
			) : (
				<ul className="loras-grid">
					{available.map((l) => {
						const w = weightOf(l.name)
						const on = w !== undefined
						const hasImg = !!l.meta?.image && !imgErr.has(l.name)
						const label = l.meta?.name ?? l.name
						const triggers = l.meta?.trigger ?? []
						return (
							<li key={l.name} className={`lora-card${on ? " on" : ""}`}>
								<button
									type="button"
									className="lora-thumb"
									onClick={() => toggle(l.name)}
									title={label}
								>
									{hasImg ? (
										<img
											src={`/loras/preview?model=${encodeURIComponent(model)}&name=${encodeURIComponent(l.name)}`}
											alt={label}
											loading="lazy"
											onError={() => setImgErr((s) => new Set(s).add(l.name))}
										/>
									) : (
										<span className="lora-noimg">{label.slice(0, 2)}</span>
									)}
									{l.meta?.baseModel && <em className="lora-base">{l.meta.baseModel}</em>}
									{on && <span className="lora-check">✓</span>}
									<span className="lora-cardname">{l.name}</span>
								</button>
								<button
									type="button"
									className="lora-del"
									title="delete this LoRA from disk"
									onClick={() => void remove(l.name)}
								>
									×
								</button>

								{on && (
									<div className="lora-controls">
										<input
											className="lora-weight"
											type="range"
											min={-1}
											max={2}
											step={0.05}
											value={w}
											onChange={(e) => setWeight(l.name, Number(e.target.value))}
										/>
										<span className="lora-wval">{w.toFixed(2)}</span>
										{onInsertPrompt && triggers.length > 0 && (
											<div className="lora-triggers">
												{triggers.map((t) => (
													<button
														key={t}
														type="button"
														className="lora-trigger"
														title="insert into prompt"
														onClick={() => onInsertPrompt(t)}
													>
														{t}
													</button>
												))}
											</div>
										)}
									</div>
								)}
							</li>
						)
					})}
				</ul>
			)}

			<div className="loras-import">
				<input
					placeholder="Civitai URL / AIR / model@version"
					value={importUrl}
					onChange={(e) => setImportUrl(e.target.value)}
					onKeyDown={(e) => e.key === "Enter" && void runImport()}
				/>
				<input
					className="loras-token"
					placeholder="token (uses civitai_api_key.txt)"
					value={token}
					onChange={(e) => setToken(e.target.value)}
				/>
				<button type="button" onClick={() => void runImport()} disabled={busy}>
					{busy ? "…" : "Import"}
				</button>
			</div>
			{msg && <div className="loras-msg">{msg}</div>}
		</div>
	)
}
