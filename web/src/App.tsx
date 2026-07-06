import { useCallback, useState } from "react"
import { Panel } from "./Panel.tsx"
import { Scene } from "./Scene.tsx"

// The Stage (Excalidraw scene composer) only makes sense for the Ideogram image models on the
// `generate` task — those take a structured JSON prompt that the scene builds visually.
const IDEOGRAM_MODELS = new Set(["ideogram4-q4", "ideogram4-q8"])

export function App() {
	// Prompt + size are shared so the Stage can drive the Tools panel for Ideogram models.
	const [prompt, setPrompt] = useState("")
	const [width, setWidth] = useState(1024)
	const [height, setHeight] = useState(1024)
	const [task, setTask] = useState("")
	const [model, setModel] = useState("")

	const onSize = useCallback((w: number, h: number) => {
		setWidth(w)
		setHeight(h)
	}, [])
	const onSelectionChange = useCallback((t: string, m: string) => {
		setTask(t)
		setModel(m)
	}, [])

	const showStage = task === "generate" && IDEOGRAM_MODELS.has(model)

	return (
		<div className="shell">
			<header className="tabs">
				<strong>dyfuzor</strong>
			</header>
			<div className="workbench">
				<div className="tools-col">
					<Panel
						prompt={prompt}
						onPromptChange={setPrompt}
						width={width}
						height={height}
						onSizeChange={onSize}
						onSelectionChange={onSelectionChange}
					/>
				</div>
				{showStage && <Scene onPrompt={setPrompt} onSize={onSize} />}
			</div>
		</div>
	)
}
