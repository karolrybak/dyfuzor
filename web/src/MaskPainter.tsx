import { useCallback, useEffect, useRef, useState } from "react"

/**
 * Paint an inpaint mask over a base image. The user brushes the area to repaint; on every stroke
 * we export a black/white mask PNG at the image's native resolution (white = repaint, black = keep,
 * matching sd.cpp's `--mask` convention) and hand it up via `onMask`.
 */
export function MaskPainter({
	image,
	onMask,
}: {
	image: string
	onMask: (mask: string | null) => void
}) {
	const canvasRef = useRef<HTMLCanvasElement>(null)
	const drawing = useRef(false)
	const last = useRef<{ x: number; y: number } | null>(null)
	const [brush, setBrush] = useState(48)
	const [erase, setErase] = useState(false)

	// Size the overlay canvas to the image's native pixels and clear it when the image changes.
	useEffect(() => {
		const img = new Image()
		img.onload = () => {
			const c = canvasRef.current
			if (!c) return
			c.width = img.naturalWidth
			c.height = img.naturalHeight
			c.getContext("2d")?.clearRect(0, 0, c.width, c.height)
			onMask(null)
		}
		img.src = image
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [image])

	const toCanvas = (e: React.PointerEvent) => {
		const c = canvasRef.current
		if (!c) return { x: 0, y: 0 }
		const r = c.getBoundingClientRect()
		return {
			x: ((e.clientX - r.left) / r.width) * c.width,
			y: ((e.clientY - r.top) / r.height) * c.height,
		}
	}

	const exportMask = useCallback(() => {
		const src = canvasRef.current
		if (!src) return
		const w = src.width
		const h = src.height
		const data = src.getContext("2d")?.getImageData(0, 0, w, h).data
		if (!data) return
		const out = document.createElement("canvas")
		out.width = w
		out.height = h
		const oc = out.getContext("2d")
		if (!oc) return
		const od = oc.createImageData(w, h)
		let painted = false
		for (let i = 0; i < data.length; i += 4) {
			const on = (data[i + 3] ?? 0) > 10 // any painted (non-transparent) pixel → repaint
			const v = on ? 255 : 0
			if (on) painted = true
			od.data[i] = od.data[i + 1] = od.data[i + 2] = v
			od.data[i + 3] = 255
		}
		oc.putImageData(od, 0, 0)
		onMask(painted ? out.toDataURL("image/png") : null)
	}, [onMask])

	const stroke = (a: { x: number; y: number }, b: { x: number; y: number }) => {
		const ctx = canvasRef.current?.getContext("2d")
		if (!ctx) return
		ctx.globalCompositeOperation = erase ? "destination-out" : "source-over"
		ctx.strokeStyle = "rgba(255,40,60,0.55)"
		ctx.fillStyle = "rgba(255,40,60,0.55)"
		ctx.lineWidth = brush
		ctx.lineCap = "round"
		ctx.beginPath()
		ctx.moveTo(a.x, a.y)
		ctx.lineTo(b.x, b.y)
		ctx.stroke()
		ctx.beginPath()
		ctx.arc(b.x, b.y, brush / 2, 0, Math.PI * 2)
		ctx.fill()
	}

	const onDown = (e: React.PointerEvent) => {
		drawing.current = true
		const p = toCanvas(e)
		last.current = p
		stroke(p, p)
		canvasRef.current?.setPointerCapture(e.pointerId)
	}
	const onMove = (e: React.PointerEvent) => {
		if (!drawing.current) return
		const p = toCanvas(e)
		stroke(last.current ?? p, p)
		last.current = p
	}
	const onUp = () => {
		if (!drawing.current) return
		drawing.current = false
		last.current = null
		exportMask()
	}

	const clear = () => {
		const c = canvasRef.current
		c?.getContext("2d")?.clearRect(0, 0, c.width, c.height)
		onMask(null)
	}

	return (
		<div className="mask">
			<div className="mask-stage">
				<img src={image} alt="base" draggable={false} />
				<canvas
					ref={canvasRef}
					className="mask-canvas"
					onPointerDown={onDown}
					onPointerMove={onMove}
					onPointerUp={onUp}
					onPointerLeave={onUp}
				/>
			</div>
			<div className="mask-tools">
				<button
					type="button"
					className={erase ? "" : "on"}
					onClick={() => setErase(false)}
					title="paint the area to repaint"
				>
					🖌 paint
				</button>
				<button
					type="button"
					className={erase ? "on" : ""}
					onClick={() => setErase(true)}
					title="erase the mask"
				>
					⌫ erase
				</button>
				<label className="mask-brush">
					<span>brush</span>
					<input
						type="range"
						min={8}
						max={160}
						step={4}
						value={brush}
						onChange={(e) => setBrush(Number(e.target.value))}
					/>
				</label>
				<button type="button" onClick={clear}>
					clear
				</button>
			</div>
		</div>
	)
}
