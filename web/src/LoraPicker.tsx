import { useCallback, useEffect, useState } from "react"

export interface LoraSel {
	name: string
	weight: number
}

interface LoraMeta {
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

/** LoRA picker for the sd.cpp image tasks: lists `<model>/lora/`, toggles + weights, Civitai import. */
export function LoraPicker({
	model,
	value,
	onChange,
}: {
	model: string
	value: LoraSel[]
	onChange: (loras: LoraSel[]) => void
}) {
	const [available, setAvailable] = useState<LoraEntry[]>([])
	const [importUrl, setImportUrl] = useState("")
	const [token, setToken] = useState("")
	const [busy, setBusy] = useState(false)
	const [msg, setMsg] = useState("")

	const refresh = useCallback(async () => {
		try {
			const res = await fetch(`/loras?model=${encodeURIComponent(model)}`)
			const data = (await res.json()) as { loras?: LoraEntry[] }
			setAvailable(data.loras ?? [])
		} catch {
			setAvailable([])
		}
	}, [model])

	// Reload the list (and clear the selection) whenever the model changes.
	useEffect(() => {
		onChange([])
		void refresh()
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [model])

	const weightOf = (name: string) => value.find((l) => l.name === name)?.weight
	const toggle = (name: string, on: boolean) => {
		onChange(on ? [...value, { name, weight: 1 }] : value.filter((l) => l.name !== name))
	}
	const setWeight = (name: string, weight: number) => {
		onChange(value.map((l) => (l.name === name ? { name, weight } : l)))
	}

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
				<ul className="loras-list">
					{available.map((l) => {
						const w = weightOf(l.name)
						const on = w !== undefined
						return (
							<li key={l.name} className={on ? "on" : ""}>
								<label className="loras-name" title={l.meta?.trigger?.join(", ")}>
									<input
										type="checkbox"
										checked={on}
										onChange={(e) => toggle(l.name, e.target.checked)}
									/>
									<span>{l.name}</span>
									{l.meta?.baseModel && <em className="loras-base">{l.meta.baseModel}</em>}
								</label>
								{on && (
									<input
										className="loras-weight"
										type="number"
										min={-2}
										max={2}
										step={0.05}
										value={w}
										onChange={(e) => setWeight(l.name, Number(e.target.value))}
									/>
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
