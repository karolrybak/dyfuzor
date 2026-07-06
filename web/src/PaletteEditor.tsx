import { useEffect, useRef, useState } from "react"
import { Sketch } from "@uiw/react-color"

interface PaletteEditorProps {
	palette: string[]
	onChange: (palette: string[]) => void
	/** Maximum number of swatches (16 for the global palette, 5 per element). */
	max: number
}

/**
 * Palette editor backed by `@uiw/react-color`'s Sketch picker. Each swatch is a button that
 * toggles a popover with the full picker (hue/sat, hex input, presets, eyedropper). The native
 * `<input type="color">` it replaces couldn't define palettes sensibly.
 */
export function PaletteEditor({ palette, onChange, max }: PaletteEditorProps) {
	const [openIndex, setOpenIndex] = useState<number | null>(null)
	const rootRef = useRef<HTMLDivElement | null>(null)

	// Close the open picker on any outside click or Escape.
	useEffect(() => {
		if (openIndex === null) return
		const onDocPointer = (e: MouseEvent) => {
			if (!rootRef.current?.contains(e.target as Node)) setOpenIndex(null)
		}
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setOpenIndex(null)
		}
		document.addEventListener("mousedown", onDocPointer)
		document.addEventListener("keydown", onKey)
		return () => {
			document.removeEventListener("mousedown", onDocPointer)
			document.removeEventListener("keydown", onKey)
		}
	}, [openIndex])

	const setColor = (index: number, hex: string) => {
		const next = [...palette]
		next[index] = hex.toUpperCase()
		onChange(next)
	}

	const removeColor = (index: number) => {
		onChange(palette.filter((_, i) => i !== index))
		setOpenIndex(null)
	}

	const addColor = () => {
		if (palette.length >= max) return
		onChange([...palette, "#DDDDDD"])
		setOpenIndex(palette.length) // open the picker on the freshly added swatch
	}

	const openColor = openIndex !== null ? palette[openIndex] : undefined

	return (
		<div className="palette-editor" ref={rootRef}>
			<div className="palette-grid">
				{palette.map((color, index) => (
					<div key={index} className="palette-item">
						<button
							type="button"
							className={openIndex === index ? "swatch active" : "swatch"}
							style={{ background: color }}
							title={color}
							onClick={() => setOpenIndex((cur) => (cur === index ? null : index))}
						/>
						<button
							type="button"
							className="remove-color"
							onClick={() => removeColor(index)}
						>
							×
						</button>
					</div>
				))}
				{palette.length < max && (
					<button type="button" className="add-color" onClick={addColor}>
						+
					</button>
				)}
			</div>

			{/* One picker below the grid (never overflows the narrow side panel). */}
			{openIndex !== null && openColor !== undefined && (
				<div className="swatch-popover">
					<Sketch
						color={openColor}
						disableAlpha
						onChange={(c) => setColor(openIndex, c.hex)}
					/>
				</div>
			)}
		</div>
	)
}
